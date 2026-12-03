import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { Dataset } from '../src/ingest.mjs';
import { assess, corridorEvidence } from '../src/assessment.mjs';
import { ClearanceService } from '../src/workflow.mjs';
import { serviceFromData, startApi } from '../src/api.mjs';

const filename = fileURLToPath(new URL('../inputs.json', import.meta.url));
const raw = JSON.parse(await readFile(filename, 'utf8'));
const freshData = () => JSON.parse(JSON.stringify(raw));
const fresh = () => new Dataset(freshData());

function approve(service, work = { id: 'X', span: [16, 24], depth: [0, 4], mode: 'excavate' }) {
  return service.createWork(work);
}

test('设备本地里程按坐标帧换算，旧仪与坐标仪都能归一', () => {
  const ds = fresh();
  const tracks = ds.normalizedTracks();
  const o1 = tracks.find(t => t.id === 'o1');
  const n1 = tracks.find(t => t.id === 'n1');
  assert.deepEqual(o1.x, [13, 23]);
  assert.equal(o1.frame, 'f0');
  assert.deepEqual(n1.x, [16, 23]);
  assert.equal(n1.frame, 'global');
  // o1's local 10..19 shifts by frame f0's [3,4], n1 is already unified.
  assert.deepEqual(o1.depth, [2, 4]);
});

test('标定后补上一班轨迹，按采集时序号所对应的旧基准解释', () => {
  const ds = fresh();
  ds.append('calibrations', { id: 'c-old', boot: 'a1', frame: 'f0', at: 0, seqFrom: 1 });
  ds.append('calibrations', { id: 'c-new', boot: 'a1', frame: 'f2', at: 50, seqFrom: 7 });
  ds.append('frames', { id: 'f2', shift: [5, 6] });
  // Lap measured before the recalibration arrives afterwards.
  ds.append('tracks', { id: 'old-lap', unit: 'old', boot: 'a1', seq: 3, x: [10, 13], depth: [2, 3] });
  ds.append('tracks', { id: 'new-lap', unit: 'old', boot: 'a1', seq: 8, x: [10, 13], depth: [2, 3] });
  const laps = ds.normalizedTracks().filter(t => ['old-lap', 'new-lap'].includes(t.id));
  const oldLap = laps.find(t => t.id === 'old-lap');
  const newLap = laps.find(t => t.id === 'new-lap');
  assert.deepEqual(oldLap.x, [13, 17], '旧序号仍按 f0 解释，不跟新标定走');
  assert.deepEqual(newLap.x, [15, 19], '新序号按 f2 解释');
  assert.equal(oldLap.frame, 'f0');
  assert.equal(newLap.frame, 'f2');
});

test('标定后无采集时刻、无序号的多条轨迹拒绝猜测基准', () => {
  const ds = fresh();
  ds.append('calibrations', { id: 'c-old', boot: 'a1', frame: 'f0', at: 0, seqFrom: 1 });
  ds.append('calibrations', { id: 'c-new', boot: 'a1', frame: 'f0', at: 50, seqFrom: 7 });
  ds.append('tracks', { id: 'ambiguous', unit: 'old', boot: 'a1', x: [1, 2], depth: [1, 2] });
  assert.throws(() => ds.normalizedTracks(), /无法判定标定基准/);
  // The same record becomes interpretable once a sequence number is present.
  const ds2 = fresh();
  ds2.append('calibrations', { id: 'c-old', boot: 'a1', frame: 'f0', at: 0, seqFrom: 1 });
  ds2.append('calibrations', { id: 'c-new', boot: 'a1', frame: 'f0', at: 50, seqFrom: 7 });
  ds2.append('tracks', { id: 'with-seq', unit: 'old', boot: 'a1', seq: 7, x: [1, 2], depth: [1, 2] });
  // Sequence 7 selects the second calibration and its f0 frame shift [3,4].
  assert.deepEqual(ds2.normalizedTracks().find(t => t.id === 'with-seq').x, [4, 6]);
});

test('最近档案线不被当作实体，共享走廊被标为冲突', () => {
  const ds = fresh();
  ds.append('lineFacts', { id: 'L-nearest', span: [17, 18], depth: [2, 3] });
  ds.append('lineFacts', { id: 'L-other', span: [18, 20], depth: [2, 4] });
  const corridor = corridorEvidence(ds, [16, 24]);
  const resolved = corridor.hazards.filter(h => h.evidenceKind === 'complete-probe');
  assert.equal(resolved.length, 0, '没有全断面探坑时不能宣布实体');
  assert.ok(corridor.conflicts.some(c => c.kind === 'shared-archive-corridor'));
  const nearest = corridor.nearest([17, 18]);
  assert.equal(nearest.ambiguous, true, '重叠走廊中的最近线必须标记为歧义');
});

