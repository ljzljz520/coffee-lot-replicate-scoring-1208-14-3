import { fnv1a, groupBy, isFiniteNumber, mean, round, sum } from "./util.js";

// Evidence record kinds:
//   lot    { batchId, name, flavor, declaredNetWeightG }
//   bag    { bagId, batchId, sealedNetWeightG?, sealedCupScores?, flavor? }
//   weigh  { bagId, weightG, scaleId, weighGroup? }
//   reweigh{ bagId, weightG, scaleId, weighGroup, reweighOf }
//   cup    { cupId, bagId, batchId, score, drawWeightG, flavor? }
//
// A duplicate cross-scale recount shares a bagId and lands within weighing
// tolerance of an existing reading, so it collapses to one credit. A genuinely
// added bag has a new bagId and is credited in full even when its flavor
// differs from the lot's.

const DUP_ABS_G = 0.5;
const DUP_REL = 0.002;
const REC_ABS_G = 2;
const REC_REL = 0.005;

export function createLedger(initial = []) {
  const entries = [];
  let seq = 0;
  const append = (e) => {
    const rec = { ...e };
    if (rec.seq == null) rec.seq = seq;
    if (rec.id == null) rec.id = `e${rec.seq}`;
    seq = Math.max(seq, rec.seq) + 1;
    entries.push(rec);
    return rec;
  };
  for (const e of initial) append(e);
  return {
    entries,
    append,
    appendMany(list) {
      return list.map(append);
    },
    snapshot() {
      return entries.map((e) => ({ ...e }));
    },
  };
}

function weighTolerance(a, b) {
  return Math.max(DUP_ABS_G, DUP_REL * Math.max(a, b));
}

function recTolerance(declared) {
  return Math.max(REC_ABS_G, REC_REL * Math.abs(declared));
}

export function resolveBags(entries) {
  const bags = new Map();
  for (const e of entries) {
    if (e.kind !== "bag") continue;
    bags.set(e.bagId, {
      bagId: e.bagId,
      batchId: e.batchId,
      sealedNetWeightG: e.sealedNetWeightG ?? null,
      sealedCupScores: e.sealedCupScores ? [...e.sealedCupScores] : null,
      flavor: e.flavor ?? null,
      weighs: [],
      canonical: null,
      creditedG: null,
      status: "awaiting_weigh",
      duplicates: [],
      conflicts: [],
    });
  }
  const weighs = entries.filter((e) => e.kind === "weigh" || e.kind === "reweigh");
  for (const w of weighs) {
    const bag = bags.get(w.bagId);
    if (bag) bag.weighs.push(w);
  }
  for (const bag of bags.values()) {
    collapseWeighings(bag);
  }
  return bags;
}

function collapseWeighings(bag) {
  const sorted = [...bag.weighs].sort((a, b) => a.seq - b.seq);
  let canonical = null;
  for (const w of sorted) {
    if (!isFiniteNumber(w.weightG) || w.weightG <= 0) {
      bag.conflicts.push({ entryId: w.id, reason: "invalid_weight" });
      continue;
    }
    if (!canonical) {
      canonical = w;
      continue;
    }
    const tol = weighTolerance(w.weightG, canonical.weightG);
    const delta = w.weightG - canonical.weightG;
    if (Math.abs(delta) <= tol) {
      bag.duplicates.push({
        keptEntryId: canonical.id,
        duplicateEntryId: w.id,
        deltaG: round(delta, 3),
        scaleId: w.scaleId ?? null,
      });
      // The newer reading supersedes, but the bag is still credited once.
      canonical = w;
    } else {
      bag.conflicts.push({
        entryId: w.id,
        againstEntryId: canonical.id,
        deltaG: round(delta, 3),
      });
    }
  }
  if (bag.conflicts.length) {
    bag.status = "conflict";
    bag.creditedG = null;
  } else if (canonical) {
    bag.canonical = canonical;
    bag.creditedG = canonical.weightG;
    bag.status = "weighed";
  } else if (bag.sealedNetWeightG != null) {
    bag.status = "sealed";
    bag.creditedG = bag.sealedNetWeightG;
  }
}

export function resolveCups(entries) {
  return entries
    .filter((e) => e.kind === "cup" && isFiniteNumber(e.score))
    .map((e) => ({
      id: e.id,
      cupId: e.cupId ?? e.id,
      bagId: e.bagId ?? null,
      batchId: e.batchId,
      score: e.score,
      drawWeightG: isFiniteNumber(e.drawWeightG) ? e.drawWeightG : 0,
      flavor: e.flavor ?? null,
    }));
}

