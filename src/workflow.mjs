// Work-order and permit workflow.
//
// The service decides *construction status only*: whether a span may be
// excavated, to what depth, and whether a field team still holds usable
// authority. It never commands machinery.
//
// Key lifecycle rules:
//   * A new work order starts as an application (`applied`); nothing is
//     clearable until evidence has been imported.
//   * A permit snapshots its basis at issue time. That snapshot never changes;
//     later evidence creates a *new* assessment and possibly a stop credential.
//   * A permit handed to a field terminal may live offline until `until`.
//     A newer online restriction is recognised immediately online, but it
//     cannot shorten a deadline an unreachable terminal already holds.
//   * Until an offline permit is returned, its span cannot be handed to
//     another team even when the resource is physically idle. Once the
//     deadline has passed, it has expired at the terminal and the span may be
//     reassigned after a fresh assessment.
//   * A hand-over to a hand team freezes that segment's scope. A later
//     correction to a different segment never edits it; the hand segment
//     remains queryable and reports whether it may continue.

import {
  InputError, intersects, interval, overlap, same,
} from './intervals.mjs';
import { assess, mergeSettings } from './assessment.mjs';
import { normalizeMode, Dataset } from './ingest.mjs';

let seq = 0;
const nextId = (prefix) => `${prefix}-${++seq}-${Math.random().toString(36).slice(2, 6)}`;

export class ClearanceService {
  constructor(dataset, options = {}) {
    if (!(dataset instanceof Dataset)) throw new InputError('需要数据集');
    this.dataset = dataset;
    this.settings = mergeSettings(options.settings);
    this.terminals = options.terminals ?? {};
    this.works = new Map();
    this.permits = new Map();
    this.handovers = new Map();
    this.commands = [];
    this.credentials = new Map();
    this.corrections = [];
    this.sequence = 0;
    this.dispatch = options.dispatch ?? defaultDispatch;
    for (const work of dataset.normalizedWorks()) this.addWorkInternal(work);
  }

  // ---- clock ---------------------------------------------------------------
  now() {
    return this.dataset.clock;
  }

  tick(at) {
    const value = this.dataset.advance(at);
    this.expirePermits(value);
    return value;
  }

  expirePermits(at) {
    for (const permit of this.permits.values()) {
      if (permit.status === 'active' && permit.until !== null && at > permit.until) {
        permit.status = 'expired';
        permit.expiredAt = at;
      }
    }
  }

  // ---- work orders ---------------------------------------------------------------
  addWorkInternal(work) {
    const record = {
      id: work.id,
      span: work.span,
      depth: work.depth,
      mode: work.mode,
      status: work.status ?? 'applied',
      source: work.source,
      at: work.at,
      applications: [],
      permits: [],
      handovers: [],
      boundaries: [],
      corrections: [],
    };
    this.works.set(record.id, record);
    return record;
  }

  work(id) {
    const work = this.works.get(id);
    if (!work) throw new InputError('工单不存在', 404, { work: id });
    return work;
  }

  createWork(body) {
    const id = requireText(body.id, '工单 id');
    if (this.works.has(id)) throw new InputError('工单已存在', 409, { work: id });
    const work = {
      id,
      span: interval(body.span, '工单里程'),
      depth: interval(body.depth, '工单深度'),
      mode: normalizeMode(body.mode),
      status: 'applied',
      source: 'project-application',
      at: this.now(),
      applications: [{
        id: nextId('app'),
        kind: 'new-work',
        span: interval(body.span, '工单里程'),
        depth: interval(body.depth, '工单深度'),
        at: this.now(),
        reason: body.reason ?? null,
      }],
      permits: [],
      handovers: [],
      boundaries: [],
      corrections: [],
    };
    this.works.set(id, work);
    return work;
  }