test('只证明管顶与一侧的探坑不能用于宣布整条相邻线', () => {
  const ds = fresh();
  const proof = ds.normalizedProofs().find(p => p.id === 't1');
  assert.equal(proof.completeness, 'partial');
  assert.equal(proof.locatesLine, false);
  assert.ok(proof.missing.includes('opposite-sides'));
  const assessment = assess(ds, { span: [16, 19], depth: [0, 4] });
  assert.equal(assessment.resolvedEntities.length, 0);
  assert.ok(assessment.partialProofs.some(p => p.id === 't1'));
  assert.ok(assessment.notes.some(n => n.kind === 'partial-proof'));
  // It still constrains the exact depth it proved.
  const zone = assessment.zones.find(z => z.entity === 'partial:t1');
  assert.ok(zone, '局部探坑仍是局部障碍');
  assert.deepEqual(zone.depth, [3, 3]);
});

test('全断面探坑才可定位实体，并只按其自身范围作障碍', () => {
  const ds = fresh();
  ds.append('proofs', {
    id: 'full', line: 'L1', x: [18, 19], depth: [2, 3], sides: ['top', 'north', 'south'],
  });
  const assessment = assess(ds, { span: [17, 20], depth: [0, 4] });
  const resolved = assessment.resolvedEntities;
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].id, 'L1');
  const hazard = assessment.hazards.find(h => h.evidenceKind === 'complete-probe' && h.id === 'L1');
  assert.deepEqual(hazard.x, [18, 19], '不能把单点探坑扩成整条轨迹');
});

test('坐标与深度误差分开影响浅层和深层计划', () => {
  // Empty corpus: isolate the one uncertain report.
  const ds = new Dataset({});
  // A fresh area with one uncertain report at 17..18, depth 2 ± 1.
  ds.append('tracks', { id: 'err', unit: 'new', frame: 'global', x: [17, 18], depth: [2, 2], error: { x: 1, depth: 1 } });
  const shallow = assess(ds, { span: [18, 20], depth: [0, 0.5] });
  const deep = assess(ds, { span: [18, 20], depth: [0, 3] });
  // Positional error widens the pipe to 16..19, so it overlaps 18..20; the
  // depth error pulls the shallowest possible crown down to 1.
  assert.equal(shallow.requestedFits, true, '0.5 米计划未达 1 米可能管顶');
  assert.equal(deep.requestedFits, false, '3 米计划碰到可能管顶 1 米');
  assert.equal(deep.pieces.find(p => p.span[0] === 18).maxDepth, 1);
  assert.equal(deep.limitedDepth.depth[1], 1);

  // Without depth error, the same x uncertainty leaves the crown at 2.
  const ds2 = new Dataset({});
  ds2.append('tracks', { id: 'err-x', unit: 'new', frame: 'global', x: [17, 18], depth: [2, 2], error: { x: 1 } });
  const noDepth = assess(ds2, { span: [18, 20], depth: [0, 1.5] });
  assert.equal(noDepth.requestedFits, true, '仅坐标误差时管顶仍在 2 米，1.5 米安全');
});

test('无法确认的区域只限制真正相交的空间，而不是整段停工', () => {
  const ds = fresh();
  // A narrow uncertain report inside a wide span, crown at 2m.
  ds.append('tracks', { id: 'narrow', unit: 'new', frame: 'global', x: [18, 19], depth: [2, 2], error: { x: 0.5 } });
  const assessment = assess(ds, { span: [16, 24], depth: [0, 1] });
  assert.equal(assessment.decision, 'open', '1 米深的计划未触及 2 米管顶');
  // Only the uncertain stretch itself is shut; daredevil depth elsewhere is
  // still shape-checked, so inspect the *zone*, not the whole span.
  const deep = assess(ds, { span: [16, 24], depth: [0, 5], restrictions: [{ id: 'none' }] });
  const ownZone = deep.zones.find(z => z.entity === 'track:narrow');
  assert.deepEqual(ownZone.span, [17.5, 19.5], '只封真正会相交的一段');
  assert.deepEqual(ownZone.depth, [2, 2]);
  // In a clean stretch with no other evidence, everything outside the zone
  // remains open at the same depth.
  const clean = new Dataset({});
  clean.append('tracks', { id: 'narrow', unit: 'new', frame: 'global', x: [18, 19], depth: [2, 2], error: { x: 0.5 } });
  const cleanDeep = assess(clean, { span: [16, 24], depth: [0, 5] });
  assert.deepEqual(cleanDeep.restrictedSpans, [[17.5, 19.5]]);
  assert.deepEqual(cleanDeep.nextOpen.map(p => p.span), [[16, 17.5], [19.5, 24]], '其它工区仍能开');
});

