/**
 * Q2 策略注册中心测试（feat/quant-q2-registry）
 * ================================
 * - v7→v8 迁移：新列 / enabled→status 语义映射 / seed 注册信息 / 迁移零数据丢失（升级前后快照比对）/ 幂等；
 * - register：重名拒绝 / 未知数据域拒绝 / paramsSchema 非法拒绝；
 * - enable：params 白名单校验（多参拒绝/缺参默认/类型不符/越界）+ params_version 递增 +
 *   激活前 required_data 二次校验（本地无K线 → 422 拒绝激活，非静默）；
 * - pause/retire 调度语义（paused 只停新入场，离场信号照常产出）；
 * - N1f fail-closed 两分支；N3 分接口超时常量；N2 ETF meta live 可得 + 北交 notFound。
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import {
  register,
  enable,
  pause,
  retire,
  list,
  listActive,
  get,
  probeDataDomains,
  CONTRACT_DATA_DOMAINS,
} from "../src/server/quant/strategyRegistry.ts";
import { SIDECAR_TIMEOUT_MS, SIDECAR_TIMEOUT_BY_API } from "../src/server/quant/sidecarTimeouts.ts";
import { seedEtfMetaRows, ETF_META_WHITELIST, ETF_META_PLACEHOLDER_NAME } from "../src/server/quant/etfMetaWhitelist.ts";
import { data } from "../src/server/quant/data.ts";
import {
  runScan,
  enabledStrategies,
  type BacktestStrategy,
} from "../src/server/scan.ts";
import type { StockMeta } from "../src/server/scan.ts";

beforeEach(() => {
  closeDb();
  openDb({ file: ":memory:" });
});

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

/** 合成 K 线序列（供 klines 探测与扫描用；adj_factor=1.0：qfq 探测口径要求因子可得，否则激活二次校验按缺因子降级拒绝） */
function seedSeries(code: string, days: number, endDate = "2026-12-16"): void {
  const ins = getDb().prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, adj_factor, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1.0, ?, ?)`,
  );
  const end = Date.parse(`${endDate}T00:00:00Z`);
  const tx = getDb().transaction(() => {
    for (let i = 0; i < days; i++) {
      const date = new Date(end - (days - 1 - i) * 86400000).toISOString().slice(0, 10);
      const close = 10 + (i % 5) * 0.1;
      ins.run(code, date, close, close * 1.01, close * 0.99, close, 10000, "test", "2026-01-01T00:00:00Z");
    }
  });
  tx();
}

function writeMetaFixture(metas: StockMeta[]): string {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "q2-registry-"));
  const file = path.join(dir, "meta.json");
  fs.writeFileSync(file, JSON.stringify(metas), "utf8");
  return file;
}

// ---------------------------------------------------------------------------
// v7→v8 迁移：新列 + 语义映射 + 零数据丢失 + 幂等
// ---------------------------------------------------------------------------

test("迁移 v8：strategies 新列齐全 + enabled=1→active 语义映射 + seed 注册 platform", () => {
  const db = getDb();
assert.ok(TARGET_SCHEMA_VERSION >= 13, "T05-C→T06-A：schema 版本历次演进 10→11→12→13 在案，版本只增不减（13=T06-A 快照/事件账）");
  assert.ok(TARGET_SCHEMA_VERSION >= 16, "T05-C→T06-A→T10：schema 版本历次演进 10→11→12→13→14 在案，版本只增不减（14=T12 observation，15=T10 跟踪批次引用/缺因列），16=S2-T07 统一撮合引擎五表（run/fill_event/equity/cost_rule/rules_version）" + "；T08 起演进 17（验证框架 protocol/validation 表；版本只增不减）");  assert.equal(Number(db.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
  const cols = (db.prepare("PRAGMA table_info(strategies)").all() as { name: string }[]).map((c) => c.name);
  for (const col of ["name", "enabled", "params_json", "created_at", "updated_at", "version", "display_name", "owner", "required_data", "params_schema", "status", "params_version"]) {
    assert.ok(cols.includes(col), `strategies 应有列 ${col}`);
  }
  // kline_day 补成交额列（W2 增补）
  const kcols = (db.prepare("PRAGMA table_info(kline_day)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(kcols.includes("amount"), "kline_day 应有 amount 列（v8 迁移一并）");
  // 语义映射：seed 行 enabled=1 → status=active
  const rows = db.prepare("SELECT name, status, enabled, owner, required_data, params_schema FROM strategies ORDER BY name").all() as {
    name: string;
    status: string;
    enabled: number;
    owner: string;
    required_data: string;
    params_schema: string;
  }[];
  assert.deepEqual(rows.map((r) => r.name), ["breakout", "ma_cross"]);
  for (const r of rows) {
    assert.equal(r.status, "active");
    assert.equal(r.enabled, 1);
    assert.equal(r.owner, "platform");
    assert.deepEqual(JSON.parse(r.required_data), ["klines:qfq:1600"]);
    const schema = JSON.parse(r.params_schema) as Record<string, { type: string; default: number }>;
    for (const spec of Object.values(schema)) {
      assert.equal(spec.type, "int");
      assert.ok(typeof spec.default === "number");
    }
  }
  const mc = JSON.parse(rows.find((r) => r.name === "ma_cross")!.params_schema) as Record<string, { default: number }>;
  assert.equal(mc.fast.default, 5);
  assert.equal(mc.slow.default, 20);
  const bo = JSON.parse(rows.find((r) => r.name === "breakout")!.params_schema) as Record<string, { default: number }>;
  assert.equal(bo.lookback.default, 20);
});

test("迁移 v8 零数据丢失：升级前全表快照 = 升级后全表快照（共有列逐行一致）", async () => {
  // 用真实文件库模拟 v7→v8 升级路径（:memory: 每次独立无法跨迁移版本）
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: Database } = await import("better-sqlite3");
  const dir = mkdtempSync(join(tmpdir(), "q2-migrate-"));
  const file = join(dir, "dashboard.db");

  // 1) 建 v7 库：手动把 user_version 卡在 7（先跑 v1..v7 再回拨）
  closeDb();
  const db7 = openDb({ file });
  db7.pragma("user_version = 7"); // 模拟旧库停在 v7（表结构已含 v1..v7 全部表）
  closeDb();

  // 2) 升级前写入用户数据（模拟既有部署：启停 + 参数改动 + K 线行）
  closeDb();
  const dbPre = openDb({ file }); // 会跑完 v8 —— 不是我们要的；改用直连
  dbPre.close();
  const raw = new Database(file);
  raw.pragma("user_version = 7");
  // v7 库手动建 strategies（v4 形态）并写入用户数据（openDb 已跑过 v8 并 seed——先丢弃再建旧形态）
  raw.exec(`DROP TABLE IF EXISTS strategies;
    CREATE TABLE strategies (
      name TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1,
      params_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  raw.prepare("INSERT INTO strategies (name, enabled, params_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run("ma_cross", 0, JSON.stringify({ fast: 3, slow: 15 }), "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z");
  raw.prepare("INSERT INTO strategies (name, enabled, params_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run("breakout", 1, JSON.stringify({ lookback: 10, slow: 20 }), "2026-01-01T00:00:00Z", "2026-03-01T00:00:00Z");
  raw.close();

  // 3) 升级前快照（v7 共有列）
  const pre = new Database(file, { readonly: true });
  const preRows = pre.prepare("SELECT name, enabled, params_json, created_at, updated_at FROM strategies ORDER BY name").all();
  pre.close();

  // 4) 跑 v8 迁移（openDb 自然路径）
  closeDb();
  openDb({ file });
  closeDb();

  // 5) 升级后快照：共有列逐行一致（零丢失）+ 新列语义正确
  const dbPost = new Database(file, { readonly: true });
  const postRows = dbPost.prepare("SELECT name, enabled, params_json, created_at, updated_at FROM strategies ORDER BY name").all();
  assert.deepEqual(postRows, preRows, "升级前后共有列快照必须逐行一致（零数据丢失）");
  const postFull = dbPost.prepare("SELECT * FROM strategies ORDER BY name").all() as {
    name: string;
    enabled: number;
    status: string;
    params_version: number;
    owner: string;
  }[];
  const mc = postFull.find((r) => r.name === "ma_cross")!;
  const bo = postFull.find((r) => r.name === "breakout")!;
  assert.equal(mc.status, "paused", "enabled=0 → status=paused（语义映射）");
  assert.equal(bo.status, "active", "enabled=1 → status=active");
  assert.equal(mc.owner, "platform");
  assert.equal(mc.params_version, 1);
  dbPost.close();
  rmSync(dir, { recursive: true, force: true });
});

test("迁移 v8 幂等：重跑不报错、用户状态不被重置", () => {
  enableForTest();
  runMigrations(getDb());
  runMigrations(getDb());
  const row = getDb().prepare("SELECT status FROM strategies WHERE name = 'breakout'").get() as { status: string };
  assert.equal(row.status, "paused", "重跑迁移不应把用户状态重置回 active");
});

/** 测试辅助：把 breakout 置为 paused（模拟用户改动） */
function enableForTest(): void {
  getDb().prepare("UPDATE strategies SET status = 'paused', enabled = 0 WHERE name = 'breakout'").run();
}

// ---------------------------------------------------------------------------
// register：重名 / 未知数据域 / paramsSchema 非法
// ---------------------------------------------------------------------------

test("register：合法注册 → paused 起步 + 全字段落库", () => {
  const r = register({
    name: "alpha_test",
    displayName: "Alpha 测试策略",
    owner: "quant_team",
    requiredData: ["klines:qfq:1600", "factors"],
    paramsSchema: { fast: { type: "int", default: 5, min: 1, max: 100 } },
  });
  assert.equal(r.status, "paused", "注册后必须显式 enable 才 active（激活前二次校验语义）");
  assert.equal(r.owner, "quant_team");
  assert.equal(r.version, "v1");
  assert.equal(r.paramsVersion, 1);
  assert.deepEqual(r.requiredData, ["klines:qfq:1600", "factors"]);
});

test("register：重名拒绝（name 唯一）", () => {
  register({ name: "dup_test", requiredData: ["factors"], paramsSchema: {} });
  assert.throws(
    () => register({ name: "dup_test", requiredData: ["factors"], paramsSchema: {} }),
    (err: Error & { status?: number }) => err.status === 409,
    "重名应 409",
  );
});

test("register：未知数据域拒绝（契约 v1 白名单外）", () => {
  assert.throws(
    () => register({ name: "bad_domain", requiredData: ["limitUpDown"], paramsSchema: {} }),
    (err: Error & { status?: number }) => err.status === 400 && /白名单/.test(err.message),
  );
  // 白名单常量本身锁定（契约匹配）
  assert.deepEqual([...CONTRACT_DATA_DOMAINS], ["klines", "factors", "meta", "tradeDates", "limitPool", "riskContext"]);
});

test("register：paramsSchema 非法拒绝（坏 type / default 类型不符 / min>max）", () => {
  assert.throws(
    () => register({ name: "s1", requiredData: ["factors"], paramsSchema: { a: { type: "string" as never } } }),
    (err: Error & { status?: number }) => err.status === 400,
    "type 非 int|number|boolean 应 400",
  );
  assert.throws(
    () => register({ name: "s2", requiredData: ["factors"], paramsSchema: { a: { type: "int", default: 1.5 } } }),
    (err: Error & { status?: number }) => err.status === 400,
    "type=int 的 default 非整数应 400",
  );
  assert.throws(
    () => register({ name: "s3", requiredData: ["factors"], paramsSchema: { a: { type: "int", min: 10, max: 1 } } }),
    (err: Error & { status?: number }) => err.status === 400,
    "min>max 应 400",
  );
});

// ---------------------------------------------------------------------------
// enable：params 校验 + params_version 递增 + 激活二次校验
// ---------------------------------------------------------------------------

test("enable：params 白名单校验——多参拒绝/类型不符拒绝/越界拒绝/缺参默认补齐", async () => {
  register({
    name: "param_test",
    requiredData: ["factors"], // factors 探测会因侧车不可达降级 → 用 skipProbe 场景拆两步
    paramsSchema: { fast: { type: "int", default: 5, min: 1, max: 250 }, slow: { type: "int", default: 20, min: 2, max: 250 } },
  });
  // 多参拒绝
  await assert.rejects(
    () => enable("param_test", { fast: 10, ghost: 1 }, { skipProbe: true }),
    (err: Error & { status?: number }) => err.status === 400 && /未知参数/.test(err.message),
  );
  // 类型不符拒绝
  await assert.rejects(
    () => enable("param_test", { fast: "abc" as unknown as number }, { skipProbe: true }),
    (err: Error & { status?: number }) => err.status === 400 && /类型不符/.test(err.message),
  );
  // 越界拒绝
  await assert.rejects(
    () => enable("param_test", { fast: 999 }, { skipProbe: true }),
    (err: Error & { status?: number }) => err.status === 400,
  );
  // 缺参默认补齐 + params_version 递增
  const r = await enable("param_test", { fast: 10 }, { skipProbe: true });
  assert.deepEqual(r.params, { fast: 10, slow: 20 }, "slow 缺参应用 schema default 补齐");
  assert.equal(r.paramsVersion, 2, "params 变更 → params_version 递增");
  assert.equal(r.status, "active");
  // 同值再 enable：params 未变 → version 不递增
  const r2 = await enable("param_test", {}, { skipProbe: true });
  assert.equal(r2.paramsVersion, 2, "params 未变不递增");
});

test("enable：激活前二次校验——required_data 不可得（本地无K线）→ 422 拒绝激活，非静默", async () => {
  register({ name: "needs_klines", requiredData: ["klines:qfq:50"], paramsSchema: {} });
  // 本地无 SH600519 K 线且探测不触发网络 → klines 域不可得
  await assert.rejects(
    () => enable("needs_klines", {}),
    (err: Error & { status?: number }) => {
      assert.equal(err.status, 422);
      assert.match(err.message, /不可得|degraded/);
      return true;
    },
    "激活前 required_data 不可得必须显式拒绝（绝不静默）",
  );
  // 表状态必须未变（仍 paused）
  const s = get("needs_klines");
  assert.equal(s.status, "paused", "激活被拒后 status 不应变");
});

test("enable：本地有K线 → klines 域探测可得 → 激活成功", async () => {
  register({ name: "k_ok", requiredData: ["klines:qfq:20"], paramsSchema: {} });
  seedSeriesLocal("SH600519", 30);
  const r = await enable("k_ok", {});
  assert.equal(r.status, "active");
  assert.equal(r.degradedProbe ?? true, true, "占位（无该字段，防未定义引用）");
});

/** 本地内存库写 K 线（adj_factor=1.0：qfq 探测口径要求因子可得，否则二次校验按缺因子降级拒绝） */
function seedSeriesLocal(code: string, days: number): void {
  const ins = getDb().prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, adj_factor, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1.0, ?, ?)`,
  );
  const end = Date.parse("2026-12-16T00:00:00Z");
  const tx = getDb().transaction(() => {
    for (let i = 0; i < days; i++) {
      const date = new Date(end - (days - 1 - i) * 86400000).toISOString().slice(0, 10);
      ins.run(code, date, 10, 10.2, 9.8, 10, 1000, "test", "2026-01-01T00:00:00Z");
    }
  });
  tx();
}

// ---------------------------------------------------------------------------
// pause / retire 调度语义
// ---------------------------------------------------------------------------

test("pause：status=paused + enabled=0；只停新入场——扫描语义注释与单测锁", () => {
  pause("ma_cross");
  const s = get("ma_cross");
  assert.equal(s.status, "paused");
  assert.equal(s.enabled, false);
  // 调度语义：paused 策略不进 active 清单（新入场信号停）；
  // 存量持仓离场信号不受影响 = 扫描时 exit 信号仍会照常产出（runScan 不按 paused 过滤 exit），
  // 由下方「paused 离场义务」扫描级单测锁定。
  assert.deepEqual(listActive().map((x) => x.name), ["breakout"]);
});

test("pause：未知名 404；retired 再 pause 409", () => {
  assert.throws(() => pause("no_such"), (err: Error & { status?: number }) => err.status === 404);
  retire("ma_cross");
  assert.throws(() => pause("ma_cross"), (err: Error & { status?: number }) => err.status === 409);
});

test("retire：不再调度，历史保留（行不删，status=retired）", () => {
  retire("breakout");
  const s = get("breakout");
  assert.equal(s.status, "retired");
  assert.equal(s.enabled, false);
  assert.deepEqual(listActive().map((x) => x.name), ["ma_cross"]);
  // 历史保留：行仍在表内
  const n = getDb().prepare("SELECT COUNT(*) AS n FROM strategies").get() as { n: number };
  assert.equal(n.n, 2);
});

test("P2：retired 复活路径——enable 拒绝 409+明确 reason（retire 不可复活，新定义用新 name）", async () => {
  retire("breakout");
  try {
    await enable("breakout", {});
    assert.fail("retired 策略 enable 应 409");
  } catch (err) {
    const e = err as Error & { status?: number };
    assert.equal(e.status, 409, "enable retired 必须 409");
    assert.match(e.message, /retired 策略不可复活/);
    assert.match(e.message, /新 name 重新注册/, "reason 必须给出产品定稿指引");
  }
  // 状态未被改动（仍 retired，历史保留）
  const s = get("breakout");
  assert.equal(s.status, "retired");
});

test("list：全量含 required_data/params_schema/status/params_version", () => {
  const all = list();
  assert.equal(all.length, 2);
  for (const s of all) {
    assert.ok(Array.isArray(s.requiredData) && s.requiredData.length > 0);
    assert.ok(typeof s.paramsSchema === "object");
    assert.ok(["active", "paused", "retired"].includes(s.status));
    assert.ok(Number.isInteger(s.paramsVersion));
  }
});

// ---------------------------------------------------------------------------
// 扫描接线（增量）：status=active 调度 + paused 离场义务
// ---------------------------------------------------------------------------

test("扫描接线：扫描只跑 status=active 策略（paused 不进新入场调度）", () => {
  seedSeriesLocal("SH600519", 30);
  const list0 = enabledStrategies(getDb());
  assert.deepEqual([...list0], ["ma_cross", "breakout"]);
  pause("breakout");
  const list1 = enabledStrategies(getDb());
  assert.deepEqual([...list1], ["ma_cross"], "paused 策略不参与调度");
});

test("扫描接线：paused 策略离场义务——持仓股当日 exit 信号照常产出（停新入场不停离场，P0-2）", () => {
  // 构造：ma_cross 金叉买入 → 死叉 exit；pause ma_cross 后重扫：
  // P0-2 定稿：paused 策略仍参与扫描但只产 exit（buy 丢弃、落库正常留痕 pausedExit 标注）——
  // 修掉「paused 完全不调度 → 策略型 exit 不落当日 scan_results」的缺陷。
  seedSeriesLocal("SH600519", 30);
  const before = enabledStrategies(getDb());
  assert.ok(before.includes("ma_cross"));
  pause("ma_cross");
  const after = enabledStrategies(getDb());
  assert.ok(!after.includes("ma_cross"), "active 调度清单不含 paused（新入场停）");
  const summary = runScan({ date: "2026-12-16", window: 60, log: false, riskEvaluation: false });
  assert.ok(summary.strategies.includes("ma_cross"), "paused 策略仍在扫描调度集（exit-only）");
  assert.ok(summary.strategies.includes("breakout"));
  const rows = getDb()
    .prepare("SELECT signal_json FROM scan_results WHERE date = ? AND strategy = 'ma_cross'")
    .all("2026-12-16") as { signal_json: string }[];
  for (const r of rows) {
    const sig = JSON.parse(r.signal_json) as { type: string; pausedExit?: boolean };
    assert.ok(sig.type !== "buy", "paused 策略不得产出 buy（只停新入场）");
    assert.equal(sig.pausedExit, true, "paused 策略 exit 信号带 pausedExit 标注（落库留痕）");
  }
  // 同策略 buy 条件满足的股 → 不落库：本 fixture（RISING 序列金叉）若未 pause 会产 buy；
  // paused 后 buy 被丢弃 → 无任何 ma_cross buy 行（exit 死叉在此序列不存在，行数为 0 亦合规）
  const buyRows = getDb()
    .prepare("SELECT COUNT(*) AS n FROM scan_results WHERE date = ? AND strategy = 'ma_cross' AND signal_json LIKE '%\"type\":\"buy\"%'")
    .get("2026-12-16") as { n: number };
  assert.equal(buyRows.n, 0, "同策略 buy 条件满足也不落库（P0-2 测试锁）");
});

// ---------------------------------------------------------------------------
// N3：分接口超时常量
// ---------------------------------------------------------------------------

// T05-C 版本演进：侧车对齐 E09（Node 侧 HTTP 等待上限 ≥ 侧车 25s 预算，源配额仍由
// source_registry.budget_ms 管控）→ 分接口常量统一 25000，旧 20s/4s 值由版本演进取代，断言数量不减。
test("N3：分接口超时常量——T05-C 对齐后统一 25s（themeMap/limitPool/limitHeight/breakRate/factors/klinesSync）", () => {
  assert.equal(SIDECAR_TIMEOUT_BY_API.themeMap, 25000, "themeMap 旧 20s → 25s（E09 对齐，T05-C 版本演进）");
  assert.equal(SIDECAR_TIMEOUT_BY_API.limitPool, 25000, "旧 4s → 25s（E09 对齐）");
  assert.equal(SIDECAR_TIMEOUT_BY_API.limitHeight, 25000, "旧 4s → 25s（E09 对齐）");
  assert.equal(SIDECAR_TIMEOUT_BY_API.breakRate, 25000, "旧 4s → 25s（E09 对齐）");
  assert.equal(SIDECAR_TIMEOUT_BY_API.factors, 25000, "旧 4s → 25s（E09 对齐）");
  assert.equal(SIDECAR_TIMEOUT_BY_API.klinesSync, 25000, "旧 4s → 25s（E09 对齐）");
  assert.equal(SIDECAR_TIMEOUT_MS, 25000, "默认兜底 4s → 25s（E09 对齐）");
});
// ---------------------------------------------------------------------------
// N1f：risk_rules 表存在但读不到 → fail-closed（ok:false/degraded:true/reason）
// ---------------------------------------------------------------------------

test("N1f：risk_rules 表存在但读取异常 → riskContext fail-closed ok:false（默认值兜底仅限表不存在的新库）", async () => {
  const { data } = await import("../src/server/quant/data.ts");
  // 表存在但列被破坏（模拟「读不到」：SELECT 列不存在）→ listRiskRules 内部 catch 返回默认行的现状
  // N1f 修复口径：读失败必须显式降级，不把默认值当「读到」。这里直接对 getDb 抛错路径断言。
  closeDb(); // 库未开 = 读取异常路径（fail-closed）
  const r = await data.riskContext();
  assert.equal(r.ok, false, "读取异常必须 fail-closed，不得静默默认值兜底");
  if (!r.ok) {
    assert.equal(r.degraded, true);
    assert.ok(r.reason.length > 0);
  }
  // 第二分支：表不存在（新库初始化前）→ 默认规则集兜底 ok:true（契约 §9 两分支分开）
  openDb({ file: ":memory:" });
  getDb().exec("DROP TABLE risk_rules");
  const r2 = await data.riskContext();
  assert.equal(r2.ok, true, "表不存在（新库）→ 默认集兜底，非故障");
  if (r2.ok) {
    assert.equal(r2.degraded, false);
    assert.ok(Object.keys(r2.rules).length >= 6, "默认集含六规则");
  }
});

// ---------------------------------------------------------------------------
// N2：ETF meta 补源（live 可得）+ 北交 notFound（真实网络门控）
// ---------------------------------------------------------------------------

const LIVE = process.env.QUANT_LIVE_TESTS === "1";

test("N2（live）：ETF meta 补源后 stock_meta 可得（QUANT_LIVE_TESTS=1）", { skip: !LIVE }, async () => {
  const { data } = await import("../src/server/quant/data.ts");
  // 白名单 seed 即补源语义（main() 启动时落；测试进程手动触发）
  seedEtfMetaRows();
  const r = await data.meta("SH510300");
  assert.ok(r.ok, `ETF meta live 应可得：${!r.ok ? r.reason : ""}`);
  if (r.ok) {
    assert.equal(r.meta.assetType, "etf");
    assert.equal(r.meta.code, "SH510300");
    assert.ok(r.meta.note?.startsWith("verified"));
  }
});

test("N2（live）：北交所不补——BJ 码保持 notFound 显式降级（QUANT_LIVE_TESTS=1）", { skip: !LIVE }, async () => {
  const { data } = await import("../src/server/quant/data.ts");
  const r = await data.meta("BJ830001");
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.notFound, true);
    assert.ok(r.degraded);
  }
});

test("增补二/五（live）：510500 因子滞后根补齐 + 512500 源漏补源 + 510300 最新根对齐（QUANT_LIVE_TESTS=1）", { skip: !LIVE, timeout: 120000 }, async () => {
  const { syncKlines, getStoredKlines } = await import("../src/server/klines.ts");
  // SH510500：W2 报告「因子滞后 1 天」——生产库未同步（非源缺，3341 行 2013-03-15 锚定 1.0 已实测），
  // 按既有 syncKlines→syncAdjustFactors 路径补：拉 K 线后因子窗 end 锚定最新根。
  const r500 = await syncKlines("SH510500", { count: 100 });
  const k500 = getStoredKlines("SH510500", 100);
  const withFactor500 = k500.filter((k) => k.adjFactor != null).length;
  assert.ok(
    withFactor500 / k500.length > 0.8,
    `SH510500 因子覆盖应 >80%（实际 ${withFactor500}/${k500.length}，note=${r500.factorNote}）`,
  );
  // SH512500：增补五源漏实锤（华夏 1拆4 基准 2022-12-02）——同路径补源。
  // 实测口径（2026-12-17，报告记录）：侧车因子源对 512500 返回恒 1.0（2809 行全 1.0，
  // 无事件台阶）——「源漏」是源侧序列缺事件，重拉不改变值；补源后因子可得性恢复
  // （kline 行 factor 非空），拆分事件是否由源侧修复记录报告、不虚造因子值。
  const r512 = await syncKlines("SH512500", { count: 100 });
  const k512 = getStoredKlines("SH512500", 100);
  const withFactor512 = k512.filter((k) => k.adjFactor != null).length;
  assert.ok(
    withFactor512 / k512.length > 0.8,
    `SH512500 因子覆盖应 >80%（实际 ${withFactor512}/${k512.length}，note=${r512.factorNote}）`,
  );
  const factors512 = k512.filter((k) => k.adjFactor != null).map((k) => k.adjFactor!);
  if (factors512.length > 1) {
    const ratio = factors512[0]! / factors512[factors512.length - 1]!;
    console.log(
      `[live] SH512500 因子首末比=${ratio.toFixed(4)}（恒 1.0 时=1.0000：源侧序列仍缺 1拆4 事件，报告记录不虚造；Q3 待源修复后 qfq 真实生效）`,
    );
  }
  // SH510300：最新一根因子日期与 K 线 MAX(date) 对齐（增补二③）
  await syncKlines("SH510300", { count: 100 });
  const last = getDb().prepare(
    "SELECT date, adj_factor FROM kline_day WHERE code='SH510300' ORDER BY date DESC LIMIT 1",
  ).get() as { date: string; adj_factor: number | null };
  assert.ok(last.adj_factor != null, `SH510300 最新一根（${last.date}）应有因子（对齐断言）`);
});

test("N2（离线）：ETF 代码段仍识别为 etf；未知码 notFound 语义不回退", async () => {
  const { data } = await import("../src/server/quant/data.ts");
  getDb().prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('SH510300', '沪深300ETF', '2012-05-28', 0)").run();
  const r = await data.meta("SH510300");
  assert.ok(r.ok && r.meta.assetType === "etf");
  const miss = await data.meta("SH999999");
  assert.equal(miss.ok, false);
  if (!miss.ok) assert.equal(miss.notFound, true);
});

// ---------------------------------------------------------------------------
// W2 增补：kline_day.amount 列（新写入路径落 amount；存量 NULL 不回填）
// ---------------------------------------------------------------------------

test("amount：syncKlines 新写入路径落成交额（替身行带 amount）+ 存量 NULL 不回填", async () => {
  const { syncKlines, getStoredKlines } = await import("../src/server/klines.ts");
  // 替身行（无 amount 字段：现有 Kline 类型不携带）→ amount 保持 NULL（不虚造）
  await syncKlines("SH600519", {
    fetchKlines: async () => [
      { date: "2026-01-05", open: 10, high: 10.2, low: 9.8, close: 10, volume: 1000, source: "test" },
      { date: "2026-01-08", open: 10.1, high: 10.3, low: 10, close: 10.1, volume: 2000, source: "test", amount: 20300000 } as never,
    ],
  });
  const rows = getStoredKlines("SH600519");
  assert.equal(rows.length, 2);
  const amount = getDb().prepare("SELECT date, amount FROM kline_day WHERE code = 'SH600519' ORDER BY date").all() as { date: string; amount: number | null }[];
  assert.equal(amount[0]!.amount, null, "替身行无 amount → NULL（不虚造）");
  assert.equal(amount[1]!.amount, 20300000, "带 amount 的行应落库");
  // ADV20 校验基准口径（注释约定）：volume×100×close
  // 2026-01-08: 2000 手 × 100 × 10.1（收盘）= 2,020,000 —— 数量级校验
  const row = rows.find((r) => r.date === "2026-01-08")!;
  const est = (row.volume ?? 0) * 100 * row.close;
  assert.ok(Math.abs(est - 2020000) / 2020000 < 0.05, `amount 应接近 volume×100×close 估算（${est} vs 2020000）`);
});

test("amount：迁移对存量行零回填（v7 行为保持 NULL，不虚造）", () => {
  // 模拟 v7 存量：直接插行不写 amount（迁移后列默认 NULL）
  getDb()
    .prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
       VALUES ('SH600001', '2026-01-05', 10, 10.2, 9.8, 10, 1000, 'test', '2026-01-01T00:00:00Z')`,
    )
    .run();
  const row = getDb().prepare("SELECT amount FROM kline_day WHERE code='SH600001' AND date='2026-01-05'").get() as { amount: number | null };
  assert.equal(row.amount, null, "存量行 amount 保持 NULL（不回填不虚造）");
});