  // A project application is the only way to change depth or move the work
  // area. The change is accepted when the resulting work volume is fully
  // open, or when the project explicitly accepts a limited depth. It is
  // refused when the only result would be a hold, or when the change would
  // rewrite a segment already handed to a hand team.
  applyChange(id, body) {
    const work = this.work(id);
    const requestedSpan = body.span === undefined ? work.span : interval(body.span, '申请里程');
    const requestedDepth = body.depth === undefined ? work.depth : interval(body.depth, '申请深度');
    const reason = requireText(body.reason, '申请理由');

    // Corrections may not silently absorb a handed segment. A change whose
    // span overlaps a hand-over is refused; the caller must open a separate
    // work order for the hand segment.
    const handConflict = this.handoversList().filter(h => h.active && overlap(h.span, requestedSpan));
    if (handConflict.length) {
      throw new InputError('申请范围与已交付手作班的范围重叠，不能改写原手作范围', 409, {
        handovers: handConflict.map(h => ({ id: h.id, span: h.span, site: h.site })),
      });
    }

    const assessment = assess(this.dataset, {
      span: requestedSpan,
      depth: requestedDepth,
      mode: work.mode,
      work: work.id,
    }, { settings: this.settings });

    let accepted = assessment.requestedFits;
    if (!accepted && body.acceptLimited === true && assessment.decision !== 'hold') {
      accepted = true;
    }
    const application = {
      id: nextId('chg'),
      kind: body.kind ?? 'change',
      work: work.id,
      span: requestedSpan,
      depth: requestedDepth,
      at: this.now(),
      reason,
      accepted,
      decision: assessment.decision,
      limitedDepth: assessment.limitedDepth,
      note: body.note ?? null,
    };
    work.applications.push(application);
    if (!accepted) {
      throw new InputError('申请条件不足：当前证据下该深度/工区不能开挖', 422, {
        application: publicApplication(application),
        assessment: publicAssessment(assessment),
      });
    }
    work.span = requestedSpan;
    work.depth = requestedDepth;
    this.corrections.push({
      id: application.id,
      work: work.id,
      span: requestedSpan,
      depth: requestedDepth,
      affects: [work.id],
      at: this.now(),
    });
    return { application: publicApplication(application), assessment: publicAssessment(assessment) };
  }

  // ---- evidence import ---------------------------------------------------------------
  ingest(stream, records) {
    const created = [];
    for (const record of records) {
      if (record && record.id !== undefined && this.dataset.ids.get(stream)?.has(record.id)) {
        // Idempotent replay from a flaky field link is not a second fact.
        created.push({ id: record.id, duplicate: true });
        continue;
      }
      created.push(this.dataset.append(stream, record));
    }
    // Imports can change the safety picture. Online permits get an immediate
    // new assessment; offline permits are a *recall problem*, not a silent
    // validity extension.
    this.reconcile(stream);
    return created;
  }

  reconcile(source) {
    for (const permit of this.permits.values()) {
      if (permit.status !== 'active') continue;
      const assessment = this.assessmentFor(permit.work, {
        span: permit.span,
        depth: permit.depth,
        mode: permit.mode ?? this.work(permit.work).mode,
      }, permit.actual);
      const cap = currentCap(assessment, permit.depth[1]);
      permit.current = {
        decision: assessment.decision,
        requestedFits: assessment.requestedFits,
        limitedDepth: assessment.limitedDepth,
        restrictedSpans: assessment.restrictedSpans,
        cap,
        at: this.now(),
        source,
      };
      // The permit granted a specific cap; it is still valid while the
      // *current* cap remains at least that. A newer, tighter restriction
      // breaks this; unrelated evidence elsewhere does not.
      const stillUsable = permitSafe(permit, cap, this.settings) && !permit.invalidatedAt;
      // A stop credential is issued once per break, not on every re-import:
      // once invalidated, later imports must not spam the terminal.
      const wasInvalidated = permit.invalidatedAt !== undefined && permit.invalidatedAt !== null;
      if (!stillUsable && permit.kind === 'online' && !wasInvalidated) {
        permit.status = 'invalidated';
        permit.invalidatedAt = this.now();
        permit.invalidatedReason = `新证据或限制使原放行依据不再成立（当前可开深度上限 ${cap} 米）`;
        this.issueCommand({
          work: permit.work,
          permit: permit.id,
          action: 'stop',
          reason: permit.invalidatedReason,
        }, { auto: true });
      } else if (!stillUsable && permit.kind === 'offline') {
        // The offline terminal cannot be reached instantly. The permit keeps
        // its original deadline, but the backend records the recall need and
        // refuses reassignment until it is returned or expires.
        permit.recallRequired = true;
        permit.onlineUsable = false;
        permit.recallReason = `后台已有更严格范围（当前可开深度上限 ${cap} 米），原离线凭据须收回`;
      }
    }
  }

