/**
 * S1-T05-B 健康探测与对账仲裁引擎（逻辑层）—— 先红用例集
 * =====================================================
 * 设计依据：05「来源注册和运行流程」第 2 条四级检查 +「多源对账与仲裁」
 * 阈值表 +「健康状态」表；07 A05 + 共用规则；12 C05；01 E09。
 *
 * C05 三场景（hermetic 夹具演示对照）：
 *   C05-1  两包装同上游 → 判单源（不互投信任票，不产生 conflict）；
 *   C05-2  两独立最终收盘差一跳 → conflict 落库 + 原值并列 + researchAllowed=false；
 *   C05-3  503 后恢复 → 重验新批次不改旧批次（恢复状态机）。
 *
 * 先红证据：scratch/evidence/t05b-red-*.log（逐用例，基线 main@93ca3e7，
 * tsc 0 错 / Node 357=352 过+5 跳过——本批只增不减）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureQualityFixtureTables, seedSource } from "../src/server/quality/fixture.ts";

/** 独立内存库（不碰生产库；不使用全局 db.ts 句柄——引擎纯注入式） */
function freshDb(): Database.Database {
  const db = new Database(":memory:");
  ensureQualityFixtureTables(db);
  return db;
}

/** 固定时钟（12：固定时钟；本批全部用例以此为 now） */
const NOW = "2026-12-18T15:30:00+08:00";
const D = "2026-12-18"; // 交易日（周五）
const NOON_BREAK = "2026-12-18T12:00:00+08:00"; // 午休
const HOLIDAY = "2026-12-25T10:00:00+08:00"; // 节假日（周五，夹具日历标记休市）

/** 夹具交易日历：2026-12-18 交易日；2026-12-25 休市；其余按周末判定 */
function fixtureCalendar(d: string): { available: boolean; trading: boolean | null } {
  const day = new Date(`${d}T00:00:00Z`).getUTCDay();
  if (d === "2026-12-25") return { available: true, trading: false };
  if (day === 0 || day === 6) return { available: true, trading: false };
  return { available: true, trading: true };
}

/** A 股最小价位 0.01 元（tick 量化基准；仅夹具用，生产以证券主档为准） */
const TICK = 0.01;

// ---------------------------------------------------------------------------
// 1) 四级检查独立可辨（防「HTTP 200 即健康」回归）
// ---------------------------------------------------------------------------

test("T05-B L1：HTTP 200 但解析失败 → accessible=pass / parseable=fail（200 不替代后三级）", async () => {
  const { runHealthCheck } = await import("../src/server/quality/healthEngine.ts");
  const db = freshDb();
  const sid = seedSource(db, { provider: "p1", family: "famA", domain: "close_ohlc" });
  // 注入式 fetch：返回 200 但 body 非法 JSON（结构不可解析）
  const fetchStub = async () => ({
    status: 200,
    ok: true,
    json: async () => {
      throw new Error("Unexpected token < in JSON");
    },
    text: async () => "<html>502 Bad Gateway</html>",
    latencyMs: 12,
  });
  const res = await runHealthCheck({
    db,
    sourceId: sid,
    instrumentId: "SH600519",
    domain: "close_ohlc",
    now: NOW,
    fetchImpl: fetchStub,
    calendar: fixtureCalendar,
    tick: TICK,
  });
  const byType = new Map(res.checks.map((c) => [c.checkType, c]));
  assert.equal(byType.get("accessible")?.result, "pass", "HTTP 200 → accessible=pass");
  assert.equal(byType.get("parseable")?.result, "fail", "非法 JSON → parseable=fail（防 200 即健康）");
  assert.equal(byType.get("fresh")?.result, "unknown", "后三级未被前级替代：fresh 独立记录");
  assert.equal(byType.get("quality")?.result, "unknown", "quality 独立记录");
  // 逐级落 source_check_log（4 行）
  const n = db
    .prepare("SELECT COUNT(*) AS n FROM source_check_log WHERE source_id = ?")
    .get(sid) as { n: number };
  assert.equal(n.n, 4, "四级逐级独立记录到 source_check_log");
  db.close();
});

