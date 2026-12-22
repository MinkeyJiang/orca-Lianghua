/**
 * S0-T04 决策门禁（decisionGate）测试 —— 先红用例集
 * =====================================================
 * C04 验收口径：
 * - 四类出口（advice 推荐 / strategy-board 强买 / postclose 站内速递 / index.ts 通知+强制刷新）
 *   注入缺依赖（缺风险表/行业缺失/北交所标的/证明失配/强制刷新）→ 发布数=0 且待办落 decision 表；
 * - fail-closed 硬规则逐条（risk 读取失败/为空、行业缺失、北交所、validationId 缺失/失配）；
 * - 离场单列（exit 不受否决；数据不足离场 exitPending 可查）；
 * - 决策日志 + GET /api/v2/decisions/:id（200/404）；
 * - gate 是唯一裁判：绕过（手动重跑/旧页面）同样被拦。
 *
 * 注：S0 资格口径 = 无有效 validationId 的新入场通知一律拒绝（设计意图），
 * 「验证充分放行」路径仅当显式注入合法 validationId 时存在。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb, getDb } from "../src/server/db.ts";

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

const D = "2026-12-16";
const NOW = "2026-12-16T07:30:00.000Z";

/** 插入一条 scan_results（signal_json 结构与 scan.ts 产物一致） */
function seedScan(date: string, strategy: string, code: string, type: "buy" | "exit", reason: string, close = 10): void {
  getDb()
    .prepare(
      "INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(date, strategy, code, JSON.stringify({ type, reason, close }), new Date().toISOString());
}

function seedPosition(code: string, pnlPercent: number, name = "测试股"): void {
  const cost = 10 / (1 + pnlPercent / 100);
  getDb()
    .prepare(
      "INSERT INTO positions (code, name, quantity, cost_price, buy_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(code, name, 100, cost, "2026-01-01", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
}

// ---------------------------------------------------------------------------
// 1) decisionGate 单元：四条 fail-closed 硬规则 + 离场单列 + 决策日志
// ---------------------------------------------------------------------------

test("T04 gate：validationId 缺失 → 拒绝（S0 资格口径，设计意图）", async () => {
  freshDb();
  const { decideEntry } = await import("../src/server/decisionGate.ts");
  const d = decideEntry({ db: getDb(), code: "SH600519", signalType: "buy", validationId: null, traceId: "t1" });
  assert.equal(d.allowed, false, "无验证证明 → 拒绝");
  assert.ok(d.reasons.some((r) => r.includes("validation")), JSON.stringify(d.reasons));
  assert.equal(d.exitPending, 0, "新入场拒绝非离场待办");
  assert.ok(d.decisionId > 0, "拒绝也是可读决策：落 decision 行");
  const row = getDb().prepare("SELECT * FROM decision WHERE id = ?").get(d.decisionId) as { allowed: number; reasons: string };
  assert.equal(row.allowed, 0);
  closeDb();
});

test("T04 gate：validationId 失配 → 拒绝；合法且规则齐备 → allowed=true", async () => {
  freshDb();
  const { decideEntry, registerValidation } = await import("../src/server/decisionGate.ts");
  const vid = registerValidation(getDb(), "SH600519", "ma_cross", "v1", NOW);
  // 失配：传错 validationId
  const bad = decideEntry({ db: getDb(), code: "SH600519", signalType: "buy", validationId: "not-exist", traceId: "t2" });
  assert.equal(bad.allowed, false);
  assert.ok(bad.reasons.some((r) => r.includes("validation")), JSON.stringify(bad.reasons));
  // 合法：规则表齐备（迁移 seed 6 条）+ validation 有效 + 风控上下文完整（行业/权重）
  const ok = decideEntry({ db: getDb(), code: "SH600519", signalType: "buy", validationId: vid, sector: "食品饮料", weightPercent: 5, monthlyTrades: 1, traceId: "t3" });
  assert.equal(ok.allowed, true, `规则齐备+有效验证+完整上下文 → 放行，reasons=${JSON.stringify(ok.reasons)}`);
  closeDb();
});

test("T04 gate：风险规则读取失败/为空 → 拒绝（E05 fail-open 修复）", async () => {
  freshDb();
  const { decideEntry, registerValidation } = await import("../src/server/decisionGate.ts");
  const vid = registerValidation(getDb(), "SH600519", "ma_cross", "v1", NOW);
  getDb().exec("DROP TABLE risk_rules"); // 规则读取异常
  const d = decideEntry({ db: getDb(), code: "SH600519", signalType: "buy", validationId: vid, traceId: "t4" });
  assert.equal(d.allowed, false, "规则不可读 → fail-closed（当前实现 fail-open 放行，先红）");
  assert.ok(d.reasons.some((r) => r.includes("规则")), JSON.stringify(d.reasons));
  closeDb();
});

test("T04 gate：北交所标的 → 拒绝（覆盖每条出口路径，不只 scan 过滤）", async () => {
  freshDb();
  const { decideEntry, registerValidation } = await import("../src/server/decisionGate.ts");
  const vid = registerValidation(getDb(), "BJ873001", "ma_cross", "v1", NOW);
  const d = decideEntry({ db: getDb(), code: "BJ873001", signalType: "buy", validationId: vid, traceId: "t5" });
  assert.equal(d.allowed, false, "北交所黑名单 → 拒绝");
  assert.ok(d.reasons.some((r) => r.includes("北交所")), JSON.stringify(d.reasons));
  closeDb();
});

test("T04 gate：离场单列 —— exit 不强制 validationId，不受否决；数据不足离场 exitPending", async () => {
  freshDb();
  const { decideExit } = await import("../src/server/decisionGate.ts");
  const ok = decideExit({ db: getDb(), code: "SH600519", reason: "跌破MA20", hasData: true, traceId: "t6" });
  assert.equal(ok.allowed, true, "可判定离场不受 gate 否决、保留发布");
  const pending = decideExit({ db: getDb(), code: "SZ000001", reason: "离场数据不足", hasData: false, traceId: "t7" });
  assert.equal(pending.allowed, false, "数据不足离场不发布");
  assert.equal(pending.exitPending, 1, "落待办（exitPending=1 可查）");
  closeDb();
});

// ---------------------------------------------------------------------------
// 2) 四类出口接线：注入缺依赖 → 发布数=0 且待办落库
// ---------------------------------------------------------------------------

test("T04 出口1 advice：风险规则表缺失 → 强买发布数=0，决策待办落库", async () => {
  freshDb();
  seedScan(D, "ma_cross", "SH600003", "buy", "均线金叉", 12.3);
  seedPosition("SH600001", -9, "深证测试"); // 卖出档不受 gate
  getDb().exec("DROP TABLE risk_rules");
  const { buildAdvice } = await import("../src/server/advice.ts");
  const res = await buildAdvice(D);
  const byCode = new Map(res.items.map((i) => [i.code, i]));
  assert.equal(byCode.get("SH600003"), undefined, "强买被 gate 否决不发布");
  assert.ok(byCode.get("SH600001"), "卖出档（离场）不受否决保留");
  const n = getDb().prepare("SELECT COUNT(*) AS n FROM decision WHERE allowed = 0").get() as { n: number };
  assert.ok(n.n >= 1, "被拒候选落待办（decision 行可查）");
  closeDb();
});

test("T04 出口2 strategy-board：北交所 buy → 推荐列表不展示，决策落库", async () => {
  freshDb();
  seedScan(D, "ma_cross", "BJ873001", "buy", "金叉", 10);
  seedScan(D, "breakout", "SH600005", "buy", "突破", 8.8);
  getDb().prepare("INSERT INTO strategies (name, enabled, params_json, created_at, updated_at) VALUES ('ma_cross', 1, '{}', ?, ?) ON CONFLICT(name) DO UPDATE SET enabled = 1").run(NOW, NOW);
  getDb().prepare("INSERT INTO strategies (name, enabled, params_json, created_at, updated_at) VALUES ('breakout', 1, '{}', ?, ?) ON CONFLICT(name) DO UPDATE SET enabled = 1").run(NOW, NOW);
  getDb().prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('BJ873001', '北交测试', null, 0)").run();
  const { buildStrategyBoard } = await import("../src/server/strategy-board.ts");
  const board = await buildStrategyBoard();
  const all = board.strategies.flatMap((s) => s.recommendations);
  assert.ok(!all.some((r) => r.code === "BJ873001"), "北交所 buy 不进推荐（fail-closed）");
  const n = getDb().prepare("SELECT COUNT(*) AS n FROM decision WHERE allowed = 0").get() as { n: number };
  assert.ok(n.n >= 1, "拒绝落待办");
  closeDb();
});

test("T04 出口3 postclose：风险规则表缺失 → 速递无强买明细，决策落库", async () => {
  freshDb();
  getDb().prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('SH600519', '茅台', null, 0)").run();
  seedScan(D, "ma_cross", "SH600519", "buy", "金叉", 10.5);
  getDb().exec("DROP TABLE risk_rules");
  const { buildPostcloseContent } = await import("../src/server/postclose.ts");
  const c = await buildPostcloseContent(D);
  assert.ok(!/强买明细/.test(c.body), "强买明细不发布（gate 否决）");
  assert.match(c.body, /强买 0/, "四档计数强买=0");
  const n = getDb().prepare("SELECT COUNT(*) AS n FROM decision WHERE allowed = 0").get() as { n: number };
  assert.ok(n.n >= 1, "拒绝落待办");
  closeDb();
});

test("T04 出口4 通知+强制刷新：generateAndStorePush 缺依赖 → 发布数=0 不崩", async () => {
  freshDb();
  getDb().prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('SH600519', '茅台', null, 0)").run();
  seedScan(D, "ma_cross", "SH600519", "buy", "金叉", 10.5);
  getDb().exec("DROP TABLE risk_rules");
  const { generateAndStorePush } = await import("../src/server/postclose.ts");
  const r = await generateAndStorePush(D, { force: true }); // 强制刷新同样过 gate
  assert.ok(r.id != null || r.status === "created", "生成不崩（内容物化但无强买）");
  const { listPushMessages } = await import("../src/server/postclose.ts");
  const pushes = listPushMessages(10);
  for (const p of pushes) {
    assert.ok(!/强买明细/.test(p.body), `强制刷新产物同样无强买明细（gate 唯一裁判）：${p.id}`);
  }
  const n = getDb().prepare("SELECT COUNT(*) AS n FROM decision WHERE allowed = 0").get() as { n: number };
  assert.ok(n.n >= 1, "决策落库");
  closeDb();
});

// ---------------------------------------------------------------------------
// 2b) 行业缺失 strict 口径（PM 复检裁定：恢复字面执行，撤销「标注不拒绝」收敛）
//     ——四出口注入行业缺失（sector=null）→ 发布数=0 且决策落库
// ---------------------------------------------------------------------------

test("T04 gate-N2：sector 有值 + weightPercent 缺失 → 放行（权重仅 skip 标注不拒，锁口径防回归）", async () => {
  freshDb();
  const { decideEntry, registerValidation } = await import("../src/server/decisionGate.ts");
  const vid = registerValidation(getDb(), "SH600519", "ma_cross", "v1", NOW);
  // 行业可得（strict 要件满足）但权重不可得（非持仓候选现实）→ 不构成拒绝；
  // 拒绝权重则强买链路永不可发布，与 PM「夹具补行业数据即可放行」口径一致。
  const d = decideEntry({ db: getDb(), code: "SH600519", signalType: "buy", validationId: vid, sector: "食品饮料", weightPercent: null, traceId: "t-n2" });
  assert.equal(d.allowed, true, `sector 有值 + weight 缺失 → 放行（N2 锁定口径），reasons=${JSON.stringify(d.reasons)}`);
  assert.ok(d.riskFlags.some((f) => f.rule === "risk-context" && f.missingData?.includes("weightPercent")), "缺失事实记 riskFlags.missingData（不虚造）");
  const row = getDb().prepare("SELECT allowed FROM decision WHERE id = ?").get(d.decisionId) as { allowed: number };
  assert.equal(row.allowed, 1, "放行决策落库 allowed=1");
  closeDb();
});

test("T04 gate：行业缺失 → 拒绝（PM 复检 strict 口径，先红：当前标注不拒绝）", async () => {
  freshDb();
  const { decideEntry, registerValidation } = await import("../src/server/decisionGate.ts");
  const vid = registerValidation(getDb(), "SH600519", "ma_cross", "v1", NOW);
  // 规则齐备 + 验证有效，唯行业缺失（sector=null, weightPercent=null）→ 必须 allowed=false
  const d = decideEntry({ db: getDb(), code: "SH600519", signalType: "buy", validationId: vid, sector: null, weightPercent: null, traceId: "t10" });
  assert.equal(d.allowed, false, "行业缺失/上下文不完整 → 拒绝（PM 复检 strict）");
  assert.ok(d.reasons.some((r) => r.includes("行业") || r.includes("上下文")), `reasons 含行业缺失：${JSON.stringify(d.reasons)}`);
  const row = getDb().prepare("SELECT allowed, risk_flags FROM decision WHERE id = ?").get(d.decisionId) as { allowed: number; risk_flags: string };
  assert.equal(row.allowed, 0, "拒绝落 decision 表可查");
  // 上下文完整 → 放行（对照）
  const ok = decideEntry({ db: getDb(), code: "SH600003", signalType: "buy", validationId: registerValidation(getDb(), "SH600003", "ma_cross", "v1", NOW), sector: "食品饮料", weightPercent: 5, monthlyTrades: 1, traceId: "t11" });
  assert.equal(ok.allowed, true, "上下文齐备 → 放行对照");
  closeDb();
});

test("T04 出口1 advice：行业缺失 → 强买发布数=0，决策待办落库（先红：当前发布）", async () => {
  freshDb();
  const { registerValidation } = await import("../src/server/decisionGate.ts");
  registerValidation(getDb(), "SH600003", "ma_cross", "v1", NOW); // 验证有效，唯行业缺失（exit 出口无行业概念不受影响）
  seedScan(D, "ma_cross", "SH600003", "buy", "均线金叉", 12.3);
  seedPosition("SH600001", -9, "深证测试");
  const { buildAdvice } = await import("../src/server/advice.ts");
  const res = await buildAdvice(D);
  const byCode = new Map(res.items.map((i) => [i.code, i]));
  assert.equal(byCode.get("SH600003"), undefined, "行业缺失强买被 gate 否决不发布（当前实现放行，先红）");
  assert.ok(byCode.get("SH600001"), "卖出档（离场）不受否决保留");
  const n = getDb().prepare("SELECT COUNT(*) AS n FROM decision WHERE allowed = 0").get() as { n: number };
  assert.ok(n.n >= 1, "被拒候选落待办（decision 行可查）");
  closeDb();
});

test("T04 出口2 strategy-board：行业缺失 → 推荐列表不展示，决策落库（先红：当前展示）", async () => {
  freshDb();
  const { registerValidation } = await import("../src/server/decisionGate.ts");
  registerValidation(getDb(), "SH600005", "breakout", "v1", NOW); // 验证有效，唯行业缺失
  seedScan(D, "breakout", "SH600005", "buy", "突破", 8.8);
  getDb().prepare("INSERT INTO strategies (name, enabled, params_json, created_at, updated_at) VALUES ('breakout', 1, '{}', ?, ?) ON CONFLICT(name) DO UPDATE SET enabled = 1").run(NOW, NOW);
  getDb().prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('SH600005', '测试突破', null, 0)").run();
  const { buildStrategyBoard } = await import("../src/server/strategy-board.ts");
  const board = await buildStrategyBoard();
  const all = board.strategies.flatMap((s) => s.recommendations);
  assert.ok(!all.some((r) => r.code === "SH600005"), "行业缺失 buy 不进推荐（当前实现展示，先红）");
  const n = getDb().prepare("SELECT COUNT(*) AS n FROM decision WHERE allowed = 0").get() as { n: number };
  assert.ok(n.n >= 1, "拒绝落待办");
  closeDb();
});

test("T04 出口3+4 postclose/index：行业缺失 → 速递与强制刷新产物无强买明细，决策落库（先红：当前发布）", async () => {
  freshDb();
  const { registerValidation } = await import("../src/server/decisionGate.ts");
  registerValidation(getDb(), "SH600519", "ma_cross", "v1", NOW); // 验证有效，唯行业缺失
  getDb().prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('SH600519', '茅台', null, 0)").run();
  seedScan(D, "ma_cross", "SH600519", "buy", "金叉", 10.5);
  const { buildPostcloseContent, generateAndStorePush, listPushMessages } = await import("../src/server/postclose.ts");
  const c = await buildPostcloseContent(D);
  assert.ok(!/强买明细/.test(c.body), "速递强买明细不发布（当前实现发布，先红）");
  assert.match(c.body, /强买 0/, "四档计数强买=0");
  const r = await generateAndStorePush(D, { force: true }); // 通知出口+强制刷新同样过 gate
  assert.ok(r.id != null || r.status === "created", "生成不崩");
  const pushes = listPushMessages(10);
  for (const p of pushes) {
    assert.ok(!/强买明细/.test(p.body), `通知/强制刷新产物无强买明细：${p.id}`);
  }
  const n = getDb().prepare("SELECT COUNT(*) AS n FROM decision WHERE allowed = 0").get() as { n: number };
  assert.ok(n.n >= 1, "拒绝落待办");
  closeDb();
});

// ---------------------------------------------------------------------------
// 3) 决策日志 API + 待办可查
// ---------------------------------------------------------------------------

test("T04 API：GET /api/v2/decisions/:id 200/404 + 待办队列可查", async () => {
  freshDb();
  const { decideEntry } = await import("../src/server/decisionGate.ts");
  const d = decideEntry({ db: getDb(), code: "SH600519", signalType: "buy", validationId: null, traceId: "t8" });
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const get = await fetch(`${base}/api/v2/decisions/${d.decisionId}`);
    assert.equal(get.status, 200);
    const body = (await get.json()) as { data?: { id?: number; allowed?: boolean; reasons?: string[] } };
    assert.equal(body.data?.id, d.decisionId);
    assert.equal(body.data?.allowed, false);
    assert.ok(Array.isArray(body.data?.reasons) && body.data!.reasons!.length > 0);
    assert.equal((await fetch(`${base}/api/v2/decisions/999999`)).status, 404);
    // B1（QA 终验退回）：/pending 字面路由被 /:id 遮蔽 → 修复前这里实返 400（先红），修复后 200
    const pending = await fetch(`${base}/api/v2/decisions/pending`);
    assert.equal(pending.status, 200, "pending 端点可达（B1 修复：不被 :id 遮蔽）");
    const pb = (await pending.json()) as { ok?: boolean; data?: { count?: number; decisions?: { id: number; allowed: boolean; exitPending: boolean; reasons: string[] }[] } };
    assert.equal(pb.ok, true);
    assert.equal(pb.data?.count, 1, "被拒候选在待办队列");
    assert.equal(pb.data?.decisions?.[0]?.id, d.decisionId);
    assert.equal(pb.data?.decisions?.[0]?.allowed, false);
    assert.ok(Array.isArray(pb.data?.decisions?.[0]?.reasons) && pb.data!.decisions![0].reasons.length > 0, "待办含拒绝原因");
    // :id 路由不被收窄破坏：数字 id 仍可查；非数字 id 仍 400 INVALID_DECISION_ID
    //（首版显式语义保留，仅 "pending" 字面量不再落入此处）
    assert.equal((await fetch(`${base}/api/v2/decisions/${d.decisionId}`)).status, 200, "修 pending 后 :id 数字路径不回归");
    assert.equal((await fetch(`${base}/api/v2/decisions/abc`)).status, 400, "非数字 id 仍 400 INVALID_DECISION_ID");
  } finally {
    server.close();
  }
  closeDb();
});

test("T04 历史：已发布旧推荐只读标原状态（无资格口径），重放不发今天通知", async () => {
  freshDb();
  const { decideEntry } = await import("../src/server/decisionGate.ts");
  const d1 = decideEntry({ db: getDb(), code: "SH600519", signalType: "buy", validationId: null, traceId: "t9", decidedAt: "2026-12-10T00:00:00.000Z" });
  assert.equal(d1.allowed, false);
  const { buildRecommend } = await import("../src/server/advice.ts");
  getDb().prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('SH600519', '茅台', null, 0)").run();
  seedScan("2026-12-10", "ma_cross", "SH600519", "buy", "金叉", 10);
  const rec = await buildRecommend("2026-12-10");
  // 历史内容只读标原状态：条目带资格标注（无资格），不再作为可行动推荐
  const stocks = rec.strategies.flatMap((g) => g.stocks);
  const s = stocks.find((x) => x.code === "SH600519");
  assert.ok(s, "历史条目仍可查（只读存档）");
  assert.equal(s!.eligible, false, "标「无资格」口径");
  assert.ok(rec.totalBuySignals === stocks.filter((x) => x.eligible).length || rec.totalEligible != null, "统计区分资格口径");
  closeDb();
});
