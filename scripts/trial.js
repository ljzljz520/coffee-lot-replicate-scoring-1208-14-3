import { createLedger, reconcile } from "../src/lib/ledger.js";
import { massWeightedScore, cupWeightedScore, panelSummary } from "../src/lib/score.js";

// Deterministic PRNG so the 300-trial certification is reproducible.
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FLAVORS = [
  "cocoa", "citrus", "floral", "nutty", "caramel", "berry",
  "jasmine", "molasses", "stonefruit", "herbal", "honey", "clove",
];

function pick(rand, arr) {
  return arr[Math.floor(rand() * arr.length)];
}

// Build one randomized 24-batch panel. Every batch is split into cups, but
// high-scoring batches get systematically more cups (up to 4x), which is what
// distorts a naive cup-weighted score.
export function makeTrial(seed) {
  const rand = rng(seed);
  const star = Math.floor(rand() * 24);
  const batches = [];
  for (let i = 0; i < 24; i++) {
    const isStar = i === star;
    const quality = isStar ? 92 + rand() * 5 : 78 + rand() * 11;
    const bagCount = 1 + Math.floor(rand() * 3);
    const cupsPerBag = 1 + Math.floor(rand() * 3);
    const baseBoost = Math.round(((quality - 78) / 16) * 8);
    const extraCups = baseBoost + (isStar ? 8 + Math.floor(rand() * 6) : 0);
    batches.push({
      batchId: `LOT-${String(i).padStart(2, "0")}`,
      name: `lot ${i}`,
      flavor: pick(rand, FLAVORS),
      quality,
      bagCount,
      cupsPerBag,
      extraCups,
      bagMassG: 250 + Math.floor(rand() * 600),
    });
  }

  const entries = [];
  let bagSeq = 0;
  let cupSeq = 0;
  const allScores = [];

  for (const b of batches) {
    entries.push({
      kind: "lot",
      batchId: b.batchId,
      name: b.name,
      flavor: b.flavor,
      declaredNetWeightG: b.bagCount * b.bagMassG,
    });

    const totalCups = b.bagCount * b.cupsPerBag + b.extraCups;
    const totalDraw = 12 * totalCups;

    for (let k = 0; k < b.bagCount; k++) {
      const bagId = `BAG-${bagSeq++}`;
      // Each bag is weighed at its physical net weight; draw is separate, so a
      // positive retained sample remains after cupping.
      const net = b.bagMassG + (rand() - 0.5) * 0.4;
      entries.push({ kind: "bag", bagId, batchId: b.batchId, sealedNetWeightG: net });
      entries.push({ kind: "weigh", bagId, weightG: net, scaleId: "S1", weighGroup: `g${bagId}` });
    }

    const cupsHere = Math.floor(totalCups / b.bagCount);
    let cupsLeft = totalCups;
    for (let k = 0; k < b.bagCount; k++) {
      const bagId = `BAG-${bagSeq - b.bagCount + k}`;
      const take = k === b.bagCount - 1 ? cupsLeft : cupsHere;
      cupsLeft -= take;
      for (let j = 0; j < take; j++) {
        const noise = (rand() - 0.5) * 1.5;
        const score = Math.max(60, Math.min(100, b.quality + noise));
        allScores.push(score);
        entries.push({
          kind: "cup",
          cupId: `cup-${cupSeq++}`,
          bagId,
          batchId: b.batchId,
          score: Math.round(score * 10) / 10,
          drawWeightG: 12,
        });
      }
    }
  }

  return { seed, batches, entries };
}

// Ground-truth mass-weighted panel computed directly from the generator's
// latent qualities and bag masses, independent of any estimator.
export function truthScore(trial) {
  let num = 0;
  let den = 0;
  for (const b of trial.batches) {
    const mass = b.bagCount * b.bagMassG;
    num += mass * b.quality;
    den += mass;
  }
  return num / den;
}

// The batch deliberately given the most surplus cups alongside a high true
// quality is the planted culprit for a trial.
export function plantedCulprit(trial) {
  let best = null;
  for (const b of trial.batches) {
    if (!best) { best = b; continue; }
    const score = b.extraCups * (b.quality - 78);
    const bestScore = best.extraCups * (best.quality - 78);
    if (score > bestScore) best = b;
  }
  return best.batchId;
}

// Run one trial through the real ledger + scoreboard.
// Re-partition the same bag mass into more/fewer cups without changing what
// each bag is worth. `multByBatch` scales how many cups a batch yields; extra
// cups repeat the bag's existing measurements, so bag-level means are held
// fixed and only the cup-count weighting changes.
export function repartitionCups(trial, multByBatch) {
  const out = [];
  for (const e of trial.entries) {
    if (e.kind !== "cup") continue;
    const mult = multByBatch(e.batchId) ?? 1;
    for (let r = 0; r < mult; r++) {
      out.push({ ...e, cupId: `${e.cupId}#${r}` });
    }
  }
  return out;
}

export function scoreCups(cups, recon) {
  return {
    corrected: massWeightedScore(cups, recon.massByBag, recon.massByBatch),
    naive: cupWeightedScore(cups),
  };
}

export function scoreTrial(trial) {
  const ledger = createLedger(trial.entries);
  const recon = reconcile(ledger.entries);
  const cups = ledger.entries
    .filter((e) => e.kind === "cup")
    .map((e) => ({ id: e.cupId, cupId: e.cupId, bagId: e.bagId, batchId: e.batchId, score: e.score }));
  const summary = panelSummary(cups, recon.massByBag, recon.massByBatch);
  return { recon, summary, cups, truth: truthScore(trial) };
}
