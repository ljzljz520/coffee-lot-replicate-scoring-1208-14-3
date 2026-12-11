import { fnv1a, isFiniteNumber, round } from "./util.js";

// 供豆验收口径：杯是测量痕迹，实体袋才是验收单位。
//
// 这条流水线把杯测结果落成供豆验收单 / 入库单：
//   杯记录（可重复）→ 袋级异味裁定（每袋只算一次）→ 批次异味发生率
//   复磅记录 → 逐袋 10 g 对账 → 入库 / 隔离 / 待复秤决定
//   签收记录 → 去重 + 双签配对整理（按双核算吞吐）
//
// 四个硬阈值集中在 CALIBER，scripts/acceptance.js 与 test/acceptance.test.js
// 都引用同一组常量，避免口径漂移。

export const CALIBER = Object.freeze({
  extraTechnicalRecups: 10,
  recupStabilityLimitPp: 0.5,
  swappedIndependentBadBags: 10,
  inventoryCalibrationLimitPp: 1,
  reweighBagCount: 90,
  reweighToleranceG: 10,
  signoffRecordCount: 100_000,
  signoffBudgetMs: 1300,
});

const CUP_KINDS = new Set(["cup", "cupping", "tasting", "technical_recup", "recup", "re_cup"]);
const BAG_KINDS = new Set(["bag", "bag_record", "inventory_bag", "physical_bag"]);
const QC_KINDS = new Set(["inspection", "qc", "quality_check", "acceptance_check", "quarantine_check"]);
const WEIGH_KINDS = new Set(["weigh", "reweigh"]);

const OFF_TEXT_PATTERNS = [
  /异味/,
  /霉味|霉变|发霉|霉菌/,
  /土腥|泥土腥/,
  /湿麻袋|麻袋味|麻布袋/,
  /腐败|腐臭|腐烂/,
  /酸败|哈喇|油耗/,
  /烟熏污染|烟味/,
  /药水味|化学味/,
  /off[\s_-]?flavor/i,
  /off[\s_-]?note/i,
  /\btaint(?:ed)?\b/i,
  /moldy|mouldy|musty/i,
  /rancid/i,
  /\bstale\b/i,
  /medicinal|phenolic/i,
];

const NEGATED_OFF = [
  /(?:并无|没有|没有发现|未发现|未见|无|未|没)\s*[一-龥A-Za-z]{0,6}?(?:异味|霉味|霉变|发霉|霉菌|土腥|泥土腥|湿麻袋|麻袋味|腐败|腐臭|腐烂|酸败|哈喇|油耗)/g,
  /\b(?:no|without|not|absence of)\s+[a-z\s_-]{0,24}?(?:off[\s_-]?flavor|off[\s_-]?note|taint(?:ed)?|moldy|mouldy|musty|rancid)\b/gi,
];

function stripNegatedOffText(text) {
  let out = String(text);
  for (const re of NEGATED_OFF) out = out.replace(re, " ");
  return out;
}

// 识别一条文本里是否报告了异味。先剥掉「无异味 / no off-flavor」这类否定说法，
// 再匹配明确的缺陷词，避免把干净杯评误判成坏样。
export function isOffFlavorText(value) {
  if (value == null) return false;
  const text = stripNegatedOffText(String(value));
  return OFF_TEXT_PATTERNS.some((re) => re.test(text));
}

const BOOLEAN_TRUE = new Set([true, 1, "1", "true", "yes", "y", "off", "bad", "tainted", "defective"]);
const BOOLEAN_FALSE = new Set([false, 0, "0", "false", "no", "n", "clean", "ok", "normal", "pass"]);

function asTriState(value) {
  if (value === true || value === false) return value;
  if (value === 1 || value === 0) return Boolean(value);
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (BOOLEAN_TRUE.has(v)) return true;
    if (BOOLEAN_FALSE.has(v)) return false;
  }
  return undefined;
}

// 从任意杯测 / 袋 / 质检记录中提取异味信号，兼容多种历史字段命名：
//   offFlavor / off_flavor / tainted / defect(...) 布尔或字符串，
//   verdict / result / note / flavor 里的「异味 / off-flavor / moldy」，
//   tags / flavorTags / defects 数组（元素也可以是 {type:"moldy"} 对象）。
export function offFlavorFromRecord(rec) {
  if (!rec || typeof rec !== "object") return false;

  for (const key of [
    "offFlavor", "off_flavor", "offNote", "off_note", "hasOffFlavor", "isOffFlavor",
    "tainted", "isTainted", "hasTaint", "defective", "hasDefect", "off",
  ]) {
    if (rec[key] === undefined || rec[key] === null) continue;
    const tri = asTriState(rec[key]);
    if (tri === true) return true;
    // 显式 false 不短路：同一条记录若在备注/标签里又明确写了异味，仍以文本为准。
  }

  for (const key of [
    "verdict", "result", "conclusion", "status", "defect", "defectType", "defect_type",
    "flavorDefect", "note", "cuppingNote", "flavorNote", "tastingNote", "comment",
    "memo", "flavor", "offFlavor", "off_flavor",
    "type", "name", "label", "code",
  ]) {
    const v = rec[key];
    if (typeof v === "string" && isOffFlavorText(v)) return true;
  }

  for (const key of ["tags", "flavorTags", "flavor_tags", "defects", "defectTags", "defect_tags", "labels", "markers", "notes"]) {
    const v = rec[key];
    if (!Array.isArray(v)) continue;
    for (const item of v) {
      if (typeof item === "string" && isOffFlavorText(item)) return true;
      if (item && typeof item === "object" && offFlavorFromRecord(item)) return true;
    }
  }
  return false;
}

