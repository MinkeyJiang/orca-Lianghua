/**
 * S1-T06-B · 破坏矩阵反回归测试（先红先行版：夹具/模块未建 → 红）
 * ================================
 * 破坏矩阵（注入点 = 红转绿实现入口；破坏方式见 scratch/evidence/t06b-red-index.md）：
 * | 用例 | 注入点 | 破坏方式 |
 * |---|---|---|
 * | BM-1 疑点键 | src/server/snapshot/events.ts gateCrossEventResearch（confidence 过滤） | pending/suspected 放行（疑点不阻断）→ 假研究放行 |
 * | BM-2 来源证据 | events.ts registerEvent（source_raw_id/source_provider 校验） | 无证据也登记 → 虚造事件 |
 * | BM-3 时刻序 | events.ts registerEvent（ingested ≥ published） | 时刻倒挂放行 → 可见性语义破坏 |
 * | BM-4 因子缺失码 | events.ts gateAdjustResearch（UNAVAILABLE_AT_TIME 分支） | 缺因子放行 / code 错置 → C06-2 失守 |
 * | BM-5 点时可见性 | src/server/snapshot/adjustFreeze.ts freezeAdjustSnapshot（visibleAt max(published,ingested)≤decisionAt） | 晚披露进旧快照 → C06-1 失败 |
 * | BM-6 幂等 | adjustFreeze.ts freezeAdjustSnapshot（snapshot_id 幂等复用） | 同输入重复建/改旧快照 → 复现性破坏 |
 * | BM-7 拆分因子 | adjustFreeze.ts deriveFactorsFromEvents（split 比例→因子累乘） | 因子倍数取倒/漏乘 → 复权失真 |
 * | BM-8 净值守恒 | adjustFreeze.ts verifySplitNav（市值守恒+错比暴露双断言） | 只查守恒不查错比 → 事件账错比漏报 |
 * 全部 hermetic（:memory: 夹具）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  registerEvent,
  gateCrossEventResearch,
  gateAdjustResearch,
} from "../src/server/snapshot/events.ts";
import {
  deriveFactorsFromEvents,
  adjustedRowsFromEvents,
  verifySplitNav,
  freezeAdjustSnapshot,
} from "../src/server/snapshot/adjustFreeze.ts";
import { ledgerDb, snapshotDb, mkRow, seedSplit } from "./t06b-events.test.ts";
import type { LedgerEvent } from "../src/server/snapshot/events.ts";

/** 夹具事件（confirmed 基线） */
function confirmedEvent(overrides: Partial<Parameters<typeof registerEvent>[1]> = {}): Parameters<typeof registerEvent>[1] {
  return {
    instrumentId: "SZ000001",
    eventType: "split",
    eventDate: "2026-02-02",
    splitRatio: "1:2",
    publishedAt: "2026-02-01T16:00:00+08:00",
    ingestedAt: "2026-02-01T16:05:00+08:00",
    confidence: "confirmed",
    sourceProvider: "tencent-tx",
    ...overrides,
  };
}

// BM-1 疑点键：pending/suspected 必须阻断（防「疑点放行」回归）
test("T06-B BM-1：pending 与 suspected 事件均阻断跨事件复权研究（防疑点放行回归）", () => {
  const db = ledgerDb();
  for (const c of ["pending", "suspected"] as const) {
    seedSplit(db, { confidence: c, instrumentId: "SZ000001", eventDate: "2026-02-02" });
    const gate = gateCrossEventResearch(db, { instrumentId: "SZ000001", from: "2026-01-01", to: "2026-03-01" });
    assert.equal(gate.allowed, false, `${c} 事件必须阻断`);
    assert.equal(gate.status, 422);
    assert.equal(gate.code, "EVENT_PENDING");
    assert.equal(gate.rawPriceAllowed, true, "原价查看恒放行");
    // 区间不覆盖事件日 → 不阻断（跨事件封锁语义只限涉及该事件区间的复权研究）
    const outside = gateCrossEventResearch(db, { instrumentId: "SZ000001", from: "2026-03-01", to: "2026-04-01" });
    assert.equal(outside.allowed, true, "区间不含事件日不阻断（封锁语义精确到事件区间）");
    db.prepare("DELETE FROM event_ledger").run(); // 下一轮干净夹具
  }
});

