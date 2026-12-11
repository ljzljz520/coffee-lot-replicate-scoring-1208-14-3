import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rng } from "./trial.js";
import {
  CALIBER,
  appendIndependentBadBags,
  bagDefectRate,
  buildAcceptanceOrder,
  benchmarkSignoffs,
  checkRecupStability,
  calibrateAgainstInventory,
  reconcileReweighs,
  renderReceiptText,
} from "../src/lib/acceptance.js";

// 四个验收口径共用同一个确定性世界：
//   90 个实体袋 BAG-R001..R090 —— 同时承担「90 袋复磅对账」与异味率分母；
//   其中 6 袋 planted 异味袋，BAG-R007 已有 5 次复杯（故事里的「复杯五次」）；
//   验收项 1 再给 BAG-R007 追加 10 次技术复杯；
//   验收项 2 换入 10 袋独立坏样 BAG-SWAP-01..10，盘点值变为 100 袋 / 16 坏。

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SCENARIO_SEED = 20261211;
export const BATCH_ID = "LOT-ACC-20261211";
export const ORDER_NO = "YS-20261211-01";
export const RECEIPT_NO = "RK-20261211-01";
export const BASE_BAG_COUNT = CALIBER.reweighBagCount; // 90
export const PLANTED_BAD_INDICES = [6, 22, 40, 57, 72, 87]; // 0-based
export const HEAVY_RECUP_BAG_ID = "BAG-R007"; // index 6，已有 5 次复杯
export const STORY_RECUPS = 5;

const FLAVORS = ["cocoa", "citrus", "floral", "nutty", "caramel", "berry", "jasmine", "honey"];

export function buildAcceptanceScenario(seed = SCENARIO_SEED) {
  const rand = rng(seed);
  const entries = [];
  const plantedBadBagIds = PLANTED_BAD_INDICES.map((i) => `BAG-R${String(i + 1).padStart(3, "0")}`);

  let declaredTotalG = 0;
  const reweighDeltas = [];

  entries.push({
    kind: "lot",
    batchId: BATCH_ID,
    name: "2026-12-11 供豆验收批（90 袋复磅样本）",
    flavor: "mixed",
    declaredNetWeightG: 0, // 生成后回填
  });

  for (let i = 0; i < BASE_BAG_COUNT; i += 1) {
    const bagId = `BAG-R${String(i + 1).padStart(3, "0")}`;
    const bad = PLANTED_BAD_INDICES.includes(i);
    const net = 250 + Math.floor(rand() * 600);
    declaredTotalG += net;
    // 复磅偏差落在 [-9, +9] g，全部在 10 g 精度口径内。
    const delta = ((i * 13 + 5) % 19) - 9;
    reweighDeltas.push({ bagId, deltaG: delta });

    entries.push({
      kind: "bag",
      bagId,
      batchId: BATCH_ID,
      sealedNetWeightG: net,
      offFlavor: bad,
      flavor: bad ? "异味" : FLAVORS[i % FLAVORS.length],
    });
    entries.push({ kind: "weigh", bagId, batchId: BATCH_ID, weightG: net, scaleId: "S1", weighGroup: "first" });
    entries.push({
      kind: "reweigh",
      bagId,
      batchId: BATCH_ID,
      weightG: net + delta,
      scaleId: "S2",
      weighGroup: "recheck",
      reweighOf: bagId,
    });

    const cupsPerBag = 1 + Math.floor(rand() * 3);
    for (let j = 0; j < cupsPerBag; j += 1) {
      const quality = bad ? 70 + rand() * 10 : 80 + rand() * 12;
      const score = Math.round(Math.max(60, Math.min(100, quality + (rand() - 0.5) * 1.2)) * 10) / 10;
      entries.push({
        kind: "cup",
        cupId: `CUP-${bagId}-${j + 1}`,
        bagId,
        batchId: BATCH_ID,
        score,
        drawWeightG: 12,
        offFlavor: bad,
        flavor: bad ? "异味" : FLAVORS[(i + j) % FLAVORS.length],
      });
    }

    // 故事背景：重点坏袋同一袋已经复杯五次，实物仍只验收一回。
    if (bagId === HEAVY_RECUP_BAG_ID) {
      for (let k = 1; k <= STORY_RECUPS; k += 1) {
        entries.push({
          kind: "cup",
          cupId: `CUP-${bagId}-RECUP-${k}`,
          bagId,
          batchId: BATCH_ID,
          score: Math.round((76 + rand() * 6) * 10) / 10,
          drawWeightG: 12,
          offFlavor: true,
          flavor: "异味",
          recup: true,
          recupOf: bagId,
          note: `第 ${k} 次复杯`,
        });
      }
    }
  }

  const lot = entries.find((e) => e.kind === "lot");
  lot.declaredNetWeightG = declaredTotalG;

  return {
    entries,
    meta: {
      seed,
      batchId: BATCH_ID,
      baseBagCount: BASE_BAG_COUNT,
      baseBadCount: plantedBadBagIds.length,
      plantedBadBagIds,
      heavyRecupBagId: HEAVY_RECUP_BAG_ID,
      storyRecups: STORY_RECUPS,
      reweighDeltas,
    },
  };
}