export function isCupLike(rec) {
  if (!rec || typeof rec !== "object" || !rec.bagId) return false;
  if (CUP_KINDS.has(rec.kind)) return true;
  if (QC_KINDS.has(rec.kind)) return true;
  if (WEIGH_KINDS.has(rec.kind) || BAG_KINDS.has(rec.kind)) return false;
  return typeof rec.score === "number" && Number.isFinite(rec.score);
}

export function isRecupRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  return Boolean(rec.technical || rec.recup || rec.isRecup || rec.recupOf)
    || rec.kind === "technical_recup" || rec.kind === "recup";
}

function bagIdOf(rec) {
  return rec.bagId ?? rec.bagCode ?? rec.bag ?? null;
}

// 实体袋层面的裁定表：每个 bagId 一行，异味结论只落一次。
// 袋记录 / 质检记录上的显式结论是物理袋的验收裁定（权威）；杯记录只提供
// 证据，「任一明确异味证据 ⇒ 该袋隔离」，追加复杯不会把同一袋算成新袋。
export function adjudicateBags(records) {
  const bags = new Map();
  const ensure = (bagId, batchId) => {
    let a = bags.get(bagId);
    if (!a) {
      a = {
        bagId,
        batchId: batchId ?? null,
        declaredOff: undefined,
        cupOff: false,
        nEvidence: 0,
        nOffEvidence: 0,
        nRecups: 0,
        sourceKinds: new Set(),
      };
      bags.set(bagId, a);
    }
    if (batchId && !a.batchId) a.batchId = batchId;
    return a;
  };

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const bagId = bagIdOf(rec);

    if (BAG_KINDS.has(rec.kind) || QC_KINDS.has(rec.kind)) {
      if (!bagId) continue;
      const a = ensure(bagId, rec.batchId);
      a.sourceKinds.add(rec.kind);
      const explicit = asTriState(rec.offFlavor);
      if (explicit !== undefined) a.declaredOff = explicit;
      else if (offFlavorFromRecord(rec) && a.declaredOff !== false) a.declaredOff = true;
      continue;
    }

    if (!bagId || !isCupLike(rec)) continue;
    const a = ensure(bagId, rec.batchId);
    a.nEvidence += 1;
    a.sourceKinds.add(rec.kind ?? "cup");
    if (isRecupRecord(rec)) a.nRecups += 1;
    if (offFlavorFromRecord(rec)) {
      a.cupOff = true;
      a.nOffEvidence += 1;
    }
  }

  const out = new Map();
  for (const [bagId, a] of bags) {
    const offFlavor = a.declaredOff ?? a.cupOff ?? false;
    out.set(bagId, {
      bagId,
      batchId: a.batchId,
      offFlavor,
      verdictSource: a.declaredOff !== undefined ? "bag_record" : a.cupOff ? "cup_evidence" : "clean",
      nEvidence: a.nEvidence,
      nOffEvidence: a.nOffEvidence,
      nRecups: a.nRecups,
    });
  }
  return out;
}

function scopeRows(adj, batchId) {
  const rows = [...adj.values()];
  return batchId ? rows.filter((a) => a.batchId === batchId) : rows;
}

// 实体袋层面的异味发生率 = 异味袋数 / 实体袋总数。同一袋无论多少杯、多少次
// 复杯都只占一个分母分子。
export function bagDefectRate(records, opts = {}) {
  const adj = adjudicateBags(records);
  const rows = scopeRows(adj, opts.batchId);
  const badBags = rows.filter((a) => a.offFlavor).length;
  const totalBags = rows.length;
  const rate = totalBags ? badBags / totalBags : NaN;
  const byBatch = new Map();
  for (const a of rows) {
    const key = a.batchId ?? "_unknown";
    const g = byBatch.get(key) ?? { batchId: key, totalBags: 0, badBags: 0 };
    g.totalBags += 1;
    if (a.offFlavor) g.badBags += 1;
    byBatch.set(key, g);
  }
  for (const g of byBatch.values()) g.rate = g.totalBags ? g.badBags / g.totalBags : NaN;
  return {
    totalBags,
    badBags,
    cleanBags: totalBags - badBags,
    rate,
    ratePp: Number.isFinite(rate) ? rate * 100 : null,
    bags: rows.map((a) => ({ ...a })),
    byBatch: [...byBatch.values()].map((g) => ({ ...g, ratePp: g.rate * 100 })),
  };
}

