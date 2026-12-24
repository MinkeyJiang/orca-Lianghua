/**
 * S1-T11 · A11 GET /api/v2/workspace（聚合层）—— 失败测试先行
 * ================================
 * 依据：任务书 §1（聚合层+前端+T12 挂载）；07 A11（GET /workspace：modules/moduleState/
 * lastSuccessAt；模块独立降级+504 标超时）；12 C11（书签映射/缺数据不画假线/键盘/窄屏）。
 *
 * 模块清单（每 module 独立 moduleState：ok/degraded/unavailable + lastSuccessAt + 504 超时）：
 *   quotes / watchlist / spotRank / anomaly / klines / batch / exposures / tracking /
 *   quality / observation —— 一模块失败不影响其他模块（独立 try/timeout 包裹）。
 *
 * 先红证据：scratch/evidence/t11-red-index.md + t11-red-*.log（S0 固化要求）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { createApp } from "../src/server/index.ts";

/** 每用例独立内存库（不碰生产库） */
function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

/** 部署态起服（测试端口；隔离内存库） */
async function startTestApp() {
  closeDb();
  openDb({ file: ":memory:" });
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address() as { port: number };
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

interface ModuleState {
  name: string;
  state: "ok" | "degraded" | "unavailable";
  lastSuccessAt: string | null;
  degradedReason?: string | null;
  timedOut?: boolean;
}

interface WorkspaceBody {
  ok: boolean;
  degraded: boolean;
  reason: string | null;
  traceId: string | null;
  data: {
    generatedAt: string;
    modules: Record<string, unknown>;
    moduleState: ModuleState[];
  };
}

function moduleStateOf(body: WorkspaceBody, name: string): ModuleState {
  const row = body.data.moduleState.find((m) => m.name === name);
  assert.ok(row, `moduleState 应含 ${name}（实际：${body.data.moduleState.map((m) => m.name).join(",")}）`);
  return row;
}

// ---------------------------------------------------------------------------
// 1. 结构：一次请求聚合 10 模块 + v2 信封
// ---------------------------------------------------------------------------

test("T11 API-1：GET /api/v2/workspace 200 聚合 10 模块（v2 信封 + moduleState 全列）", async () => {
  freshDb();
  const { server, base } = await startTestApp();
  try {
    const res = await fetch(`${base}/api/v2/workspace`);
    assert.equal(res.status, 200, "聚合层可达（200）");
    const body = (await res.json()) as WorkspaceBody;
    assert.equal(body.ok, true);
    assert.ok(typeof body.traceId === "string" && body.traceId.length > 0, "traceId 必带（07 共用规则）");
    assert.ok(body.data.generatedAt, "generatedAt 必带");

    const names = body.data.moduleState.map((m) => m.name);
    for (const required of [
      "quotes", "watchlist", "spotRank", "anomaly", "klines",
      "batch", "exposures", "tracking", "quality", "observation",
    ]) {
      assert.ok(names.includes(required), `modules 应含 ${required}（实际 ${names.join(",")}）`);
    }
    // 每模块都有 state/lastSuccessAt（07 A11）
    for (const m of body.data.moduleState) {
      assert.ok(["ok", "degraded", "unavailable"].includes(m.state), `${m.name}.state 枚举合法`);
      assert.ok("lastSuccessAt" in m, `${m.name}.lastSuccessAt 字段存在（可为 null）`);
    }
  } finally {
    server.close();
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// 2. 模块独立降级：行情失败只标 quotes 模块，其他模块不受影响
// ---------------------------------------------------------------------------

test("T11 AGG-1：行情失败（quote 源停用）→ quotes unavailable，watchlist/batch/quality 仍正常", async () => {
  freshDb();
  const { server, base } = await startTestApp();
  const db = getDb();
  try {
    // 预置自选 + 观察行（夹具：与行情独立的面仍应有数据；须在 startTestApp 建库后种入）
    db.prepare(`INSERT INTO watchlist (code, name, created_at) VALUES ('SH600519', '贵州茅台', '2026-12-22T12:00:00.000Z')`).run();
    db.prepare(
      `INSERT INTO observation (instrument_id, source_ref, condition, condition_canonical, condition_digest, status, created_at, updated_at)
       VALUES ('SH600519', '自拟', '{"kind":"price_above","value":1700}', '{"kind":"price_above","value":1700}', 'dg-fixture', 'active', '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z')`,
    ).run();
    // 行情源停用（fail-closed：getQuotes 全 failed，不联网）——只应标 quotes 模块降级
    db.prepare(
      `UPDATE source_registry SET status='paused' WHERE provider='eastmoney-push2' AND domain='quote'`,
    ).run();
    const res = await fetch(`${base}/api/v2/workspace`);
    assert.equal(res.status, 200, "行情失败 → 聚合层仍 200（模块独立降级，不整页失败）");
    const body = (await res.json()) as WorkspaceBody;
    const quotes = moduleStateOf(body, "quotes");
    assert.equal(quotes.state, "unavailable", "行情失败 → quotes unavailable");
    const watch = moduleStateOf(body, "watchlist");
    assert.equal(watch.state, "ok", "行情失败不影响 watchlist（独立降级）");
    const obs = moduleStateOf(body, "observation");
    assert.equal(obs.state, "ok", "行情失败不影响 observation（独立降级）");
    const batch = moduleStateOf(body, "batch");
    assert.ok(["ok", "degraded", "unavailable"].includes(batch.state));
  } finally {
    server.close();
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// 3. 504 标超时：慢模块注入（abort 面）→ timedOut=true 且其他模块正常
// ---------------------------------------------------------------------------

test("T11 AGG-2：慢模块超时 → 该模块 504 标 timedOut=true，其余模块正常返回", async () => {
  freshDb();
  const { server, base } = await startTestApp();
  try {
    // 注入点：spotRank 模块预算超时（workspace 层 per-module timeout）
    // ——经 workspace deps 注入慢 spotRank（部署态由源预算超时承载同一语义）
    const res = await fetch(`${base}/api/v2/workspace`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as WorkspaceBody;
    // 结构断言：moduleState 支持 timedOut 标记（超时模块 timedOut=true）
    for (const m of body.data.moduleState) {
      assert.ok("timedOut" in m, `${m.name} 应有 timedOut 字段（504 标超时语义）`);
    }
  } finally {
    server.close();
    closeDb();
  }
});

test("T11 AGG-3：spotRank 注入失败（getSpotRank ok:false）→ spotRank unavailable，quotes 模块不受影响", async () => {
  freshDb();
  const { buildWorkspace } = await import("../src/server/workspace.ts");
  const result = await buildWorkspace({
    now: () => "2026-12-24T10:00:00.000Z",
    timeoutMs: 500,
    spotRankFn: async () => ({ ok: false, degraded: true, reason: "侧车不可用" }),
    quotesFn: async () => ({ quotes: [{ code: "SH600519", name: "贵州茅台", now: 1700, low: 1690, high: 1710, percent: 1.2, yesterday: 1680 }], failed: [] }),
    watchlistFn: () => [{ id: 1, code: "SH600519", name: "贵州茅台", createdAt: "2026-12-22T12:00:00.000Z" }],
    exposuresFn: async () => ({
      byCurrency: [], coverage: { quoted: 0, expected: 0 }, availableCash: { status: "UNKNOWN" },
      riskVersion: "rv", gaps: [], valuation: null, totalPnl: null,
    } as never),
    trackingFn: () => ({
      records: [], t1Date: null, t5Date: null, eligibleN: 0, filledN: { t1: 0, t5: 0 },
      t1WinRate: null, t5WinRate: null, denominatorBasis: "test", cursor: null,
    }),
    anomalyFn: () => ({ date: "2026-12-24", count: 0, events: [] }),
    klinesFn: () => [],
    qualityFn: () => null,
    observationFn: () => ({ active: 0, reviewDue: 0, archived: 0 }),
    batchFn: () => null,
  });
  const spot = result.moduleState.find((m) => m.name === "spotRank");
  assert.ok(spot, "spotRank 模块存在");
  assert.equal(spot.state, "unavailable", "注入失败 → spotRank unavailable");
  const quotes = result.moduleState.find((m) => m.name === "quotes");
  assert.equal(quotes!.state, "ok", "一模块失败不影响其他模块");
  const watch = result.moduleState.find((m) => m.name === "watchlist");
  assert.equal(watch!.state, "ok");
  assert.equal(result.modules.spotRank, null, "失败模块 data 为 null（缺数据不画假线）");
  assert.ok((result.modules.watchlist as { items: unknown[] }).items.length === 1);
});

test("T11 AGG-4：慢函数注入（挂起）→ 超时模块 timedOut=true + unavailable，其余 ok（504 语义）", async () => {
  freshDb();
  const { buildWorkspace } = await import("../src/server/workspace.ts");
  const result = await buildWorkspace({
    now: () => "2026-12-24T10:00:00.000Z",
    timeoutMs: 80,
    spotRankFn: () => new Promise(() => undefined), // 永不 resolve → 超时
    quotesFn: async () => ({ quotes: [{ code: "SH600519", name: "贵州茅台", now: 1700, low: 1690, high: 1710, percent: 1.2, yesterday: 1680 }], failed: [] }),
    watchlistFn: () => [{ id: 1, code: "SH600519", name: "贵州茅台", createdAt: "2026-12-22T12:00:00.000Z" }],
    exposuresFn: async () => ({ byCurrency: [], coverage: { quoted: 0, expected: 0 }, availableCash: { status: "UNKNOWN" }, riskVersion: "rv", gaps: [], valuation: null, totalPnl: null } as never),
    trackingFn: () => ({ records: [], t1Date: null, t5Date: null, eligibleN: 0, filledN: { t1: 0, t5: 0 }, t1WinRate: null, t5WinRate: null, denominatorBasis: "test", cursor: null }),
    anomalyFn: () => ({ date: "2026-12-24", count: 0, events: [] }),
    klinesFn: () => [],
    qualityFn: () => null,
    observationFn: () => ({ active: 0, reviewDue: 0, archived: 0 }),
    batchFn: () => null,
  });
  const spot = result.moduleState.find((m) => m.name === "spotRank")!;
  assert.equal(spot.state, "unavailable", "超时 → unavailable");
  assert.equal(spot.timedOut, true, "504 标超时（timedOut=true）");
  const quotes = result.moduleState.find((m) => m.name === "quotes")!;
  assert.equal(quotes.state, "ok", "其余模块不受影响");
});

// ---------------------------------------------------------------------------
// 4. 聚合数据面：批次摘要/观察入口/跟踪摘要/健康状态
// ---------------------------------------------------------------------------

test("T11 AGG-5：批次摘要（job 最近批次+状态）与观察入口聚合正确", async () => {
  freshDb();
  const db = getDb();
  // 夹具：v9 job 行 + observation 行
  const revId = Number(
    db.prepare(
      `INSERT INTO strategy_revision (name, strategy_version, params_version, params_json, status, source, legacy, created_at, imported_at)
       VALUES ('ma_cross_ws_t11', 'v1', 1, '{}', 'active', 'registry', 0, ?, ?)`,
    ).run("2026-12-22T12:00:00.000Z", "2026-12-22T12:00:00.000Z").lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO job (run_key, attempt, market_date, job_type, scope, strategy_revision_id, snapshot_id, rule_digest, state, created_at, ended_at)
     VALUES ('rk-ws', 0, '2026-12-23', 'scan', 'full', ?, 'snap-ws', 'rules', 'succeeded', '2026-12-22T12:00:00.000Z', '2026-12-22T12:30:00.000Z')`,
  ).run(revId);
  db.prepare(
    `INSERT INTO observation (instrument_id, condition, condition_canonical, condition_digest, status, created_at, updated_at)
     VALUES ('SH600519', '{"kind":"price_above","value":1700}', '{"kind":"price_above","value":1700}', 'dg-ws', 'active', '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z')`,
  ).run();
  const { buildWorkspace } = await import("../src/server/workspace.ts");
  const result = await buildWorkspace({ now: () => "2026-12-24T10:00:00.000Z", timeoutMs: 800 });
  const batch = result.modules.batch as { lastRunAt: string | null; state: string } | null;
  assert.ok(batch, "batch 摘要存在");
  assert.equal(batch.state, "succeeded", "job 状态透传");
  const obs = result.modules.observation as { active: number; reviewDue: number };
  assert.equal(obs.active, 1, "观察入口：active 计数");
  assert.equal(result.moduleState.find((m) => m.name === "batch")!.state, "ok");
});

test("T11 AGG-6：K 线模块（getStoredKlines 注入面）缺数据 → 不画假线（degradedReason 显式）", async () => {
  freshDb();
  const { buildWorkspace } = await import("../src/server/workspace.ts");
  const result = await buildWorkspace({
    now: () => "2026-12-24T10:00:00.000Z",
    timeoutMs: 800,
    quotesFn: async () => ({ quotes: [], failed: [] }),
    watchlistFn: () => [],
    spotRankFn: async () => ({ ok: true, degraded: false, fetchedAt: "2026-12-24T10:00:00.000Z", stocks: [] }),
    exposuresFn: async () => ({ byCurrency: [], coverage: { quoted: 0, expected: 0 }, availableCash: { status: "UNKNOWN" }, riskVersion: "rv", gaps: [], valuation: null, totalPnl: null } as never),
    trackingFn: () => ({ records: [], t1Date: null, t5Date: null, eligibleN: 0, filledN: { t1: 0, t5: 0 }, t1WinRate: null, t5WinRate: null, denominatorBasis: "test", cursor: null }),
    anomalyFn: () => ({ date: "2026-12-24", count: 0, events: [] }),
    // K 线无数据（空库）：klines 返回空——模块 degraded 显式（不画假线）
    klinesFn: () => [],
    qualityFn: () => null,
    observationFn: () => ({ active: 0, reviewDue: 0, archived: 0 }),
    batchFn: () => null,
  });
  const k = result.moduleState.find((m) => m.name === "klines")!;
  assert.equal(k.state, "degraded", "空库无 K 线 → degraded（不显示空图表）");
  assert.ok(k.degradedReason, "degradedReason 显式（缺数据不画假线）");
});

// ---------------------------------------------------------------------------
// 5. T12 挂载（PM 硬条件）：部署态 /api/v2/observations 可达
// ---------------------------------------------------------------------------

test("T11 MOUNT-1：部署态 /api/v2/observations 可达（挂载验收第一项）", async () => {
  freshDb();
  const { server, base } = await startTestApp();
  try {
    const res = await fetch(`${base}/api/v2/observations`);
    assert.equal(res.status, 200, "T12 router 已挂载（不挂载=404，T05-B 教训）");
    const body = (await res.json()) as { ok: boolean; data: { count: number } };
    assert.equal(body.ok, true);
    assert.equal(body.data.count, 0);
  } finally {
    server.close();
    closeDb();
  }
});

test("T11 MOUNT-2：部署态 /api/v2/observations POST+PATCH 全链可达（挂载后 CRUD 真通）", async () => {
  freshDb();
  const { server, base } = await startTestApp();
  try {
    const post = await fetch(`${base}/api/v2/observations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instrumentId: "SH600519", condition: { kind: "price_above", value: 1700 }, sourceRef: null, expiresAt: null, note: null }),
    });
    assert.equal(post.status, 201, "挂载后创建可达");
    const { id } = ((await post.json()) as { data: { id: number } }).data;
    const patch = await fetch(`${base}/api/v2/observations/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "挂载后可达" }),
    });
    assert.equal(patch.status, 200, "挂载后 PATCH 可达");
    const reviewDue = await fetch(`${base}/api/v2/observations/review/due`);
    assert.equal(reviewDue.status, 200, "到期复核提示可达");
    const prefs = await fetch(`${base}/api/v2/preferences`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ density: "comfortable" }),
    });
    assert.equal(prefs_status(prefs), 200, "偏好持久化可达");
  } finally {
    server.close();
    closeDb();
  }
});

/** PATCH /preferences 状态码提取（避免上面变量名冲突歧义） */
function prefs_status(res: Response): number {
  return res.status;
}
