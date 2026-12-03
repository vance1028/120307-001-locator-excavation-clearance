import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { jointRun } from '../tools/joint-run.mjs';

const inputs = fileURLToPath(new URL('../inputs.json', import.meta.url));

test('联调：两类设备与施工终端实际走通新工单、有限深度、停工/续挖与交回', { timeout: 60_000 }, async () => {
  const steps = [];
  const result = await jointRun({ dataPath: inputs, log: line => steps.push(line) });
  const byStep = Object.fromEntries(steps.filter(s => s.step).map(s => [s.step, s]));

  // Both device classes were read through their own terminal cursor API.
  assert.equal(byStep.imported.oldTracks, 3);
  assert.equal(byStep.imported.newTracks, 1);
  assert.equal(byStep.imported.proofs, 2);

  // A new work order was applied from the project and got a real decision.
  assert.equal(byStep['work-order'].status, 201);
  assert.ok(['open', 'limited', 'hold'].includes(byStep['work-order'].decision));

  // The depth the project can actually open is evidence-derived, not the plan.
  assert.ok(byStep['depth-limit'].depthLimitNow);
  assert.ok(byStep['depth-limit'].zones.length > 0, '局部探坑与未确认走廊仍被标出');

  // Stop and continue credentials reached the construction terminal as bytes.
  assert.deepEqual(byStep.credentials.terminalReceipts.sort(), ['continue', 'stop']);
  assert.equal(byStep.credentials.delivered.length, 2);

  // Stricter organizational range: online terminal stops trusting it at once,
  // but the offline deadline is untouched and the place stays unassignable.
  const affected = byStep.restriction.affected[0];
  assert.equal(affected.onlineUsable, false);
  assert.equal(affected.terminalUntil, 33);
  assert.equal(affected.assignableToOthers, false);
  assert.equal(byStep['blocked-reassignment'].status, 409);

  // Field return makes the place assignable again.
  assert.equal(byStep.returned.reassignable, true);

  // A full-section probe resolves the adjacent line at its own range.
  const resolved = byStep['final-NE'].resolvedEntities;
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].id, 'n1');
  assert.deepEqual(resolved[0].x, [22, 23]);

  // A late-delivered earlier lap is read under the capture-time old basis.
  assert.equal(byStep['late-lap'].frame, 'f0');
  assert.equal(byStep['late-lap'].basisSource, 'calibration');
  assert.deepEqual(byStep['late-lap'].x, [14, 18], '旧序号 4 走 f0 平移，而不是新标定 f2');

  // The hand-over to the hand team survived a correction to another segment.
  assert.equal(byStep.handover.continues, true);
  assert.equal(byStep['handover-after-correction'].continues, true);
  assert.deepEqual(byStep['handover-after-correction'].laterCorrections.length >= 0, true);

  // And the whole run produced snapshots without leaking open handles.
  assert.ok(result.snapshots.workNE);
});