// 朴素杯权口径：把每一杯当成独立证据。同一坏袋被复杯多次时，这个数字会被
// 杯数放大——正是验收要对照的「数据虚高」基线。
export function cupDefectRate(records) {
  const cups = records.filter(isCupLike);
  let offCups = 0;
  for (const c of cups) if (offFlavorFromRecord(c)) offCups += 1;
  const totalCups = cups.length;
  return { totalCups, offCups, rate: totalCups ? offCups / totalCups : NaN, ratePp: totalCups ? (offCups / totalCups) * 100 : null };
}

// 给指定实体袋追加 n 次技术复杯记录。复杯沿用该袋已裁定的异味结论，
// 只增加测量痕迹，不新增袋、不改裁定。
export function appendTechnicalRecups(records, bagId, n = CALIBER.extraTechnicalRecups, opts = {}) {
  const adj = adjudicateBags(records);
  const target = adj.get(bagId);
  const verdict = opts.offFlavor ?? target?.offFlavor ?? false;
  const batchId = opts.batchId ?? target?.batchId ?? records.find((r) => bagIdOf(r) === bagId && r.batchId)?.batchId ?? null;
  const scoreBase = opts.score ?? 86;
  const out = [...records];
  for (let i = 0; i < n; i += 1) {
    const seed = (i * 2654435761) >>> 0;
    const jitter = ((seed % 100) / 100 - 0.5) * 0.6;
    out.push({
      kind: "technical_recup",
      cupId: opts.cupIdPrefix ? `${opts.cupIdPrefix}-${i + 1}` : `tech-recup-${bagId}-${i + 1}`,
      bagId,
      batchId,
      score: Math.round((scoreBase + jitter) * 10) / 10,
      offFlavor: verdict,
      technical: true,
      recup: true,
      recupOf: bagId,
      note: "技术复杯",
    });
  }
  return out;
}

// 验收项 1：同一袋额外 10 次技术复杯后，袋级异味率波动 ≤ 0.5 个百分点。
export function checkRecupStability(records, opts = {}) {
  const bagId = opts.bagId;
  const extraCups = opts.extraCups ?? CALIBER.extraTechnicalRecups;
  const limitPp = opts.limitPp ?? CALIBER.recupStabilityLimitPp;
  if (!bagId) throw new Error("checkRecupStability requires opts.bagId");

  const base = bagDefectRate(records, { batchId: opts.batchId });
  const extendedRecords = appendTechnicalRecups(records, bagId, extraCups, opts);
  const recup = bagDefectRate(extendedRecords, { batchId: opts.batchId });
  const driftPp = Math.abs(recup.rate - base.rate) * 100;

  const naiveBase = cupDefectRate(records);
  const naiveRecup = cupDefectRate(extendedRecords);
  const naiveDriftPp = Math.abs(naiveRecup.rate - naiveBase.rate) * 100;

  return {
    bagId,
    extraCups,
    limitPp,
    base: { totalBags: base.totalBags, badBags: base.badBags, rate: base.rate, ratePp: base.ratePp },
    after: { totalBags: recup.totalBags, badBags: recup.badBags, rate: recup.rate, ratePp: recup.ratePp },
    driftPp: round(driftPp, 6),
    pass: driftPp <= limitPp + 1e-9,
    naive: {
      baseRatePp: round(naiveBase.ratePp, 4),
      afterRatePp: round(naiveRecup.ratePp, 4),
      driftPp: round(naiveDriftPp, 4),
    },
  };
}

// 换进 n 袋互相独立的坏样：每袋一个全新 bagId，自带袋记录 / 过秤 / 复磅 /
// 异味杯，绝不能与既有袋合并。
export function appendIndependentBadBags(records, n = CALIBER.swappedIndependentBadBags, opts = {}) {
  const batchId = opts.batchId ?? records.find((r) => r.batchId)?.batchId ?? "LOT-UNKNOWN";
  const idPrefix = opts.idPrefix ?? "BAG-SWAP-";
  const pad = opts.pad ?? 2;
  const out = [...records];
  const addedBagIds = [];
  for (let i = 0; i < n; i += 1) {
    const index = (opts.startIndex ?? 1) + i;
    const bagId = opts.idFor ? opts.idFor(i, index) : `${idPrefix}${String(index).padStart(pad, "0")}`;
    const net = 300 + ((i * 53 + 17) % 400);
    const reDelta = ((i * 7) % 5) - 2;
    addedBagIds.push(bagId);
    out.push({
      kind: "bag",
      bagId,
      batchId,
      sealedNetWeightG: net,
      offFlavor: true,
      flavor: "异味",
      source: "independent_bad_sample",
    });
    out.push({ kind: "weigh", bagId, batchId, weightG: net, scaleId: "S1", weighGroup: "swap-in" });
    out.push({ kind: "reweigh", bagId, batchId, weightG: net + reDelta, scaleId: "S2", weighGroup: "swap-in", reweighOf: bagId });
    out.push({
      kind: "cup",
      cupId: `cup-${bagId}-1`,
      bagId,
      batchId,
      score: 70 + (i % 9),
      drawWeightG: 12,
      offFlavor: true,
      flavor: "异味",
    });
  }
  return { records: out, addedBagIds };
}