test('工单记录施工状态而不透明控制机械：接口只有放行/停工/续挖', async () => {
  const service = serviceFromData(freshData());
  assert.equal(typeof service.requestPermit, 'function');
  assert.equal(typeof service.issueCommand, 'function');
  const api = await startApi(service);
  try {
    const response = await fetch(api.url + '/machines');
    assert.equal(response.status, 404, '没有机械控制端点');
    await response.arrayBuffer();
    const works = await fetch(api.url + '/works');
    assert.equal(works.status, 200);
    await works.arrayBuffer();
  } finally {
    await new Promise(resolve => api.server.close(resolve));
  }
});

test('新工单申请、导入证据、开放有限深度、发停工/续挖凭据', async () => {
  const service = serviceFromData(freshData());
  assert.equal(service.now(), 21);
  const work = service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  assert.equal(work.status, 'applied');
  // The full planned volume straddles an unverified corridor with no safe
  // depth in part of it, so the order starts held; a narrower permit later
  // opens at the limited depth.
  assert.equal(service.workView('NEW').assessment.decision, 'hold');

  // Importing a new complete probe changes the limit without touching a
  // previously issued permit's frozen basis.
  const permit = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 3], site: 'night', offline: true, acceptLimited: true,
  });
  assert.equal(permit.maxDepth, 2);
  assert.equal(permit.strict, true, '管顶 2 米，必须浅于 2 米');
  assert.deepEqual(permit.basis.assessment.limitedDepth.depth, [0, 2]);

  const stop = service.issueCommand({ permit: permit.id, action: 'stop', reason: '复核' });
  assert.equal(stop.action, 'stop');
  const resume = service.issueCommand({ permit: permit.id, action: 'continue', reason: '复核完成' });
  assert.equal(resume.action, 'continue');
  assert.deepEqual(resume.depth, [0, 2]);
});

test('已有离线凭据的现场截止不被后台新限制缩短，但不得转交他人', () => {
  const service = serviceFromData(freshData());
  service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  const permit = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 3], site: 'night', offline: true, acceptLimited: true, until: 40,
  });
  // A stricter organization range arrives while the terminal is offline.
  const restriction = service.restrict({ id: 'r1', span: [21, 22], depth: [0, 1] });
  const affected = restriction.affected[0];
  assert.equal(affected.onlineUsable, false, '在线端立即识别新范围');
  assert.equal(affected.terminalUntil, 40, '原截止不被后台缩短');
  assert.equal(affected.assignableToOthers, false, '原凭据未收回，不能把同一位置交给别人');
  assert.equal(service.permitView(permit.id, { site: 'night' }).reassignable, false);

  // A different team cannot take the spot.
  assert.throws(() => service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 2], site: 'day', offline: true, acceptLimited: true,
  }), /未交回凭据/);

  // Once returned, the spot is assignable again.
  service.returnPermit(permit.id, { site: 'night' });
  assert.equal(service.permitView(permit.id).reassignable, true);
  const second = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 2], site: 'day', offline: true, acceptLimited: true,
  });
  assert.ok(second);
});

test('已交出手作班的一段，另一段的更正不改写原手作范围', () => {
  const service = serviceFromData(freshData());
  const hand = service.handover('A', { span: [11, 14], depth: [0, 1], site: 'hand-team' });
  assert.deepEqual(hand.span, [11, 14]);
  // Correction on C.
  const change = service.applyChange('C', { span: [31, 33], depth: [0, 2], reason: '实测边界', acceptLimited: true });
  assert.equal(change.assessment.decision, 'open');
  const view = service.handoverView(hand.id);
  assert.deepEqual(view.span, [11, 14], '手作范围保持原样');
  assert.equal(view.continues, true, '施工员仍能查到原手作范围可继续');
  assert.ok(view.laterCorrections.some(c => c.work === 'C'));
  // A correction overlapping the hand segment is refused outright.
  assert.throws(() => service.applyChange('A', { span: [11, 16], depth: [0, 1], reason: '扩段' }),
    /已交付手作班/);
});

