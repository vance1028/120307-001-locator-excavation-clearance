// Reading the field corpus.
//
// Two facts dominate this module:
//   1. Every record is a *possible* range, so uncertainty survives normalization.
//   2. A device is not a coordinate system. `boot`/`frame` describe the local
//      basis at capture time; a later recalibration must never retroactively
//      re-interpret an earlier track, and a late-arriving earlier track must
//      not inherit the newest basis.

import {
  InputError, add, interval, intersects, number,
} from './intervals.mjs';
import { SIDES, MODES } from './constants.mjs';

export const STREAMS = [
  'tracks', 'frames', 'proofs', 'works', 'permits', 'active',
  'calibrations', 'boundaries', 'returns', 'applications', 'lineFacts',
];

const UNIT_KINDS = new Map([
  ['old', 'old'], ['legacy', 'old'], ['walk', 'old'], ['步测', 'old'],
  ['new', 'new'], ['gnss', 'new'], ['rtk', 'new'], ['姿态', 'new'],
]);

function text(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new InputError(`${name}必须是非空字符串`, 400, { value });
  return value.trim();
}

function optionalText(value, name) {
  if (value === undefined || value === null) return null;
  return text(value, name);
}

function integer(value, name) {
  if (!Number.isSafeInteger(value)) throw new InputError(`${name}必须是整数`, 400, { value });
  return value;
}

export function normalizeSide(value, name = 'side') {
  if (value === undefined || value === null) return null;
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : null;
  const mapped = raw && (SIDES[raw] ?? SIDES[value]);
  if (!mapped) throw new InputError(`${name}不是可识别边界`, 400, { value });
  return mapped;
}

export function normalizeMode(value, fallback = 'excavate') {
  if (value === undefined || value === null) return fallback;
  const raw = String(value).trim().toLowerCase();
  const mapped = raw === '人工' ? 'hand' : raw === '机械' ? 'excavate' : raw;
  if (!MODES.has(mapped)) throw new InputError('作业方式不可识别', 400, { value });
  return mapped;
}

export function frameShift(frame, name = '坐标帧') {
  if (Array.isArray(frame) && frame.length === 2) return interval(frame, name);
  if (frame && typeof frame === 'object' && !Array.isArray(frame)) {
    if (frame.shift !== undefined) return interval(frame.shift, name);
    if (frame.local !== undefined && frame.global !== undefined) {
      // A calibration may name a local anchor and its unified position.
      return interval([
        frame.global[0] - frame.local[1],
        frame.global[1] - frame.local[0],
      ], name);
    }
    throw new InputError(`${name}缺少 shift`, 400, { frame });
  }
  throw new InputError(`${name}必须提供平移区间`, 400, { frame });
}

export class Dataset {
  constructor(raw, options = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InputError('资料必须是对象');
    this.streams = new Map();
    this.ids = new Map();
    this.clock = -Infinity;
    for (const name of STREAMS) {
      const records = raw[name];
      if (records === undefined) { this.streams.set(name, []); continue; }
      if (!Array.isArray(records)) throw new InputError(`${name}必须是数组`);
      this.streams.set(name, []);
      this.ids.set(name, new Set());
      for (const record of records) this.append(name, record, { fromInput: true });
      this.ids.set(name, new Set(this.get(name).map(r => r.id)));
    }
    for (const [name, records] of Object.entries(raw)) {
      if (STREAMS.includes(name)) continue;
      // Unknown top-level arrays are kept for forwarding/documentation but
      // never silently treated as evidence.
      if (Array.isArray(records)) this.streams.set(name, records);
    }
    if (Number.isFinite(options.now)) this.clock = options.now;
    if (!Number.isFinite(this.clock)) this.clock = 0;
    this.settings = { ...(options.settings ?? {}) };
  }

  get(name) {
    return this.streams.get(name) ?? [];
  }