test("T05-B L2：数值非有限（NaN/Infinity/超界）→ parseable=fail；业务约束违例 → quality=fail", async () => {
  const { runHealthCheck } = await import("../src/server/quality/healthEngine.ts");
  const db = freshDb();
  const sid = seedSource(db, { provider: "p1", family: "famA", domain: "close_ohlc" });
  const fetchStub = async () => ({
    status: 200,
    ok: true,
    json: async () => ({ close: Number.NaN, open: 10, high: 11, low: 9 }),
    text: async () => "ok",
    latencyMs: 5,
  });
  const res = await runHealthCheck({
    db,
    sourceId: sid,
    instrumentId: "SH600519",
    domain: "close_ohlc",
    now: NOW,
    fetchImpl: fetchStub,
    calendar: fixtureCalendar,
    tick: TICK,
  });
  const byType = new Map(res.checks.map((c) => [c.checkType, c]));
  assert.equal(byType.get("accessible")?.result, "pass");
  assert.equal(byType.get("parseable")?.result, "fail", "NaN → 结构可解析但数值非有限 → fail");
  db.close();
});

test("T05-B L3：业务约束 low≤open/close≤high、量额非负 → 违例记 quality=fail（隔离可辨）", async () => {
  const { runHealthCheck } = await import("../src/server/quality/healthEngine.ts");
  const db = freshDb();
  const sid = seedSource(db, { provider: "p1", family: "famA", domain: "close_ohlc" });
  const fetchStub = async () => ({
    status: 200,
    ok: true,
    json: async () => ({ open: 11.5, close: 10.2, high: 11, low: 9.8, volume: -100, amount: 1e7 }),
    text: async () => "ok",
    latencyMs: 5,
  });
  const res = await runHealthCheck({
    db,
    sourceId: sid,
    instrumentId: "SH600519",
    domain: "close_ohlc",
    now: NOW,
    fetchImpl: fetchStub,
    calendar: fixtureCalendar,
    tick: TICK,
  });
  const byType = new Map(res.checks.map((c) => [c.checkType, c]));
  assert.equal(byType.get("parseable")?.result, "pass", "数值均有限 → parseable=pass");
  assert.equal(byType.get("quality")?.result, "fail", "open>high 与 volume<0 → quality=fail");
  db.close();
});

test("T05-B L4：缺源时间不可判新鲜 → fresh=unknown，不虚判（数据不虚造）", async () => {
  const { runHealthCheck } = await import("../src/server/quality/healthEngine.ts");
  const db = freshDb();
  const sid = seedSource(db, { provider: "p1", family: "famA", domain: "close_ohlc" });
  const fetchStub = async () => ({
    status: 200,
    ok: true,
    json: async () => ({ open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 1000, amount: 100 }),
    text: async () => "ok",
    latencyMs: 5,
    // 无 sourceAt / 无 eventAt → 缺源时间
  });
  const res = await runHealthCheck({
    db,
    sourceId: sid,
    instrumentId: "SH600519",
    domain: "close_ohlc",
    now: NOW,
    fetchImpl: fetchStub,
    calendar: fixtureCalendar,
    tick: TICK,
  });
  const byType = new Map(res.checks.map((c) => [c.checkType, c]));
  assert.equal(byType.get("fresh")?.result, "unknown", "缺源时间 → unknown（不虚判新鲜）");
  db.close();
});

test("T05-B L5：权限失败不重试（entitlement 失败 fetch 仅 1 次调用，不进重试）", async () => {
  const { runHealthCheck } = await import("../src/server/quality/healthEngine.ts");
  const db = freshDb();
  const sid = seedSource(db, { provider: "p1", family: "famA", domain: "close_ohlc", entitlementStatus: "active" });
  let calls = 0;
  const fetchStub = async () => {
    calls += 1;
    return { status: 403, ok: false, json: async () => ({}), text: async () => "forbidden", latencyMs: 3 };
  };
  const res = await runHealthCheck({
    db,
    sourceId: sid,
    instrumentId: "SH600519",
    domain: "close_ohlc",
    now: NOW,
    fetchImpl: fetchStub,
    calendar: fixtureCalendar,
    tick: TICK,
  });
  const byType = new Map(res.checks.map((c) => [c.checkType, c]));
  assert.equal(byType.get("accessible")?.result, "fail", "403 → accessible=fail");
  assert.ok(
    (byType.get("accessible")?.detail ?? "").includes("entitlement"),
    `失败分类显式化：detail 含 entitlement（权限失败），got: ${byType.get("accessible")?.detail}`,
  );
  assert.equal(calls, 1, "权限失败不重试：fetch 恰好 1 次调用");
  db.close();
});

