import { makeTrial } from "./trial.js";

// A fixed demo panel: the randomized trial generator, plus a sealed reference
// bag and a blind (unweighed) batch so the UI can show every reconciliation
// state at once.
export function demoDataset() {
  const trial = makeTrial(20261211);

  const entries = [
    ...trial.entries,
    { kind: "lot", batchId: "REF-SEALED", name: "sealed reference", flavor: "chocolate", declaredNetWeightG: 360 },
    { kind: "bag", bagId: "BAG-REF", batchId: "REF-SEALED", sealedNetWeightG: 360, sealedCupScores: [88.5, 90.2, 89.1] },
    { kind: "weigh", bagId: "BAG-REF", weightG: 360, scaleId: "S2", weighGroup: "ref" },
    { kind: "cup", cupId: "ref-0", bagId: "BAG-REF", batchId: "REF-SEALED", score: 89.0, drawWeightG: 12 },
    { kind: "cup", cupId: "ref-1", bagId: "BAG-REF", batchId: "REF-SEALED", score: 89.4, drawWeightG: 12 },
    { kind: "cup", cupId: "ref-2", bagId: "BAG-REF", batchId: "REF-SEALED", score: 90.1, drawWeightG: 12 },

    // A batch seen only as blind cups: no weighing, so it waits for re-weigh.
    { kind: "cup", cupId: "blind-0", bagId: "BAG-BLIND", batchId: "LOT-BLIND", score: 74.2, drawWeightG: 12 },
    { kind: "cup", cupId: "blind-1", bagId: "BAG-BLIND", batchId: "LOT-BLIND", score: 76.0, drawWeightG: 12 },

    // A bag re-weighed on a second scale: credited once.
    {
      kind: "reweigh",
      bagId: trial.entries.find((e) => e.kind === "bag").bagId,
      weightG: trial.entries.find((e) => e.kind === "bag").sealedNetWeightG + 0.2,
      scaleId: "S2",
      weighGroup: "cross",
    },
  ];

  return { seed: trial.seed, entries, truth: trial.batches };
}
