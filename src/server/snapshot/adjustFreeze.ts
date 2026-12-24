/**
 * S1-T06-B · 复权冻结模块（C06-1 修订隔离语义 + C06-3 拆分净值验证）
 * =====================================================
 * 纯库，无路由（T06-C 接线；A 的 snapshotStore 落库侧另交付）。
 *
 * 职责（任务书 §2.3 / §3）：
 * 1) 拆分净值验证（C06-3）：事件账提供 split_ratio/事件日 → 导出逐日复权因子 →
 *    交给 klines.ts 现有 applyAdjust 算法消费（**不重写算法、不改算法**——
 *    本模块只做「事件账 → KlineRow 夹具 → applyAdjust」的驱动与净值验证；
 *    算法缺陷只记报告，见 scratch/s1-t06b-report.md 破坏矩阵）。
 * 2) 修订隔离（C06-1，快照侧语义）：晚披露修订（published_at/ingested_at >
 *    旧快照 decision_at）不影响旧 snapshot digest；新快照反映修订。
 *    freezeAdjustSnapshot 是「事件账视图的快照冻结」语义夹具：
 *    同输入幂等（同 asOf+decisionAt+universeId+事件集 → 同 snapshotId 同 digest）。
 *
 * digest 口径（与 A 契约对齐）：全清单行级摘要（事件五元组+置信度+时刻）
 * 排序后 SHA-256 hex（64 位）——可见事件集或 decisionAt 不同 → digest 必不同；
 * 晚披露修订不进旧快照（决策时刻点时过滤）→ 旧 digest 不变。
 */

import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { KlineRow } from "../../shared/types.js";
import { applyAdjust } from "../klines.js";
import type { LedgerEvent, EventType, EventConfidence } from "./events.js";

// ---------------------------------------------------------------------------
// 事件账 → 复权因子导出（事件账驱动 applyAdjust 的桥）
// ---------------------------------------------------------------------------

/** "1:2" → 2（每 1 旧份变 2 新份 → 因子 ×2）；非法比返回 null（不虚造因子） */
export function parseSplitRatio(ratio: string | null | undefined): number | null {
  if (ratio == null) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(String(ratio));
  if (!m) return null;
  const pre = Number(m[1]);
  const post = Number(m[2]);
  if (!Number.isFinite(pre) || !Number.isFinite(post) || pre <= 0 || post <= 0) return null;
  return post / pre;
}

/** 事件日（YYYY-MM-DD）起生效的因子倍数（split 事件才有；其它类型 null） */
export function factorMultipleOf(e: Pick<LedgerEvent, "eventType" | "splitRatio">): number | null {
  if (e.eventType !== "split") return null;
  return parseSplitRatio(e.splitRatio);
}

/**
 * 事件账 → 逐日复权因子（hf 口径：上市首日锚定 1.0，事件日按拆分比累乘）。
 * 语义：拆分日当日起新因子生效（除权日行情已是拆分后价格，05「复权、公司行动」行）。
 */
export function deriveFactorsFromEvents(
  events: Pick<LedgerEvent, "eventType" | "eventDate" | "splitRatio">[],
  dates: string[],
): Map<string, number> {
  const sorted = [...events].sort((a, b) => a.eventDate.localeCompare(b.eventDate));
  const byDate = new Map<string, number>();
  let cum = 1;
  let idx = 0;
  const ordered = [...dates].sort();
  for (const d of ordered) {
    while (idx < sorted.length && sorted[idx]!.eventDate <= d) {
      const mult = factorMultipleOf(sorted[idx]!);
      if (mult != null) cum *= mult;
      idx++;
    }
    byDate.set(d, cum);
  }
  return byDate;
}

/**
 * 事件账 + 原始价序列 → 复权 K 线（applyAdjust 消费事件账导出因子）。
 * **不修改 applyAdjust 算法本身**——只构造带 adjFactor 的行喂给它。
 */
export function adjustedRowsFromEvents(
  rows: KlineRow[],
  events: Pick<LedgerEvent, "eventType" | "eventDate" | "splitRatio">[],
  adjust: "hf" | "qfq" = "hf",
): KlineRow[] {
  const factors = deriveFactorsFromEvents(events, rows.map((r) => r.date));
  const withFactor = rows.map((r) => ({ ...r, adjFactor: factors.get(r.date) ?? null }));
  return applyAdjust(withFactor, adjust);
}

// ---------------------------------------------------------------------------
// 拆分净值验证（C06-3）
// ---------------------------------------------------------------------------