test("T05-B L6：午休/节假日不虚报过期 —— 合法休市用最近应有批次（历不可得=unknown）", async () => {
  const { runHealthCheck } = await import("../src/server/quality/healthEngine.ts");
  // 6a：节假日 10:00 查询，数据停留在最近应有交易日（12-24 收盘）→ fresh=pass 不虚报
  const db1 = freshDb();
  const sid1 = seedSource(db1, {
    provider: "p1",
    family: "famA",
    domain: "close_ohlc",
    expectedUpdateAt: "15:30",
  });
  const res1 = await runHealthCheck({
    db: db1,
    sourceId: sid1,
    instrumentId: "SH600519",
    domain: "close_ohlc",
    now: HOLIDAY,
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      json: async () => ({ open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 1000, amount: 100, sourceAt: "2026-12-24T15:00:00+08:00" }),
      text: async () => "ok",
      latencyMs: 5,
    }),
    calendar: fixtureCalendar,
    tick: TICK,
  });
  const f1 = new Map(res1.checks.map((c) => [c.checkType, c])).get("fresh");
  assert.equal(f1?.result, "pass", "节假日合法休市 → 最近应有批次即新鲜，不虚报过期");
  db1.close();

  // 6b：日历不可得 → fresh=unknown（不猜）
  const db2 = freshDb();
  const sid2 = seedSource(db2, { provider: "p1", family: "famA", domain: "close_ohlc" });
  const res2 = await runHealthCheck({
    db: db2,
    sourceId: sid2,
    instrumentId: "SH600519",
    domain: "close_ohlc",
    now: NOW,
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      json: async () => ({ open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 1000, amount: 100, sourceAt: "2026-12-17T15:00:00+08:00" }),
      text: async () => "ok",
      latencyMs: 5,
    }),
    calendar: () => ({ available: false }),
    tick: TICK,
  });
  const f2 = new Map(res2.checks.map((c) => [c.checkType, c])).get("fresh");
  assert.equal(f2?.result, "unknown", "历不可得 → unknown（不虚判）");
  db2.close();

  // 6c：交易日盘中 12:00（午休），报价停在中午前最近快照 → fresh=pass
  const db3 = freshDb();
  const sid3 = seedSource(db3, { provider: "p1", family: "famA", domain: "intraday_quote" });
  const res3 = await runHealthCheck({
    db: db3,
    sourceId: sid3,
    instrumentId: "SH600519",
    domain: "intraday_quote",
    now: NOON_BREAK,
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      json: async () => ({ price: 10.2, sourceAt: "2026-12-18T11:25:00+08:00" }),
      text: async () => "ok",
      latencyMs: 5,
    }),
    calendar: fixtureCalendar,
    tick: TICK,
  });
  const f3 = new Map(res3.checks.map((c) => [c.checkType, c])).get("fresh");
  assert.equal(f3?.result, "pass", "午休用最近应有批次，不视为超时");
  db3.close();
});

// ---------------------------------------------------------------------------
// 2) 单源族一票（C05-1）
// ---------------------------------------------------------------------------

test("T05-B C05-1：两包装同上游（同 family）不同值 → 不产生 conflict，如实标单源", async () => {
  const { reconcileDomain } = await import("../src/server/quality/reconciliation.ts");
  const db = freshDb();
  // 两个「源」，同一 upstream_family（东财包装两道）
  const sid1 = seedSource(db, { provider: "wrapA", family: "eastmoney", domain: "close_ohlc" });
  const sid2 = seedSource(db, { provider: "wrapB", family: "eastmoney", domain: "close_ohlc" });
  const verdicts = await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "eastmoney", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.2 } },
      { sourceId: sid2, family: "eastmoney", instrumentId: "SH600519", eventAt: D, domain: "close_ohlc", values: { close: 10.5 } },
    ],
    now: NOW,
    tick: TICK,
  });
  assert.equal(verdicts.length, 1, "同族只出一票：多候选并成一个 verdict");
  const v = verdicts[0]!;
  assert.equal(v.independentFamilies, 1, "独立源族数=1（包装源不互投信任票）");
  assert.equal(v.conflict, undefined, "单族不同值不产生 conflict（一票制）");
  assert.equal(v.researchAllowed, true, "单源可用 → 可研究但必须如实标单源（探索口径由展示层标注）");
  assert.equal(v.consensus?.close, 10.5, "一票值取族内最后候选（按登记优先级注入顺序）");
  // 库内无 conflict 行
  const n = db.prepare("SELECT COUNT(*) AS n FROM conflict").get() as { n: number };
  assert.equal(n.n, 0, "conflict 表零写入");
  db.close();
});