function normalizeInventory(inventory) {
  if (Array.isArray(inventory)) {
    const totalBags = inventory.length;
    const badBags = inventory.filter((b) => (typeof b === "string" ? false : offFlavorFromRecord(b)) || b?.offFlavor === true).length;
    return { totalBags, badBags };
  }
  if (inventory && typeof inventory === "object") {
    if (Array.isArray(inventory.bags) || Array.isArray(inventory.stock)) {
      return normalizeInventory(inventory.bags ?? inventory.stock);
    }
    const totalBags = inventory.totalBags ?? inventory.total ?? inventory.count ?? inventory.physicalBags;
    const badBags = inventory.badBags ?? inventory.defectBags ?? inventory.offFlavorBags ?? inventory.bad ?? 0;
    if (Number.isFinite(totalBags) && Number.isFinite(badBags)) return { totalBags, badBags };
  }
  throw new Error("inventory must provide { totalBags, badBags } or a bag list");
}

// 验收项 2：换入独立坏样后，袋级估算必须抬升到实物盘点值 ±1 个百分点内。
export function calibrateAgainstInventory(records, inventory, opts = {}) {
  const limitPp = opts.limitPp ?? CALIBER.inventoryCalibrationLimitPp;
  const inv = normalizeInventory(inventory);
  const est = bagDefectRate(records, { batchId: opts.batchId });
  const inventoryRate = inv.badBags / inv.totalBags;
  const errorPp = Math.abs(est.rate - inventoryRate) * 100;
  return {
    estimateBags: est.totalBags,
    estimateBadBags: est.badBags,
    estimateRate: est.rate,
    estimateRatePp: round(est.ratePp, 4),
    inventoryBags: inv.totalBags,
    inventoryBadBags: inv.badBags,
    inventoryRate,
    inventoryRatePp: round(inventoryRate * 100, 4),
    errorPp: round(errorPp, 4),
    limitPp,
    pass: errorPp <= limitPp + 1e-9,
    rose: est.rate >= (opts.baselineRate ?? -Infinity),
  };
}

// 验收项 3：90 袋复磅记录逐袋对账，精度口径 10 g。
// 每袋取首次过秤（无则取袋记录封存净重 / 最早读数）为基准，最新复磅为核对值。
export function reconcileReweighs(records, opts = {}) {
  const toleranceG = opts.toleranceG ?? CALIBER.reweighToleranceG;
  const readings = new Map();
  const sealedByBag = new Map();
  for (const rec of records) {
    const bagId = bagIdOf(rec);
    if (!bagId) continue;
    if (BAG_KINDS.has(rec.kind) && isFiniteNumber(rec.sealedNetWeightG)) {
      sealedByBag.set(bagId, rec.sealedNetWeightG);
    }
    if (!WEIGH_KINDS.has(rec.kind)) continue;
    if (!isFiniteNumber(rec.weightG) || rec.weightG <= 0) continue;
    if (!readings.has(bagId)) readings.set(bagId, []);
    readings.get(bagId).push(rec);
  }

  const rows = [];
  for (const [bagId, list] of readings) {
    const sorted = [...list].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    const firstWeigh = sorted.find((r) => r.kind === "weigh");
    const reweighs = sorted.filter((r) => r.kind === "reweigh");
    const latestReweigh = reweighs.length ? reweighs.sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))[0] : sorted[sorted.length - 1];
    const baseline = firstWeigh?.weightG ?? sealedByBag.get(bagId) ?? sorted[0].weightG;
    const deltaG = latestReweigh.weightG - baseline;
    const absDeltaG = Math.abs(deltaG);
    rows.push({
      bagId,
      baselineWeightG: round(baseline, 3),
      reweighWeightG: round(latestReweigh.weightG, 3),
      scaleId: latestReweigh.scaleId ?? firstWeigh?.scaleId ?? null,
      deltaG: round(deltaG, 3),
      absDeltaG: round(absDeltaG, 3),
      toleranceG,
      withinTolerance: absDeltaG <= toleranceG + 1e-9,
    });
  }
  rows.sort((a, b) => a.bagId.localeCompare(b.bagId));

  const matched = rows.filter((r) => r.withinTolerance).length;
  const maxAbsDeltaG = rows.reduce((m, r) => Math.max(m, r.absDeltaG), 0);
  return {
    toleranceG,
    bags: rows.length,
    matched,
    mismatched: rows.length - matched,
    maxAbsDeltaG: round(maxAbsDeltaG, 3),
    pass: rows.length > 0 && matched === rows.length,
    rows,
  };
}

