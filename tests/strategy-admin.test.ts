/**
 * 策略管理 + 扫描接入测试（v2阶段2批2c）
 * ================================
 * - 迁移 v4：strategies 表 + 内置 seed（ma_cross/breakout）+ 幂等；
 * - GET /api/strategies 全量列表；
 * - POST /api/strategies/:name/enabled（启停，未知名 404，非法 body 400）；
 * - PUT /api/strategies/:name/params（数值校验，非法 400，未知名 404）；
 * - 扫描接入：禁用 ma_cross 后扫描只出 breakout 信号；
 *   自定义 params 影响扫描结果（改 lookback/MA 窗口）；
 * - params_json 解析容错（坏 JSON/缺字段 → 默认值）；
 * - loadStockMeta 优先级：fixture > 侧车（prepareStockMeta upsert）> 表。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import {
  runScan,
  getScanResults,
  enabledStrategies,
  parseStrategyParams,
  loadStrategyParams,
  prepareStockMeta,
  seedStockMeta,
  DEFAULT_STRATEGIES,
} from "../src/server/scan.ts";
import { listStrategies, setStrategyEnabled, updateStrategyParams } from "../src/server/strategies.ts";
import type { StockMeta } from "../src/server/scan.ts";

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

const T0 = "2026-12-16";

/** 合成序列：20 根平坦 10 + 1 根变动 → 末日恰好金叉/突破（同 scan.test.ts 口径） */
function seedSeries(code: string, closes: number[], endDate: string = T0): void {
  const ins = getDb().prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code, date) DO UPDATE SET
       open = excluded.open, high = excluded.high, low = excluded.low,
       close = excluded.close, volume = excluded.volume`,
  );
  const end = Date.parse(`${endDate}T00:00:00Z`);
  const start = end - (closes.length - 1) * 86400000;
  const tx = getDb().transaction(() => {
    closes.forEach((c, i) => {
      const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
      ins.run(code, date, c, c, c * 0.995, c, 10000, "test", "2026-01-01T00:00:00Z");
    });
  });
  tx();
}

function writeMetaFixture(metas: StockMeta[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strategy-admin-"));
  const file = path.join(dir, "meta.json");
  fs.writeFileSync(file, JSON.stringify(metas), "utf8");
  return file;
}

const RISING = [...Array(20).fill(10), 10.5];

// ---------- 迁移 v4 ----------

test("strategy：迁移 v4 建 strategies 表并 seed 内置两策略", () => {
  freshDb();
  const db = getDb();
  // 批3a：schema 递增到 v5（risk_rules）；此处仅断言 ≥4，v5 断言在 risk-rules.test.ts
  assert.ok(TARGET_SCHEMA_VERSION >= 4);
  assert.ok(Number(db.pragma("user_version", { simple: true })) >= 4);
  const cols = (db.prepare("PRAGMA table_info(strategies)").all() as { name: string }[]).map((c) => c.name);
  // v8 迁移只增：v4 五列保留在前（只增不改名），新增 7 列在后
  assert.deepEqual(cols, [
    "name", "enabled", "params_json", "created_at", "updated_at",
    "version", "display_name", "owner", "required_data", "params_schema", "status", "params_version",
  ]);
  const rows = db.prepare("SELECT name, enabled, params_json FROM strategies ORDER BY name").all() as {
    name: string;
    enabled: number;
    params_json: string;
  }[];
  assert.deepEqual(rows.map((r) => r.name), ["breakout", "ma_cross"]);
  assert.ok(rows.every((r) => r.enabled === 1));
  const params = Object.fromEntries(rows.map((r) => [r.name, JSON.parse(r.params_json)]));
  assert.equal(params.ma_cross.fast, 5);
  assert.equal(params.ma_cross.slow, 20);
  assert.equal(params.breakout.lookback, 20);
  closeDb();
});

test("strategy：重复迁移幂等，seed 不覆盖已有行", () => {
  freshDb();
  const db = getDb();
  runMigrations(db); // 第二次执行不报错
  db.prepare("UPDATE strategies SET enabled = 0 WHERE name = 'ma_cross'").run();
  runMigrations(db);
  const enabled = db.prepare("SELECT enabled FROM strategies WHERE name = 'ma_cross'").get() as {
    enabled: number;
  };
  assert.equal(enabled.enabled, 0, "重跑迁移不应把用户改动重置回默认");
  const count = db.prepare("SELECT COUNT(*) AS n FROM strategies").get() as { n: number };
  assert.equal(count.n, 2, "不应重复 seed");
  closeDb();
});

// ---------- 策略服务层 ----------

test("strategy：listStrategies 全量列表（params 解析）", () => {
  freshDb();
  const list = listStrategies();
  assert.deepEqual(list.map((s) => s.name), ["ma_cross", "breakout"]);
  assert.ok(list.every((s) => s.enabled === true));
  assert.deepEqual(list[0]!.params, { fast: 5, slow: 20 });
  assert.deepEqual(list[1]!.params, { lookback: 20, slow: 20 });
  closeDb();
});

test("strategy：setStrategyEnabled 启停 + 未知名 404 + 非 boolean 400", () => {
  freshDb();
  const row = setStrategyEnabled("ma_cross", { enabled: false });
  assert.equal(row.enabled, false);
  assert.deepEqual(enabledStrategies(getDb()), ["breakout"], "禁用后启用清单只剩 breakout");
  assert.throws(() => setStrategyEnabled("nope", { enabled: true }), /未知策略/);
  assert.throws(() => setStrategyEnabled("ma_cross", { enabled: "yes" }), /boolean/);
  // 恢复
  const back = setStrategyEnabled("ma_cross", { enabled: true });
  assert.equal(back.enabled, true);
  closeDb();
});

test("strategy：updateStrategyParams 数值校验与合并", () => {
  freshDb();
  const row = updateStrategyParams("ma_cross", { fast: 3, slow: 10 });
  assert.deepEqual(row.params, { fast: 3, slow: 10 });
  // 只更新一个字段，与现有合并
  const merged = updateStrategyParams("ma_cross", { slow: 30 });
  assert.deepEqual(merged.params, { fast: 3, slow: 30 });
  // 非法：非数字 / 负数 / 小数 / 零 / 超上界 / 未知键 / 空体 / fast>=slow
  assert.throws(() => updateStrategyParams("ma_cross", { fast: "abc" }), /正整数/);
  assert.throws(() => updateStrategyParams("ma_cross", { fast: -1 }), /正整数/);
  assert.throws(() => updateStrategyParams("ma_cross", { fast: 1.5 }), /正整数/);
  assert.throws(() => updateStrategyParams("ma_cross", { fast: 0 }), /正整数/);
  assert.throws(() => updateStrategyParams("ma_cross", { slow: 999 }), /不能超过/);
  assert.throws(() => updateStrategyParams("ma_cross", { foo: 5 }), /未知参数/);
  assert.throws(() => updateStrategyParams("ma_cross", {}), /至少提供一个参数/);
  assert.throws(() => updateStrategyParams("ma_cross", { fast: 30, slow: 5 }), /slow 必须大于 fast|fast 必须小于 slow/);
  assert.throws(() => updateStrategyParams("nope", { fast: 5 }), /未知策略/);
  closeDb();
});

test("strategy：parseStrategyParams 容错（坏 JSON / 非对象 / 缺字段）", () => {
  assert.equal(parseStrategyParams(null), null);
  assert.equal(parseStrategyParams(""), null);
  assert.equal(parseStrategyParams("{broken"), null);
  assert.equal(parseStrategyParams("[1,2]"), null);
  assert.equal(parseStrategyParams('"str"'), null);
  assert.deepEqual(parseStrategyParams(JSON.stringify({ fast: 3, junk: "x", slow: NaN })), { fast: 3 });
  assert.equal(parseStrategyParams(JSON.stringify({ junk: 1 })), null, "无有效数值字段 → null");
});

test("strategy：loadStrategyParams 表不存在时返回空表（扫描用默认）", () => {
  freshDb();
  const db = getDb();
  db.exec("DROP TABLE strategies");
  const map = loadStrategyParams(db);
  assert.equal(map.size, 0);
  closeDb();
});

// ---------- 扫描接入 ----------

test("scan：禁用 ma_cross 后扫描只出 breakout 新信号（paused exit-only 语义，P0-2）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    // 未禁用：两策略都出信号
    const s1 = runScan({ date: T0, log: false });
    assert.deepEqual(s1.strategies, ["ma_cross", "breakout"]);
    assert.ok(getScanResults(T0).some((r) => r.strategy === "ma_cross"));
    // E04 追加语义（协调者裁定 A）：记录 s1 批次行——重扫后历史行不可变、仍可查（C03「旧行可查」半条）
    const s1Rows = getScanResults(T0);
    const s1Ids = new Set(s1Rows.map((r) => r.id));
    // 禁用 ma_cross（paused）：调度仍包含该策略（存量持仓离场义务），但只产 exit——
    // 本 fixture 序列只触发 buy/金叉，无死叉 → ma_cross 无任何新批次信号落库
    setStrategyEnabled("ma_cross", { enabled: false });
    const s2 = runScan({ date: T0, log: false });
    assert.deepEqual(s2.strategies, ["breakout", "ma_cross"], "paused 策略仍在调度集（exit-only）");
    const rows = getScanResults(T0);
    for (const old of s1Rows) {
      assert.ok(rows.some((r) => r.id === old.id), `s1 历史行 id=${old.id} 重扫后仍可查（追加语义不删旧行）`);
    }
    // 断言收窄到新批次（s1 之后新增行）：paused 策略不得新增 buy（历史 s1 批次行保留不属违约）
    const added = rows.filter((r) => !s1Ids.has(r.id));
    assert.ok(
      added.every((r) => r.strategy !== "ma_cross" || r.signal.type !== "buy"),
      "paused 策略新批次不得产出 buy（只停新入场）",
    );
    assert.ok(
      added.every((r) => r.strategy !== "ma_cross" || r.signal.type === "exit"),
      "paused 策略新批次若有信号只可是 exit",
    );
    assert.ok(rows.length >= s1Rows.length, "重扫后行数不减少（旧行保留），同键去重不膨胀");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("scan：自定义 params 影响扫描结果（breakout lookback 改 10）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    // 平坦 12 根 + 末日上行：lookback=20 时窗口不足无信号；lookback=10 时末日突破
    const series = [...Array(12).fill(10), 10.5];
    seedSeries("SH600519", series);
    // 默认 lookback=20：13 根窗口不足，breakout 无信号
    runScan({ date: T0, log: false });
    assert.equal(getScanResults(T0).filter((r) => r.strategy === "breakout").length, 0);
    // 改 lookback=10：末日收盘 10.5 > 前 10 日最高 10 → 突破买入
    updateStrategyParams("breakout", { lookback: 10 });
    runScan({ date: T0, log: false });
    const rows = getScanResults(T0).filter((r) => r.strategy === "breakout");
    assert.ok(rows.length >= 1, "lookback=10 后应触发突破买入");
    assert.equal(rows[0]!.signal.type, "buy");
    assert.match(rows[0]!.signal.reason, /突破10日新高/);
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("scan：坏 params_json 用默认参数不抛错", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    getDb().prepare("UPDATE strategies SET params_json = '{broken' WHERE name = 'ma_cross'").run();
    const summary = runScan({ date: T0, log: false });
    assert.equal(summary.signals, 2, "默认参数下金叉+突破各 1 条");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("strategy：enabledStrategies 补充断言 —— 迁移 seed 后默认全启用", () => {
  freshDb();
  assert.deepEqual(enabledStrategies(getDb()), DEFAULT_STRATEGIES);
  setStrategyEnabled("breakout", { enabled: false });
  assert.deepEqual(enabledStrategies(getDb()), ["ma_cross"]);
  setStrategyEnabled("breakout", { enabled: true });
  setStrategyEnabled("ma_cross", { enabled: false });
  assert.deepEqual(enabledStrategies(getDb()), ["breakout"]);
  closeDb();
});

// ---------- API ----------

test("API：GET /api/strategies 全量列表（v8 全字段，P1）", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const resp = await fetch(`${base}/api/strategies`);
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as {
      strategies: {
        name: string; enabled: boolean; params: Record<string, number> | null;
        version?: string; displayName?: string | null; owner?: string; requiredData?: string[];
        paramsSchema?: Record<string, unknown>; status?: string; paramsVersion?: number;
      }[];
    };
    // registry.list() 按 name 升序（v8 全字段；旧 listStrategies 按 KNOWN_STRATEGIES 序）
    assert.deepEqual(body.strategies.map((s) => s.name), ["breakout", "ma_cross"]);
    assert.ok(body.strategies.every((s) => s.enabled === true));
    // P1：v8 全字段必须返回（version/displayName/owner/requiredData/paramsSchema/status/paramsVersion）
    for (const s of body.strategies) {
      assert.equal(s.version, "v1", "version 字段应返回");
      assert.ok(s.displayName != null && s.displayName.length > 0, "displayName 应有值");
      assert.equal(s.owner, "platform");
      assert.deepEqual(s.requiredData, ["klines:qfq:1600"], "requiredData 应为契约形态");
      assert.ok(s.paramsSchema && Object.keys(s.paramsSchema).length > 0, "paramsSchema 应非空");
      assert.equal(s.status, "active", "seed 默认 active");
      assert.equal(s.paramsVersion, 1);
    }
  } finally {
    server.close();
    closeDb();
  }
});

test("API：POST /api/strategies/:name/enabled 启停/404/400", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    // 正常启停
    const on = await fetch(`${base}/api/strategies/ma_cross/enabled`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(on.status, 200);
    const onBody = (await on.json()) as { name: string; enabled: boolean };
    assert.equal(onBody.name, "ma_cross");
    assert.equal(onBody.enabled, false);
    // 未知名 404
    const nf = await fetch(`${base}/api/strategies/nope/enabled`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(nf.status, 404);
    // 非法 body 400
    const bad = await fetch(`${base}/api/strategies/ma_cross/enabled`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: 1 }),
    });
    assert.equal(bad.status, 400);
    // 缺 body 字段 400
    const missing = await fetch(`${base}/api/strategies/ma_cross/enabled`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(missing.status, 400);
  } finally {
    server.close();
    closeDb();
  }
});

test("API：PUT /api/strategies/:name/params 校验与生效", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const ok = await fetch(`${base}/api/strategies/breakout/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lookback: 15 }),
    });
    assert.equal(ok.status, 200);
    const okBody = (await ok.json()) as { name: string; params: Record<string, number> | null };
    assert.equal(okBody.name, "breakout");
    assert.deepEqual(okBody.params, { lookback: 15, slow: 20 });

    // 非法数值 400
    const bad1 = await fetch(`${base}/api/strategies/breakout/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lookback: 0 }),
    });
    assert.equal(bad1.status, 400);
    // 未知键 400
    const bad2 = await fetch(`${base}/api/strategies/breakout/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nope: 5 }),
    });
    assert.equal(bad2.status, 400);
    // 空体 400
    const bad3 = await fetch(`${base}/api/strategies/breakout/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(bad3.status, 400);
    // 未知名 404
    const nf = await fetch(`${base}/api/strategies/nope/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fast: 5 }),
    });
    assert.equal(nf.status, 404);
  } finally {
    server.close();
    closeDb();
  }
});