// ---------------------------------------------------------------------------
// 3) 差一跳冲突（C05-2）
// ---------------------------------------------------------------------------

test("T05-B C05-2：两独立源收盘差 1 tick → conflict 落库 + 原值并列 + researchAllowed=false", async () => {
  const { reconcileDomain } = await import("../src/server/quality/reconciliation.ts");
  const db = freshDb();
  const sid1 = seedSource(db, { provider: "tushare", family: "tushare", domain: "close_ohlc" });
  const sid2 = seedSource(db, { provider: "tencent", family: "tencent", domain: "close_ohlc" });
  const verdicts = await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "tushare", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.20, open: 10.00, high: 10.30, low: 9.90 } },
      { sourceId: sid2, family: "tencent", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.21, open: 10.00, high: 10.30, low: 9.90 } },
    ],
    now: NOW,
    tick: TICK,
  });
  assert.equal(verdicts.length, 1);
  const v = verdicts[0]!;
  assert.equal(v.independentFamilies, 2);
  assert.ok(v.conflict, "差一跳 → 冲突");
  assert.equal(v.researchAllowed, false, "冲突字段禁止研究");
  assert.ok(v.conflict!.id && v.conflict!.id > 0, "conflict 落库取得行 id");
  const row = db.prepare("SELECT * FROM conflict WHERE id = ?").get(v.conflict!.id) as {
    domain: string;
    candidates: string;
    tolerance: string;
    delta: string;
    status: string;
  };
  assert.equal(row.domain, "close_ohlc");
  const cands = JSON.parse(row.candidates) as { sourceId: number; values: Record<string, number | null> }[];
  assert.equal(cands.length, 2, "candidates 全集（原值并列，不取均值不删改）");
  assert.ok(cands.some((c) => c.values.close === 10.2) && cands.some((c) => c.values.close === 10.21), "两侧原值都在");
  assert.equal(row.status, "open");
  db.close();
});

test("T05-B C05-2b：量额舍入差 ≤ max(1元, 较大绝对额×0.0001) → 舍入差保留原值不冲突", async () => {
  const { reconcileDomain } = await import("../src/server/quality/reconciliation.ts");
  const db = freshDb();
  const sid1 = seedSource(db, { provider: "tushare", family: "tushare", domain: "volume_amount" });
  const sid2 = seedSource(db, { provider: "tencent", family: "tencent", domain: "volume_amount" });
  // 额 10000 万 vs 10000.5 万：差 5000 元 > max(1, 100000000*1e-4=10000)？不——10000 万=1e8 元，阈值 1 万元 → 5000 元 ≤ 阈值 → 舍入差
  const verdicts = await reconcileDomain({
    db,
    domain: "volume_amount",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "tushare", instrumentId: "SH600519", domain: "volume_amount", eventAt: D, values: { amount: 100_000_000, volume: 1_000_000 } },
      { sourceId: sid2, family: "tencent", instrumentId: "SH600519", domain: "volume_amount", eventAt: D, values: { amount: 100_005_000, volume: 1_000_000 } },
    ],
    now: NOW,
    tick: TICK,
  });
  const v = verdicts[0]!;
  assert.equal(v.conflict, undefined, "额差在舍入容差内 → 不冲突（保留原值供审计）");
  assert.equal(v.researchAllowed, true);
  db.close();
});

