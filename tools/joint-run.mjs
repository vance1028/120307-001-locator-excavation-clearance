// Joint commissioning run.
//
// Starts the project service, the two device terminal fixtures (old walk-over
// locator, new attitude/coordinate unit) and a field construction terminal.
// Reads the corpus through the terminals' own /observations cursor API (so a
// replayed cursor cannot advance device state), imports evidence, opens a new
// work order, issues a limited permit, stops and resumes, handles an offline
// terminal, a hand-over, and a stricter organizational range.
//
// Run: node tools/joint-run.mjs inputs.json [port]

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createApi, startApi, serviceFromData } from '../src/api.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));

async function startTerminal(dataPath, port = 0) {
  // local-site.mjs takes <datafile> [port]. Port 0 is valid and lets the OS
  // choose; the terminal prints the chosen port on stdout.
  const child = spawn(process.execPath, [`${here}local-site.mjs`, dataPath, String(port)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const output = createInterface({ input: child.stdout });
  const line = await Promise.race([
    once(output, 'line'),
    once(child, 'exit').then(([code]) => { throw new Error(`终端退出 ${code}`); }),
  ]);
  const info = JSON.parse(line[0]);
  const receipts = [];
  const terminal = {
    child, url: `http://127.0.0.1:${info.port}`, port: info.port, receipts,
    async stop() { child.kill(); await once(child, 'exit'); },
  };
  // local-site prints every accepted POST /receipt as {"received": wire}.
  output.on('line', text => {
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.received) receipts.push(parsed.received);
    } catch { /* ignore non-JSON chatter */ }
  });
  return terminal;
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
  return { status: response.status, body: await response.json() };
}

async function sendJson(url, body, method = 'POST') {
  const response = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  return { status: response.status, body: await response.json() };
}

// Read a stream through a terminal, page by page, exactly as a field link
// would. Cursor is transport-only; reading twice does not double a device.
// The seed corpus may not include a stream yet; an absent stream is zero
// records, not a failed commissioning run.
export async function readTerminalOptional(url, stream, size = 3) {
  try { return await readTerminal(url, stream, size); } catch { return []; }
}

export async function readTerminal(url, stream, size = 3) {
  let cursor = 0;
  const records = [];
  for (;;) {
    const page = await getJson(`${url}/observations?stream=${encodeURIComponent(stream)}&cursor=${cursor}&size=${size}`);
    if (page.status !== 200) throw new Error(`读取 ${stream} 失败: ${page.status}`);
    records.push(...page.body.records);
    cursor = page.body.next;
    if (page.body.complete) break;
  }
  return records;
}