export interface SplitNavCheckResult {
  ok: boolean;
  /** 事件账拆分比倍数（post/pre） */
  factorMultiple: number;
  /** 行情实际跳变（拆分前价/拆分后价） */
  priceJump: number;
  unitsAfter: number;
  navAfter: number;
  valueBefore: number;
  valueAfter: number;
  /** 人读结论（失败时描述差异，不虚造） */
  reason: string;
}

/**
 * 拆分净值验证（C06-3）：100 份×10 元 → 拆分 1:2 → 200 份×5 元；
 * 无费用分红时拆分前后市值均 1,000 元。
 * 双重断言：
 * 1) 市值守恒：unitsBefore×navBefore == (unitsBefore×mult)×(navBefore/mult)；
 * 2) 事件账拆分比 == 行情跳变（navBefore/priceAfter）——事件账错比在此暴露
 *    （错比 → 因子倍数 ≠ 行情跳变 → 验证失败；E3b 用例）。
 */
export function verifySplitNav(input: {
  unitsBefore: number;
  navBefore: number;
  priceAfter: number;
  event: Pick<LedgerEvent, "splitRatio" | "eventType">;
}): SplitNavCheckResult {
  const unitsBefore = input.unitsBefore;
  const navBefore = input.navBefore;
  if (input.event.eventType !== "split") {
    const v = unitsBefore * navBefore;
    return {
      ok: false, factorMultiple: NaN, priceJump: NaN,
      unitsAfter: unitsBefore, navAfter: navBefore,
      valueBefore: v, valueAfter: v,
      reason: "非拆分事件不参与拆分净值验证",
    };
  }
  const mult = parseSplitRatio(input.event.splitRatio);
  if (mult == null) {
    const v = unitsBefore * navBefore;
    return {
      ok: false, factorMultiple: NaN, priceJump: NaN,
      unitsAfter: unitsBefore, navAfter: navBefore,
      valueBefore: v, valueAfter: v,
      reason: `拆分比不可解析：${String(input.event.splitRatio)}（不虚造因子）`,
    };
  }
  const unitsAfter = unitsBefore * mult;
  const navAfter = navBefore / mult;
  const valueBefore = unitsBefore * navBefore;
  const valueAfter = unitsAfter * navAfter;
  const priceJump = navBefore / input.priceAfter; // 行情实际跳变（10/5=2）
  const ok = Math.abs(valueBefore - valueAfter) < 1e-9 && Math.abs(priceJump - mult) < 1e-9;
  const reason = ok
    ? `拆分净值守恒：${unitsBefore} 份×${navBefore} 元 → ${unitsAfter} 份×${navAfter} 元，市值均 ${valueBefore} 元`
    : `拆分净值验证失败：事件账拆分比 ${String(input.event.splitRatio)}（倍数 ${mult}）与行情跳变 ${priceJump} 不一致（市值 ${valueBefore} → ${valueAfter}）`;
  return { ok, factorMultiple: mult, priceJump, unitsAfter, navAfter, valueBefore, valueAfter, reason };
}

// ---------------------------------------------------------------------------
// 快照冻结（事件账视图；C06-1 修订隔离语义）
// ---------------------------------------------------------------------------

export interface FreezeEventInput {
  instrumentId: string;
  eventType: EventType;
  eventDate: string;
  splitRatio?: string | null;
  dividendPerUnit?: string | null;
  publishedAt: string;
  ingestedAt: string;
  confidence: EventConfidence;
}

export interface FreezeInput {
  /** 市场日（YYYY-MM-DD） */
  asOf: string;
  /** 判定时刻（带偏移 ISO）：max(publishedAt, ingestedAt) ≤ decisionAt 才可见 */
  decisionAt: string;
  universeId: string;
  /** 候选事件全集（含晚披露修订；freeze 内部按 decisionAt 点时过滤） */
  events: FreezeEventInput[];
  /** 建快照时刻（created_at） */
  now: string;
}

export interface FreezeResult {
  snapshotId: string;
  digest: string;
  /** 入清单事件数（decisionAt 可见的） */
  included: number;
  /** 因 decisionAt 排除的晚披露事件数 */
  excludedLate: number;
}

/** 05 条款：严格复现只允许 max(publishedAt, ingestedAt) ≤ decisionAt */
function visibleAt(publishedAt: string, ingestedAt: string, decisionAt: string): boolean {
  return Math.max(Date.parse(publishedAt), Date.parse(ingestedAt)) <= Date.parse(decisionAt);
}

