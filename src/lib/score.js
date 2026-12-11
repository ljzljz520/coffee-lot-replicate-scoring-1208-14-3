import { groupBy, mean, round, sum } from "./util.js";

// Score estimators for a repartitioned panel.
//
// One bag of a bean batch is split into several cups. Cup counts are NOT
// balanced across batches (high-scoring lots often get extra cups), so a flat
// cup-weighted mean silently reweights the panel toward whichever lot was
// split most.
//
// The corrected estimator is hierarchical and mass-weighted:
//   cup -> bag (simple mean; extra cups only refine a bag, never reweight it)
//   bag -> batch (weight = that bag's weighed net mass)
//   batch -> panel (weight = the batch's certified net mass)
// Because every bag keeps a fixed mass weight no matter how many cups it was
// split into, the panel score is invariant to repartitioning.

export function bagStats(cups) {
  const byBag = groupBy(cups, (c) => c.bagId ?? `cup:${c.id ?? c.cupId}`);
  const stats = new Map();
  for (const [bagId, list] of byBag) {
    const scores = list.map((c) => c.score).filter(Number.isFinite);
    if (!scores.length) continue;
    stats.set(bagId, {
      bagId,
      batchId: list[0].batchId,
      nCups: scores.length,
      mean: mean(scores),
    });
  }
  return stats;
}

export function batchStats(cups) {
  const byBatch = groupBy(cups, (c) => c.batchId);
  const stats = new Map();
  for (const [batchId, list] of byBatch) {
    const scores = list.map((c) => c.score).filter(Number.isFinite);
    if (!scores.length) continue;
    stats.set(batchId, {
      batchId,
      nCups: scores.length,
      mean: mean(scores),
      min: Math.min(...scores),
      max: Math.max(...scores),
    });
  }
  return stats;
}

export function cupWeightedScore(cups) {
  const scores = cups.map((c) => c.score).filter(Number.isFinite);
  return mean(scores);
}

// bags: Map bagId -> { batchId, nCups, mean }  (from bagStats)
// massByBag: Map bagId -> net grams
// massByBatch: Map batchId -> certified net grams
export function batchMassWeightedValue(bags, massByBag) {
  const perBatch = new Map(); // batchId -> { num, den }
  for (const bag of bags.values()) {
    const m = massByBag.get(bag.bagId);
    if (!Number.isFinite(m) || m <= 0) continue;
    let acc = perBatch.get(bag.batchId);
    if (!acc) perBatch.set(bag.batchId, (acc = { num: 0, den: 0 }));
    acc.num += m * bag.mean;
    acc.den += m;
  }
  const out = new Map();
  for (const [batchId, acc] of perBatch) {
    if (acc.den > 0) out.set(batchId, { value: acc.num / acc.den, mass: acc.den });
  }
  return out;
}

export function massWeightedScore(cups, massByBag, massByBatch) {
  const bags = bagStats(cups);
  const perBatch = batchMassWeightedValue(bags, massByBag);
  let num = 0;
  let den = 0;
  for (const [batchId, b] of perBatch) {
    const m = massByBatch.get(batchId);
    if (!Number.isFinite(m) || m <= 0) continue;
    num += m * b.value;
    den += m;
  }
  return den > 0 ? num / den : NaN;
}

export function equalBatchScore(cups) {
  const stats = [...batchStats(cups).values()].map((s) => s.mean).filter(Number.isFinite);
  return mean(stats);
}

export function shrunkMean(meanScore, nCups, prior, k = 3) {
  if (!Number.isFinite(meanScore)) return prior;
  return (nCups * meanScore + k * prior) / (nCups + k);
}

// Decompose the gap between the flat cup-weighted panel score and the
// mass-weighted correction. contribution_i = (cupShare_i - massShare_i) *
// (cupMean_i - corrected). Positive contributions are batches whose surplus
// cups inflate the panel; the largest is the inflation culprit.
export function attributeInflation(cups, massByBatch, corrected) {
  const stats = batchStats(cups);
  const totalCups = sum([...stats.values()].map((s) => s.nCups));
  let totalMass = 0;
  for (const batchId of stats.keys()) {
    const m = massByBatch.get(batchId);
    if (Number.isFinite(m) && m > 0) totalMass += m;
  }
  const rows = [];
  for (const [batchId, st] of stats) {
    const m = massByBatch.get(batchId);
    const cupShare = totalCups ? st.nCups / totalCups : 0;
    const massShare = totalMass > 0 && Number.isFinite(m) && m > 0 ? m / totalMass : 0;
    const leverage = cupShare - massShare;
    const contribution = leverage * (st.mean - corrected);
    rows.push({
      batchId,
      nCups: st.nCups,
      mean: round(st.mean, 4),
      cupShare: round(cupShare, 6),
      massShare: round(massShare, 6),
      leverage: round(leverage, 6),
      contribution: round(contribution, 6),
    });
  }
  rows.sort((a, b) => b.contribution - a.contribution);
  const naive = cupWeightedScore(cups);
  const bias = Number.isFinite(naive) && Number.isFinite(corrected) ? naive - corrected : NaN;
  const explained = sum(rows.map((r) => r.contribution));
  return {
    corrected: round(corrected, 4),
    naive: round(naive, 4),
    bias: round(bias, 4),
    residual: round(bias - explained, 6),
    totalCups,
    totalMass: round(totalMass, 3),
    culprit: rows.length ? rows[0].batchId : null,
    rows,
  };
}

export function panelSummary(cups, massByBag, massByBatch) {
  const corrected = massWeightedScore(cups, massByBag, massByBatch);
  const attribution = attributeInflation(cups, massByBatch, corrected);
  const bags = bagStats(cups);
  const perBatch = batchMassWeightedValue(bags, massByBag);
  const cupStats = batchStats(cups);
  const batches = [...cupStats.values()].map((s) => {
    const mb = perBatch.get(s.batchId);
    return {
      batchId: s.batchId,
      nCups: s.nCups,
      cupMean: round(s.mean, 4),
      flavorValue: round(mb ? mb.value : s.mean, 4),
      credibleValue: round(shrunkMean(mb ? mb.value : s.mean, s.nCups, s.mean, 3), 4),
      representedMassG: round(massByBatch.get(s.batchId) ?? 0, 3),
    };
  });
  batches.sort((a, b) => b.flavorValue - a.flavorValue);
  return {
    corrected: attribution.corrected,
    naive: attribution.naive,
    bias: attribution.bias,
    equalBatch: round(equalBatchScore(cups), 4),
    totalCups: attribution.totalCups,
    totalMassG: attribution.totalMass,
    culprit: attribution.culprit,
    batches,
    attribution: attribution.rows,
  };
}