  append(name, record, { fromInput = false } = {}) {
    if (!STREAMS.includes(name)) throw new InputError('未知来件流', 404, { stream: name });
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new InputError('来件必须是对象');
    // Field observation streams (active, boundaries, returns) may arrive
    // without an id. Seed data is allowed to omit one; every API submission
    // must carry it so a retry is distinguishable from a second fact.
    let id;
    if (record.id === undefined && fromInput) {
      id = `${name}#${this.get(name).length}`;
      const existing = this.ids.get(name);
      if (existing?.has(id)) throw new InputError('来件 id 重复', 409, { stream: name, id });
    } else {
      id = text(record.id, '来件 id');
    }
    const set = this.ids.get(name);
    if (!set) {
      this.ids.set(name, new Set());
      if (!this.streams.has(name)) this.streams.set(name, []);
    }
    if (this.ids.get(name).has(id)) throw new InputError('来件 id 重复', 409, { stream: name, id });
    this.ids.get(name).add(id);
    const copy = structuredClone(record);
    if (copy.at !== undefined) {
      number(copy.at, 'at');
      this.clock = Math.max(this.clock, copy.at);
    }
    if (copy.kind === 'calibrate' || name === 'calibrations') {
      this.assertCalibration(copy);
    }
    this.streams.get(name).push(copy);
    return copy;
  }

  assertCalibration(record) {
    text(record.boot, '标定 boot');
    if (record.frame !== undefined) text(record.frame, '标定 frame');
    if (record.shift !== undefined) interval(record.shift, '标定 shift');
    if (record.local !== undefined || record.global !== undefined) {
      if (!Array.isArray(record.local) || !Array.isArray(record.global)) {
        throw new InputError('标定 local/global 必须是区间');
      }
      frameShift({ local: record.local, global: record.global }, '标定');
    }
  }

  advance(at) {
    const value = number(at, 'at');
    if (value < this.clock) throw new InputError('时钟不能回退', 409, { now: this.clock, at: value });
    this.clock = value;
    return value;
  }

  // ---- coordinate bases -------------------------------------------------
  frames() {
    const map = new Map();
    for (const frame of this.get('frames')) {
      map.set(text(frame.id, '坐标帧 id'), { ...frame, shift: frameShift(frame) });
    }
    return map;
  }

  calibrations() {
    const byBoot = new Map();
    for (const record of this.get('calibrations')) {
      const boot = text(record.boot, '标定 boot');
      const shift = record.frame !== undefined
        ? frameShift(this.frames().get(record.frame) ?? {}, '标定坐标帧')
        : frameShift(record, '标定');
      const entry = {
        id: record.id,
        boot,
        at: record.at === undefined ? -Infinity : number(record.at, '标定 at'),
        shift,
        frame: record.frame ?? null,
        seqFrom: record.seqFrom ?? null,
        generation: record.generation ?? null,
      };
      if (!byBoot.has(boot)) byBoot.set(boot, []);
      byBoot.get(boot).push(entry);
    }
    for (const entries of byBoot.values()) entries.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    return byBoot;
  }