  assessmentFor(workId, subject, actual = null) {
    const work = this.work(workId);
    const restrictions = this.dataset.normalizedRestrictions();
    // A field-reported physical boundary is the actual removed volume; it
    // narrows the contact test to where soil is really being taken out.
    const latestBoundary = work.boundaries.length
      ? this.dataset.normalizedBoundaries().find(b => b.id === work.boundaries.at(-1))
      : null;
    const effectiveActual = actual ?? (latestBoundary
      ? { id: latestBoundary.id, span: latestBoundary.span, depth: latestBoundary.depth }
      : null);
    return assess(this.dataset, {
      span: subject.span,
      depth: subject.depth,
      mode: subject.mode ?? work.mode,
      work: work.id,
      base: subject.base ?? 0,
    }, {
      settings: this.settings,
      restrictions,
      actual: effectiveActual,
    });
  }

  // ---- permits ---------------------------------------------------------------
  requestPermit(workId, body = {}) {
    const work = this.work(workId);
    const span = body.span === undefined ? work.span : interval(body.span, '凭据里程');
    if (!same(span, work.span) && !(span[0] >= work.span[0] && span[1] <= work.span[1])) {
      throw new InputError('凭据范围必须落在工单范围内', 422, { span, workSpan: work.span });
    }
    const requestedDepth = body.depth === undefined ? work.depth : interval(body.depth, '凭据深度');
    if (!(requestedDepth[0] >= work.depth[0] && requestedDepth[1] <= work.depth[1])) {
      throw new InputError('凭据深度不得超出工单批准深度', 422, { requestedDepth, workDepth: work.depth });
    }
    const site = body.site ?? 'field';
    const kind = body.offline === false ? 'online' : 'offline';
    const assessment = this.assessmentFor(workId, { span, depth: requestedDepth, mode: work.mode });
    if (assessment.decision === 'hold') {
      throw new InputError('当前放行依据不允许该范围开挖', 422, {
        assessment: publicAssessment(assessment),
      });
    }
    if (!assessment.requestedFits && body.acceptLimited !== true) {
      throw new InputError('只能开放有限深度，需项目明确接受有限放行', 409, {
        assessment: publicAssessment(assessment),
      });
    }

    // Same-location assignment to another team is forbidden while an earlier
    // permit is unreturned and still live at some terminal.
    const blocking = this.reassignmentBlockers(span, site);
    if (blocking.length) {
      throw new InputError('同一位置尚有未交回凭据，不能交给其他班组', 409, {
        blockers: blocking,
        assignableToOthers: false,
      });
    }

    const depthCap = assessment.decision === 'open' && assessment.requestedFits
      ? requestedDepth[1]
      : requireNumber(assessment.depthCap, '放行深度上限');
    if (depthCap <= requestedDepth[0]) {
      throw new InputError('当前范围没有可开放的深度', 422, {
        assessment: publicAssessment(assessment),
      });
    }
    const effectiveDepth = [requestedDepth[0], depthCap];
    const until = kind === 'offline'
      ? (body.until === undefined ? this.now() + this.settings.permitDuration : requireNumber(body.until, 'until'))
      : null;
    const permit = {
      id: body.id ? requireText(body.id, '凭据 id') : nextId('permit'),
      kind,
      work: workId,
      site,
      span,
      depth: effectiveDepth,
      requestedDepth,
      maxDepth: depthCap,
      // `strict` qualifies the cap: work must stay below maxDepth.
      strict: !assessment.requestedFits && assessment.limitedDepth
        ? assessment.limitedDepth.strict
        : false,
      mode: work.mode,
      status: 'active',
      issuedAt: this.now(),
      until,
      returnedAt: null,
      invalidatedAt: null,
      recallRequired: false,
      onlineUsable: true,
      // "Basis at the time": frozen evidence, never rewritten by later data.
      basis: {
        at: this.now(),
        assessment: publicAssessment(assessment),
        evidenceIds: assessment.evidence.map(e => `${e.stream}:${e.id}`),
        conflicts: assessment.conflicts.map(c => c.kind),
        limitedDepth: assessment.limitedDepth,
        depthCap: assessment.depthCap,
        fullyClosedSpans: assessment.fullyClosedSpans,
        settings: assessment.settings,
      },
      actual: null,
      current: null,
    };
    if (this.permits.has(permit.id)) throw new InputError('凭据 id 已存在', 409, { permit: permit.id });
    this.permits.set(permit.id, permit);
    work.permits.push(permit.id);
    work.status = 'cleared';
    return permit;
  }

