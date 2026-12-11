import test from "node:test";
import assert from "node:assert/strict";
import { createLedger, reconcile } from "../src/lib/ledger.js";

function lot(batchId, extra = {}) {
  return { kind: "lot", batchId, name: batchId, flavor: "cocoa", ...extra };
}
function bag(bagId, batchId, sealedNetWeightG, extra = {}) {
  return { kind: "bag", bagId, batchId, sealedNetWeightG, ...extra };
}
function weigh(bagId, weightG, scaleId, extra = {}) {
  return { kind: "weigh", bagId, weightG, scaleId, ...extra };
}
function cup(cupId, bagId, batchId, score, extra = {}) {
  return { kind: "cup", cupId, bagId, batchId, score, drawWeightG: 12, ...extra };
}

test("cross-scale recount of one bag is credited once", () => {
  const entries = [
    lot("A", { declaredNetWeightG: 500 }),
    bag("B1", "A", 500),
    weigh("B1", 500.0, "S1"),
    // A second scale re-weighs the same physical bag: same bagId, within tolerance.
    weigh("B1", 500.3, "S2"),
    cup("C1", "B1", "A", 86),
    cup("C2", "B1", "A", 88),
  ];
  const r = reconcile(entries);
  const row = r.rows.find((x) => x.batchId === "A");
  assert.equal(row.status, "reconciled");
  assert.equal(row.weighedNetWeightG, 500.3, "credited once, latest reading");
  assert.equal(row.duplicateRecounts.length, 1);
  assert.equal(r.totals.weighedNetWeightG, 500.3);
});

test("a genuinely added bag is credited in full even with a new flavor", () => {
  const entries = [
    lot("A", { declaredNetWeightG: 1000, flavor: "cocoa" }),
    bag("B1", "A", 500),
    weigh("B1", 500, "S1"),
    // Second real bag: distinct bagId, distinct flavor, credited fully.
    bag("B2", "A", 500, { flavor: "citrus" }),
    weigh("B2", 500, "S1"),
    cup("C1", "B1", "A", 84),
    cup("C2", "B2", "A", 92),
  ];
  const r = reconcile(entries);
  const row = r.rows.find((x) => x.batchId === "A");
  assert.equal(row.status, "reconciled");
  assert.equal(row.weighedNetWeightG, 1000);
  assert.equal(row.nBags, 2);
  assert.deepEqual(row.flavors, ["citrus", "cocoa"]);
  assert.equal(r.totals.weighedNetWeightG, 1000);
  assert.equal(r.totals.certifiedNetWeightG, 1000);
});

test("score, weighed total and retained sample resolve from one evidence digest", () => {
  const entries = [
    lot("A", { declaredNetWeightG: 500 }),
    bag("B1", "A", 500),
    weigh("B1", 500, "S1"),
    cup("C1", "B1", "A", 86),
    cup("C2", "B1", "A", 87),
  ];
  const first = reconcile(entries);
  const row1 = first.rows.find((x) => x.batchId === "A");
  // Adding an unrelated batch must not change A's evidence digest.
  const second = reconcile([
    ...entries,
    lot("Z", { declaredNetWeightG: 300 }),
    bag("BZ", "Z", 300),
    weigh("BZ", 300, "S1"),
    cup("CZ", "BZ", "Z", 70),
  ]);
  const row2 = second.rows.find((x) => x.batchId === "A");
  assert.equal(row1.evidenceDigest, row2.evidenceDigest);
  // Retained sample = credited net weight minus all cup draw.
  assert.equal(row1.retainedSampleG, 500 - 24);
});

test("a bag that cannot be weight-reconciled is held for re-weigh, but blind cups still score", () => {
  const entries = [
    lot("A", { declaredNetWeightG: 500 }),
    bag("B1", "A", 500),
    weigh("B1", 420, "S1"), // 16% under declared: beyond tolerance
    cup("C1", "B1", "A", 88),
    // A batch seen only as blind cups, no weighing at all.
    cup("C2", "BX", "BLIND", 75),
  ];
  const r = reconcile(entries);
  const a = r.rows.find((x) => x.batchId === "A");
  const blind = r.rows.find((x) => x.batchId === "BLIND");
  assert.equal(a.status, "held_variance");
  assert.equal(a.needsReweigh, true);
  assert.ok(r.heldForReweigh.includes("A"));
  assert.equal(a.style, "weight");
  assert.equal(blind.status, "awaiting_weigh");
  assert.equal(blind.style, "blind_cup");
  assert.equal(blind.flavorValue, 75);
  // Only the blind cup is usable for the score; A's cups wait on weight.
  assert.equal(r.totals.nCertifiedCups, 0);
  assert.equal(r.totals.nBlindCups, 2);
});

test("conflicting weighings on one bag are held, not silently averaged", () => {
  const entries = [
    lot("A", { declaredNetWeightG: 500 }),
    bag("B1", "A", 500),
    weigh("B1", 500, "S1"),
    weigh("B1", 470, "S2"), // same bag, far outside tolerance
    cup("C1", "B1", "A", 86),
  ];
  const r = reconcile(entries);
  const a = r.rows.find((x) => x.batchId === "A");
  assert.equal(a.status, "held_conflict");
  assert.equal(a.needsReweigh, true);
  assert.ok(r.heldForReweigh.includes("A"));
});
