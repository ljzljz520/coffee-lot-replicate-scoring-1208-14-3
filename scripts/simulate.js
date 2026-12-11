import { createLedger, sealedRecompute } from "../src/lib/ledger.js";
import { makeTrial, plantedCulprit, repartitionCups, rng, scoreCups, scoreTrial } from "./trial.js";

// Certify the scoring board against three acceptance thresholds:
//  1. 24 known-composition batches, randomized 300x, surplus cups on the star
//     lot: the board must name that lot as the inflation culprit.
//  2. Repartition drift: |naive cup-weighted - mass-weighted| < 0.02.
//  3. Sealed reference bag added: |ledger increment - sealed recompute| < 0.03.

const TRIALS = Number(process.env.TRIALS ?? 300);
const DRIFT_LIMIT = 0.02;
const SEALED_LIMIT = 0.03;

function pct(n, d) {
  return d ? ((100 * n) / d).toFixed(1) + "%" : "n/a";
}

let culpritCaught = 0;
let driftPass = 0;
let maxDrift = 0;
let maxNaiveDrift = 0;
let sealedPass = 0;
let maxSealedDelta = 0;
const misses = [];

for (let t = 0; t < TRIALS; t++) {
  const trial = makeTrial(1000 + t);
  const { summary, recon, cups } = scoreTrial(trial);

  const culprit = plantedCulprit(trial);
  if (summary.culprit === culprit) culpritCaught++;
  else misses.push({ seed: trial.seed, want: culprit, got: summary.culprit });

  // Repartition invariance: roll additional cups onto random batches and
  // confirm the corrected panel score does not move.
  const rand = rng(trial.seed ^ 0x5eed);
  const mult = new Map();
  for (const b of trial.batches) mult.set(b.batchId, 1 + Math.floor(rand() * 4));
  const recountCups = repartitionCups(trial, (id) => mult.get(id));
  const base = scoreCups(cups, recon);
  const shifted = scoreCups(recountCups, recon);
  const drift = Math.abs(shifted.corrected - base.corrected);
  const naiveDrift = Math.abs(shifted.naive - base.naive);
  maxDrift = Math.max(maxDrift, drift);
  maxNaiveDrift = Math.max(maxNaiveDrift, naiveDrift);
  if (drift < DRIFT_LIMIT) driftPass++;

  // Add a fresh, pre-calibrated reference bag: sealed net weight and sealed cup
  // scores are on file, while the live ledger separately records a weighing and
  // fresh cup entries for the same bag. The two increments must agree.
  const refBatch = "REF-SEALED";
  const refBag = "BAG-REF-SEALED";
  const sealedNet = 340 + ((trial.seed * 7) % 90);
  const sealedCups = [88.5, 90.2, 89.1];
  const liveCups = [89.0, 89.4, 90.1];
  const withRef = [
    ...trial.entries,
    { kind: "lot", batchId: refBatch, name: "sealed reference", flavor: "chocolate", declaredNetWeightG: sealedNet },
    { kind: "bag", bagId: refBag, batchId: refBatch, sealedNetWeightG: sealedNet, sealedCupScores: sealedCups },
    { kind: "weigh", bagId: refBag, weightG: sealedNet, scaleId: "S2", weighGroup: "ref" },
    ...liveCups.map((s, i) => ({
      kind: "cup", cupId: `ref-cup-${i}`, bagId: refBag, batchId: refBatch, score: s, drawWeightG: 12,
    })),
  ];
  const sealed = sealedRecompute(withRef, refBag);
  const delta = Math.abs(sealed.ledgerIncrement - sealed.sealedIncrement);
  maxSealedDelta = Math.max(maxSealedDelta, delta);
  if (delta < SEALED_LIMIT) sealedPass++;
}

const ok1 = culpritCaught === TRIALS;
const ok2 = driftPass === TRIALS;
const ok3 = sealedPass === TRIALS;

console.log(`trials: ${TRIALS}\n`);
console.log(
  `1. culprit attribution   ${culpritCaught}/${TRIALS} (${pct(culpritCaught, TRIALS)})  ` +
    `→ ${ok1 ? "PASS" : "FAIL"}`,
);
console.log(
  `2. repartition drift     ${driftPass}/${TRIALS} under ${DRIFT_LIMIT}  ` +
    `(corrected max ${maxDrift.toExponential(2)}, naive max ${maxNaiveDrift.toFixed(4)})  ` +
    `→ ${ok2 ? "PASS" : "FAIL"}`,
);
console.log(
  `3. sealed recompute      ${sealedPass}/${TRIALS} under ${SEALED_LIMIT}  ` +
    `(max ${maxSealedDelta.toFixed(5)})  → ${ok3 ? "PASS" : "FAIL"}`,
);

if (misses.length) {
  console.log("\nsample misses:");
  for (const m of misses.slice(0, 8)) {
    console.log(`  seed ${m.seed}: planted ${m.want}, board said ${m.got}`);
  }
}

process.exitCode = ok1 && ok2 && ok3 ? 0 : 1;