  // A live, unreturned permit blocks handing its span to a different site
  // until it is returned or its terminal deadline has passed.
  reassignmentBlockers(span, site, { excludeSite = site } = {}) {
    const blockers = [];
    for (const permit of this.permits.values()) {
      if (excludeSite !== null && permit.site === excludeSite) continue;
      if (permit.returnedAt !== null) continue;
      if (permit.status !== 'active' && permit.status !== 'invalidated' && permit.status !== 'expired') continue;
      if (!intersects(permit.span, span)) continue;
      if (permit.kind === 'offline') {
        if (permit.until !== null && this.now() > permit.until) continue; // expired at terminal
        if (permit.until === null) continue;
        blockers.push({
          id: permit.id,
          site: permit.site,
          span: permit.span,
          terminalUntil: permit.until,
          reason: '原凭据未收回，位置不能转交',
        });
      } else {
        blockers.push({
          id: permit.id,
          site: permit.site,
          span: permit.span,
          reason: permit.status === 'invalidated' ? '在线凭据已失效但尚未确认交回' : '在线凭据仍由原班组持有',
        });
      }
    }
    return blockers;
  }

  permitView(id, { site = null } = {}) {
    const permit = this.permits.get(id);
    if (!permit) throw new InputError('凭据不存在', 404, { permit: id });
    const isHolder = site === null || site === permit.site;
    const stillLive = permit.kind === 'offline'
      ? permit.until !== null && this.now() <= permit.until
      : true;
    // The terminal keeps its offline copy until the deadline even after the
    // backend knows it must be recalled. That is why the place stays
    // unassignable: the old copy may still be acted on offline.
    const holderUsable = permit.returnedAt === null &&
      (permit.status === 'active' || permit.status === 'invalidated' || permit.status === 'expired') &&
      stillLive;
    const onlineUsable = permit.status === 'active' && permit.onlineUsable !== false &&
      permit.returnedAt === null;
    return {
      ...permit,
      terminalUntil: permit.kind === 'offline' ? permit.until : null,
      onlineUsable,
      holderUsable,
      // "Reassignable" is about handing this place to someone else, so the
      // permit's own site is not excluded from the blocker scan.
      reassignable: this.reassignmentBlockers(permit.span, null, { excludeSite: null }).length === 0,
      unreturned: permit.returnedAt === null,
      holderView: site === null || isHolder ? {
        usable: holderUsable,
        onlineUsable,
        reason: permissibleReason(permit, stillLive),
      } : null,
      siteView: site === null ? null : site === permit.site,
    };
  }

  returnPermit(id, body = {}) {
    const permit = this.permits.get(id);
    if (!permit) throw new InputError('凭据不存在', 404, { permit: id });
    if (permit.returnedAt !== null) return { permit, alreadyReturned: true };
    permit.returnedAt = this.now();
    permit.returnedBy = body.site ?? permit.site;
    permit.returnCondition = body.condition ?? null;
    permit.onlineUsable = false;
    permit.recallRequired = false;
    if (permit.status === 'active' || permit.status === 'invalidated' || permit.status === 'expired') permit.status = 'returned';
    this.dataset.append('returns', {
      id: body.id ?? nextId('ret'),
      permit: id,
      site: permit.returnedBy,
      at: this.now(),
      condition: permit.returnCondition,
    });
    this.reconcile('returns');
    return { permit, alreadyReturned: false };
  }