function digest(ids) {
  return fnv1a([...ids].sort().join(","));
}

export function reconcile(entries, opts = {}) {
  const cupList = resolveCups(entries);
  const bags = resolveBags(entries);
  const lots = new Map();
  for (const e of entries) {
    if (e.kind === "lot") lots.set(e.batchId, e);
  }
  // Batches seen only through bags/cups still need a row.
  const batchIds = new Set([...lots.keys()]);
  for (const b of bags.values()) batchIds.add(b.batchId);
  for (const c of cupList) batchIds.add(c.batchId);

  const cupsByBatch = groupBy(cupList, (c) => c.batchId);
  const bagsByBatch = groupBy([...bags.values()], (b) => b.batchId);

  const rows = [];
  let weighedTotalG = 0;
  let certifiedTotalG = 0;
  let retainedTotalG = 0;

  for (const batchId of batchIds) {
    const lot = lots.get(batchId);
    const batchBags = bagsByBatch.get(batchId) ?? [];
    const cups = cupsByBatch.get(batchId) ?? [];
    const evidenceIds = [];
    const duplicateRecounts = [];
    const conflicts = [];
    let creditedG = 0;
    let hasWeight = false;
    let hasConflict = false;

    for (const bag of batchBags) {
      evidenceIds.push(bag.bagId);
      for (const w of bag.weighs) evidenceIds.push(w.id);
      if (bag.creditedG != null) {
        creditedG += bag.creditedG;
        hasWeight = true;
        weighedTotalG += bag.creditedG;
      }
      if (bag.status === "conflict") hasConflict = true;
      for (const d of bag.duplicates) duplicateRecounts.push({ bagId: bag.bagId, ...d });
      for (const c of bag.conflicts) conflicts.push({ bagId: bag.bagId, ...c });
    }

    const declaredG = lot?.declaredNetWeightG ?? 0;
    const varianceG = hasWeight ? creditedG - declaredG : null;
    let status;
    if (hasConflict) status = "held_conflict";
    else if (!hasWeight) status = "awaiting_weigh";
    else if (Math.abs(varianceG) <= recTolerance(declaredG)) status = "reconciled";
    else status = "held_variance";

    const reconciled = status === "reconciled";
    if (reconciled) certifiedTotalG += creditedG;

    const scores = cups.map((c) => c.score);
    const nCups = scores.length;
    const drawTotalG = sum(cups.map((c) => c.drawWeightG));
    for (const c of cups) evidenceIds.push(c.id);

    const flavors = new Set();
    if (lot?.flavor) flavors.add(lot.flavor);
    for (const b of batchBags) if (b.flavor) flavors.add(b.flavor);
    for (const c of cups) if (c.flavor) flavors.add(c.flavor);

    const retainedG = hasWeight ? creditedG - drawTotalG : null;
    if (reconciled && retainedG != null) retainedTotalG += Math.max(0, retainedG);

    rows.push({
      batchId,
      name: lot?.name ?? batchId,
      flavor: lot?.flavor ?? null,
      flavors: [...flavors].sort(),
      style: hasWeight ? "weight" : "blind_cup",
      status,
      needsReweigh: !reconciled,
      declaredNetWeightG: round(declaredG, 3),
      weighedNetWeightG: round(creditedG, 3),
      varianceG: varianceG == null ? null : round(varianceG, 3),
      nBags: batchBags.length,
      nCups,
      flavorValue: nCups ? round(mean(scores), 4) : null,
      cupMin: nCups ? round(Math.min(...scores), 4) : null,
      cupMax: nCups ? round(Math.max(...scores), 4) : null,
      drawTotalG: round(drawTotalG, 3),
      retainedSampleG: retainedG == null ? null : round(retainedG, 3),
      duplicateRecounts,
      conflicts,
      evidenceDigest: digest(evidenceIds),
    });
  }

  rows.sort((a, b) => a.batchId.localeCompare(b.batchId));

  const massByBatch = new Map();
  const massByBag = new Map();
  for (const bag of bags.values()) {
    if (bag.status !== "weighed" && bag.status !== "sealed") continue;
    if (!isFiniteNumber(bag.creditedG) || bag.creditedG <= 0) continue;
    massByBag.set(bag.bagId, bag.creditedG);
  }
  for (const r of rows) {
    if (r.status === "reconciled" && r.weighedNetWeightG > 0) {
      massByBatch.set(r.batchId, r.weighedNetWeightG);
    }
  }

  const certifiedCups = cupList.filter((c) => massByBatch.has(c.batchId));
  const blindCups = cupList.filter((c) => !massByBatch.has(c.batchId));

  return {
    rows,
    massByBatch,
    massByBag,
    certifiedCups,
    blindCups,
    totals: {
      declaredNetWeightG: round(sum(rows.map((r) => r.declaredNetWeightG)), 3),
      weighedNetWeightG: round(weighedTotalG, 3),
      certifiedNetWeightG: round(certifiedTotalG, 3),
      retainedSampleG: round(retainedTotalG, 3),
      nCups: cupList.length,
      nCertifiedCups: certifiedCups.length,
      nBlindCups: blindCups.length,
    },
    heldForReweigh: rows.filter((r) => r.needsReweigh).map((r) => r.batchId),
  };
}