// BM-2 来源证据：无 raw_revision 引用且无 provider → 拒绝登记（不虚造）
test("T06-B BM-2：无来源证据（raw_revision 引用与 provider 全空）→ 422 拒绝登记", () => {
  const db = ledgerDb();
  assert.throws(
    () => registerEvent(db, confirmedEvent({ sourceRawId: null, sourceProvider: null })),
    (err: Error) => (err as Error & { status?: number }).status === 422,
    "无证据事件不得入账（数据不虚造）",
  );
  // 虚假 raw_revision 引用（不存在 id）同样拒绝
  assert.throws(
    () => registerEvent(db, confirmedEvent({ sourceRawId: 999999 })),
    (err: Error) => (err as Error & { status?: number }).status === 422,
    "引用不存在的 raw_revision = 虚造来源，拒绝",
  );
  // 合法 provider 登记成功
  const ok = registerEvent(db, confirmedEvent());
  assert.equal(ok.confidence, "confirmed");
});

// BM-3 时刻序：ingested_at ≥ published_at（本系统可见不早于市场可见）
test("T06-B BM-3：ingested_at 早于 published_at → 422 拒绝（时刻序关系锁定）", () => {
  const db = ledgerDb();
  assert.throws(
    () =>
      registerEvent(db, confirmedEvent({
        publishedAt: "2026-02-01T18:00:00+08:00",
        ingestedAt: "2026-02-01T16:05:00+08:00",
      })),
    (err: Error) => (err as Error & { status?: number }).status === 422,
    "入库时刻早于公告时刻 = 时刻序破坏，拒绝",
  );
});