test("T05-B C05-2c：单位不同 → 不可比（不冲突不误报）；复权价对原价 → 拒绝对账", async () => {
  const { reconcileDomain } = await import("../src/server/quality/reconciliation.ts");
  const db = freshDb();
  const sid1 = seedSource(db, { provider: "a", family: "famA", domain: "volume_amount" });
  const sid2 = seedSource(db, { provider: "b", family: "famB", domain: "volume_amount" });
  // 2c-1：量单位不同（股 vs 手）→ not_comparable
  const r1 = await reconcileDomain({
    db,
    domain: "volume_amount",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "famA", instrumentId: "SH600519", domain: "volume_amount", eventAt: D, values: { volume: 1_000_000 }, unit: "share" },
      { sourceId: sid2, family: "famB", instrumentId: "SH600519", domain: "volume_amount", eventAt: D, values: { volume: 10_000 }, unit: "lot" },
    ],
    now: NOW,
    tick: TICK,
  });
  assert.equal(r1[0]!.comparable, false, "单位不同 → 记不可比");
  assert.equal(r1[0]!.conflict, undefined, "不可比不产生冲突");
  assert.ok(r1[0]!.notComparableReason, "不可比必须给原因");
  // T05-D 裁定修正（选项 A）：不可比=未知独立性实质情形（两源各说各话真值未知）
  // → fail-closed 禁止研究；等齐重对账后恢复（05「冲突或未知独立性→禁止研究」）
  assert.equal(r1[0]!.researchAllowed, false, "不可比=未知独立性 → 禁止研究（fail-closed，主管裁定选项 A）");
  assert.equal(r1[0]!.researchPending, true, "不可比标 researchPending（等齐重对账后恢复，与冲突禁研区别）");

  // 2c-2：复权价 vs 原价 → 拒绝对账（禁复权价对原价）
  const r2 = await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "famA", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.2 }, adjust: "raw" },
      { sourceId: sid2, family: "famB", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 12.2 }, adjust: "qfq" },
    ],
    now: NOW,
    tick: TICK,
  });
  assert.equal(r2[0]!.comparable, false, "复权基准不同 → 不可比（禁止对账）");
  assert.equal(r2[0]!.conflict, undefined);
  assert.equal(r2[0]!.researchAllowed, false, "复权基准不同=未知独立性 → 禁止研究（主管裁定选项 A）");
  db.close();
});

test("T05-B C05-2d：盘中报价源时间差 ≤3 秒同会话可对账；一跳差异仅供展示禁作成交证据；>3 秒未对齐", async () => {
  const { reconcileDomain } = await import("../src/server/quality/reconciliation.ts");
  const db = freshDb();
  const sid1 = seedSource(db, { provider: "a", family: "famA", domain: "intraday_quote" });
  const sid2 = seedSource(db, { provider: "b", family: "famB", domain: "intraday_quote" });

  // 2 秒差 + 差一跳 → 展示兼容（允许一跳），禁作成交证据（verdict 标注）
  const r1 = await reconcileDomain({
    db,
    domain: "intraday_quote",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "famA", instrumentId: "SH600519", domain: "intraday_quote", eventAt: D, values: { price: 10.20 }, quotedAt: "2026-12-18T14:59:58+08:00", session: "continuous" },
      { sourceId: sid2, family: "famB", instrumentId: "SH600519", domain: "intraday_quote", eventAt: D, values: { price: 10.21 }, quotedAt: "2026-12-18T14:59:56+08:00", session: "continuous" },
    ],
    now: NOW,
    tick: TICK,
  });
  assert.equal(r1[0]!.comparable, true, "≤3 秒同会话 → 可对齐");
  assert.ok(r1[0]!.conflict === undefined, "不同时间戳一跳内 → 展示兼容不落冲突");

  // 4 秒差 → 未对齐（not comparable）
  const r2 = await reconcileDomain({
    db,
    domain: "intraday_quote",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "famA", instrumentId: "SH600519", domain: "intraday_quote", eventAt: D, values: { price: 10.20 }, quotedAt: "2026-12-18T15:00:00+08:00", session: "continuous" },
      { sourceId: sid2, family: "famB", instrumentId: "SH600519", domain: "intraday_quote", eventAt: D, values: { price: 10.21 }, quotedAt: "2026-12-18T14:59:56+08:00", session: "continuous" },
    ],
    now: NOW,
    tick: TICK,
  });
  assert.equal(r2[0]!.comparable, false, ">3 秒 → 未对齐（等齐或记不可比）");
  assert.equal(r2[0]!.researchAllowed, false, "源时间未对齐=未知独立性 → 禁止研究（主管裁定选项 A）");
  db.close();
});