// 袋级虚高归因：朴素杯率 = Σ(异味杯数/总杯数)，袋级率 = Σ(异味袋数/袋数)。
// 每袋的超额贡献 e_i = offCups_i/C − y_i/B，合计恰好等于两个口径之差；
// e_i > 0 的异味袋就是「复杯把杯测数据抬虚」的具体袋号。
export function attributeBagDefectInflation(records, adj = adjudicateBags(records)) {
  const cups = records.filter(isCupLike);
  const totalCups = cups.length;
  const cupCountByBag = new Map();
  const offCupByBag = new Map();
  for (const c of cups) {
    cupCountByBag.set(c.bagId, (cupCountByBag.get(c.bagId) ?? 0) + 1);
    if (offFlavorFromRecord(c)) offCupByBag.set(c.bagId, (offCupByBag.get(c.bagId) ?? 0) + 1);
  }

  const bags = scopeRows(adj);
  const totalBags = bags.length;
  const rows = bags.map((a) => {
    const nCups = cupCountByBag.get(a.bagId) ?? 0;
    const offCups = offCupByBag.get(a.bagId) ?? 0;
    const cupShare = totalCups ? nCups / totalCups : 0;
    const bagShare = totalBags ? 1 / totalBags : 0;
    const excess = (totalCups ? offCups / totalCups : 0) - (a.offFlavor && totalBags ? 1 / totalBags : 0);
    return {
      bagId: a.bagId,
      batchId: a.batchId,
      offFlavor: a.offFlavor,
      verdictSource: a.verdictSource,
      nCups,
      offCups,
      nRecups: a.nRecups,
      cupShare: round(cupShare, 6),
      bagShare: round(bagShare, 6),
      leverage: round(cupShare - bagShare, 6),
      excessContributionPp: round(excess * 100, 4),
    };
  });
  rows.sort((a, b) => b.excessContributionPp - a.excessContributionPp || b.nCups - a.nCups || a.bagId.localeCompare(b.bagId));

  const naive = cupDefectRate(records);
  const bagRate = totalBags ? bags.filter((a) => a.offFlavor).length / totalBags : NaN;
  return {
    totalCups,
    totalBags,
    naiveCupRatePp: round(naive.ratePp, 4),
    bagRatePp: round(Number.isFinite(bagRate) ? bagRate * 100 : NaN, 4),
    inflationGapPp: round(naive.ratePp - (Number.isFinite(bagRate) ? bagRate * 100 : 0), 4),
    rows,
    cupInflatedBagIds: rows.filter((r) => r.offFlavor && r.leverage > 0).map((r) => r.bagId),
    rateDrivingBagIds: rows.filter((r) => r.offFlavor).map((r) => r.bagId).sort(),
  };
}

function decisionForBag(a, weightRow) {
  if (a.offFlavor) return { decision: "quarantine", reason: "实体袋裁定异味，直接隔离" };
  if (weightRow && !weightRow.withinTolerance) {
    return { decision: "hold_reweigh", reason: `复磅差 ${weightRow.deltaG} g 超出 ${weightRow.toleranceG} g` };
  }
  if (!weightRow) return { decision: "await_weigh", reason: "尚无复磅对账记录" };
  return { decision: "accept", reason: "袋级无异味且复磅在 10 g 内" };
}