test('项目申请可改变深度或移动工区，条件不足时被拒并说明', () => {
  const service = serviceFromData(freshData());
  service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  // Below 1.5 m opens; asking to deepen to 4 m needs the limited acceptance.
  const shallow = service.applyChange('NEW', { span: [16, 24], depth: [0, 1.5], reason: '浅层复探' });
  assert.equal(shallow.assessment.decision, 'open');
  // Move away from the hazard to a fresh area, full depth.
  const moved = service.applyChange('NEW', { span: [31, 33], depth: [0, 2], reason: '移到 C 区' });
  assert.equal(moved.assessment.decision, 'open');
  // A deep plan over the evidence is refused without acceptance.
  assert.throws(() => service.applyChange('NEW', { span: [24, 30], depth: [0, 4], reason: '深层' }),
    /条件不足/);
});

test('现场交回凭据、探坑新增发现与实物开挖边界可分别提交', async () => {
  const service = serviceFromData(freshData());
  const api = await startApi(service);
  try {
    const post = async (path, body) => {
      const response = await fetch(api.url + path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    // Seed offline permit p1 is already returned at 21. Return it again: idempotent.
    const ret = await post('/permits/p1/return', { site: 'hand-team' });
    assert.equal(ret.status, 200);
    assert.equal(ret.body.alreadyReturned, true);

    const probe = await post('/import', {
      stream: 'proofs',
      records: [{ id: 'p-new', line: 'n1', x: [18, 19], depth: [2, 3], sides: ['top', 'north', 'south'], at: 22 }],
    });
    assert.equal(probe.status, 201);
    const boundary = await post('/works/C/boundaries', { span: [31, 32], depth: [0, 1] });
    assert.equal(boundary.status, 201);
    assert.deepEqual(boundary.body.boundary.span, [31, 32]);

    // A retried import id is a duplicate, not a second fact.
    const again = await post('/import', { stream: 'proofs', records: [{ id: 'p-new', x: [18, 19], depth: [2, 3], sides: ['top'] }] });
    assert.equal(again.status, 201);
    assert.equal(again.body.imported[0].duplicate, true);
  } finally {
    await new Promise(resolve => api.server.close(resolve));
  }
});

test('实物开挖边界缩小真正受检体积，边界外的障碍转为暂缓', () => {
  const service = serviceFromData(freshData());
  service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  const before = service.assessmentFor('NEW', { span: [16, 24], depth: [0, 4] });
  assert.equal(before.decision, 'hold');
  const boundary = service.submitBoundary({ work: 'NEW', span: [22, 24], depth: [0, 1] });
  const after = service.assessmentFor('NEW', { span: [16, 24], depth: [0, 4] });
  assert.notEqual(after.decision, 'hold');
  assert.deepEqual(before.decision, 'hold');
  assert.ok(boundary);
  // The part inside the real boundary still sees its hazard.
  const inside = after.pieces.filter(p => p.outsideActual !== true);
  assert.ok(inside.every(p => p.span[0] >= 22 && p.span[1] <= 24));
});

test('续挖凭据按已授予深度判断，不按最初计划深度', () => {
  const service = serviceFromData(freshData());
  service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  const permit = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 3], site: 'night', offline: true, acceptLimited: true,
  });
  const resume = service.issueCommand({ permit: permit.id, action: 'continue' });
  assert.deepEqual(resume.depth, [0, 2]);
  // Even though the project's wish was 4 m (and remains unfits), a 2m grant is
  // internally consistent.
  assert.equal(resume.basis.decision, 'limited');
});

test('终止不能续挖已交回或已失效的凭据', () => {
  const service = serviceFromData(freshData());
  service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  const permit = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 3], site: 'night', offline: true, acceptLimited: true,
  });
  service.returnPermit(permit.id);
  assert.throws(() => service.issueCommand({ permit: permit.id, action: 'continue' }), /已交回/);
});

test('时钟只能前进，离线凭据到直至失效', () => {
  const service = serviceFromData(freshData());
  service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  const permit = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 3], site: 'night', offline: true, acceptLimited: true, until: 30,
  });
  service.tick(31);
  assert.equal(service.permitView(permit.id).status, 'expired');
  assert.equal(service.permitView(permit.id).holderUsable, false);
  assert.throws(() => service.tick(20), /时钟不能回退/);
});

