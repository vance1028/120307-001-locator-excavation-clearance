// The assessment engine.
//
// Inputs: normalized evidence (tracks, probes, archive line facts,
// organizational restrictions) and a subject (a work span and depth range).
// Output: a segment-by-segment clearance decision built from *possible*
// ranges.
//
// Rules enforced here:
//   * Positions and depths are widened by saved error before every overlap
//     test, so a shallow plan and a deep plan can produce different results.
//   * Only a probe that proves the crown and opposite horizontal sides may
//     "locate" a physical line. A crown + one side is an L-shaped claim; it
//     constrains that x-piece at that depth but may not relocate or announce
//     the whole adjacent line.
//   * Archive line facts are reports, not observations. An archive line within
//     a track corridor is a candidate, never promoted to "the pipe on site"
//     merely because it is nearest. Shared corridors are reported as conflicts.
//   * A hazard restricts only the x-piece and depth where it actually
//     intersects the proposed work volume. Untouched parts stay open.
//   * A limited depth is a first-class result: the clearance gates on the
//     shallowest possible crown, not on the planned maximum depth.
//   * Work volume depth is closed. By default the cap is strict: "shallower
//     than crown". `allowTouching` relaxes it to "up to crown".

import {
  intersects, overlap, partition, union, widen,
} from './intervals.mjs';
import { DEFAULT_SETTINGS } from './constants.mjs';

export function mergeSettings(settings = {}) {
  return { ...DEFAULT_SETTINGS, ...settings };
}

// Depth [low, high] is safe against a possible body [crown, invert] when the
// work never reaches the shallowest possible crown. Closed intervals mean
// equality is contact; `allowTouching` deliberately permits it.
export function depthFits(requested, crownValue, allowTouching) {
  return allowTouching ? requested[1] <= crownValue : requested[1] < crownValue;
}

function touches(a, b) {
  return a[0] === b[1] || a[1] === b[0];
}