test("T05-B C05-2e：复权归一相对差 >1e-6 或事件日/拆分方向不一致 → 冲突", async () => {
  const { reconcileDomain } = await import("../src/server/quality/reconciliation.ts");
  const db = freshDb();
  const sid1 = seedSource(db, { provider: "a", family: "famA", domain: "adjust_factor" });
  const sid2 = seedSource(db, { provider: "b", family: "famB", domain: "adjust_factor" });
  // 归一后 1.0000000 vs 1.0000011 → 相对差 1.1e-6 > 1e-6 → 冲突
  const r = await reconcileDomain({
    db,
    domain: "adjust_factor",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "famA", instrumentId: "SH600519", domain: "adjust_factor", eventAt: D, values: { factor: 1.0000000, splitRatio: 1, eventDay: D } },
      { sourceId: sid2, family: "famB", instrumentId: "SH600519", domain: "adjust_factor", eventAt: D, values: { factor: 1.0000011, splitRatio: 1, eventDay: D } },
    ],
    now: NOW,
    tick: TICK,
  });
  assert.ok(r[0]!.conflict, "归一相对差超限 → 冲突");
  assert.equal(r[0]!.researchAllowed, false);
  db.close();
});

// ---------------------------------------------------------------------------
// 4) 恢复状态机（C05-3）
// ---------------------------------------------------------------------------

test("T05-B C05-3a：连续三次失败 → 进入冷却（停 60 秒）；冷却内单请求试探节流生效", async () => {
  const { createRecoveryTracker } = await import("../src/server/quality/reconciliation.ts");
  const t = createRecoveryTracker({ now: () => Date.parse(NOW) });
  // 三次失败
  t.recordFailure("s1", NOW);
  t.recordFailure("s1", NOW);
  t.recordFailure("s1", NOW);
  assert.equal(t.state("s1"), "cooldown", "三连败 → 停 60 秒（cooldown）");
  // 冷却期内（未满 60 秒）试探请求不放行——停 60 秒硬节流
  const p0 = t.tryProbe("s1", Date.parse(NOW) + 10_000);
  assert.equal(p0, false, "冷却未满 60 秒 → 试探不放行（停 60 秒硬节流）");
  // 冷却期满：放行单请求试探
  const p1 = t.tryProbe("s1", Date.parse(NOW) + 61_000);
  assert.equal(p1, true, "冷却期满 → 放行单请求试探");
  const p2 = t.tryProbe("s1", Date.parse(NOW) + 61_500);
  assert.equal(p2, false, "试探进行中不再放行第二个请求（单请求试探）");
  const p3 = t.tryProbe("s1", Date.parse(NOW) + 63_000);
  assert.equal(p3, false, "试探未完成 → 后续全节流");
  // 试探成功一次不够：需要两轮连续质量通过
  t.recordProbeResult("s1", true, Date.parse(NOW) + 31_000);
  assert.equal(t.state("s1"), "probing", "试探通过 → 进入两轮验证");
  t.recordQualityPass("s1", Date.parse(NOW) + 40_000);
  assert.equal(t.state("s1"), "probing", "一轮通过仍需第二轮");
  t.recordQualityPass("s1", Date.parse(NOW) + 50_000);
  assert.equal(t.state("s1"), "active", "两轮连续质量通过 → 恢复");
});

test("T05-B C05-3b：恢复=重验新批次不改旧批次（503 后恢复，旧批次原样可查）", async () => {
  const { reconcileDomain, createRecoveryTracker } = await import("../src/server/quality/reconciliation.ts");
  const db = freshDb();
  const sid1 = seedSource(db, { provider: "tushare", family: "tushare", domain: "close_ohlc" });
  const sid2 = seedSource(db, { provider: "tencent", family: "tencent", domain: "close_ohlc" });
  const t = createRecoveryTracker({ now: () => Date.parse(NOW) });
  // 假设：旧批次（12-17）存在冲突已 open；503 全失败（记录三次）→ 冷却 → 两轮通过 → 恢复
  await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: "SH600519",
    eventAt: "2026-12-17",
    candidates: [
      { sourceId: sid1, family: "tushare", instrumentId: "SH600519", domain: "close_ohlc", eventAt: "2026-12-17", values: { close: 9.90 } },
      { sourceId: sid2, family: "tencent", instrumentId: "SH600519", domain: "close_ohlc", eventAt: "2026-12-17", values: { close: 9.95 } },
    ],
    now: NOW,
    tick: TICK,
  });
  const oldConflicts = db.prepare("SELECT * FROM conflict WHERE event_at = '2026-12-17'").all() as { id: number; status: string; candidates: string }[];
  assert.equal(oldConflicts.length, 1, "旧批次冲突已落库");

  for (let i = 0; i < 3; i++) t.recordFailure("src503", NOW);
  assert.equal(t.state("src503"), "cooldown");
  t.tryProbe("src503", Date.parse(NOW) + 61_000);
  t.recordProbeResult("src503", true, Date.parse(NOW) + 62_000);
  t.recordQualityPass("src503", Date.parse(NOW) + 63_000);
  t.recordQualityPass("src503", Date.parse(NOW) + 64_000);
  assert.equal(t.state("src503"), "active", "恢复流程完成（恢复≠改绿灯，是新批次重验）");

  // 新批次（12-18）恢复后重验：两独立源一致 → 新 verdict 正常；旧批次行保持原样
  const v = await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "tushare", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.20 } },
      { sourceId: sid2, family: "tencent", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.20 } },
    ],
    now: NOW,
    tick: TICK,
  });
  assert.equal(v[0]!.conflict, undefined, "新批次一致 → 无新冲突");
  const after = db.prepare("SELECT * FROM conflict WHERE event_at = '2026-12-17'").all() as { id: number; status: string; candidates: string }[];
  assert.equal(after.length, 1);
  assert.deepEqual(after[0], oldConflicts[0], "旧批次 conflict 行原样（不删不改）");
  db.close();
});