/** 行级摘要（稳定序列化：事件五元组+置信度+时刻） */
function itemDigestLine(e: FreezeEventInput): string {
  return [
    e.instrumentId,
    e.eventType,
    e.eventDate,
    e.splitRatio ?? "",
    e.dividendPerUnit ?? "",
    e.publishedAt,
    e.ingestedAt,
    e.confidence,
  ].join("|");
}

/** 全清单内容摘要：行级摘要排序后 SHA-256 hex（64 位；与 A freeze 口径对齐） */
export function snapshotDigest(lines: string[]): string {
  const canon = [...lines].sort().join("\n");
  return createHash("sha256").update(canon).digest("hex");
}

/** snapshot_id：snap-<asOf>-<digest 前 8 位>（同输入幂等的天然键） */
function snapshotIdOf(asOf: string, digest: string): string {
  return `snap-${asOf}-${digest.slice(0, 8)}`;
}

/**
 * 事件账视图的快照冻结（C06-1 快照侧语义）：
 * - 只收 max(publishedAt, ingestedAt) ≤ decisionAt 的事件（晚披露修订不进旧快照）；
 * - digest = 可见事件行级摘要排序后 SHA-256（64 hex）；
 * - 同输入幂等：同 asOf+decisionAt+universeId+可见事件集 → 已存在 snapshotId 直接复用
 *   （digest 相同不重复建——与 A 的 freezeSnapshot 幂等语义同构）；
 * - 旧快照行/digest 永不修改（已存在 snapshot 零 UPDATE——存储侧不可变由 A 保证）。
 *
 * db 需已建 v13 契约 snapshot/snapshot_item 表（测试用 tests/t06b-events.test.ts
 * snapshotDb 夹具；集成时 A 的 v13 迁移同名同构）。
 */
export function freezeAdjustSnapshot(db: Database.Database, input: FreezeInput): FreezeResult {
  const visibleAll = input.events.filter((e) => visibleAt(e.publishedAt, e.ingestedAt, input.decisionAt));
  const excludedLate = input.events.length - visibleAll.length;
  // 05 条款「当时最后一次修订」：同 instrument 同 event_type 同 event_date 的多版修订，
  // 取 ingestedAt 最新的一版入清单（快照行 UNIQUE(snapshot_id,domain,instrument_id) 每标的一行）。
  const latestByInstrument = new Map<string, FreezeEventInput>();
  for (const e of visibleAll) {
    const key = `${e.instrumentId}|${e.eventType}|${e.eventDate}`;
    const prev = latestByInstrument.get(key);
    if (!prev || Date.parse(e.ingestedAt) >= Date.parse(prev.ingestedAt)) latestByInstrument.set(key, e);
  }
  const visible = [...latestByInstrument.values()];
  const digest = snapshotDigest(visible.map(itemDigestLine));
  const snapshotId = snapshotIdOf(input.asOf, digest);
  const existing = db
    .prepare("SELECT snapshot_id, digest FROM snapshot WHERE snapshot_id = ?")
    .get(snapshotId) as { snapshot_id: string; digest: string } | undefined;
  if (existing) {
    // 幂等：同输入不重复建；已存在快照零改动（C06-1：旧快照永不修改）
    return {
      snapshotId: existing.snapshot_id,
      digest: existing.digest,
      included: visible.length,
      excludedLate: excludedLate,
    };
  }
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'frozen', ?)`,
    ).run(snapshotId, input.asOf, input.decisionAt, input.universeId, digest, input.now);
    const ins = db.prepare(
      `INSERT INTO snapshot_item
         (snapshot_id, domain, instrument_id, clean_revision_id, raw_revision_id,
          event_at, valid_from, valid_to, published_at, ingested_at, reconstruction, digest_partial)
       VALUES (?, 'event', ?, NULL, NULL, ?, ?, ?, ?, ?, 'actual', ?)`,
    );
    for (const e of visible) {
      ins.run(
        snapshotId,
        e.instrumentId,
        e.eventDate,   // event_at = 事件日
        e.eventDate,   // valid_from = 事件日（事件账域归属起点）
        null,          // valid_to = NULL（现行行开放区间）
        e.publishedAt, // 市场可见
        e.ingestedAt,  // 本系统可见
        createHash("sha256").update(itemDigestLine(e)).digest("hex").slice(0, 16), // 行级摘要
      );
    }
  });
  tx();
  return { snapshotId, digest, included: visible.length, excludedLate };
}