test('在线端立即识别更严格范围并收到停工凭据', () => {
  const service = serviceFromData(freshData());
  service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  const sent = [];
  service.dispatch = async (command) => { sent.push(command); return { delivered: true }; };
  const permit = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 3], site: 'day', offline: false, acceptLimited: true,
  });
  assert.equal(permit.kind, 'online');
  const restriction = service.restrict({ id: 'r2', span: [21, 22], depth: [0, 1] });
  assert.equal(service.permitView(permit.id).status, 'invalidated');
  assert.equal(restriction.affected[0].onlineUsable, false);
  // A stop credential is produced automatically, with the reason.
  const command = service.commandsFor('day').find(c => c.action === 'stop' && c.permit === permit.id);
  assert.ok(command, '失效时自动发停工凭据');
  assert.match(command.reason, /r2/);
});

test('下一次还能开的工区按当前证据给出，且不超过管顶', () => {
  const service = serviceFromData(freshData());
  // Seed o2's possible crown is 2 m across 22..31, so a 1 m plan fits there.
  service.createWork({ id: 'NEW', span: [22, 24], depth: [0, 1], mode: 'excavate' });
  const view = service.workView('NEW');
  assert.ok(view.nextOpen.length > 0);
  for (const area of view.nextOpen) {
    assert.ok(area.maxDepth === null || area.maxDepth <= 2);
  }
  assert.ok(view.nextOpen.every(a => a.span[0] >= 22 && a.span[1] <= 24));

  // Narrow the request: the full-depth areas shrink, shallower ones appear.
  const deep = service.assessmentFor('NEW', { span: [16, 24], depth: [0, 4] });
  assert.ok(deep.openOnlyShallower.length > 0, '浅于管顶的次优工区仍被单列');
  assert.ok(deep.openOnlyShallower.every(a => a.maxDepth <= 2));
});

test('一条轨迹覆盖两条档案线时报告共享走廊，而非择近认定', () => {
  const ds = new Dataset({});
  ds.append('lineFacts', { id: 'L1', span: [10, 20], depth: [2, 4] });
  ds.append('lineFacts', { id: 'L2', span: [10, 20], depth: [3, 4] });
  const corridor = corridorEvidence(ds, [10, 20]);
  assert.ok(corridor.conflicts.some(c => c.kind === 'shared-archive-corridor' && c.lines.includes('L1') && c.lines.includes('L2')));
  const nearest = corridor.nearest([15, 16]);
  assert.equal(nearest.ambiguous, true);
});

test('离线凭据到期后，同一位置可转交他人', () => {
  const service = serviceFromData(freshData());
  service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  const permit = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 3], site: 'night', offline: true, acceptLimited: true, until: 30,
  });
  assert.throws(() => service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 2], site: 'day', offline: true, acceptLimited: true,
  }), /未交回凭据/);
  service.tick(31);
  assert.equal(service.permitView(permit.id).status, 'expired');
  assert.equal(service.permitView(permit.id).reassignable, true, '现场截止已过，离线端不再能凭原凭据开工');
  const next = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 2], site: 'day', offline: true, acceptLimited: true,
  });
  assert.ok(next);
});

test('探坑的坐标与深度误差同样加宽', () => {
  const ds = new Dataset({});
  ds.append('proofs', {
    id: 'pe', line: 'L1', x: [18, 19], depth: [2, 3], sides: ['top', 'north', 'south'],
    error: { x: 0.5, depth: 0.5 },
  });
  const proof = ds.normalizedProofs()[0];
  assert.deepEqual(proof.x, [17.5, 19.5]);
  assert.deepEqual(proof.depth, [1.5, 3.5]);
  assert.equal(proof.locatesLine, true);
  const assessment = assess(ds, { span: [18, 19], depth: [0, 2] });
  assert.equal(assessment.requestedFits, false, '深度误差把可能管顶压到 1.5');
  assert.equal(assessment.pieces[0].maxDepth, 1.5);
});

test('后台已限制但原离线凭据未收回时，现场仍持有旧凭据', () => {
  const service = serviceFromData(freshData());
  service.createWork({ id: 'NEW', span: [16, 24], depth: [0, 4], mode: 'excavate' });
  const permit = service.requestPermit('NEW', {
    span: [21, 24], depth: [0, 3], site: 'night', offline: true, acceptLimited: true, until: 40,
  });
  service.restrict({ id: 'r3', span: [21, 22], depth: [0, 1] });
  const view = service.permitView(permit.id, { site: 'night' });
  assert.equal(view.onlineUsable, false, '在线端已不认旧范围');
  assert.equal(view.holderUsable, true, '截止 40 未到，离线副本仍可被现场使用');
  assert.match(view.holderView.reason, /须收回/);
  assert.equal(view.reassignable, false, '正因旧副本仍可用，不能转交');
});