  // Resolve the coordinate frame a track was captured in. Explicitness wins:
  // record.frame is the capture-time basis. A track without a frame is bound
  // to the calibration active at its capture time, not at arrival time.
  trackBasis(track, { ordinal = null } = {}) {
    const frames = this.frames();
    const boot = track.boot === undefined ? null : text(track.boot, '设备 boot');
    const unit = UNIT_KINDS.get(String(track.unit ?? '').toLowerCase());
    if (!unit) throw new InputError('设备类别不可识别（应为 old/步测 或 new/坐标）', 400, { unit: track.unit });
    if (track.frame !== undefined) {
      const frameId = text(track.frame, '坐标帧');
      if (frameId === 'global' || frameId === 'unified') {
        return { unit, boot, frame: frameId, shift: [0, 0], source: 'record' };
      }
      const frame = frames.get(frameId);
      if (!frame) throw new InputError('引用了不存在的坐标帧', 422, { frame: frameId });
      return { unit, boot, frame: frameId, shift: frame.shift, source: 'record' };
    }
    if (track.calibration !== undefined) {
      const calibration = this.get('calibrations').find(c => c.id === track.calibration);
      if (!calibration) throw new InputError('引用了不存在的标定', 422, { calibration: track.calibration });
      return { unit, boot, frame: calibration.frame ?? null, shift: this.calibrationShift(calibration), source: 'calibration' };
    }
    if (track.generation !== undefined) {
      const entries = this.calibrations().get(boot) ?? [];
      const entry = entries.find(c => c.generation === track.generation);
      if (!entry) throw new InputError('标定代次不存在', 422, { boot, generation: track.generation });
      return { unit, boot, frame: entry.frame, shift: entry.shift, source: 'generation' };
    }
    const entries = this.calibrations().get(boot) ?? [];
    if (entries.length) {
      const at = track.at === undefined ? undefined : number(track.at, '采集 at');
      if (typeof at === 'number') {
        const chosen = entries.filter(c => c.at <= at).at(-1);
        if (!chosen) throw new InputError('采集时刻早于设备首次标定，无法解释本地基准', 422, { track: track.id, at });
        return { unit, boot, frame: chosen.frame, shift: chosen.shift, source: 'calibration' };
      }
      if (track.seq !== undefined) {
        // Recalibration splits the boot's sequence numbers (seqFrom marks the
        // first sequence measured under the new basis). A late-delivered
        // earlier lap keeps its old sequence number, so it must be read
        // against the basis that was in force at capture, not arrival.
        const seq = integer(track.seq, 'seq');
        const chosen = entries
          .filter(c => c.seqFrom === null || (Number.isSafeInteger(c.seqFrom) && c.seqFrom <= seq))
          .at(-1);
        if (!chosen) throw new InputError('采集序号早于首次标定，无法解释本地基准', 422, { track: track.id, seq });
        return { unit, boot, frame: chosen.frame, shift: chosen.shift, source: 'calibration' };
      }
      if (entries.length > 1) {
        // Arrival order is not capture order. Without any capture-time marker
        // the basis is unknowable; refuse rather than silently pick the newest.
        throw new InputError('轨迹缺少采集时刻或序号，无法判定标定基准', 422, { track: track.id, boot });
      }
      return { unit, boot, frame: entries[0].frame, shift: entries[0].shift, source: 'calibration' };
    }
    if (unit === 'new') return { unit, boot, frame: 'global', shift: [0, 0], source: 'assumed-global' };
    throw new InputError('旧设备轨迹缺少坐标帧，无法解释本地里程', 422, { track: track.id });
  }

  calibrationShift(record) {
    if (record.frame !== undefined) {
      const frame = this.frames().get(record.frame);
      if (!frame) throw new InputError('标定引用了不存在的坐标帧', 422, { frame: record.frame });
      return frame.shift;
    }
    if (record.shift !== undefined) return interval(record.shift, '标定 shift');
    return frameShift({ local: record.local, global: record.global }, '标定');
  }

  // ---- normalized evidence ---------------------------------------------
  normalizedTracks() {
    return this.get('tracks').map(track => {
      const id = text(track.id, '轨迹 id');
      const rawX = interval(track.x, '轨迹里程');
      const basis = this.trackBasis(track);
      const x = add(rawX, basis.shift);
      const depth = interval(track.depth, '轨迹深度');
      const extra = track.error && typeof track.error === 'object' ? track.error : {};
      const xError = extra.x === undefined ? 0 : number(extra.x, '坐标误差');
      const depthError = extra.depth === undefined ? 0 : number(extra.depth, '深度误差');
      const widenedX = [x[0] - xError, x[1] + xError];
      const widenedDepth = [depth[0] - depthError, depth[1] + depthError];
      return {
        stream: 'tracks',
        id,
        unit: basis.unit,
        boot: basis.boot,
        frame: basis.frame,
        localX: rawX,
        shift: basis.shift,
        x: widenedX,
        depth: widenedDepth,
        xError,
        depthError,
        basisSource: basis.source,
        // New instruments also report posture. It is preserved as captured
        // metadata; the depth range already carries the corrected value, so
        // this module never re-applies a tilt guess of its own.
        attitude: track.attitude ?? track.pose ?? null,
        seq: track.seq === undefined ? null : integer(track.seq, '轨迹 seq'),
        at: track.at === undefined ? null : number(track.at, '轨迹 at'),
        line: track.line ?? null,
        entity: track.line
          ? { id: track.line, source: 'archive-declared', resolved: false }
          : { id: null, source: 'unattributed', resolved: false },
      };
    });
  }