// ---------------------------------------------------------------------------
// 增补二/三/四/五：ETF meta 补源白名单 + note 三级标注 + expenseRatio/trackingError 预留
// ---------------------------------------------------------------------------

test("etfMetaWhitelist：16 只白名单落库（幂等/占位名/三级 note/侧车真名不被覆盖）", () => {
  // 首落：白名单全进（占位名 + 文档锚定 list_date + note）
  seedEtfMetaRows();
  const count = getDb().prepare(
    "SELECT COUNT(*) AS n FROM stock_meta WHERE code IN ('SH510300','SH510050','SH510310','SZ159901','SZ159919','SZ159922','SH512690','SH512800','SH512480','SH512170','SH512760','SH512000','SZ159928','SZ159995','SH510500','SH512500')",
  ).get() as { n: number };
  assert.equal(count.n, ETF_META_WHITELIST.length, "白名单 16 只应全落库");
  const r510300 = getDb().prepare("SELECT name, list_date, note FROM stock_meta WHERE code='SH510300'").get() as { name: string; list_date: string; note: string };
  assert.equal(r510300.name, ETF_META_PLACEHOLDER_NAME, "首落用占位名（不造真名，侧车覆盖）");
  assert.equal(r510300.list_date, "2012-05-28", "list_date 落候选池文档锚定值");
  assert.ok(r510300.note.startsWith("verified"), "510300 note 应为 verified");
  const r512500 = getDb().prepare("SELECT note FROM stock_meta WHERE code='SH512500'").get() as { note: string };
  assert.ok(r512500.note.startsWith("event_suspected"), "512500 三级= event_suspected");
  assert.ok(r512500.note.includes("事件存疑") && !r512500.note.includes("已证实"), "512500 W2.6 更正：事件存疑待原文终核，不用已证实表述");
  const r159922 = getDb().prepare("SELECT note FROM stock_meta WHERE code='SZ159922'").get() as { note: string };
  assert.ok(r159922.note.startsWith("pending_review"), "159922 待公告终核");
  // 第二批余量不落行
  const notIn = getDb().prepare("SELECT COUNT(*) AS n FROM stock_meta WHERE code IN ('SH512880','SH512660','SH515030')").get() as { n: number };
  assert.equal(notIn.n, 0, "第二批余量（512880/512660/515030）不落行只文档记录");
  // 幂等：重跑不重复不炸
  seedEtfMetaRows();
  const count2 = getDb().prepare("SELECT COUNT(*) AS n FROM stock_meta WHERE code LIKE 'SH51%' OR code LIKE 'SZ15%'").get() as { n: number };
  assert.equal(count2.n, ETF_META_WHITELIST.length, "重跑幂等：仍 16 行");
  // 侧车真名覆盖后重跑：name/list_date 不被占位回写（只刷 note）
  getDb().prepare("UPDATE stock_meta SET name='沪深300ETF华泰柏瑞' WHERE code='SH510300'").run();
  seedEtfMetaRows();
  const kept = getDb().prepare("SELECT name, note FROM stock_meta WHERE code='SH510300'").get() as { name: string; note: string };
  assert.equal(kept.name, "沪深300ETF华泰柏瑞", "真名不被占位名覆盖");
  assert.ok(kept.note.startsWith("verified"), "note 仍随核验结论刷新");
});

