import test from "node:test";
import assert from "node:assert/strict";
import {
  CALIBER,
  isOffFlavorText,
  offFlavorFromRecord,
  adjudicateBags,
  bagDefectRate,
  cupDefectRate,
  checkRecupStability,
  appendIndependentBadBags,
  calibrateAgainstInventory,
  reconcileReweighs,
  attributeBagDefectInflation,
  buildAcceptanceOrder,
  renderReceiptText,
  organizeSignoffs,
  buildSignoffCorpus,
  benchmarkSignoffs,
} from "../src/lib/acceptance.js";
import { runAcceptanceChecks } from "../scripts/acceptance-scenario.js";

function lot(batchId = "LOT-T", extra = {}) {
  return { kind: "lot", batchId, name: batchId, ...extra };
}
function bag(bagId, batchId = "LOT-T", extra = {}) {
  return { kind: "bag", bagId, batchId, sealedNetWeightG: 500, ...extra };
}
function weigh(bagId, weightG, kind = "weigh", extra = {}) {
  return { kind, bagId, weightG, scaleId: "S1", ...extra };
}
function cup(cupId, bagId, batchId = "LOT-T", extra = {}) {
  return { kind: "cup", cupId, bagId, batchId, score: 86, drawWeightG: 12, ...extra };
}

test("off-flavor signal understands the field shapes cupping exports use", () => {
  assert.equal(offFlavorFromRecord({ offFlavor: true }), true);
  assert.equal(offFlavorFromRecord({ off_flavor: true }), true);
  assert.equal(offFlavorFromRecord({ tainted: 1 }), true);
  assert.equal(offFlavorFromRecord({ verdict: "off_flavor" }), true);
  assert.equal(offFlavorFromRecord({ flavor: "杯测记录：有异味" }), true);
  assert.equal(offFlavorFromRecord({ note: "wet sack / moldy" }), true);
  assert.equal(offFlavorFromRecord({ tags: ["cocoa", "off-flavor"] }), true);
  assert.equal(offFlavorFromRecord({ defects: [{ type: "moldy" }] }), true);
  assert.equal(isOffFlavorText("无异味，杯体干净"), false);
  assert.equal(isOffFlavorText("no off-flavor detected"), false);
  assert.equal(offFlavorFromRecord({ offFlavor: false, flavor: "cocoa" }), false);
  assert.equal(offFlavorFromRecord({ flavor: "citrus" }), false);
});

test("one physical bag with five re-cups is counted exactly once at bag level", () => {
  const entries = [
    lot(),
    bag("B1", "LOT-T", { offFlavor: true }),
    weigh("B1", 500),
    cup("c1", "B1", "LOT-T", { offFlavor: true }),
    ...Array.from({ length: 5 }, (_, i) =>
      cup(`rc${i}`, "B1", "LOT-T", { offFlavor: true, recup: true, recupOf: "B1" })),
    bag("B2", "LOT-T", { offFlavor: false }),
    weigh("B2", 500),
    cup("c2", "B2", "LOT-T"),
  ];
  const rate = bagDefectRate(entries);
  assert.equal(rate.totalBags, 2);
  assert.equal(rate.badBags, 1);
  assert.equal(rate.rate, 0.5);
  const adj = adjudicateBags(entries);
  assert.equal(adj.get("B1").nEvidence, 6);
  assert.equal(adj.get("B1").nRecups, 5);
  // 朴素杯权口径把 6 杯坏样算成 6/7，显著虚高。
  assert.ok(cupDefectRate(entries).rate > 0.8);
});

test("adding 10 technical re-cups to the same bag moves the bag rate by at most 0.5 pp", () => {
  const entries = [
    lot("LOT-S"),
    ...Array.from({ length: 20 }, (_, i) => {
      const id = `B${String(i + 1).padStart(2, "0")}`;
      const bad = i === 0 || i === 19;
      return [
        bag(id, "LOT-S", { offFlavor: bad }),
        weigh(id, 400),
        cup(`c-${id}-1`, id, "LOT-S", { offFlavor: bad }),
      ];
    }).flat(),
  ];
  const result = checkRecupStability(entries, { bagId: "B01", extraCups: 10 });
  assert.equal(result.extraCups, 10);
  assert.equal(result.base.badBags, 2);
  assert.equal(result.after.badBags, 2);
  assert.equal(result.driftPp, 0);
  assert.ok(result.driftPp <= CALIBER.recupStabilityLimitPp);
  assert.equal(result.pass, true);
  // 同一批杯口径会被这 10 杯明显推动，反衬袋级不变量。
  assert.ok(result.naive.driftPp > CALIBER.recupStabilityLimitPp);
});