// 跑全部四项验收，返回结构化结果（CLI 与 Web 面板共用）。
export function runAcceptanceChecks() {
  const { entries, meta } = buildAcceptanceScenario();

  // 项 1：同一袋 +10 次技术复杯。
  const stability = checkRecupStability(entries, {
    bagId: meta.heavyRecupBagId,
    extraCups: CALIBER.extraTechnicalRecups,
    limitPp: CALIBER.recupStabilityLimitPp,
  });

  // 项 2：换入 10 袋独立坏样，对照实物盘点值。
  const swapped = appendIndependentBadBags(entries, CALIBER.swappedIndependentBadBags, { batchId: BATCH_ID });
  const inventory = {
    totalBags: meta.baseBagCount + CALIBER.swappedIndependentBadBags,
    badBags: meta.baseBadCount + CALIBER.swappedIndependentBadBags,
    source: "实物盘点",
  };
  const baseRate = bagDefectRate(entries, { batchId: BATCH_ID });
  const calibration = calibrateAgainstInventory(swapped.records, inventory, { baselineRate: baseRate.rate });

  const order = buildAcceptanceOrder(swapped.records, {
    orderNo: ORDER_NO,
    receiptNo: RECEIPT_NO,
    batchId: BATCH_ID,
    inventory,
    swappedInBagIds: swapped.addedBagIds,
    issuedAt: "2026-12-11T09:00:00+08:00",
  });

  const swappedListed = swapped.addedBagIds.every(
    (id) => order.receipt.quarantineBagIds.includes(id) && order.receipt.rateDrivingBagIds.includes(id),
  );

  // 项 3：90 袋复磅逐袋对账。
  const reweigh = reconcileReweighs(entries, { toleranceG: CALIBER.reweighToleranceG });

  // 项 4：10 万签收记录整理耗时。
  const signoff = benchmarkSignoffs({
    n: CALIBER.signoffRecordCount,
    budgetMs: CALIBER.signoffBudgetMs,
  });

  const checks = [
    {
      id: "recup-stability",
      title: `同一袋额外 ${CALIBER.extraTechnicalRecups} 次技术复杯，袋级异味率波动 ≤ ${CALIBER.recupStabilityLimitPp} pp`,
      pass: stability.pass,
      detail:
        `${stability.bagId}：${stability.base.badBags}/${stability.base.totalBags} = ${stability.base.ratePp.toFixed(2)}%` +
        ` → 复杯后 ${stability.after.badBags}/${stability.after.totalBags} = ${stability.after.ratePp.toFixed(2)}%` +
        `，漂移 ${stability.driftPp.toFixed(4)} pp（朴素杯权口径漂移 ${stability.naive.driftPp.toFixed(2)} pp）`,
    },
    {
      id: "bad-samples-calibration",
      title: `换进 ${CALIBER.swappedIndependentBadBags} 袋独立坏样，估算对齐实物盘点 ±${CALIBER.inventoryCalibrationLimitPp} pp 且入库单列袋号`,
      pass: calibration.pass && swappedListed,
      detail:
        `换入后估算 ${calibration.estimateBadBags}/${calibration.estimateBags} = ${calibration.estimateRatePp.toFixed(2)}%，` +
        `实物盘点 ${calibration.inventoryBadBags}/${calibration.inventoryBags} = ${calibration.inventoryRatePp.toFixed(2)}%，` +
        `偏差 ${calibration.errorPp.toFixed(2)} pp；入库单已列换入袋号 ${swapped.addedBagIds.join(", ")}`,
    },
    {
      id: "reweigh-90",
      title: `${CALIBER.reweighBagCount} 袋复磅记录逐袋对账，精度核到 ${CALIBER.reweighToleranceG} g`,
      pass: reweigh.pass && reweigh.bags === CALIBER.reweighBagCount,
      detail:
        `${reweigh.matched}/${reweigh.bags} 袋在 ±${reweigh.toleranceG} g 内对账通过，` +
        `最大逐袋偏差 ${reweigh.maxAbsDeltaG} g`,
    },
    {
      id: "signoff-throughput",
      title: `整理 ${CALIBER.signoffRecordCount.toLocaleString()} 次签收记录 ≤ ${CALIBER.signoffBudgetMs} ms（按双核算）`,
      pass: signoff.pass,
      detail:
        `耗时 ${signoff.elapsedMs.toFixed(1)} ms（预算 ${signoff.budgetMs} ms），` +
        `${signoff.recordsPerSec.toLocaleString()} 条/s；双签配对 ${signoff.pairs.complete.toLocaleString()} 双，` +
        `${signoff.pairsPerSec.toLocaleString()} 双/s；去重 ${signoff.duplicateSignRecords} 条`,
    },
  ];

  return {
    seed: SCENARIO_SEED,
    meta,
    checks,
    allPass: checks.every((c) => c.pass),
    stability,
    calibration,
    reweigh,
    signoff,
    order,
  };
}