  // ---- hand-over to a hand team ---------------------------------------------------------------
  handover(id, body = {}) {
    const work = this.work(id);
    const span = body.span === undefined ? work.span : interval(body.span, '手作里程');
    if (!(span[0] >= work.span[0] && span[1] <= work.span[1])) {
      throw new InputError('手作范围必须落在工单内', 422, { span, workSpan: work.span });
    }
    const site = requireText(body.site, '手作班组');
    const depth = body.depth === undefined ? work.depth : interval(body.depth, '手作深度');
    const assessment = this.assessmentFor(id, { span, depth, mode: 'hand' });
    const permit = this.requestPermit(id, {
      span, depth, site, offline: false, acceptLimited: true,
    });
    permit.kind = 'handoff';
    permit.mode = 'hand';
    const handoverRecord = {
      id: nextId('hand'),
      work: id,
      span,
      depth: permit.depth,
      strict: permit.strict,
      site,
      permit: permit.id,
      at: this.now(),
      active: true,
      // Frozen scope at hand-over time. Corrections elsewhere do not edit it.
      basis: permit.basis,
      originalDecision: assessment.decision,
    };
    work.handovers.push(handoverRecord.id);
    this.handovers.set(handoverRecord.id, handoverRecord);
    work.status = 'handed';
    return handoverRecord;
  }

  handoversList() {
    return [...this.handovers.values()];
  }

  handoverView(id) {
    const handover = this.handovers.get(id);
    if (!handover) throw new InputError('手作交付不存在', 404, { handover: id });
    const permit = this.permits.get(handover.permit);
    const current = this.assessmentFor(handover.work, {
      span: handover.span,
      depth: handover.depth,
      mode: 'hand',
    });
    const cap = currentCap(current, handover.depth[1]);
    const handSafe = permit ? permitSafe(permit, cap, this.settings) : false;
    const laterCorrections = this.corrections.filter(c => c.at >= handover.at && c.work !== handover.work);
    const ownCorrections = this.corrections.filter(c => c.work === handover.work && c.at > handover.at);
    const rechecks = laterCorrections.filter(c => overlap(c.span ?? [0, 0], handover.span));
    return {
      ...handover,
      permit: permit ? this.permitView(permit.id) : null,
      // Can the hand team still work its original scope? Recomputed against
      // the *current* evidence for the original scope, never a rewritten span.
      continues: handSafe && (permit ? permit.status === 'active' && permit.onlineUsable !== false : false),
      currentDecision: current.decision,
      currentLimitedDepth: current.limitedDepth,
      currentZones: current.zones,
      // A correction to another segment only creates a recheck when the new
      // scope physically overlaps this hand segment. It never changes this
      // record's span or original basis.
      needsRecheck: rechecks.length > 0,
      rechecks: rechecks.map(c => c.id),
      laterCorrections: laterCorrections.map(c => ({ id: c.id, work: c.work, span: c.span, at: c.at })),
      ownCorrections: ownCorrections.map(c => ({ id: c.id, span: c.span, at: c.at })),
    };
  }

  // ---- field boundaries -------------------------------------------------------------------------------
  submitBoundary(body) {
    const record = this.dataset.append('boundaries', {
      id: body.id ?? nextId('bnd'),
      work: requireText(body.work, '工单'),
      span: interval(body.span, '开挖边界里程'),
      depth: interval(body.depth, '开挖边界深度'),
      at: body.at ?? this.now(),
      source: body.source ?? 'field',
    });
    const work = this.work(record.work);
    work.boundaries.push(record.id);
    // The physical boundary is the only thing that matters for contact:
    // assess against the volume actually removed from now on.
    this.reconcile('boundaries');
    return record;
  }

