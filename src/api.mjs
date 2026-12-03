// HTTP surface for the clearance service.
//
// Everything is construction status. There is no machinery control endpoint:
// the output is permits, stop/continue credentials and depth limits for
// people and field terminals.

import { createServer } from 'node:http';
import { ClearanceService } from './workflow.mjs';
import { InputError } from './intervals.mjs';
import { assess, mergeSettings } from './assessment.mjs';
import { Dataset } from './ingest.mjs';

const MAX_BYTES = 1024 * 1024;

function send(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  }).end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new InputError('报文过长', 413);
    chunks.push(chunk);
  }
  if (!bytes) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InputError('报文不是有效 JSON', 400);
  }
}

function route(method, path) {
  const pieces = path.split('/').filter(Boolean);
  return { method, pieces };
}

const FIELD_STREAMS = new Set(['tracks', 'proofs', 'returns', 'boundaries', 'active', 'calibrations', 'frames']);

export function createApi(service, options = {}) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const { method, pieces } = route(request.method, url.pathname);
    try {
      // ---- read-only views ------------------------------------------------
      if (method === 'GET' && pieces[0] === 'health') {
        send(response, 200, { ok: true, clock: service.now(), work: service.works.size });
        return;
      }
      if (method === 'GET' && pieces[0] === 'works' && pieces.length === 1) {
        const site = url.searchParams.get('site');
        send(response, 200, {
          works: [...service.works.values()].map(w => service.workView(w.id, { site })),
        });
        return;
      }
      if (method === 'GET' && pieces[0] === 'works' && pieces.length === 2) {
        send(response, 200, service.workView(pieces[1], { site: url.searchParams.get('site') }));
        return;
      }
      if (method === 'GET' && pieces[0] === 'works' && pieces[1] && pieces[2] === 'check') {
        const span = url.searchParams.get('span');
        const depth = url.searchParams.get('depth');
        if (!span || !depth) throw new InputError('需要 span 与 depth');
        const parsedSpan = span.split(',').map(Number);
        const parsedDepth = depth.split(',').map(Number);
        const w = service.work(pieces[1]);
        const assessment = assess(service.dataset, {
          span: parsedSpan, depth: parsedDepth, mode: w.mode, work: pieces[1],
        }, { settings: service.settings, restrictions: service.dataset.normalizedRestrictions() });
        send(response, 200, {
          decision: assessment.decision,
          requestedFits: assessment.requestedFits,
          limitedDepth: assessment.limitedDepth,
          zones: assessment.zones,
          nextOpen: assessment.nextOpen,
          notes: assessment.notes,
        });
        return;
      }
      if (method === 'GET' && pieces[0] === 'works' && pieces[1] && pieces[2] === 'handovers') {
        send(response, 200, {
          handovers: service.handoversList()
            .filter(h => h.work === pieces[1])
            .map(h => service.handoverView(h.id)),
        });
        return;
      }
      if (method === 'GET' && pieces[0] === 'handovers' && pieces.length === 2) {
        send(response, 200, service.handoverView(pieces[1]));
        return;
      }
      if (method === 'GET' && pieces[0] === 'permits' && pieces.length === 2) {
        send(response, 200, service.permitView(pieces[1], { site: url.searchParams.get('site') }));
        return;
      }
      if (method === 'GET' && pieces[0] === 'commands') {
        send(response, 200, { commands: service.commandsFor(url.searchParams.get('site')) });
        return;
      }
      if (method === 'GET' && pieces[0] === 'credentials' && pieces.length === 2) {
        const command = service.credentials.get(pieces[1]);
        if (!command) throw new InputError('凭据不存在', 404);
        send(response, 200, command);
        return;
      }
      // The online terminal asks what it may do right now for a given place.
      if (method === 'GET' && pieces[0] === 'check') {
        const work = pieces[1];
        const span = url.searchParams.get('span');
        const depth = url.searchParams.get('depth');
        if (!span || !depth) throw new InputError('需要 span 与 depth');
        const parsedSpan = span.split(',').map(Number);
        const parsedDepth = depth.split(',').map(Number);
        const w = service.work(work);
        const assessment = assess(service.dataset, {
          span: parsedSpan, depth: parsedDepth, mode: w.mode, work: work,
        }, { settings: service.settings, restrictions: service.dataset.normalizedRestrictions() });
        send(response, 200, {
          decision: assessment.decision,
          requestedFits: assessment.requestedFits,
          limitedDepth: assessment.limitedDepth,
          zones: assessment.zones,
          nextOpen: assessment.nextOpen,
          notes: assessment.notes,
        });
        return;
      }
      // ---- clock -------------------------------------------------------------
      if (method === 'POST' && pieces[0] === 'clock') {
        const body = await readJson(request);
        send(response, 200, { clock: service.tick(body.at) });
        return;
      }
      // ---- evidence import -------------------------------------------------------------
      if (method === 'POST' && pieces[0] === 'import') {
        const body = await readJson(request);
        const stream = body.stream;
        if (!FIELD_STREAMS.has(stream) && stream !== 'works') {
          throw new InputError('该来件流不可导入', 400, { stream });
        }
        if (!Array.isArray(body.records)) throw new InputError('records 必须是数组');
        const created = service.ingest(stream, body.records);
        send(response, 201, { imported: created, stream });
        return;
      }
      // New work order application.
      if (method === 'POST' && pieces[0] === 'works' && pieces.length === 1) {
        const body = await readJson(request);
        const work = service.createWork(body);
        send(response, 201, service.workView(work.id));
        return;
      }
      if (method === 'POST' && pieces[0] === 'works' && pieces[2] === 'applications') {
        const body = await readJson(request);
        send(response, 200, service.applyChange(pieces[1], body));
        return;
      }
      if (method === 'POST' && pieces[0] === 'works' && pieces[2] === 'permits') {
        const body = await readJson(request);
        const permit = service.requestPermit(pieces[1], body);
        send(response, 201, service.permitView(permit.id));
        return;
      }
      if (method === 'POST' && pieces[0] === 'works' && pieces[2] === 'handover') {
        const body = await readJson(request);
        const handover = service.handover(pieces[1], body);
        send(response, 201, service.handoverView(handover.id));
        return;
      }
      if (method === 'POST' && pieces[0] === 'works' && pieces[2] === 'boundaries') {
        const body = await readJson(request);
        send(response, 201, { boundary: service.submitBoundary({ ...body, work: pieces[1] }) });
        return;
      }
      if (method === 'POST' && pieces[0] === 'works' && pieces[2] === 'commands') {
        const body = await readJson(request);
        const command = service.issueCommand({ ...body, work: pieces[1] });
        send(response, 201, command);
        return;
      }
      if (method === 'POST' && pieces[0] === 'permits' && pieces[2] === 'return') {
        const body = await readJson(request);
        const result = service.returnPermit(pieces[1], body);
        send(response, 200, { ...result, permit: service.permitView(pieces[1]) });
        return;
      }
      if (method === 'POST' && pieces[0] === 'restrictions') {
        const body = await readJson(request);
        send(response, 201, service.restrict(body));
        return;
      }
      // Minimal field-terminal sink: identical semantics to the seed local
      // site. A credential is "delivered" only when this accepts the bytes.
      if (method === 'POST' && pieces[0] === 'receipt') {
        const wire = await readJson(request);
        if (!wire || typeof wire.id !== 'string' || !wire.id || !Object.hasOwn(wire, 'payload')) {
          throw new InputError('缺少 id 或 payload');
        }
        options.onReceipt?.(wire);
        send(response, 202, { id: wire.id, kind: 'received' });
        return;
      }
      throw new InputError('无此地址', 404);
    } catch (error) {
      if (error instanceof InputError) {
        send(response, error.status, { error: error.message, ...(error.details ? { details: error.details } : {}) });
        return;
      }
      send(response, 500, { error: error.message ?? '内部错误' });
    }
  });
  return server;
}

export async function startApi(service, { port = 0, ...options } = {}) {
  const server = createApi(service, options);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` };
}

export function serviceFromData(data, { settings = {} } = {}) {
  const dataset = new Dataset(data, { settings });
  const service = ClearanceService.fromDataset(dataset, { settings: mergeSettings(settings) });
  return service;
}
