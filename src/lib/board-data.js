import { createLedger, reconcile, sealedRecompute } from "./ledger.js";
import { panelSummary } from "./score.js";
import { demoDataset } from "../../scripts/dataset.js";
import { buildAcceptanceBoard } from "../../scripts/acceptance-scenario.js";

const data = demoDataset();
const ledger = createLedger(data.entries);

export function boardData(entries = ledger.entries) {
  const recon = reconcile(entries);
  const cups = entries
    .filter((e) => e.kind === "cup")
    .map((e) => ({ id: e.cupId, cupId: e.cupId, bagId: e.bagId, batchId: e.batchId, score: e.score }));
  const summary = panelSummary(cups, recon.massByBag, recon.massByBatch);
  const sealed = sealedRecompute(entries, "BAG-REF");
  return {
    seed: data.seed,
    totals: recon.totals,
    summary,
    rows: recon.rows,
    heldForReweigh: recon.heldForReweigh,
    sealed,
    acceptance: buildAcceptanceBoard(),
    counts: {
      batches: recon.rows.length,
      reconciled: recon.rows.filter((r) => r.status === "reconciled").length,
      held: recon.rows.filter((r) => r.needsReweigh).length,
      duplicateRecounts: recon.rows.reduce((s, r) => s + r.duplicateRecounts.length, 0),
    },
  };
}