  // ---- organizational restrictions -------------------------------------------------------------------------------
  restrict(body) {
    const id = body.id ?? nextId('rst');
    const span = interval(body.span, '限制里程');
    const depth = body.depth === undefined ? null : interval(body.depth, '限制深度');
    const record = this.dataset.append('permits', {
      id,
      kind: 'restrict',
      span,
      depth,
      at: body.at ?? this.now(),
      reason: body.reason ?? null,
    });
    // Immediately visible to every online terminal, and recorded against
    // every affected permit.
    const affected = [];
    for (const permit of this.permits.values()) {
      if (!intersects(permit.span, span)) continue;
      const restricted = this.assessmentFor(permit.work, {
        span: permit.span,
        depth: permit.depth,
        mode: permit.mode,
      }, permit.actual);
      const cap = currentCap(restricted, permit.depth[1]);
      const stillUsable = permitSafe(permit, cap, this.settings);
      permit.current = {
        decision: restricted.decision,
        requestedFits: restricted.requestedFits,
        limitedDepth: restricted.limitedDepth,
        restrictedSpans: restricted.restrictedSpans,
        cap,
        at: this.now(),
        source: 'restriction',
        restriction: id,
      };
      if (permit.returnedAt === null && permit.status === 'active' && !stillUsable) {
        if (permit.kind === 'offline') {
          permit.onlineUsable = false;
          permit.recallRequired = true;
          permit.recallReason = `限制 ${id} 与凭据范围相交，须收回`;
        } else {
          permit.status = 'invalidated';
          permit.invalidatedAt = this.now();
          permit.invalidatedReason = `限制 ${id} 与凭据范围相交`;
          this.issueCommand({
            work: permit.work,
            permit: permit.id,
            action: 'stop',
            reason: permit.invalidatedReason,
          }, { auto: true });
        }
      }
      affected.push({
        permit: permit.id,
        kind: permit.kind,
        span: permit.span,
        onlineUsable: permit.onlineUsable && permit.status === 'active',
        terminalUntil: permit.kind === 'offline' ? permit.until : null,
        unreturned: permit.returnedAt === null,
        // "Can this spot be handed to a different team?" — count every other
        // holder, including a permit at the same site, because the question
        // is explicitly about a different recipient.
        assignableToOthers: this.reassignmentBlockers(permit.span, null, { excludeSite: null }).length === 0,
      });
    }
    return { restriction: record, affected };
  }

  // ---- issuance of stop / continue credentials -------------------------------------------------------------------------------
  issueCommand(body, { auto = false } = {}) {
    const command = {
      id: nextId('cmd'),
      work: body.work ?? null,
      permit: body.permit ?? null,
      action: body.action,
      reason: body.reason ?? null,
      at: this.now(),
      auto,
    };
    if (!['stop', 'continue', 'recheck'].includes(command.action)) {
      throw new InputError('凭据动作必须是 stop/continue/recheck');
    }
    if (command.action === 'continue') {
      const permit = command.permit ? this.permits.get(command.permit) : null;
      if (!permit) throw new InputError('续挖凭据必须引用现凭据', 422);
      if (permit.returnedAt !== null) throw new InputError('凭据已交回，不能续挖', 409);
      if (permit.status === 'invalidated') throw new InputError('凭据已失效，须重新放行', 409);
      // Recompute the current cap for the *granted* depth, not the depth the
      // project originally wished for. A permit for "below 2m" stays usable
      // as a below-2m permit even when the plan wanted 4m.
      const assessment = this.assessmentFor(permit.work, {
        span: permit.span,
        depth: permit.depth,
        mode: permit.mode,
      }, permit.actual);
      const cap = currentCap(assessment, permit.depth[1]);
      if (!permitSafe(permit, cap, this.settings)) {
        throw new InputError('当前证据不允许续挖', 409, { assessment: publicAssessment(assessment) });
      }
      command.basis = publicAssessment(assessment);
      command.depth = permit.depth;
      command.strict = permit.strict;
      command.note = permit.strict ? `必须浅于 ${permit.maxDepth} 米` : `可达 ${permit.maxDepth} 米`;
    }
    if (command.action === 'stop') {
      const permit = command.permit ? this.permits.get(command.permit) : null;
      if (permit && permit.status === 'invalidated') command.basis = permit.current;
      command.depth = null;
    }
    command.token = `cred-${command.id}`;
    command.delivered = false;
    this.commands.push(command);
    this.credentials.set(command.token, command);
    // Push to the field terminal when reachable; otherwise it stays queued
    // for polling, so an offline terminal cannot pretend not to know.
    command.delivery = Promise.resolve(this.dispatch(command, this.terminals))
      .then((result) => {
        command.delivered = result?.delivered === true;
        command.dispatchError = result?.error ?? null;
        return { delivered: command.delivered, error: command.dispatchError };
      })
      .catch(error => {
        command.dispatchError = String(error.message ?? error);
        return { delivered: false, error: command.dispatchError };
      });
    return command;
  }