// 顺着杯测结果开供豆验收单，并在同一单据上给出仓库入库口径（入库单）。
export function buildAcceptanceOrder(records, opts = {}) {
  const batchId = opts.batchId ?? records.find((r) => r.batchId)?.batchId ?? null;
  const adj = adjudicateBags(records);
  const rate = bagDefectRate(records, { batchId });
  const reweigh = reconcileReweighs(records, { toleranceG: opts.toleranceG ?? CALIBER.reweighToleranceG });
  const inflation = attributeBagDefectInflation(records, adj);
  const weightByBag = new Map(reweigh.rows.map((r) => [r.bagId, r]));

  const scopedBags = rate.bags;
  const lines = scopedBags.map((a) => {
    const w = weightByBag.get(a.bagId) ?? null;
    const d = decisionForBag(a, w);
    return {
      bagId: a.bagId,
      batchId: a.batchId,
      verdictSource: a.verdictSource,
      nCups: a.nEvidence,
      nOffCups: a.nOffEvidence,
      nRecups: a.nRecups,
      offFlavor: a.offFlavor,
      netWeightG: w?.reweighWeightG ?? null,
      baselineWeightG: w?.baselineWeightG ?? null,
      reweighDeltaG: w?.deltaG ?? null,
      weightWithin10g: w ? w.withinTolerance : null,
      decision: d.decision,
      reason: d.reason,
    };
  }).sort((a, b) => a.bagId.localeCompare(b.bagId));

  const quarantineBagIds = lines.filter((l) => l.decision === "quarantine").map((l) => l.bagId);
  const acceptBagIds = lines.filter((l) => l.decision === "accept").map((l) => l.bagId);
  const holdBagIds = lines.filter((l) => l.decision !== "accept" && l.decision !== "quarantine").map((l) => l.bagId);
  const swappedInBagIds = opts.swappedInBagIds ?? [];

  const calibration = opts.inventory ? calibrateAgainstInventory(records, opts.inventory, { batchId }) : null;

  const orderNo = opts.orderNo ?? `YS-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${String(
    fnv1a(lines.map((l) => l.bagId).join(",")),
  ).slice(0, 6).toUpperCase()}`;
  const receiptNo = opts.receiptNo ?? `RK-${orderNo.slice(3)}`;

  const evidenceDigest = fnv1a(lines.map((l) => `${l.bagId}:${l.decision}:${l.offFlavor ? 1 : 0}`).sort().join("|"));

  const receipt = {
    documentType: "inbound_receipt",
    receiptNo,
    orderNo,
    batchId,
    issuedAt: opts.issuedAt ?? new Date().toISOString(),
    calibers: {
      rateUnit: "physical_bag",
      extraTechnicalRecups: CALIBER.extraTechnicalRecups,
      recupStabilityLimitPp: CALIBER.recupStabilityLimitPp,
      inventoryCalibrationLimitPp: CALIBER.inventoryCalibrationLimitPp,
      reweighToleranceG: reweigh.toleranceG,
      signoffBudgetMs: CALIBER.signoffBudgetMs,
    },
    weightReconciliation: {
      toleranceG: reweigh.toleranceG,
      bags: reweigh.bags,
      matched: reweigh.matched,
      mismatched: reweigh.mismatched,
      maxAbsDeltaG: reweigh.maxAbsDeltaG,
      pass: reweigh.pass,
    },
    totals: {
      totalBags: rate.totalBags,
      badBags: rate.badBags,
      cleanBags: rate.cleanBags,
      defectRate: round(rate.rate, 6),
      defectRatePct: rate.ratePp == null ? null : `${rate.ratePp.toFixed(2)}%`,
      acceptedBags: acceptBagIds.length,
      quarantineBags: quarantineBagIds.length,
      holdBags: holdBagIds.length,
    },
    inventoryCalibration: calibration
      ? {
          inventoryBags: calibration.inventoryBags,
          inventoryBadBags: calibration.inventoryBadBags,
          inventoryRatePct: `${calibration.inventoryRatePp.toFixed(2)}%`,
          estimateRatePct: `${calibration.estimateRatePp.toFixed(2)}%`,
          errorPp: calibration.errorPp,
          limitPp: calibration.limitPp,
          pass: calibration.pass,
        }
      : null,
    lines,
    acceptedBagIds: acceptBagIds,
    quarantineBagIds,
    holdBagIds,
    // 入库单必须点名的袋号：
    //  inflationBagIds —— 复杯杠杆把朴素杯率抬虚的袋（杯数归因）；
    //  rateDrivingBagIds —— 裁定异味、把袋级发生率抬到盘点值的全部实体袋；
    //  swappedInBagIds —— 本次换入的独立坏样袋号（验收项 2 的十个袋）。
    inflationBagIds: inflation.cupInflatedBagIds,
    rateDrivingBagIds: inflation.rateDrivingBagIds,
    swappedInBagIds,
    inflation: {
      naiveCupRatePp: inflation.naiveCupRatePp,
      bagRatePp: inflation.bagRatePp,
      gapPp: inflation.inflationGapPp,
      rows: inflation.rows.map((r) => ({ ...r })),
    },
    evidenceDigest,
  };

  return {
    documentType: "acceptance_order",
    orderNo,
    batchId,
    issuedAt: receipt.issuedAt,
    evidenceDigest,
    rate: { totalBags: rate.totalBags, badBags: rate.badBags, rate: rate.rate, ratePp: rate.ratePp },
    reweigh,
    inflation,
    calibration,
    receipt,
  };
}

const DECISION_LABEL = { accept: "入库", quarantine: "隔离", hold_reweigh: "待复秤", await_weigh: "待过秤" };