  normalizedProofs() {
    return this.get('proofs').map(proof => {
      const id = text(proof.id, '探坑 id');
      let x = interval(proof.x, '探坑 x');
      if (proof.frame !== undefined) {
        const frameId = text(proof.frame, '探坑坐标帧');
        if (frameId !== 'global' && frameId !== 'unified') {
          const frame = this.frames().get(frameId);
          if (!frame) throw new InputError('探坑引用了不存在的坐标帧', 422, { frame: frameId });
          x = add(x, frame.shift);
        }
      }
      const depth = interval(proof.depth, '探坑深度');
      const extra = proof.error && typeof proof.error === 'object' ? proof.error : {};
      const xError = extra.x === undefined ? 0 : number(extra.x, '探坑坐标误差');
      const depthError = extra.depth === undefined ? 0 : number(extra.depth, '探坑深度误差');
      const widenedX = [x[0] - xError, x[1] + xError];
      const widenedDepth = [depth[0] - depthError, depth[1] + depthError];
      const sides = [];
      const raw = proof.sides ?? proof.side;
      if (Array.isArray(raw)) {
        for (const side of raw) {
          const normalized = normalizeSide(side);
          if (normalized) sides.push(normalized);
        }
      } else {
        const normalized = normalizeSide(raw);
        if (normalized) sides.push(normalized);
      }
      const normalizedSides = [...new Set(sides)];
      const complete = normalizedSides.includes('full') ||
        (normalizedSides.includes('top') && (
          normalizedSides.includes('both') ||
          (normalizedSides.includes('north') && normalizedSides.includes('south')) ||
          (normalizedSides.includes('east') && normalizedSides.includes('west'))));
      const missing = [];
      if (!normalizedSides.includes('top') && !normalizedSides.includes('full')) missing.push('top');
      if (!normalizedSides.includes('both') && !normalizedSides.includes('full')) {
        if (!(normalizedSides.includes('north') && normalizedSides.includes('south')) &&
            !(normalizedSides.includes('east') && normalizedSides.includes('west'))) {
          missing.push('opposite-sides');
        }
      }
      return {
        stream: 'proofs',
        id,
        x: widenedX,
        depth: widenedDepth,
        measured: { x, depth },
        error: { x: xError, depth: depthError },
        sides: normalizedSides,
        completeness: complete ? 'full' : 'partial',
        missing,
        // A partial probe can pin a local surface, never the whole adjacent
        // line: one side plus a top is an L-shaped claim, not a footprint.
        locatesLine: complete,
        line: proof.line ?? proof.lineId ?? proof.entityId ?? null,
        entity: { id: null, source: 'probe', resolved: false },
        at: proof.at === undefined ? null : number(proof.at, '探坑 at'),
        note: proof.note ?? null,
      };
    });
  }

  normalizedWorks() {
    const all = this.get('works');
    const parents = new Map();
    for (const work of all) {
      // A follow-up work may name its parent when the plant is physically
      // continuous. The parent keeps its own span; the child is a distinct
      // order so a hand-over on one is never rewritten by the other.
      if (!work.parent) continue;
      if (!parents.has(work.parent)) parents.set(work.parent, []);
      parents.get(work.parent).push(work.id);
    }
    return all.map(work => ({
      stream: 'works',
      id: text(work.id, '工单 id'),
      span: interval(work.span, '工单里程'),
      parent: work.parent ?? null,
      children: work.parent ? [] : (parents.get(work.id) ?? []),
      depth: interval(work.depth, '工单深度'),
      mode: normalizeMode(work.mode),
      source: work.source ?? 'design',
      at: work.at === undefined ? null : number(work.at, '工单 at'),
      status: work.status ?? null,
      handSpan: work.handSpan === undefined ? null : interval(work.handSpan, '手作里程'),
    }));
  }