// Web 面板用的紧凑视图（不含单据全文行以外的重对象）。
export function buildAcceptanceBoard() {
  const r = runAcceptanceChecks();
  return {
    checks: r.checks,
    receipt: r.order.receipt,
    receiptText: renderReceiptText(r.order),
    stability: {
      bagId: r.stability.bagId,
      baseRatePp: r.stability.base.ratePp,
      afterRatePp: r.stability.after.ratePp,
      driftPp: r.stability.driftPp,
      limitPp: r.stability.limitPp,
      pass: r.stability.pass,
      naiveDriftPp: r.stability.naive.driftPp,
    },
    calibration: {
      estimateRatePp: r.calibration.estimateRatePp,
      inventoryRatePp: r.calibration.inventoryRatePp,
      errorPp: r.calibration.errorPp,
      limitPp: r.calibration.limitPp,
      pass: r.calibration.pass,
      swappedBagIds: r.order.receipt.swappedInBagIds,
    },
    reweigh: {
      bags: r.reweigh.bags,
      matched: r.reweigh.matched,
      maxAbsDeltaG: r.reweigh.maxAbsDeltaG,
      toleranceG: r.reweigh.toleranceG,
      pass: r.reweigh.pass,
    },
    signoff: {
      n: r.signoff.n,
      elapsedMs: r.signoff.elapsedMs,
      budgetMs: r.signoff.budgetMs,
      pass: r.signoff.pass,
      recordsPerSec: r.signoff.recordsPerSec,
      pairsPerSec: r.signoff.pairsPerSec,
      completePairs: r.signoff.pairs.complete,
    },
  };
}

export async function writeAcceptanceArtifacts(result, dir = join(ROOT, "artifacts")) {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "acceptance-order.json"),
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        allPass: result.allPass,
        checks: result.checks.map(({ id, title, pass, detail }) => ({ id, title, pass, detail })),
        order: result.order,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(join(dir, "inbound-receipt.txt"), `${renderReceiptText(result.order)}\n`, "utf8");
  return dir;
}
