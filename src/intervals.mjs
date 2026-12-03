// Closed one-dimensional intervals, expressed as [low, high].
// Every value in this project is a *possible* range: the stored survey,
// depth or coordinate uncertainty means the truth lies somewhere inside.

export class InputError extends Error {
  constructor(message, status = 400, details = undefined) {
    super(message);
    this.name = 'InputError';
    this.status = status;
    this.details = details;
  }
}

export function number(value, name = '数值') {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new InputError(`${name}必须是有限数字`, 400, { value });
  }
  return value;
}

export function interval(value, name = '区间') {
  if (typeof value === 'number') {
    const v = number(value, name);
    return [v, v];
  }
  if (Array.isArray(value) && value.length === 2) {
    const low = number(value[0], `${name}下限`);
    const high = number(value[1], `${name}上限`);
    if (low > high) throw new InputError(`${name}下限不能大于上限`, 400, { value });
    return [low, high];
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (value.low !== undefined && value.high !== undefined) return interval([value.low, value.high], name);
    if (value.min !== undefined && value.max !== undefined) return interval([value.min, value.max], name);
    if (value.from !== undefined && value.to !== undefined) return interval([value.from, value.to], name);
  }
  throw new InputError(`${name}必须是 [下限, 上限]`, 400, { value });
}

export function add(a, b) {
  return [a[0] + b[0], a[1] + b[1]];
}

export function widen(a, amount) {
  if (!amount) return [a[0], a[1]];
  return [a[0] - amount, a[1] + amount];
}

export function intersects(a, b) {
  return a[0] <= b[1] && b[0] <= a[1];
}

// A non-empty overlap. Touching at exactly one point is not an area that
// either an excavator or a pipe can occupy, so restricted *zones* only use
// proper overlaps. Point contact is still reported by intersects().
export function overlap(a, b) {
  const low = Math.max(a[0], b[0]);
  const high = Math.min(a[1], b[1]);
  return low < high ? [low, high] : null;
}

export function contains(outer, inner) {
  return outer[0] <= inner[0] && inner[1] <= outer[1];
}

export function clamp(value, range) {
  return Math.min(Math.max(value, range[0]), range[1]);
}

export function union(intervals) {
  const sorted = intervals
    .filter(Boolean)
    .map(([low, high]) => [low, high])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const item of sorted) {
    const last = out.at(-1);
    if (last && item[0] <= last[1]) {
      if (item[1] > last[1]) last[1] = item[1];
    } else {
      out.push([item[0], item[1]]);
    }
  }
  return out;
}

export function subtract(base, cuts) {
  let pieces = [[base[0], base[1]]];
  for (const cut of union(cuts)) {
    const next = [];
    for (const piece of pieces) {
      if (cut[1] <= piece[0] || cut[0] >= piece[1]) {
        next.push(piece);
        continue;
      }
      if (cut[0] > piece[0]) next.push([piece[0], cut[0]]);
      if (cut[1] < piece[1]) next.push([cut[1], piece[1]]);
    }
    pieces = next;
  }
  return pieces;
}

// Split a span at every boundary belonging to `dividers`. The returned
// pieces are exactly the places where a hazard/restriction set is constant.
export function partition(base, dividers) {
  const points = new Set([base[0], base[1]]);
  for (const [low, high] of dividers) {
    if (low > base[0] && low < base[1]) points.add(low);
    if (high > base[0] && high < base[1]) points.add(high);
  }
  const ordered = [...points].sort((a, b) => a - b);
  return ordered.slice(0, -1).map((low, i) => [low, ordered[i + 1]]);
}

export function same(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

export function validInterval(value) {
  return Array.isArray(value) && value.length === 2 &&
    Number.isFinite(value[0]) && Number.isFinite(value[1]) && value[0] <= value[1];
}