export async function jointRun({ data, dataPath, log = () => {} } = {}) {
  const raw = data ?? JSON.parse(await readFile(dataPath, 'utf8'));
  const cleanup = [];
  const step = (name, value) => { log({ step: name, ...value }); return value; };
  try {
    // Two device terminals and one construction terminal. Each terminal may
    // be given its own corpus; the seed fixture is shared because the split
    // that matters here is the API shape and the import path, not the bytes.
    const terminals = {};
    terminals.old = await startTerminal(dataPath);
    terminals.new = await startTerminal(dataPath);
    terminals.site = await startTerminal(dataPath);
    cleanup.push(() => terminals.old.stop(), () => terminals.new.stop(), () => terminals.site.stop());

    const service = serviceFromData(raw);
    const receipts = [];
    const api = await startApi(service, { onReceipt: wire => receipts.push(wire) });
    // Deliver stop/continue credentials to the construction terminal exactly
    // as a real field link would: HTTP 202 receipt is proof of bytes only.
    service.dispatch = async (command) => {
      const response = await fetch(`${terminals.site.url}/receipt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: command.id, payload: command }),
        signal: AbortSignal.timeout(1000),
      });
      if (!response.ok) return { delivered: false, error: `terminal ${response.status}` };
      await response.arrayBuffer();
      return { delivered: true };
    };
    cleanup.push(() => new Promise(resolve => api.server.close(resolve)));
    log({ service: api.url, terminals: Object.fromEntries(Object.entries(terminals).map(([k, v]) => [k, v.url])) });

    // ---- 1. evidence through each device's cursor API -------------------
    const oldTracks = await readTerminal(terminals.old.url, 'tracks');
    const newTracks = await readTerminal(terminals.new.url, 'tracks');
    const proofs = await readTerminal(terminals.old.url, 'proofs');
    const active = await readTerminalOptional(terminals.site.url, 'active');
    const boundaries = await readTerminalOptional(terminals.site.url, 'boundaries');
    // Import each device's own records; the service deduplicates by id so a
    // cursor replay is not a second device fact.
    for (const track of oldTracks.filter(t => t.unit === 'old')) {
      await sendJson(`${api.url}/import`, { stream: 'tracks', records: [track] });
    }
    for (const track of newTracks.filter(t => t.unit === 'new')) {
      await sendJson(`${api.url}/import`, { stream: 'tracks', records: [track] });
    }
    for (const proof of proofs) {
      await sendJson(`${api.url}/import`, { stream: 'proofs', records: [proof] });
    }
    step('imported', {
      oldTracks: oldTracks.filter(t => t.unit === 'old').length,
      newTracks: newTracks.filter(t => t.unit === 'new').length,
      proofs: proofs.length, active: active.length, boundaries: boundaries.length,
    });

    // ---- 2. new work order from the project ----------------------------
    const created = await sendJson(`${api.url}/works`, {
      id: 'NE', span: [16, 24], depth: [0, 4], mode: 'excavate', reason: '相邻管线换段前复探',
    });
    step('work-order', { status: created.status, work: created.body.id, decision: created.body.assessment.decision });

    // ---- 3. read the depth limit and the next openable areas ----------
    const brought = await getJson(`${api.url}/works/NE`);
    step('depth-limit', {
      decision: brought.body.assessment.decision,
      depthLimitNow: brought.body.depthLimitNow,
      nextOpen: brought.body.nextOpen,
      zones: brought.body.assessment.zones,
    });

    // ---- 4. hand-over to a hand team on segment A ---------------------
    const hand = await sendJson(`${api.url}/works/A/handover`, {
      span: [11, 14], depth: [0, 1], site: 'hand-team',
    });
    step('handover', { status: hand.status, id: hand.body.id, continues: hand.body.continues });

    // ---- 5. a correction for a *different* segment --------------------
    const change = await sendJson(`${api.url}/works/C/applications`, {
      span: [31, 33], depth: [0, 2], reason: '修正 C 段工区', acceptLimited: true,
    });
    step('other-segment-correction', { status: change.status, decision: change.body.assessment?.decision });
    const afterCorrection = await getJson(`${api.url}/handovers/${hand.body.id}`);
    step('handover-after-correction', {
      continues: afterCorrection.body.continues,
      needsRecheck: afterCorrection.body.needsRecheck,
      laterCorrections: afterCorrection.body.laterCorrections.map(c => c.id),
    });

    // ---- 6. limited offline permit for the night shift ---------------
    const permit = await sendJson(`${api.url}/works/NE/permits`, {
      span: [21, 24], depth: [0, 3], site: 'night-shift', offline: true, acceptLimited: true,
    });
    step('permit', {
      status: permit.status, id: permit.body.id,
      depth: permit.body.depth, strict: permit.body.strict,
      decision: permit.body.basis?.assessment?.decision ?? permit.body.basis?.decision,
    });

    // ---- 7. stop then continue credentials ---------------------------
    const stop = await sendJson(`${api.url}/works/NE/commands`, {
      permit: permit.body.id, action: 'stop', reason: '相邻线需人工确认',
    });
    const resume = await sendJson(`${api.url}/works/NE/commands`, {
      permit: permit.body.id, action: 'continue', reason: '人工确认已完成',
    });
    // Delivery is asynchronous; poll the backend view rather than assuming.
    await waitFor(async () => {
      const delivered = await getJson(`${api.url}/commands?site=night-shift`);
      const actions = delivered.body.commands.map(c => c.action);
      return actions.includes('stop') && actions.includes('continue') &&
        delivered.body.commands.every(c => c.delivered);
    }, 2000);
    const delivered = await getJson(`${api.url}/commands?site=night-shift`);
    step('credentials', {
      status: [stop.status, resume.status],
      // These are the bytes the construction terminal acknowledged, not a
      // claim that work stopped.
      terminalReceipts: terminals.site.receipts.map(r => r.payload?.action ?? r.id),
      delivered: delivered.body.commands.map(c => ({ action: c.action, delivered: c.delivered, token: c.token })),
    });

    // ---- 8. stricter organizational range, then a question about the
    //         unreturned permit and the same place ------------------------
    const restriction = await sendJson(`${api.url}/restrictions`, {
      span: [21, 22], depth: [0, 1], reason: '组织方缩小夜间范围',
    });
    step('restriction', {
      affected: restriction.body.affected,
      onlineUsable: restriction.body.affected.map(a => a.onlineUsable),
      assignableToOthers: restriction.body.affected.map(a => a.assignableToOthers),
    });
    const blocked = await sendJson(`${api.url}/works/NE/permits`, {
      span: [21, 24], depth: [0, 2], site: 'day-shift', offline: true, acceptLimited: true,
    });
    step('blocked-reassignment', { status: blocked.status, error: blocked.body.error, blockers: blocked.body.details?.blockers });

    // ---- 9. field returns the credential, then the place is assignable --
    await sendJson(`${api.url}/permits/${permit.body.id}/return`, { site: 'night-shift' });
    const returned = await getJson(`${api.url}/permits/${permit.body.id}`);
    step('returned', { status: returned.body.status, reassignable: returned.body.reassignable });

    // ---- 10. field reports a new probe and a real excavation boundary ----
    const probe = await sendJson(`${api.url}/import`, {
      stream: 'proofs',
      records: [{ id: 't3', line: 'n1', x: [22, 23], depth: [3, 4], sides: ['top', 'north', 'south'], at: 40 }],
    });
    const boundary = await sendJson(`${api.url}/works/NE/boundaries`, {
      span: [22, 24], depth: [0, 2], source: 'excavation', at: 41,
    });
    step('field-facts', { probe: probe.status, boundary: boundary.status });
    const finalNE = await getJson(`${api.url}/works/NE`);
    step('final-NE', {
      decision: finalNE.body.assessment.decision,
      depthLimitNow: finalNE.body.depthLimitNow,
      resolvedEntities: finalNE.body.assessment.resolvedEntities,
      nextOpen: finalNE.body.nextOpen,
      assignable: finalNE.body.assignable,
    });

    // ---- 11. calibration replay: first a new calibration, then an older
    //         lap. The lap must be read under its capture-time basis. ------
    await sendJson(`${api.url}/import`, {
      stream: 'calibrations',
      records: [{ id: 'cal-old', boot: 'a1', frame: 'f0', at: 0, seqFrom: 1 }],
    });
    await sendJson(`${api.url}/import`, {
      stream: 'frames',
      records: [{ id: 'f2', shift: [5, 6] }],
    });
    await sendJson(`${api.url}/import`, {
      stream: 'calibrations',
      records: [{ id: 'cal-new', boot: 'a1', frame: 'f2', at: 50, seqFrom: 7 }],
    });
    // The earlier lap arrives after the recalibration. Its sequence number
    // places it in the old basis, not the new one.
    await sendJson(`${api.url}/import`, {
      stream: 'tracks',
      records: [{ id: 'o-late', unit: 'old', boot: 'a1', seq: 4, x: [11, 14], depth: [2, 4], line: 'L1' }],
    });
    const lateTracks = service.dataset.normalizedTracks().filter(t => t.id === 'o-late');
    const late = await getJson(`${api.url}/works/NE/check?span=22,24&depth=0,2`);
    step('late-lap', {
      x: lateTracks[0].x, frame: lateTracks[0].frame, basisSource: lateTracks[0].basisSource,
      decision: late.body.decision,
    });

    return {
      api: api.url,
      receipts,
      snapshots: {
        workNE: (await getJson(`${api.url}/works/NE`)).body,
        workA: (await getJson(`${api.url}/works/A`)).body,
        handover: (await getJson(`${api.url}/handovers/${hand.body.id}`)).body,
        permit: (await getJson(`${api.url}/permits/${permit.body.id}`)).body,
      },
    };
  } finally {
    for (const fn of cleanup.reverse()) {
      try { await fn(); } catch { /* already gone */ }
    }
  }
}

// CLI:
//   node tools/joint-run.mjs inputs.json          -> full joint run, prints snapshots
//   node tools/joint-run.mjs inputs.json --serve  -> keep the project API up
if (import.meta.url === `file://${process.argv[1]}`) {
  const dataPath = process.argv[2];
  const mode = process.argv[3];
  if (!dataPath) throw new Error('需要资料路径');
  if (mode === '--serve') {
    const port = Number(process.argv[4] ?? 0);
    const raw = JSON.parse(await readFile(dataPath, 'utf8'));
    const service = serviceFromData(raw);
    const api = await startApi(service, { port });
    console.log(JSON.stringify({ port: api.port, url: api.url }));
    for (const work of service.works.values()) {
      console.log(JSON.stringify({ work: work.id, status: work.status, limit: service.workView(work.id).depthLimitNow }));
    }
  } else {
    const result = await jointRun({ dataPath, log: line => console.log(JSON.stringify(line)) });
    console.log(JSON.stringify({ completed: true, api: result.api, snapshotKeys: Object.keys(result.snapshots) }));
    process.exitCode = 0;
  }
}