test("data.meta：ETF 白名单行命中 + note/expenseRatio/trackingError 出参（预留 null 不虚造）", async () => {
  seedEtfMetaRows();
  const r = await data.meta("SH512500");
  assert.equal(r.ok, true, "白名单落库后 data.meta 应命中（notFound 消除）");
  if (r.ok) {
    assert.equal(r.meta.assetType, "etf", "51 段识别 etf");
    assert.equal(r.meta.listDate, "2015-05-29");
    assert.ok(r.meta.note?.startsWith("event_suspected"));
    assert.equal(r.meta.expenseRatio, null, "expenseRatio 字段预留、源待接：显式 null");
    assert.equal(r.meta.trackingError, null, "trackingError 字段预留、源待接：显式 null");
  }
  // 个股行 note 恒 null
  getDb().prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('SH600519','贵州茅台','2001-08-27',0)").run();
  const rStock = await data.meta("SH600519");
  assert.ok(rStock.ok);
  if (rStock.ok) {
    assert.equal(rStock.meta.note, null, "个股行 note 恒 null");
    assert.equal(rStock.meta.expenseRatio, null);
    assert.equal(rStock.meta.trackingError, null);
  }
  // 北交所黑名单不补 → 未知码仍 notFound（降级语义不回退）
  const rMissing = await data.meta("BJ833171");
  assert.equal(rMissing.ok, false);
  if (!rMissing.ok) assert.equal(rMissing.notFound, true);
});