// BM-4 因子缺失：C06-2 语义码与 reason 指向（防「缺因子静默放行」回归）
test("T06-B BM-4：缺因子 → 422 UNAVAILABLE_AT_TIME 且 reason 逐日指向；齐备放行", () => {
  const db = ledgerDb();
  const hasFactor = (d: string): boolean => d >= "2026-02-03";
  const gate = gateAdjustResearch(db, {
    instrumentId: "SZ000001",
    from: "2026-02-01",
    to: "2026-02-05",
    hasFactorOn: hasFactor,
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.status, 422);
  assert.equal(gate.code, "UNAVAILABLE_AT_TIME");
  assert.ok((gate.reason ?? "").includes("2026-02-01") && (gate.reason ?? "").includes("2026-02-02"));
  // 齐备 + 无疑点 → 放行
  const ok = gateAdjustResearch(db, {
    instrumentId: "SZ000001",
    from: "2026-02-03",
    to: "2026-02-05",
    hasFactorOn: hasFactor,
  });
  assert.equal(ok.allowed, true);
});

// BM-5 点时可见性：晚披露修订不得进入旧快照（C06-1 语义侧）
test("T06-B BM-5：晚披露修订被 decisionAt 排除（included/excludedLate 计数正确）", () => {
  const db = snapshotDb();
  const base = {
    instrumentId: "SZ000001",
    eventType: "split" as const,
    eventDate: "2026-02-02",
    splitRatio: "1:2",
    publishedAt: "2026-02-01T16:00:00+08:00",
    ingestedAt: "2026-02-01T16:05:00+08:00",
    confidence: "confirmed" as const,
  };
  const correction = { ...base, splitRatio: "1:3", publishedAt: "2026-02-02T16:00:00+08:00", ingestedAt: "2026-02-02T16:05:00+08:00" };
  const r = freezeAdjustSnapshot(db, {
    asOf: "2026-02-02",
    decisionAt: "2026-02-02T15:00:00+08:00", // 修订（16:00）晚于判定 → 排除
    universeId: "u-bm",
    events: [base, correction],
    now: "2026-02-02T15:00:10+08:00",
  });
  assert.equal(r.included, 1, "只有 decisionAt 前披露的首版入清单");
  assert.equal(r.excludedLate, 1, "晚披露修订计数排除");
  // 修订在 decisionAt 之前 → 都进
  const db2 = snapshotDb();
  const r2 = freezeAdjustSnapshot(db2, {
    asOf: "2026-02-05",
    decisionAt: "2026-02-05T15:00:00+08:00",
    universeId: "u-bm",
    events: [base, correction],
    now: "2026-02-05T15:00:10+08:00",
  });
  void db;
  // 05 条款「当时最后一次修订」：同标的多版修订，入清单取 ingestedAt 最新一版（1 行），
  // 旧版不丢——在 raw/clean 修订链与事件账中保留；快照行 UNIQUE(snapshot_id,domain,instrument_id)。
  assert.equal(r2.included, 1, "次日决策：两版均可见，入清单取 ingested 最新一版（1 行）");
  assert.ok(r2.excludedLate === 0, "无晚披露排除（两版都过了 decisionAt 门）");
});

// BM-6 幂等与不可变：同输入同 snapshotId；已存在快照零改动
test("T06-B BM-6：同输入幂等复用 snapshotId；重复 freeze 不改旧快照行", () => {
  const db = snapshotDb();
  const ev = {
    instrumentId: "SZ000001",
    eventType: "split" as const,
    eventDate: "2026-02-02",
    splitRatio: "1:2",
    publishedAt: "2026-02-01T16:00:00+08:00",
    ingestedAt: "2026-02-01T16:05:00+08:00",
    confidence: "confirmed" as const,
  };
  const a = freezeAdjustSnapshot(db, { asOf: "2026-02-02", decisionAt: "2026-02-02T15:00:00+08:00", universeId: "u-bm6", events: [ev], now: "2026-02-02T15:00:05+08:00" });
  const beforeRows = db.prepare("SELECT * FROM snapshot_item WHERE snapshot_id = ? ORDER BY id").all(a.snapshotId);
  const b = freezeAdjustSnapshot(db, { asOf: "2026-02-02", decisionAt: "2026-02-02T15:00:00+08:00", universeId: "u-bm6", events: [ev], now: "2026-02-02T16:00:00+08:00" });
  assert.equal(a.snapshotId, b.snapshotId);
  assert.equal(a.digest, b.digest);
  const afterRows = db.prepare("SELECT * FROM snapshot_item WHERE snapshot_id = ? ORDER BY id").all(a.snapshotId);
  assert.deepEqual(afterRows, beforeRows, "重复 freeze 后旧快照 item 行零变化");
  const headRow = db.prepare("SELECT created_at, digest, status FROM snapshot WHERE snapshot_id = ?").get(a.snapshotId) as { created_at: string; digest: string; status: string };
  assert.equal(headRow.created_at, "2026-02-02T15:00:05+08:00", "快照头 created_at 保留首建时刻（零改动）");
});

// BM-7 拆分因子导出：倍数方向与多事件累乘（防因子取倒/漏乘）
test("T06-B BM-7：事件账→因子导出：1:2→×2；1:3→×3；连乘 2×3=6；非拆分事件不产生倍数", () => {
  const mk = (splitRatio: string, eventType: "split" | "dividend" = "split"): Pick<LedgerEvent, "eventType" | "eventDate" | "splitRatio"> => ({
    eventType,
    eventDate: "2026-02-02",
    splitRatio,
  });
  const f1 = deriveFactorsFromEvents([mk("1:2")], ["2026-02-01", "2026-02-02"]);
  assert.equal(f1.get("2026-02-01"), 1);
  assert.equal(f1.get("2026-02-02"), 2, "拆分日 ×2（非 1/2——因子方向锁定）");
  const f2 = deriveFactorsFromEvents([mk("1:3")], ["2026-02-03"]);
  assert.equal(f2.get("2026-02-03"), 3);
  const f3 = deriveFactorsFromEvents([mk("1:2"), { eventType: "split", eventDate: "2026-03-02", splitRatio: "1:3" }], ["2026-02-02", "2026-03-02", "2026-04-02"]);
  assert.equal(f3.get("2026-03-02"), 6, "两次拆分连乘 2×3=6");
  const f4 = deriveFactorsFromEvents([mk("10:3", "dividend")], ["2026-02-02"]);
  assert.equal(f4.get("2026-02-02"), 1, "分红事件不产生拆分因子倍数");
});

// BM-8 净值验证双断言：市值守恒 + 错比暴露（防「只查守恒漏错比」）
test("T06-B BM-8：verifySplitNav 守恒通过 + 错比暴露；错比时 ok=false 带理由", () => {
  // 正确 1:2：行情 10→5，倍数 2 → 守恒 + 一致 → ok
  const ok = verifySplitNav({ unitsBefore: 100, navBefore: 10, priceAfter: 5, event: { splitRatio: "1:2", eventType: "split" } });
  assert.equal(ok.ok, true);
  assert.equal(ok.valueBefore, 1000);
  assert.equal(ok.valueAfter, 1000);
  // 错比 1:3：unitsAfter=300 但行情真实 200 份 → 因子倍数 ≠ 行情跳变 → 暴露
  const bad = verifySplitNav({ unitsBefore: 100, navBefore: 10, priceAfter: 5, event: { splitRatio: "1:3", eventType: "split" } });
  assert.equal(bad.ok, false, "事件账错比必须暴露（double-check：倍数 vs 行情跳变）");
  // 错比时「事件账口径市值」碰巧守恒（300×(10/3)=1000），单查守恒会漏报 → 双断言是必要注入点
  assert.equal(Math.round(bad.valueAfter), 1000);
  // 事件账驱动复权序列：正确比 → hf 连续；错比 → 不连续（第三暴露面）
  const ev = { eventType: "split" as const, eventDate: "2026-02-02", splitRatio: "1:2" };
  const hf = adjustedRowsFromEvents([mkRow("2026-02-01", 10, null), mkRow("2026-02-02", 5, null)], [ev], "hf");
  assert.equal(hf[0]!.close, 10);
  assert.equal(hf[1]!.close, 10, "正确比下 hf 序列连续（现有 applyAdjust 对拆分语义正确）");
});