// 把入库单渲染成可打印的中文单据文本，袋号逐条列名。
export function renderReceiptText(order) {
  const r = order.receipt;
  const t = r.totals;
  const wr = r.weightReconciliation;
  const lines = [];
  lines.push(`供豆验收单 ${r.orderNo}（入库单 ${r.receiptNo}）`);
  lines.push(`豆批：${r.batchId ?? "-"}    出具时间：${r.issuedAt}`);
  lines.push("=".repeat(72));
  lines.push(
    `一、逐袋复磅对账（精度口径 ${wr.toleranceG} g）：${wr.matched}/${wr.bags} 袋通过，` +
      `最大偏差 ${wr.maxAbsDeltaG} g → ${wr.pass ? "PASS" : "FAIL"}`,
  );
  lines.push(
    `二、实体袋异味发生率：${t.badBags}/${t.totalBags} = ${t.defectRatePct} ` +
      `（入库 ${t.acceptedBags} 袋 / 隔离 ${t.quarantineBags} 袋 / 待复秤 ${t.holdBags} 袋）`,
  );
  if (r.inventoryCalibration) {
    const c = r.inventoryCalibration;
    lines.push(
      `    实物盘点：${c.inventoryBadBags}/${c.inventoryBags} = ${c.inventoryRatePct}；` +
        `估算 ${c.estimateRatePct}；偏差 ${c.errorPp.toFixed(2)} pp（限 ±${c.limitPp.toFixed(2)} pp）` +
        ` → ${c.pass ? "PASS" : "FAIL"}`,
    );
  }
  lines.push("-".repeat(72));
  lines.push(`三、有异味实体袋 → 直接隔离（共 ${r.quarantineBagIds.length} 袋）：`);
  lines.push(r.quarantineBagIds.length ? `    ${r.quarantineBagIds.join(", ")}` : "    （无）");
  if (r.swappedInBagIds.length) {
    lines.push(`    其中本次换入的 ${r.swappedInBagIds.length} 袋独立坏样：${r.swappedInBagIds.join(", ")}`);
  }
  lines.push("-".repeat(72));
  lines.push(`四、导致杯测数据虚高的袋号（复杯杠杆归因，朴素杯率 ${r.inflation.naiveCupRatePp}% vs 袋级率 ${r.inflation.bagRatePp}%，虚高 ${r.inflation.gapPp} pp）：`);
  if (r.inflationBagIds.length) {
    for (const id of r.inflationBagIds) {
      const row = r.inflation.rows.find((x) => x.bagId === id);
      lines.push(
        `    ${id}：${row.nCups} 杯 / ${row.offCups} 杯异味 / 复杯 ${row.nRecups} 次，` +
          `杯占比 ${(row.cupShare * 100).toFixed(2)}% vs 袋占比 ${(row.bagShare * 100).toFixed(2)}%，` +
          `超额贡献 +${row.excessContributionPp.toFixed(3)} pp`,
      );
    }
  } else {
    lines.push("    （无复杯放大的异味袋）");
  }
  lines.push("-".repeat(72));
  lines.push("五、逐袋验收行：");
  for (const l of r.lines) {
    const w = l.reweighDeltaG == null ? "—" : `${l.reweighDeltaG > 0 ? "+" : ""}${l.reweighDeltaG}g`;
    lines.push(
      `    ${l.bagId}  ${DECISION_LABEL[l.decision] ?? l.decision}  杯数 ${l.nCups}（复杯 ${l.nRecups}）` +
        `  异味 ${l.offFlavor ? "是" : "否"}  复磅差 ${w}  ${l.reason}`,
    );
  }
  lines.push("=".repeat(72));
  lines.push(`证据摘要 ${r.evidenceDigest}`);
  return lines.join("\n");
}

// ---------------- 签收记录整理（按双核算吞吐） ----------------