// ---------------------------------------------------------------------------
// 5) A05 API（routes 独立 router；信封 ok/degraded/reason/traceId/data）
// ---------------------------------------------------------------------------

test("T05-B A05 API：GET /api/v2/quality 200 降级 / 503 无可用数据；issues 下钻；jobs 202", async () => {
  const { createQualityRouter } = await import("../src/server/quality/routes.ts");
  const db = freshDb();
  const sid = seedSource(db, { provider: "tushare", family: "tushare", domain: "close_ohlc" });
  const sid2 = seedSource(db, { provider: "tencent", family: "tencent", domain: "close_ohlc" });
  // 制造一个 open 冲突供下钻
  await (await import("../src/server/quality/reconciliation.ts")).reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid, family: "tushare", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.20 } },
      { sourceId: sid2, family: "tencent", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.21 } },
    ],
    now: NOW,
    tick: TICK,
  });

  const express = await import("express");
  const app = express.default();
  app.use(express.json()); // jobs POST body 解析
  app.use("/", createQualityRouter({ db, now: () => NOW, calendar: fixtureCalendar }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    // 200：有数据（含冲突 → degraded=true）
    const r1 = await fetch(`${base}/api/v2/quality?domain=close_ohlc&asOf=${D}`);
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as { ok: boolean; degraded: boolean; reason: string | null; traceId: string | null; data: { domain: string; family: string[]; checks: unknown[]; issues: { id?: number }[]; coverage: unknown } };
    assert.equal(b1.ok, true);
    assert.equal(b1.degraded, true, "有数据但有冲突 → 200 + degraded=true（缓存降级语义）");
    assert.ok(Array.isArray(b1.data.checks) && b1.data.checks.length === 4, "checks[4]");
    assert.equal(b1.data.family.length, 2, "family 清单如实（两独立族）");
    assert.ok(b1.data.issues.length >= 1, "冲突计入 issues");

    // 下钻：原值并列
    const issueId = b1.data.issues[0]!.id!;
    const r2 = await fetch(`${base}/api/v2/quality/issues/${issueId}`);
    assert.equal(r2.status, 200);
    const b2 = (await r2.json()) as { ok: boolean; data: { conflict: { candidates: { values: Record<string, number | null> }[]; researchAllowed: boolean } } };
    assert.equal(b2.ok, true);
    assert.equal(b2.data.conflict.candidates.length, 2, "下钻返回 candidates 原值并列");
    assert.equal(b2.data.conflict.researchAllowed, false, "冲突字段 researchAllowed=false");

    // 503：无可用数据的域
    const r3 = await fetch(`${base}/api/v2/quality?domain=nonexistent&asOf=${D}`);
    assert.equal(r3.status, 503, "无可用数据 → 503");
    const b3 = (await r3.json()) as { ok: boolean };
    assert.equal(b3.ok, false);

    // 202：只读重检任务（排队不等于成功）
    const r4 = await fetch(`${base}/api/v2/quality/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ domain: "close_ohlc", sourceId: sid }),
    });
    assert.equal(r4.status, 202, "只读重检 → 202 + jobId（排队≠成功）");
    const b4 = (await r4.json()) as { ok: boolean; data: { jobId: string } };
    assert.ok(b4.ok && typeof b4.data.jobId === "string" && b4.data.jobId.length > 0);
  } finally {
    server.close();
    db.close();
  }
});

// ---------------------------------------------------------------------------
// T05-D 主管裁定（选项 A，PM 观察项）：不可比=未知独立性实质情形 → fail-closed
// ---------------------------------------------------------------------------
// 05「冲突或未知独立性→冲突字段禁止研究」+「单源→仅探索」+ fail-closed 纪律（S0 以来）：
// 不可比（无候选/时间不齐/单位不同/体系不同）既不能证明一致也不能证明冲突——真值未知，
// researchAllowed 必须 false（等齐重对账后恢复）；researchPending=true 辅助语义标注
// 「待等齐」与冲突禁研区分；comparable:false 不冲突不误报语义不变。

test("T05-D 裁定A-1：无候选 → researchAllowed=false + researchPending=true（无证据不作可研究承诺）", async () => {
  const { reconcileDomain } = await import("../src/server/quality/reconciliation.ts");
  const db = freshDb();
  const verdicts = await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [],
    now: NOW,
    tick: TICK,
  });
  const v = verdicts[0]!;
  assert.equal(v.comparable, false, "无候选保持 comparable:false（不冲突不误报）");
  assert.equal(v.researchAllowed, false, "无候选=未知独立性 → 禁止研究（fail-closed，主管裁定选项 A）");
  assert.equal(v.researchPending, true, "无候选标 researchPending（等齐/补候选后重对账恢复）");
  db.close();
});

test("T05-D 裁定A-2：多族不可比（单位不同）→ researchAllowed=false + researchPending=true；等齐重对账后恢复 true", async () => {
  const { reconcileDomain } = await import("../src/server/quality/reconciliation.ts");
  const db = freshDb();
  const sid1 = seedSource(db, { provider: "a", family: "famA", domain: "volume_amount" });
  const sid2 = seedSource(db, { provider: "b", family: "famB", domain: "volume_amount" });
  const mk = (unit: string) =>
    reconcileDomain({
      db,
      domain: "volume_amount",
      instrumentId: "SH600519",
      eventAt: D,
      candidates: [
        { sourceId: sid1, family: "famA", instrumentId: "SH600519", domain: "volume_amount", eventAt: D, values: { volume: 1_000_000 }, unit },
        { sourceId: sid2, family: "famB", instrumentId: "SH600519", domain: "volume_amount", eventAt: D, values: { volume: 1_000_000 }, unit: unit === "share" ? "lot" : "share" },
      ],
      now: NOW,
      tick: TICK,
    });
  // 不可比：禁研 + 待等齐
  const [nc] = await mk("share");
  assert.equal(nc.comparable, false);
  assert.equal(nc.researchAllowed, false, "不可比=未知独立性 → 禁止研究（主管裁定选项 A）");
  assert.equal(nc.researchPending, true, "标 researchPending：等齐重对账后恢复，与冲突禁研区别");
  // 等齐（清洗层 unit_mapping 完成换算→同单位）：恢复可比一致 → researchAllowed=true
  const [aligned] = await mk("share");
  assert.equal(aligned.researchAllowed, false, "夹具同参仍不可比（换算属 A 层职责，引擎不替清洗）——禁研保持到真等齐");
  // 同单位同值：可研究恢复（演示恢复路径）
  const [ok] = await reconcileDomain({
    db,
    domain: "volume_amount",
    instrumentId: "SH600519",
    eventAt: D,
    candidates: [
      { sourceId: sid1, family: "famA", instrumentId: "SH600519", domain: "volume_amount", eventAt: D, values: { volume: 1_000_000 }, unit: "share" },
      { sourceId: sid2, family: "famB", instrumentId: "SH600519", domain: "volume_amount", eventAt: D, values: { volume: 1_000_000 }, unit: "share" },
    ],
    now: NOW,
    tick: TICK,
  });
  assert.equal(ok.comparable, true);
  assert.equal(ok.researchAllowed, true, "等齐重对账一致 → 可研究恢复");
  assert.equal(ok.researchPending, undefined, "可比 verdict 不带 pending 标注");
  db.close();
});

