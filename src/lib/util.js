export const EPS = 1e-9;

export function round(x, dp = 4) {
  if (!Number.isFinite(x)) return x;
  const f = 10 ** dp;
  return Math.round((x + Number.EPSILON) * f) / f;
}

export function sum(xs) {
  let s = 0;
  for (const x of xs) s += x;
  return s;
}

export function mean(xs) {
  return xs.length ? sum(xs) / xs.length : NaN;
}

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

export function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

export function isFiniteNumber(x) {
  return typeof x === "number" && Number.isFinite(x);
}

export function normalizeFlavor(f) {
  if (Array.isArray(f)) {
    return [...new Set(f.map((t) => String(t).trim().toLowerCase()).filter(Boolean))].sort();
  }
  if (typeof f === "string") {
    return normalizeFlavor(f.split(/[,;/]/));
  }
  return [];
}

export function flavorFingerprint(f) {
  return normalizeFlavor(f).join("|");
}

// FNV-1a 32-bit, used to certify that a batch's score, weighed total and
// retained sample all resolve from the same evidence subset.
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function groupBy(items, keyFn) {
  const m = new Map();
  for (const item of items) {
    const k = keyFn(item);
    let arr = m.get(k);
    if (!arr) m.set(k, (arr = []));
    arr.push(item);
  }
  return m;
}