test("ten independent bad bags lift the estimate to within 1 pp of the physical count", () => {
  const entries = [
    lot("LOT-C"),
    ...Array.from({ length: 50 }, (_, i) => {
      const id = `B${String(i + 1).padStart(3, "0")}`;
      const bad = i < 5;
      return [bag(id, "LOT-C", { offFlavor: bad }), weigh(id, 300), cup(`c-${id}`, id, "LOT-C", { offFlavor: bad })];
    }).flat(),
  ];
  const before = bagDefectRate(entries);
  assert.equal(before.rate, 0.1);

  const swapped = appendIndependentBadBags(entries, 10, { batchId: "LOT-C" });
  assert.equal(swapped.addedBagIds.length, 10);
  assert.deepEqual(swapped.addedBagIds[0], "BAG-SWAP-01");
  assert.deepEqual(swapped.addedBagIds[9], "BAG-SWAP-10");
  // 每个新袋都是独立 bagId，没有和既有袋合并。
  const adj = adjudicateBags(swapped.records);
  for (const id of swapped.addedBagIds) assert.ok(adj.has(id));

  const inventory = { totalBags: 60, badBags: 15 };
  const cal = calibrateAgainstInventory(swapped.records, inventory, { baselineRate: before.rate });
  assert.equal(cal.estimateBags, 60);
  assert.equal(cal.estimateBadBags, 15);
  assert.equal(cal.errorPp, 0);
  assert.ok(cal.errorPp <= CALIBER.inventoryCalibrationLimitPp);
  assert.equal(cal.pass, true);
  assert.equal(cal.rose, true);

  const order = buildAcceptanceOrder(swapped.records, {
    batchId: "LOT-C",
    inventory,
    swappedInBagIds: swapped.addedBagIds,
  });
  for (const id of swapped.addedBagIds) {
    assert.ok(order.receipt.quarantineBagIds.includes(id), `receipt lists ${id} for quarantine`);
    assert.ok(order.receipt.rateDrivingBagIds.includes(id));
  }
  const text = renderReceiptText(order);
  for (const id of swapped.addedBagIds) assert.match(text, new RegExp(id));
  assert.match(text, /入库单/);
  assert.match(text, /直接隔离/);
});

test("reweigh reconciliation is per bag at the 10 g caliber", () => {
  const entries = [
    lot("LOT-W"),
    bag("B1", "LOT-W", { sealedNetWeightG: 500 }),
    weigh("B1", 500, "weigh"),
    weigh("B1", 509, "reweigh"), // +9 g within
    bag("B2", "LOT-W", { sealedNetWeightG: 500 }),
    weigh("B2", 500, "weigh"),
    weigh("B2", 510, "reweigh"), // exactly the 10 g boundary
    bag("B3", "LOT-W", { sealedNetWeightG: 500 }),
    weigh("B3", 500, "weigh"),
    weigh("B3", 510.5, "reweigh"), // over
  ];
  const r = reconcileReweighs(entries, { toleranceG: 10 });
  assert.equal(r.bags, 3);
  assert.equal(r.matched, 2);
  assert.equal(r.mismatched, 1);
  assert.equal(r.pass, false);
  const b3 = r.rows.find((x) => x.bagId === "B3");
  assert.equal(b3.withinTolerance, false);
  assert.equal(b3.deltaG, 10.5);
  const b2 = r.rows.find((x) => x.bagId === "B2");
  assert.equal(b2.withinTolerance, true);
});