// Independent recompute of a sealed, pre-calibrated reference bag: its
// contribution is derived only from the sealed net weight and the sealed cup
// scores, then compared against the same contribution derived from live
// ledger weighings and cup entries.
export function sealedRecompute(entries, bagId) {
  const bags = resolveBags(entries);
  const cupList = resolveCups(entries);
  const target = bags.get(bagId);
  if (!target) throw new Error(`unknown sealed bag: ${bagId}`);
  if (target.sealedNetWeightG == null || !target.sealedCupScores?.length) {
    throw new Error(`bag ${bagId} is not a sealed reference`);
  }

  // Base panel: everything certified except this bag.
  const baseMass = new Map();
  for (const bag of bags.values()) {
    if (bag.bagId === bagId) continue;
    if (bag.status === "weighed" || bag.status === "sealed") {
      baseMass.set(bag.batchId, (baseMass.get(bag.batchId) ?? 0) + bag.creditedG);
    }
  }
  const baseCups = cupList.filter((c) => c.bagId !== bagId && baseMass.has(c.batchId));
  const base = massWeightedPanel(baseCups, baseMass);

  const ledgerCups = cupList.filter((c) => c.bagId === bagId);
  const ledgerMass = new Map(baseMass);
  if (target.creditedG != null) {
    ledgerMass.set(target.batchId, (ledgerMass.get(target.batchId) ?? 0) + target.creditedG);
  }
  const ledger = massWeightedPanel([...baseCups, ...ledgerCups], ledgerMass);

  const sealedMass = new Map(baseMass);
  sealedMass.set(target.batchId, (sealedMass.get(target.batchId) ?? 0) + target.sealedNetWeightG);
  const sealedCups = target.sealedCupScores.map((s, i) => ({
    id: `${bagId}-sealed-${i}`,
    cupId: `${bagId}-sealed-${i}`,
    batchId: target.batchId,
    bagId,
    score: s,
    drawWeightG: 0,
  }));
  const sealedPanel = massWeightedPanel([...baseCups, ...sealedCups], sealedMass);

  const ledgerIncrement = ledger - base;
  const sealedIncrement = sealedPanel - base;
  return {
    bagId,
    batchId: target.batchId,
    sealedNetWeightG: round(target.sealedNetWeightG, 3),
    ledgerNetWeightG: target.creditedG == null ? null : round(target.creditedG, 3),
    sealedCupMean: round(mean(target.sealedCupScores), 4),
    baseScore: round(base, 4),
    ledgerScore: round(ledger, 4),
    sealedScore: round(sealedPanel, 4),
    ledgerIncrement: round(ledgerIncrement, 4),
    sealedIncrement: round(sealedIncrement, 4),
    delta: round(Math.abs(ledgerIncrement - sealedIncrement), 4),
  };
}

function massWeightedPanel(cups, massByBatch) {
  const byBatch = groupBy(cups, (c) => c.batchId);
  let num = 0;
  let den = 0;
  for (const [batchId, list] of byBatch) {
    const m = massByBatch.get(batchId);
    if (!isFiniteNumber(m) || m <= 0) continue;
    const scores = list.map((c) => c.score).filter(isFiniteNumber);
    if (!scores.length) continue;
    num += m * mean(scores);
    den += m;
  }
  return den > 0 ? num / den : 0;
}