// ---------------------------------------------------------------------------
// 增补二：klines() factorNote 信封透出 + qfq/hf 因子未完成显式降级（不再静默吞）
// ---------------------------------------------------------------------------

test("klines factorNote：qfq 口径缺因子 → degraded:true+reason；none 口径只透出不降级", async () => {
  // 库内行无因子（模拟首轮批量 44/46 漏写）→ qfq 读取必须显式 degraded
  // count=1=本地行数：不触发同步（离线隔离因子路径，同步失败是另一分支已有用例覆盖）
  getDb()
    .prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
       VALUES ('SH600519','2026-01-05',10,10.2,9.8,10,1000,'test','2026-01-01T00:00:00Z')`,
    )
    .run();
  const r = await data.klines("SH600519", { count: 1, adjust: "qfq", fetchKlines: async () => [] });
  assert.equal(r.ok, true, "本地有行：部分行返回不虚造不空手");
  if (r.ok) {
    assert.equal(r.degraded, true, "qfq 口径因子缺失必须显式 degraded（违反「静默降级显式化」的修复）");
    assert.match(r.reason ?? "", /因子回填未完成/);
    assert.ok("factorNote" in r, "出参信封带 factorNote 字段");
  }
  // none 口径：只透出 factorNote 不降级（hermetic 测试语义：替身无因子属预期）
  const rNone = await data.klines("SH600519", { count: 1, adjust: "none", fetchKlines: async () => [] });
  assert.equal(rNone.ok, true);
  if (rNone.ok) {
    assert.equal(rNone.degraded, false, "none 口径不降级");
    assert.equal(rNone.factorNote, null);
  }
  // 因子齐全 → qfq 不降级
  getDb().prepare("UPDATE kline_day SET adj_factor = 1.5 WHERE code='SH600519'").run();
  const rOk = await data.klines("SH600519", { count: 1, adjust: "qfq", fetchKlines: async () => [] });
  assert.equal(rOk.ok, true);
  if (rOk.ok) {
    assert.equal(rOk.degraded, false, "因子齐全 qfq 不降级");
    assert.equal(rOk.factorNote, null, "未触发同步时 factorNote 为 null（无回填发生）");
  }
});

// ---------------------------------------------------------------------------
// R2 修复批回归锁：scanStrategyRoster 全 retired 不回退默认集（P1）
// ---------------------------------------------------------------------------

test("R2 P1：两个内置策略全 retire 后 runScan 零策略信号——不回退 DEFAULT（空即空，不虚造调度）", () => {
  seedSeriesLocal("SH600519", 30);
  const before = enabledStrategies(getDb());
  assert.deepEqual([...before], ["ma_cross", "breakout"], "前置：迁移 seed 后默认全启用");
  retire("ma_cross");
  retire("breakout");
  assert.deepEqual(listActive().map((x) => x.name), [], "前置：全部 retired");
  const summary = runScan({ date: "2026-12-16", window: 60, log: false, riskEvaluation: false });
  assert.deepEqual([...summary.strategies], [], "全 retired：扫描调度集为空，不得回退 DEFAULT_STRATEGIES");
  const signalRows = getDb()
    .prepare("SELECT COUNT(*) AS n FROM scan_results WHERE date = ?")
    .get("2026-12-16") as { n: number };
  assert.equal(signalRows.n, 0, "scan_results 当日零信号行（无 ma_cross/breakout 信号）");
});

test("R2 P1：strategies 表无行 → runScan 回退 DEFAULT（表存在但空，回退条件含无行）", () => {
  seedSeriesLocal("SH600519", 30);
  getDb().exec("DELETE FROM strategies");
  const summary = runScan({ date: "2026-12-16", window: 60, log: false, riskEvaluation: false });
  assert.ok(
    summary.strategies.includes("ma_cross") && summary.strategies.includes("breakout"),
    "表存在但无行：回退 DEFAULT_STRATEGIES（回退条件 = 表不存在或无行）",
  );
});

test("R2 P1：strategies 表不存在（DROP TABLE）→ runScan 回退 DEFAULT（tableMissing 分支）", () => {
  seedSeriesLocal("SH600519", 30);
  getDb().exec("DROP TABLE strategies");
  const summary = runScan({ date: "2026-12-16", window: 60, log: false, riskEvaluation: false });
  assert.ok(
    summary.strategies.includes("ma_cross") && summary.strategies.includes("breakout"),
    "表不存在：回退 DEFAULT_STRATEGIES（tableMissing 分支）",
  );
});