  commandsFor(site) {
    return this.commands.filter(c => {
      if (!site) return true;
      if (c.work) {
        const work = this.works.get(c.work);
        if (work && work.handovers.length) {
          return this.handoverPermitSites(work.id).includes(site) || c.site === site;
        }
      }
      const permit = c.permit ? this.permits.get(c.permit) : null;
      return !permit || permit.site === site;
    });
  }

  handoverPermitSites(workId) {
    return this.handoversList().filter(h => h.work === workId).map(h => h.site);
  }

  // ---- views -------------------------------------------------------------------------------
  workView(id, { site = null } = {}) {
    const work = this.work(id);
    const assessment = this.assessmentFor(id, { span: work.span, depth: work.depth, mode: work.mode });
    const permits = work.permits.map(pid => this.permitView(pid, { site }));
    const handovers = work.handovers.map(hid => this.handoverView(hid));
    // "Assignable" means: may this order's location be handed to a team other
    // than any current holder? Every unreturned, still-live permit on this
    // order counts, including a same-site one that would block a transfer.
    const blockers = permits.flatMap(p => (p.unreturned && (p.kind !== 'offline' || this.now() <= (p.terminalUntil ?? Infinity)))
      ? [{
        id: p.id, site: p.site, span: p.span, terminalUntil: p.terminalUntil,
        reason: '原凭据未收回，同一位置不能转交其他班组',
      }] : []);
    return {
      id: work.id,
      status: work.status,
      mode: work.mode,
      span: work.span,
      depth: work.depth,
      assessment: publicAssessment(assessment),
      // The operating depth limit *now*, after all imported evidence and
      // restrictions.
      depthLimitNow: assessment.limitedDepth,
      depthCapNow: assessment.depthCap,
      fullyClosedSpans: assessment.fullyClosedSpans,
      nextOpen: assessment.nextOpen,
      permits,
      handovers,
      // Whether new work may be given out on any part of this order.
      assignable: blockers.length === 0,
      reassignableToOtherSite: blockers.length === 0,
      assignmentBlockers: blockers,
    };
  }

  // ---- startup -------------------------------------------------------------------------------
  // Replay the seed corpus into the workflow: seed works become work orders,
  // seed permits become issue records, active "held"/"start" facts become
  // field state.
  static fromDataset(dataset, options = {}) {
    const service = new ClearanceService(dataset, options);
    const seedPermits = dataset.normalizedPermits();
    for (const seed of seedPermits) {
      if (seed.kind === 'offline' || seed.kind === 'grant' || seed.kind === 'handoff') {
        if (!service.works.has(seed.work ?? '')) continue;
        const work = service.works.get(seed.work);
        const permit = {
          id: seed.id,
          kind: seed.kind === 'grant' ? 'online' : seed.kind,
          work: seed.work,
          site: seed.site ?? 'field',
          span: seed.span ?? work.span,
          depth: seed.depth ?? work.depth,
          requestedDepth: seed.depth ?? work.depth,
          maxDepth: (seed.depth ?? work.depth)[1],
          strict: true,
          mode: work.mode,
          status: 'active',
          issuedAt: seed.at ?? 0,
          until: seed.kind === 'offline' ? seed.until : null,
          returnedAt: null,
          invalidatedAt: null,
          recallRequired: false,
          onlineUsable: true,
          basis: { at: seed.at ?? 0, seeded: true },
          actual: null,
          current: null,
        };
        service.permits.set(permit.id, permit);
        work.permits.push(permit.id);
      }
    }
    // Seed return facts.
    for (const seed of seedPermits) {
      if (seed.kind !== 'returned') continue;
      const permit = service.permits.get(seed.for);
      if (!permit) continue;
      permit.status = 'returned';
      permit.returnedAt = seed.at ?? 0;
      permit.onlineUsable = false;
    }
    // Seed active facts.
    for (const event of dataset.normalizedActive()) {
      if (event.kind === 'held') {
        const permit = service.permits.get(event.permit);
        if (permit) {
          permit.site = event.site ?? permit.site;
          permit.heldAt = event.at;
        }
      }
      if (event.kind === 'start') {
        const work = service.works.get(event.work);
        if (work) work.status = 'working';
        const permit = service.permits.get(event.permit);
        if (permit) permit.startedAt = event.at;
      }
    }
    // Seed hand states: an offline permit held by a hand team is a hand-over
    // scope. The exact hand span is recorded from the seed's work span.
    for (const permit of service.permits.values()) {
      const work = service.works.get(permit.work);
      if (!work) continue;
      if (permit.site.includes('hand') && permit.heldAt !== undefined) {
        const handover = {
          id: `seed-hand-${permit.id}`,
          work: work.id,
          span: permit.span,
          depth: permit.depth,
          strict: permit.strict,
          site: permit.site,
          permit: permit.id,
          at: permit.heldAt,
          active: true,
          basis: permit.basis,
          originalDecision: 'open',
        };
        work.handovers.push(handover.id);
        service.handovers.set(handover.id, handover);
      }
    }
    return service;
  }
}