export function corridorEvidence(dataset, span, settings = mergeSettings()) {
  const cfg = mergeSettings(settings);
  const coordinateBuffer = cfg.coordinateBuffer ?? 0;
  const tracks = dataset.normalizedTracks();
  const proofs = dataset.normalizedProofs();
  const lineFacts = dataset.normalizedLineFacts();
  const evidence = [];
  const conflicts = [];

  const corridorTracks = [];
  for (const track of tracks) {
    const x = widen(track.x, coordinateBuffer);
    if (!intersects(x, span)) continue;
    corridorTracks.push({ ...track, x });
    evidence.push({
      stream: 'tracks',
      id: track.id,
      unit: track.unit,
      boot: track.boot,
      frame: track.frame,
      basisSource: track.basisSource,
      seq: track.seq,
      at: track.at,
      x,
      depth: track.depth,
      line: track.line,
      role: 'range-report',
    });
  }

  const corridorProofs = [];
  for (const proof of proofs) {
    const x = widen(proof.x, coordinateBuffer);
    if (!intersects(x, span)) continue;
    const depth = widen(proof.depth, cfg.depthBuffer ?? 0);
    corridorProofs.push({ ...proof, x, depth });
    evidence.push({
      stream: 'proofs',
      id: proof.id,
      x,
      depth,
      sides: proof.sides,
      completeness: proof.completeness,
      missing: proof.missing,
      locatesLine: proof.locatesLine,
      line: proof.line ?? null,
    });
  }

  const corridorLines = lineFacts.filter(line => line.span && intersects(line.span, span));

  // ---- physical claims --------------------------------------------------
  // A complete probe that names a line locates that line. Several complete
  // probes for the same line merge into one claim. A lone probe is a point
  // range, never a whole footprint.
  const located = new Map();
  for (const proof of corridorProofs) {
    if (!proof.locatesLine) continue;
    const key = proof.line ? `line:${proof.line}` : `probe:${proof.id}`;
    if (!located.has(key)) located.set(key, { line: proof.line ?? null, proofs: [], x: [], depth: [] });
    const claim = located.get(key);
    claim.proofs.push(proof.id);
    claim.x.push(proof.x);
    claim.depth.push(proof.depth);
  }
  const claimHazards = [];
  for (const [key, claim] of located) {
    claimHazards.push({
      id: claim.line ?? key,
      line: claim.line,
      source: claim.line ? 'probe-located-line' : 'probe-located-object',
      evidenceKind: 'complete-probe',
      located: true,
      x: [
        Math.min(...claim.x.map(v => v[0])),
        Math.max(...claim.x.map(v => v[1])),
      ],
      depth: [
        Math.min(...claim.depth.map(v => v[0])),
        Math.max(...claim.depth.map(v => v[1])),
      ],
      proofs: claim.proofs,
    });
  }
  // Partial probes are local contact claims. They restrict the exact x/depth
  // they proved and are explicitly not line-locating evidence.
  const partialHazards = corridorProofs
    .filter(proof => !proof.locatesLine)
    .map(proof => ({
      id: `partial:${proof.id}`,
      line: proof.line ?? null,
      source: 'partial-probe',
      evidenceKind: 'partial-probe',
      located: false,
      partial: true,
      sides: proof.sides,
      missing: proof.missing,
      x: proof.x,
      depth: proof.depth,
      proofs: [proof.id],
    }));
  // Track reports are possible bodies. A named track may already be resolved
  // by a complete probe; unnamed tracks stay possible objects with unknown
  // identity. They are all hazards, but only complete probes "locate".
  // A track's x is the *measured corridor*. The archive line named by the
  // track is not narrowed to it: same-corridor neighbours keep their own
  // possible footprint from the archive when one exists.
  const trackHazards = corridorTracks
    .filter(track => !(track.line && claimHazards.some(h => h.line === track.line)))
    .map(track => {
    const fact = track.line ? lineFacts.find(l => l.id === track.line) : null;
    return {
      id: track.line ?? `track:${track.id}`,
      line: track.line ?? null,
      source: track.line ? 'track-archive-line' : 'track-unattributed',
      evidenceKind: track.line ? 'track-line' : 'track',
      located: false,
      x: fact ? fact.span : track.x,
      reportX: track.x,
      depth: fact ? fact.depth : track.depth,
      proofs: [],
      trackId: track.id,
    };
  });

  // Archive lines with no supporting track or probe still describe a possible
  // body in the corridor. They are weaker evidence, marked archive-only.
  const archiveHazards = corridorLines
    .filter(line => !trackHazards.some(h => h.line === line.id) && !claimHazards.some(h => h.line === line.id))
    .map(line => ({
      id: line.id,
      line: line.id,
      source: 'archive-line',
      evidenceKind: 'archive-only',
      located: false,
      x: line.span,
      depth: line.depth,
      proofs: [],
    }));

  const hazards = [...claimHazards, ...partialHazards, ...trackHazards, ...archiveHazards];

  // ---- shared corridors -------------------------------------------------
  // Archive lines whose ranges overlap cannot be told apart by "nearest line".
  // Any number of reports may cover the same corridor; that ambiguity is
  // recorded, never silently resolved.
  const lineGroups = [];
  for (const line of corridorLines) {
    const group = lineGroups.find(g => g.some(l => overlap(l.span, line.span) || touches(l.span, line.span)));
    if (group) group.push(line);
    else lineGroups.push([line]);
  }
  for (const group of lineGroups) {
    if (group.length < 2) continue;
    conflicts.push({
      kind: 'shared-archive-corridor',
      lines: group.map(l => l.id),
      x: [
        Math.min(...group.map(l => l.span[0])),
        Math.max(...group.map(l => l.span[1])),
      ],
      message: '相邻档案线区间重叠，最近档案线不一定是实际探到的实体',
    });
  }
  // Also report several tracks covering the same x with no declared line:
  // they may be the same object measured twice, or adjacent objects. Neither
  // reading is assumed.
  const trackGroups = [];
  for (const track of corridorTracks) {
    const group = trackGroups.find(g => g.some(t => overlap(t.x, track.x)));
    if (group) group.push(track);
    else trackGroups.push([track]);
  }
  for (const group of trackGroups) {
    if (group.length < 2) continue;
    const lines = [...new Set(group.map(t => t.line).filter(Boolean))];
    conflicts.push({
      kind: 'overlapping-tracks',
      tracks: group.map(t => t.id),
      lines,
      x: [
        Math.min(...group.map(t => t.x[0])),
        Math.max(...group.map(t => t.x[1])),
      ],
      message: '同一走廊有多条轨迹记录，位置区间不能唯一归属某条档案线',
    });
  }

  // Nearest archive line, reported for context only. Explicitly not used to
  // resolve the physical entity.
  const nearest = (x) => {
    let best = null;
    for (const line of corridorLines) {
      const distance = line.span[0] > x[1] ? line.span[0] - x[1]
        : x[0] > line.span[1] ? x[0] - line.span[1] : 0;
      if (!best || distance < best.distance) best = { id: line.id, distance, ambiguous: lineGroups.some(g => g.length > 1 && g.some(l => l.id === line.id)) };
    }
    return best;
  };

  return {
    evidence,
    hazards,
    conflicts,
    tracks: corridorTracks,
    proofs: corridorProofs,
    lines: corridorLines,
    nearest,
    settings: cfg,
  };
}