test("bag-level inflation attribution names the repeated-cup bad bags", () => {
  const entries = [
    lot("LOT-A"),
    bag("HEAVY", "LOT-A", { offFlavor: true }),
    weigh("HEAVY", 500),
    ...Array.from({ length: 8 }, (_, i) => cup(`h${i}`, "HEAVY", "LOT-A", { offFlavor: true, recup: i >= 3 })),
    bag("PLAIN", "LOT-A", { offFlavor: false }),
    weigh("PLAIN", 500),
    cup("p1", "PLAIN", "LOT-A"),
  ];
  const attr = attributeBagDefectInflation(entries);
  assert.equal(attr.cupInflatedBagIds[0], "HEAVY");
  assert.ok(attr.inflationGapPp > 0);
  const heavy = attr.rows.find((r) => r.bagId === "HEAVY");
  assert.ok(heavy.excessContributionPp > 0);
});

test("sign-off organizer deduplicates uploads and accounts pairs by double", () => {
  const ndjson = [
    JSON.stringify({ kind: "signoff", signId: "S1", pairId: "P1", role: "sender", bagId: "B1" }),
    JSON.stringify({ kind: "signoff", signId: "S2", pairId: "P1", role: "receiver", bagId: "B1" }),
    JSON.stringify({ kind: "signoff", signId: "S1", pairId: "P1", role: "sender", bagId: "B1" }), // re-upload
    "{not json",
  ].join("\n");
  const s = organizeSignoffs(ndjson);
  assert.equal(s.inputRecords, 4);
  assert.equal(s.parsedRecords, 3);
  assert.equal(s.invalidRecords, 1);
  assert.equal(s.uniqueSignoffs, 2);
  assert.equal(s.duplicateSignRecords, 1);
  assert.equal(s.pairs.complete, 1);
});

test("100k sign-off records organize inside the 1.3 s budget with pair throughput", () => {
  const corpus = buildSignoffCorpus(CALIBER.signoffRecordCount);
  assert.equal(corpus.recordCount, 100_000);
  assert.equal(corpus.pairCount, 50_000);
  const r = benchmarkSignoffs({ n: CALIBER.signoffRecordCount, budgetMs: CALIBER.signoffBudgetMs });
  assert.equal(r.n, 100_000);
  assert.equal(r.pairs.complete, 50_000);
  assert.ok(r.elapsedMs <= CALIBER.signoffBudgetMs, `elapsed ${r.elapsedMs}ms > ${CALIBER.signoffBudgetMs}ms`);
  assert.equal(r.pass, true);
  assert.ok(r.recordsPerSec > 100_000);
});

test("canonical acceptance certification passes all four calibrated gates", () => {
  const result = runAcceptanceChecks();
  assert.equal(result.checks.length, 4);
  for (const c of result.checks) {
    assert.equal(c.pass, true, `${c.id}: ${c.detail}`);
  }
  assert.equal(result.allPass, true);

  const [stability, calibration, reweigh, signoff] = result.checks;
  assert.equal(stability.id, "recup-stability");
  assert.ok(result.stability.driftPp <= CALIBER.recupStabilityLimitPp);
  assert.equal(calibration.id, "bad-samples-calibration");
  assert.ok(result.calibration.errorPp <= CALIBER.inventoryCalibrationLimitPp);
  assert.equal(reweigh.id, "reweigh-90");
  assert.equal(result.reweigh.bags, CALIBER.reweighBagCount);
  assert.equal(result.reweigh.matched, CALIBER.reweighBagCount);
  assert.ok(result.reweigh.maxAbsDeltaG <= CALIBER.reweighToleranceG);
  assert.equal(signoff.id, "signoff-throughput");
  assert.ok(result.signoff.elapsedMs <= CALIBER.signoffBudgetMs);

  // 入库单上必须列全 16 个隔离袋，含换入的 10 个独立坏样袋号。
  const receipt = result.order.receipt;
  assert.equal(receipt.quarantineBagIds.length, 16);
  for (const id of result.meta.plantedBadBagIds) assert.ok(receipt.quarantineBagIds.includes(id));
  for (const id of result.order.receipt.swappedInBagIds) assert.ok(receipt.quarantineBagIds.includes(id));
});