function parseNdjsonRecords(text) {
  const records = [];
  let invalid = 0;
  let start = 0;
  for (;;) {
    const nl = text.indexOf("\n", start);
    const raw = nl === -1 ? text.slice(start) : text.slice(start, nl);
    const line = raw.trim();
    if (line) {
      try {
        records.push(JSON.parse(line));
      } catch {
        invalid += 1;
      }
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return { records, invalid };
}

const SENDER_ROLE = /(sender|send|delivery|driver|shipper|carrier|送|承运|发货)/i;
const RECEIVER_ROLE = /(receiver|receive|receipt|warehouse|keeper|inbound|accept|收|入库|验收|保管)/i;

// 整理 10 万条签收记录：按 signId 去重（重复上传不重复核算），再按 pairId /
// 单+袋 配成「签收 + 入库验收」双签对，处理量按完成的双数核算。
export function organizeSignoffs(input) {
  const parsed = typeof input === "string" ? parseNdjsonRecords(input) : { records: input ?? [], invalid: 0 };
  const records = parsed.records;
  const parseInvalid = parsed.invalid;
  const seenSign = new Set();
  const pairs = new Map();
  const byStatus = Object.create(null);
  const byRole = { sender: 0, receiver: 0, untyped: 0 };
  let duplicateSignRecords = 0;
  let invalidRecords = parseInvalid;

  const pairOf = (rec) => {
    if (rec.pairId) return `pair:${rec.pairId}`;
    if (rec.orderId && rec.bagId) return `bag:${rec.orderId}|${rec.bagId}`;
    return `sign:${rec.signId ?? rec.id ?? JSON.stringify(rec)}`;
  };

  for (const rec of records) {
    if (!rec || typeof rec !== "object") {
      invalidRecords += 1;
      continue;
    }
    const signId = rec.signId ?? rec.id ?? `${rec.kind ?? "signoff"}:${rec.pairId ?? ""}:${rec.bagId ?? ""}:${rec.ts ?? ""}`;
    if (seenSign.has(signId)) {
      duplicateSignRecords += 1;
      continue;
    }
    seenSign.add(signId);

    const status = typeof rec.status === "string" ? rec.status : "signed";
    byStatus[status] = (byStatus[status] ?? 0) + 1;

    const roleText = `${rec.role ?? ""} ${rec.stage ?? ""} ${rec.side ?? ""} ${rec.actorRole ?? ""}`;
    let role = "untyped";
    if (RECEIVER_ROLE.test(roleText)) role = "receiver";
    else if (SENDER_ROLE.test(roleText)) role = "sender";
    byRole[role] += 1;

    const key = pairOf(rec);
    let p = pairs.get(key);
    if (!p) {
      p = { key, pairId: rec.pairId ?? null, orderId: rec.orderId ?? null, bagId: rec.bagId ?? null, sender: false, receiver: false, signs: 0, untyped: 0 };
      pairs.set(key, p);
    }
    p.signs += 1;
    if (role === "sender") p.sender = true;
    else if (role === "receiver") p.receiver = true;
    else p.untyped += 1;
  }

  let completePairs = 0;
  let partialPairs = 0;
  let singleSignUnits = 0;
  for (const p of pairs.values()) {
    if (p.sender && p.receiver) completePairs += 1;
    else if (p.untyped > 0 && p.signs === 1 && !p.sender && !p.receiver) singleSignUnits += 1;
    else partialPairs += 1;
  }

  return {
    inputRecords: Array.isArray(input) ? input.length : records.length + parseInvalid,
    parsedRecords: records.length,
    invalidRecords,
    uniqueSignoffs: seenSign.size,
    duplicateSignRecords,
    byStatus,
    byRole,
    pairCount: pairs.size,
    pairs: { total: pairs.size, complete: completePairs, partial: partialPairs, singleSignUnits },
  };
}

// 确定性生成 n 条签收记录：每两条构成一个双签对（送货签收 + 入库验收），
// 即 n 条记录对应 n/2 双。语料生成不计入整理耗时。
export function buildSignoffCorpus(n = CALIBER.signoffRecordCount) {
  let a = 0x12345678;
  const rand = () => {
    a = (Math.imul(a ^ (a >>> 15), 1 | a) + 0x6d2b79f5) | 0;
    return ((a ^ (a >>> 16)) >>> 0) / 4294967296;
  };
  const lines = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const pair = Math.floor(i / 2);
    const isSender = i % 2 === 0;
    const pairNo = String(pair + 1).padStart(6, "0");
    lines[i] = JSON.stringify({
      kind: "signoff",
      signId: `SO-${String(i + 1).padStart(7, "0")}`,
      pairId: `PAIR-${pairNo}`,
      orderId: "YS-20261211-01",
      bagId: `BAG-SO-${String((pair % 50000) + 1).padStart(5, "0")}`,
      role: isSender ? "sender" : "receiver",
      signer: isSender ? `driver-${(pair % 200) + 1}` : `keeper-${(pair % 20) + 1}`,
      ts: 1796900000000 + i * 1000,
      weightG: 250 + Math.floor(rand() * 600),
      status: "signed",
    });
  }
  return { text: `${lines.join("\n")}\n`, recordCount: n, pairCount: Math.floor(n / 2) };
}

// 验收项 4：整理 10 万次签收记录的端到端耗时（NDJSON 解析 + 去重 + 配对），
// 预算 1300 ms；吞吐同时按条/秒和双/秒核算。
export function benchmarkSignoffs(opts = {}) {
  const n = opts.n ?? CALIBER.signoffRecordCount;
  const budgetMs = opts.budgetMs ?? CALIBER.signoffBudgetMs;
  const corpus = buildSignoffCorpus(n);
  const t0 = performance.now();
  const summary = organizeSignoffs(corpus.text);
  const elapsedMs = performance.now() - t0;
  return {
    n,
    budgetMs,
    elapsedMs: round(elapsedMs, 2),
    pass: elapsedMs <= budgetMs,
    recordsPerSec: Math.round((n / elapsedMs) * 1000),
    pairsPerSec: Math.round((summary.pairs.complete / elapsedMs) * 1000),
    ...summary,
  };
}