// Compute the clearance of a work volume.
//
// subject: { span:[a,b], depth:[0,D], base?, mode?, work? }
// options: { settings, actual?: {span,depth,id}, restrictions?: [{id,span,depth,at}] }
export function assess(dataset, subject, options = {}) {
  const cfg = mergeSettings(options.settings);
  const span = subject.span;
  const base = subject.base ?? 0;
  const requested = [base, Math.max(subject.depth[0], subject.depth[1])];
  if (requested[0] > requested[1]) requested.reverse();
  const corridor = corridorEvidence(dataset, span, cfg);
  const actual = options.actual ?? null;

  // A submitted physical boundary supersedes the planned extent for contact:
  // nothing can be hit where no material is removed.
  const effectiveSpan = actual ? intersectSpan(span, actual.span) : span;
  const workDepth = actual
    ? [base, Math.min(actual.depth[1], requested[1])]
    : requested;

  const hazards = corridor.hazards
    .map(h => ({ ...h, x: widen(h.x, cfg.coordinateBuffer ?? 0), depth: widen(h.depth, cfg.depthBuffer ?? 0) }))
    .filter(h => intersects(h.x, effectiveSpan));
  const restrictions = behaviorRestrictions(options.restrictions ?? [], effectiveSpan);

  // Split at hazard and restriction boundaries, plus the physical boundary
  // so the open/not-open judgement follows the real excavation edges.
  const dividers = [
    ...hazards.map(h => h.x),
    ...restrictions.map(r => r.span),
    ...(actual ? [actual.span] : []),
  ];
  const pieces = partition(span, dividers).map(piece => {
    const hit = hazards.filter(h => overlap(h.x, piece));
    // Check the physical boundary directly rather than relying on partition
    // bookkeeping: a piece beyond the removed volume cannot be contacted.

    const cut = restrictions.filter(r => overlap(r.span, piece));
    let cap = null;
    let source = null;
    let ids = [];
    let evidenceKinds = [];
    if (hit.length) {
      const shallowest = Math.min(...hit.map(h => h.depth[0]));
      cap = Math.max(base, shallowest);
      source = 'hazard';
      const winners = hit.filter(h => h.depth[0] === shallowest);
      ids = winners.map(h => h.id);
      evidenceKinds = winners.map(h => h.evidenceKind);
    }
    for (const restriction of cut) {
      // A restriction's depth is the permitted *upper* bound. A restriction
      // with no depth closes the piece to all excavation.
      const value = restriction.depth ? Math.max(base, restriction.depth[1]) : base;
      if (cap === null || value < cap) {
        cap = value;
        source = 'restriction';
        ids = [restriction.id];
        evidenceKinds = ['restriction'];
      }
    }
    const outsideActual = actual !== null && overlap(piece, actual.span) === null;
    // A piece lying wholly outside the physical boundary is not being
    // excavated, so a hazard there cannot be contacted this session. It is
    // still reported as restricted for future planning.
    const fits = cap === null ? true : depthFits(workDepth, cap, cfg.allowTouching);

    return {
      span: piece,
      maxDepth: cap,
      strict: !cfg.allowTouching,
      fits,
      outsideActual,
      restricted: cap !== null,
      source,
      ids,
      evidenceKinds,
      hazards: hit.map(h => h.id),
      restrictions: cut.map(r => r.id),
    };
  });

  // Only pieces inside the physical excavation boundary are judged for the
  // current session. Deferred pieces remain visible for planning but cannot
  // stop work they do not touch.
  const activePieces = pieces.filter(p => p.outsideActual !== true);
  const requestedFits = activePieces.every(p => p.fits);
  const blockedPieces = activePieces.filter(p => !p.fits && (p.maxDepth === null || p.maxDepth <= base));
  // A piece is openable if at least a sliver below its cap can be worked.
  // `fits` answers the stronger question: can the *requested* depth proceed?
  const openPieces = activePieces.filter(p => p.maxDepth === null || p.maxDepth > base);
  // Areas where work may proceed at the *requested* depth right now.
  const nextOpenPieces = activePieces.filter(p => p.fits);
  const deferredPieces = pieces.filter(p => p.outsideActual === true);

  // Restricted zones: the true intersection of possible hazard body and the
  // work volume, split by x. These are the only spaces shut at this depth.
  const zones = [];
  for (const hazard of hazards) {
    const xPart = overlap(hazard.x, effectiveSpan) ?? null;
    if (!xPart) continue;
    if (depthFits(workDepth, hazard.depth[0], cfg.allowTouching)) continue;
    const depthLow = Math.max(workDepth[0], hazard.depth[0]);
    const depthHigh = Math.min(workDepth[1], hazard.depth[1]);
    if (depthHigh < depthLow) continue;
    zones.push({
      span: xPart,
      depth: [depthLow, depthHigh],
      entity: hazard.id,
      source: hazard.source,
      evidenceKind: hazard.evidenceKind,
      partial: hazard.partial === true,
    });
  }
  // Merge identical x zones so a caller sees one shut area with its causes.
  const mergedZones = [];
  for (const zone of zones) {
    const same = mergedZones.find(z => z.span[0] === zone.span[0] && z.span[1] === zone.span[1] && z.depth[0] === zone.depth[0] && z.depth[1] === zone.depth[1]);
    if (same) {
      same.entity += `,${zone.entity}`;
    } else {
      mergedZones.push({ ...zone });
    }
  }
  const restrictedSpans = union(mergedZones.map(z => z.span));

  // The deepest depth fitting the entire span (null means the request is the
  // only bound). `strict` means the cap itself is contact.
  const caps = pieces.map(p => p.maxDepth).filter(v => v !== null);
  // The span cap across *contiguous* restriction: the deepest value that fits
  // every restricted piece. A tiny isolated crown (a partial probe range)
  // does not cap the whole span; it caps its own zone only.
  // Hard cap: the deepest value that is safe *anywhere* in the active span,
  // including pieces that are fully closed (maxDepth <= base). This is what a
  // permit's granted depth must clear; it cannot ignore a piece where no
  // excavation at all is allowed.
  const depthCap = (() => {
    const restrictedPieces = activePieces.filter(p => p.maxDepth !== null);
    if (!restrictedPieces.length) return null;
    let worst = null;
    for (const piece of restrictedPieces) {
      worst = worst === null ? piece.maxDepth : Math.min(worst, piece.maxDepth);
    }
    return worst;
  })();
  // Soft cap: deepest value for the pieces that still allow some work at all.
  const restrictedSpanCap = (() => {
    const restrictedPieces = openPieces.filter(p => p.maxDepth !== null);
    if (!restrictedPieces.length) return null;
    let worst = null;
    for (const piece of restrictedPieces) {
      worst = worst === null ? piece.maxDepth : Math.min(worst, piece.maxDepth);
    }
    return worst;
  })();
  const fullyClosedSpans = activePieces.filter(p => p.maxDepth !== null && p.maxDepth <= base).map(p => p.span);
  const anyOpen = openPieces.length > 0;
  const anyFullyClosed = blockedPieces.length > 0;
  const limitedDepth = restrictedSpanCap === null ? null : {
    depth: [base, restrictedSpanCap],
    strict: !cfg.allowTouching,
    // Open at this cap means the cap itself is a workable depth (subject to
    // `strict`). When no piece fits, the cap is informational only: no depth
    // in this work area is open right now.
    open: anyOpen,
    note: !anyOpen
      ? '当前范围没有可开挖深度，须变更工区或申请调整'
      : (cfg.allowTouching ? `可达 ${restrictedSpanCap} 米（含管顶）` : `必须浅于 ${restrictedSpanCap} 米`),
  };

  // Next openable work areas at the requested depth: x sub-spans that remain
  // fully open. This answers "下一次还能开的工区".
  const nextOpen = nextOpenPieces.map(p => ({ span: p.span, maxDepth: p.maxDepth, restricted: p.restricted }));
  const openOnlyShallower = openPieces.filter(p => !p.fits).map(p => ({
    span: p.span,
    maxDepth: p.maxDepth,
    strict: !cfg.allowTouching,
  }));

  const resolvedEntities = hazards
    .filter(h => h.evidenceKind === 'complete-probe')
    .map(h => ({ id: h.id, line: h.line, source: h.source, x: h.x, depth: h.depth, proofs: h.proofs }));
  const partialProofs = corridor.proofs
    .filter(p => !p.locatesLine)
    .map(p => ({ id: p.id, sides: p.sides, missing: p.missing, x: p.x, depth: p.depth }));

  const notes = [];
  for (const conflict of corridor.conflicts) notes.push({ ...conflict });
  for (const proof of partialProofs) {
    notes.push({
      kind: 'partial-proof',
      id: proof.id,
      missing: proof.missing,
      message: '探坑只证明管顶与一侧外缘，不能据此宣布整条相邻线的位置',
    });
  }
  if (corridor.proofs.length > 0) {
    for (const proof of corridor.proofs) {
      const nearest = corridor.nearest(proof.x);
      if (nearest) notes.push({
        kind: 'nearest-line-is-not-proof',
        proof: proof.id,
        nearest: nearest.id,
        ambiguous: nearest.ambiguous,
        message: '最近档案线仅供参考，不得据此认定探到的实体',
      });
    }
  }

  return {
    subject: {
      span,
      depth: requested,
      base,
      mode: subject.mode ?? null,
      work: subject.work ?? null,
      actual: actual ? { id: actual.id ?? null, span: actual.span, depth: actual.depth } : null,
    },
    // `hold` means some part of the current excavation volume has no safe
    // depth at all. `limited` means the planned depth cannot proceed
    // everywhere, but a shallower depth can. A fully open planning span with
    // deferred blocks elsewhere is still `open` for this session.
    decision: anyFullyClosed ? 'hold' : requestedFits ? 'open' : 'limited',
    requestedFits,
    limitedDepth,
    // Deepest depth safe across the entire active span (null = unrestricted).
    depthCap,
    fullyClosedSpans,
    pieces,
    activePieces,
    deferredSpans: deferredPieces.map(p => p.span),
    zones: mergedZones,
    restrictedSpans,
    nextOpen,
    openOnlyShallower,
    blockedSpans: blockedPieces.map(p => p.span),
    hazards,
    resolvedEntities,
    conflicts: corridor.conflicts,
    partialProofs,
    notes,
    evidence: corridor.evidence,
    settings: {
      allowTouching: cfg.allowTouching,
      depthBuffer: cfg.depthBuffer,
      coordinateBuffer: cfg.coordinateBuffer,
    },
  };
}

// Organizational restrictions (a supervisor narrowing a span/depth) act in
// addition to physical hazards. They need not wait for a field device to
// reconnect; online terminals see them immediately.
function behaviorRestrictions(restrictions, span) {
  const out = [];
  for (const restriction of restrictions) {
    if (!restriction.span || !intersects(restriction.span, span)) continue;
    out.push({
      id: restriction.id,
      span: restriction.span,
      depth: restriction.depth ?? null,
      at: restriction.at ?? null,
      reason: restriction.reason ?? null,
    });
  }
  return out;
}

function intersectSpan(a, b) {
  const low = Math.max(a[0], b[0]);
  const high = Math.min(a[1], b[1]);
  return low <= high ? [low, high] : null;
}
