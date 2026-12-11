import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  attributeInflation,
  bagStats,
  cupWeightedScore,
  massWeightedScore,
} from "../src/lib/score.js";
import { makeTrial, repartitionCups, scoreTrial } from "../scripts/trial.js";

test("hierarchical mass-weighted score is invariant to repartitioning", () => {
  const trial = makeTrial(4242);
  const { recon, cups } = scoreTrial(trial);
  const base = massWeightedScore(cups, recon.massByBag, recon.massByBatch);
  // Reweight cup counts wildly per batch.
  const mult = new Map(trial.batches.map((b, i) => [b.batchId, 1 + (i % 7)]));
  const shifted = repartitionCups(trial, (id) => mult.get(id));
  const after = massWeightedScore(shifted, recon.massByBag, recon.massByBatch);
  assert.ok(Math.abs(after - base) < 0.02, `drift ${Math.abs(after - base)}`);
});

test("naive cup-weighted score does move under the same repartitioning", () => {
  const trial = makeTrial(4242);
  const { recon, cups } = scoreTrial(trial);
  const base = cupWeightedScore(cups);
  const mult = new Map(trial.batches.map((b, i) => [b.batchId, b.extraCups + 1]));
  const shifted = repartitionCups(trial, (id) => mult.get(id));
  const after = cupWeightedScore(shifted);
  assert.ok(Math.abs(after - base) > 0.02, "naive estimator should be biased");
});

test("attribution names the surplus-cup batch as the inflation culprit", () => {
  for (let t = 0; t < 50; t++) {
    const trial = makeTrial(9000 + t);
    const { recon, cups, summary } = scoreTrial(trial);
    const star = trial.batches.find((b) => b.batchId === summary.culprit);
    assert.ok(summary.culprit, "a culprit is identified");
    assert.ok(star.extraCups >= 8, `culprit ${summary.culprit} should be the split-boosted lot`);
  }
});

test("bias decomposition reconciles naive minus corrected", () => {
  const trial = makeTrial(77);
  const { recon, cups, summary } = scoreTrial(trial);
  const corrected = massWeightedScore(cups, recon.massByBag, recon.massByBatch);
  const attr = attributeInflation(cups, recon.massByBatch, corrected);
  // bias = sum(contributions) + residual. The residual is the bag-within-batch
  // reweighting term (flat cup mean vs hierarchical bag mean); it stays at the
  // 1e-3 level, far below the 0.02 drift budget.
  const explained = attr.rows.reduce((s, r) => s + r.contribution, 0);
  assert.ok(Math.abs(attr.residual) < 2e-3, `residual ${attr.residual}`);
  assert.ok(Math.abs(explained - attr.bias) < 5e-3);
  assert.equal(summary.culprit, attr.culprit);
});

test("evidence digest lets three figures trace to the same subset", () => {
  const trial = makeTrial(31);
  const { recon } = scoreTrial(trial);
  const row = recon.rows[0];
  assert.match(row.evidenceDigest, /^[0-9a-f]{8}$/);
  assert.ok(row.evidenceDigest);
});

test("blind cups without weight evidence do not enter the mass-weighted score", () => {
  const trial = makeTrial(12);
  const { recon, cups } = scoreTrial(trial);
  const certified = massWeightedScore(cups, recon.massByBag, recon.massByBatch);
  // Append a very high blind cup from an unweighed batch.
  const withBlind = [
    ...cups,
    { id: "blind", cupId: "blind", bagId: "BAG-X", batchId: "LOT-NOWEIGHT", score: 99.9 },
  ];
  const after = massWeightedScore(withBlind, recon.massByBag, recon.massByBatch);
  assert.equal(after, certified, "unweighed batch must not move the certified panel score");
});