  normalizedLineFacts() {
    // Archive line facts: the surveyor's register, not a fresh observation.
    // `span` is the x extent; `depth` the possible body. `lane` groups lines
    // that the records themselves cannot distinguish in one corridor.
    return this.get('lineFacts').map(line => {
      const id = text(line.id ?? line.line, '档案线 id');
      const span = interval(line.span ?? line.x, '档案线里程');
      const depth = line.depth === undefined ? [0, Infinity] : interval(line.depth, '档案线深度');
      return {
        stream: 'lineFacts',
        id,
        span,
        depth,
        lane: line.lane ?? null,
        kind: line.kind ?? null,
        source: 'archive',
        at: line.at === undefined ? null : number(line.at, '档案线 at'),
      };
    });
  }

  normalizedPermits() {
    return this.get('permits').map(permit => {
      const kind = text(permit.kind, '凭据类别');
      if (!['offline', 'restrict', 'returned', 'grant', 'stop', 'resume', 'handoff'].includes(kind)) {
        throw new InputError('凭据类别不可识别', 400, { kind });
      }
      const out = {
        stream: 'permits',
        id: text(permit.id, '凭据 id'),
        kind,
        work: optionalText(permit.work, '凭据工单'),
        for: optionalText(permit.for, '原凭据'),
        span: permit.span === undefined ? null : interval(permit.span, '凭据里程'),
        depth: permit.depth === undefined ? null : interval(permit.depth, '凭据深度'),
        until: permit.until === undefined ? null : number(permit.until, '凭据 until'),
        at: permit.at === undefined ? null : number(permit.at, '凭据 at'),
        site: optionalText(permit.site, '凭据现场'),
        mode: permit.mode === undefined ? null : normalizeMode(permit.mode),
        reason: permit.reason ?? null,
      };
      return out;
    });
  }

  normalizedActive() {
    return this.get('active').map(event => {
      const kind = text(event.kind, '现场事件类别');
      if (!['held', 'start', 'asked', 'stop', 'resume', 'returned'].includes(kind)) {
        throw new InputError('现场事件类别不可识别', 400, { kind });
      }
      return {
        id: event.id ?? null,
        kind,
        work: optionalText(event.work, '现场事件工单'),
        permit: optionalText(event.permit, '现场事件凭据'),
        site: optionalText(event.site, '现场事件班组'),
        span: event.span === undefined ? null : interval(event.span, '现场事件里程'),
        depth: event.depth === undefined ? null : interval(event.depth, '现场事件深度'),
        at: event.at === undefined ? null : number(event.at, '现场事件 at'),
      };
    });
  }

  normalizedReturns() {
    return this.get('returns').map(record => ({
      stream: 'returns',
      id: text(record.id, '交回 id'),
      permit: text(record.permit ?? record.for, '交回凭据'),
      site: optionalText(record.site, '交回班组'),
      at: record.at === undefined ? null : number(record.at, '交回 at'),
      condition: record.condition ?? null,
    }));
  }

  normalizedBoundaries() {
    return this.get('boundaries').map(record => ({
      stream: 'boundaries',
      id: text(record.id, '开挖边界 id'),
      work: text(record.work, '开挖边界工单'),
      span: interval(record.span, '开挖边界里程'),
      depth: interval(record.depth, '开挖边界深度'),
      at: record.at === undefined ? null : number(record.at, '开挖边界 at'),
      source: optionalText(record.source, '开挖边界来源') ?? 'field',
    }));
  }

  normalizedRestrictions() {
    const out = [];
    for (const permit of this.normalizedPermits()) {
      if (permit.kind !== 'restrict' || !permit.span) continue;
      out.push({
        id: permit.id,
        span: permit.span,
        depth: permit.depth,
        at: permit.at,
        reason: permit.reason,
      });
    }
    return out;
  }
}