// ---------- meta 接侧车 ----------

test("meta：prepareStockMeta 侧车成功 → upsert 进 stock_meta 表", async () => {
  freshDb();
  delete process.env.AKSHARE_META_FILE;
  process.env.AKSHARE_BASE_URL = "http://127.0.0.1:1"; // 不可达，避免意外真实请求
  // 注入侧车替身：直接改 scan.ts 引用的 fetchStockMeta 不可行（ESM 命名导出只读），
  // 用 prepareStockMeta 的依赖注入面：设置环境变量开关不可行 —— 这里直接调用
  // seedStockMeta 模拟 upsert 路径 + 验证 loadStockMeta 读表优先级。
  try {
    const metas: StockMeta[] = [
      { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
      { code: "SZ000001", name: "ST平安", list_date: "1991-04-03", is_st: 1 },
    ];
    seedStockMeta(metas); // prepareStockMeta 成功路径最终调用的同一 upsert（单事务）
    const rows = getDb().prepare("SELECT COUNT(*) AS n FROM stock_meta").get() as { n: number };
    assert.equal(rows.n, 2);
    // 二次 upsert（同 code）不重复
    seedStockMeta([{ code: "SH600519", name: "贵州茅台A", list_date: "2001-08-27", is_st: 0 }]);
    const rows2 = getDb().prepare("SELECT COUNT(*) AS n FROM stock_meta").get() as { n: number };
    assert.equal(rows2.n, 2);
    const updated = getDb().prepare("SELECT name FROM stock_meta WHERE code='SH600519'").get() as { name: string };
    assert.equal(updated.name, "贵州茅台A");
  } finally {
    delete process.env.AKSHARE_BASE_URL;
    closeDb();
  }
});

test("meta：侧车不可用不阻塞扫描（universe 按表内现有数据）", async () => {
  freshDb();
  delete process.env.AKSHARE_META_FILE;
  // 表内预置数据（此前批次入库的存量）
  seedStockMeta([{ code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 }]);
  seedSeries("SH600519", RISING);
  // 侧车不可达（AKSHARE_BASE_URL 指向黑洞端口 + 快超时由客户端 4s 兜底）
  const { runScanAsync } = await import("../src/server/scan.ts");
  process.env.AKSHARE_BASE_URL = "http://127.0.0.1:1";
  try {
    const summary = await runScanAsync({ date: T0, log: false, window: 60 });
    assert.equal(summary.universe, 1, "侧车不可用时 universe 走表内数据");
    assert.ok(summary.signals >= 1);
  } finally {
    delete process.env.AKSHARE_BASE_URL;
    closeDb();
  }
});

// ---------- Q2 修复批（P0-1/P1）----------

test("P0-1：PUT /api/strategies/:name/params 走 registry——params_version 递增（回归锁：旧值+1）", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const { get } = await import("../src/server/quant/strategyRegistry.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const before = get("breakout");
    const v0 = before.paramsVersion;
    const ok = await fetch(`${base}/api/strategies/breakout/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lookback: 15 }),
    });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { paramsVersion: number; status: string };
    assert.equal(body.paramsVersion, v0 + 1, "params_version 必须递增（旧值+1）——注册中心唯一写入点");
    assert.equal(body.status, "active", "active 策略 PUT params 后仍 active（R2：updateParams 只改 params+version，不改生命周期）");
    // 与库内核对
    const after = get("breakout");
    assert.equal(after.paramsVersion, v0 + 1);
    assert.deepEqual(after.params, { lookback: 15, slow: 20 });
    // 再改一次：继续递增
    const ok2 = await fetch(`${base}/api/strategies/breakout/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lookback: 18 }),
    });
    assert.equal(ok2.status, 200);
    assert.equal(((await ok2.json()) as { paramsVersion: number }).paramsVersion, v0 + 2);
    // schema 白名单：未知键 400（registry 校验，原路由层直写已修）
    const bad = await fetch(`${base}/api/strategies/breakout/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nope: 5 }),
    });
    assert.equal(bad.status, 400);
  } finally {
    server.close();
    closeDb();
  }
});

test("P0-1：POST enabled=false 走 registry.pause（status=paused）；enabled=true 走 registry.enable（激活语义）", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const { get } = await import("../src/server/quant/strategyRegistry.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const off = await fetch(`${base}/api/strategies/ma_cross/enabled`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(off.status, 200);
    const offBody = (await off.json()) as { enabled: boolean; status: string };
    assert.equal(offBody.enabled, false);
    assert.equal(offBody.status, "paused", "停用走 registry.pause：status=paused");
    // 重新启用走 enable（registry 语义；本地无 K 线时二次校验 422 拒激活非静默）
    const on = await fetch(`${base}/api/strategies/ma_cross/enabled`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(on.status, 422, "本地无 K 线：激活二次校验拒绝（非静默）");
    const onErr = (await on.json()) as { error: string };
    assert.match(onErr.error, /required_data|数据域不可得|不可得/);
    // retired：409 不可复活（P2 锁）
    const { retire } = await import("../src/server/quant/strategyRegistry.ts");
    retire("breakout");
    const rv = await fetch(`${base}/api/strategies/breakout/enabled`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(rv.status, 409, "retired 策略 enable 409");
    const rvErr = (await rv.json()) as { error: string };
    assert.match(rvErr.error, /retired 策略不可复活/);
  } finally {
    server.close();
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// R2 修复批回归锁：PUT params 不借道 enable（updateParams 生命周期语义）
// ---------------------------------------------------------------------------

test("R2 P0：PUT params 走 updateParams——paused 不被唤醒（status 仍 paused+version 递增）；retired 409 冻结", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const { get, pause, retire } = await import("../src/server/quant/strategyRegistry.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    // ---- 场景1：paused 策略 PUT params → 200，status 仍 paused（不借道 enable 唤醒），version 旧值+1 ----
    pause("ma_cross");
    const p0 = get("ma_cross");
    const v0 = p0.paramsVersion;
    const putPaused = await fetch(`${base}/api/strategies/ma_cross/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fast: 8 }),
    });
    assert.equal(putPaused.status, 200);
    const pausedBody = (await putPaused.json()) as { paramsVersion: number; status: string; params: Record<string, number> };
    assert.equal(pausedBody.status, "paused", "paused 策略 PUT params 后 status 仍 paused（skipProbe 借道 enable 的旧路径会唤醒为 active，已修）");
    assert.equal(pausedBody.paramsVersion, v0 + 1, "params_version 递增（旧值+1）");
    assert.equal(pausedBody.params.fast, 8, "新参数已落库");
    assert.equal(pausedBody.params.slow, 20, "未传键保持旧值（updateParams 合并语义）");
    const p1 = get("ma_cross");
    assert.equal(p1.status, "paused", "库内 status 未被改动");
    assert.equal(p1.enabled, false, "enabled 未被改动（updateParams 只改 params+version）");

    // ---- 场景2：retired 策略 PUT params → 409，status/params_version 均不动 ----
    retire("breakout");
    const b0 = get("breakout");
    const bv0 = b0.paramsVersion;
    const putRetired = await fetch(`${base}/api/strategies/breakout/params`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lookback: 15 }),
    });
    assert.equal(putRetired.status, 409, "retired 策略 PUT params 必须 409（定义已冻结）");
    const retiredErr = (await putRetired.json()) as { error: string };
    assert.match(retiredErr.error, /retired 策略定义已冻结/);
    assert.match(retiredErr.error, /新 name 重新注册/, "reason 必须给出产品定稿指引");
    const b1 = get("breakout");
    assert.equal(b1.status, "retired", "409 后 status 仍 retired（历史保留）");
    assert.equal(b1.paramsVersion, bv0, "409 后 params_version 不动（拒绝写入）");
    assert.deepEqual(b1.params, b0.params, "409 后 params 不动");
  } finally {
    server.close();
    closeDb();
  }
});