// The current numeric cap for a permit's span. If no hazard or restriction
// applies, the request itself is the only bound.
function currentCap(assessment, fallback) {
  // depthCap covers every active piece, including fully closed ones. A
  // permit cannot stay live while any part of its span has no safe depth.
  if (typeof assessment.depthCap === 'number' && Number.isFinite(assessment.depthCap)) {
    return assessment.depthCap;
  }
  return fallback;
}

// Is a grant for "maxDepth M" still safe at the current cap C?
//   strict  M=C at issue -> work stays below M; safe while C >= M.
//   loose   M<C at issue -> work may reach M; safe while C > M (or >= with
//           allowTouching).
function permitSafe(permit, cap, settings) {
  const M = permit.maxDepth;
  if (permit.strict) return cap >= M;
  return settings.allowTouching ? cap >= M : cap > M;
}

function permissibleReason(permit, stillLive) {
  if (permit.status === 'returned' || permit.returnedAt !== null) return '已交回，现场不应再使用';
  if (!stillLive) return '凭据截止已过，现场凭据不再可用';
  if (permit.status === 'invalidated') return permit.invalidatedReason ?? '已失效，须停工';
  if (permit.onlineUsable === false) return permit.recallReason ?? '后台已有更严格范围，须核对后停工';
  return '可用';
}

function publicAssessment(assessment) {
  return {
    decision: assessment.decision,
    requestedFits: assessment.requestedFits,
    limitedDepth: assessment.limitedDepth,
    zones: assessment.zones,
    restrictedSpans: assessment.restrictedSpans,
    nextOpen: assessment.nextOpen,
    resolvedEntities: assessment.resolvedEntities,
    conflicts: assessment.conflicts,
    partialProofs: assessment.partialProofs,
    notes: assessment.notes,
    evidence: assessment.evidence.map(e => ({
      stream: e.stream,
      id: e.id,
      x: e.x,
      depth: e.depth,
      ...(e.unit ? { unit: e.unit, boot: e.boot, frame: e.frame, basisSource: e.basisSource } : {}),
      ...(e.sides ? { sides: e.sides, completeness: e.completeness, missing: e.missing, locatesLine: e.locatesLine } : {}),
    })),
    settings: assessment.settings,
  };
}

function publicApplication(application) {
  return { ...application };
}

function requireText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new InputError(`${name}必须是非空字符串`);
  return value.trim();
}

function requireNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new InputError(`${name}必须是数字`);
  return value;
}

async function defaultDispatch(command, terminals = {}) {
  const url = terminals.commands ?? terminals.site;
  if (!url) return { delivered: false, error: '未配置现场终端' };
  const response = await fetch(String(url).replace(/\/$/, '') + '/receipt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: command.id, payload: command }),
    signal: AbortSignal.timeout(1000),
  });
  if (!response.ok) return { delivered: false, error: `现场终端返回 ${response.status}` };
  await response.arrayBuffer();
  return { delivered: true };
}

export { publicAssessment, permissibleReason };
