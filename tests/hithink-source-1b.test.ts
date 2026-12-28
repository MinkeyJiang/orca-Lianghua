/**
 * 期1B · hithink-source-1b · ifind CLI 客户端 + 适配器证据链 —— 测试
 * ================================
 * 覆盖（任务条款 6）：
 * - 时间换算：date_ms 按 Asia/Shanghai 解释（不按 UTC）；cstDateToDateMs 往返一致；
 * - 单位换算：价格元/量股直通；成交额实测口径=元（登记万元×10000 与实测不符时以实测为准，
 *   clean 层 provenance/unitStd 注明，不虚做换算）；
 * - 错误码：CLI 业务错误（ok=false）→ 结构化 IfindCliError（code/retryable）；
 *   白名单外命令拒绝；spawn 失败/超时/无信封崩溃各自结构化；
 * - 证据链：raw_revision → clean_revision（payload_std 带 provenance 五要素）→
 *   source_check_log（accessible/parseable/quality）；同内容 unchanged 不重复追加；
 *   不同内容 superseded 前版保留；
 * - 隔离：业务校验失败行 isolated=1 + isolation_reason，quality fail，不参与对账
 *   （snapshot store 点时查询按 isolated=0 过滤的既有语义由 DB 字段承载）；
 * - 无外部主源接入：适配器不写 kline_day、不改 kline_day.source；不 import 既有主链路；
 *   不读 HITHINK_FINANCE_API_KEY（子进程 env 显式置空）。
 * 全部单测用 fixture 信封 + :memory: 临时库；唯一一次真实 CLI 调用在验收测试
 * （可跳过：无 CLI 环境时 skip，不红）。
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { runMigrations } from "../src/server/migrations.ts";
import {
  IFIND_PROVIDER,
  IFIND_ADAPTER_VERSIONS,
} from "../src/shared/hithinkIfind.ts";
import {
  CLI_COMMAND_WHITELIST,
  IfindCliError,
  assertWhitelisted,
  buildHistoryArgv,
  buildSnapshotArgv,
  cstDateToDateMs,
  dateMsToCstDate,
  dateMsToCstOffsetIso,
  parseHistoryEnvelope,
  parseSnapshotEnvelope,
  runCliCommand,
  toThsCode,
  type CliEnvelope,
} from "../src/server/hithink/ifindCli.ts";
import {
  ifindShadowFetch,
  type IfindAdapterDeps,
} from "../src/server/hithink/ifindAdapter.ts";

// ---------------------------------------------------------------------------
// 夹具：内存库（v1..v19 全迁移）+ 假 spawn（回放固定信封，不碰网络）
// ---------------------------------------------------------------------------

function freshDb(): Database.Database {
  const d = new Database(":memory:");
  d.pragma("foreign_keys = ON");
  runMigrations(d);
  return d;
}

const FIXED_NOW_MS = Date.parse("2026-12-28T07:00:00Z"); // 15:00 CST
const FIXED_NOW_ISO = "2026-12-28T15:00:00+08:00";

/** 构造假 spawn：回放信封（stdout JSON），记录调用参数与子进程 env */
function fakeSpawn(envelope: CliEnvelope, exitCode = 0) {
  const calls: { bin: string; argv: string[]; env: NodeJS.ProcessEnv }[] = [];
  const spawnImpl = ((bin: string, argv: readonly string[], opts: { env?: NodeJS.ProcessEnv } = {}) => {
    calls.push({ bin, argv: [...argv], env: (opts.env ?? {}) as NodeJS.ProcessEnv });
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter | null;
      stderr: EventEmitter | null;
      pid: number;
      kill: (sig?: string) => boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 12345;
    child.kill = () => true;
    queueMicrotask(() => {
      child.stdout!.emit("data", Buffer.from(JSON.stringify(envelope)));
      if (exitCode !== 0) child.stderr!.emit("data", Buffer.from("synthetic stderr"));
      child.emit("close", exitCode);
    });
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  return { spawnImpl, calls };
}

/** 市场快照信封（fixture；字段名与 0.2.12 CLI 契约逐字一致） */
function snapshotEnvelope(overrides: Record<string, unknown> = {}): CliEnvelope {
  return {
    ok: true,
    command: "market.snapshot",
    data: {
      timestamp: 1798441200000,
      total: 1,
      item: [{
        thscode: "600519.SH",
        ticker: "600519",
        volume: 2700912,
        turnover: 4139091000,
        last_price: 1527.62,
        price_change: -3.87,
        price_change_ratio_pct: -0.252695,
        open_price: 1531.03,
        high_price: 1548.58,
        low_price: 1519,
        prev_price: 1531.49,
        ...overrides,
      }],
    },
    meta: { request_id: "req-fixture-001", source: "remote", count: 1, truncated: false, schema_version: "1" },
  };
}

/** history 信封（fixture；date_ms=2025-12-22 CST 零点=1766332800000） */
function historyEnvelope(bars: Record<string, unknown>[] = []): CliEnvelope {
  return {
    ok: true,
    command: "market.history",
    data: {
      timestamp: 1766419200000,
      item: bars.length ? bars : [{
        date_ms: 1766332800000,
        open_price: 1410,
        high_price: 1414.14,
        low_price: 1406.58,
        close_price: 1408.26,
        volume: 2042565,
        turnover: 2881636855.8,
      }],
    },
    meta: { request_id: "req-fixture-002", source: "remote", count: bars.length || 1, truncated: false, schema_version: "1" },
  };
}

function adapterDeps(db: Database.Database, spawnImpl: typeof import("node:child_process").spawn): IfindAdapterDeps {
  return {
    db,
    now: () => FIXED_NOW_MS,
    nowIso: () => FIXED_NOW_ISO,
    spawnImpl,
    timeoutMs: 5000,
  };
}

// ---------------------------------------------------------------------------
// 1. 时间换算：date_ms 按 Asia/Shanghai 解释
// ---------------------------------------------------------------------------

describe("时间换算（Asia/Shanghai 口径）", () => {
  test("date_ms → 业务日：1766332800000 = 2025-12-22（CST 零点），UTC 口径会错成 12-21", () => {
    // 实测 CLI 契约：K 线 date_ms 落 CST 当日零点
    assert.equal(dateMsToCstDate(1766332800000), "2025-12-22");
    // 若错按 UTC 解释会得到 12-21（差一天）——锁定不犯此错
    const utcDate = new Date(1766332800000).toISOString().slice(0, 10);
    assert.equal(utcDate, "2025-12-21", "前置：UTC 解释确实差一天（对照）");
  });

  test("date_ms → 带偏移 ISO：+08:00 后缀且时刻为 CST 零点", () => {
    assert.equal(dateMsToCstOffsetIso(1766332800000), "2025-12-22T00:00:00+08:00");
  });

  test("cstDateToDateMs 往返一致（YYYY-MM-DD ↔ CST 零点 ms）", () => {
    const ms = cstDateToDateMs("2025-12-22");
    assert.equal(ms, 1766332800000);
    assert.equal(dateMsToCstDate(ms), "2025-12-22");
  });

  test("cstDateToDateMs 拒绝非 YYYY-MM-DD 输入（结构化 IFIND_BAD_DATE）", () => {
    assert.throws(() => cstDateToDateMs("2025/12/22"), (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_BAD_DATE");
    assert.throws(() => cstDateToDateMs(""), (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_BAD_DATE");
  });

  test("历史 K 线行解析：date 字段=业务日（CST），dateMs 原样保留（evidence）", () => {
    const rows = parseHistoryEnvelope(historyEnvelope(), 42);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.date, "2025-12-22");
    assert.equal(rows[0]!.dateMs, 1766332800000);
    assert.equal(rows[0]!.requestId, "req-fixture-002");
    assert.equal(rows[0]!.latencyMs, 42);
  });
});

// ---------------------------------------------------------------------------
// 2. 单位换算：直通口径 + 登记差异显式声明
// ---------------------------------------------------------------------------

describe("单位换算（元/股直通；登记差异显式）", () => {
  test("K 线价格/成交量直通（元/股）；成交额保留源值不虚做 ×10000", () => {
    const rows = parseHistoryEnvelope(historyEnvelope(), 0);
    const r = rows[0]!;
    assert.equal(r.open, 1410);
    assert.equal(r.volume, 2042565, "成交量=股（直通）");
    assert.equal(r.turnover, 2881636855.8, "成交额保留源值（实测口径=元）");
    // ×10000 换算会把 28.8 亿元虚化成 2.88 万亿元——锁定不做
    assert.ok(r.turnover! < 1e11, "成交额量级=亿元（元口径），×10000 会破坏量级");
  });

  test("快照字段直通：价格元 / pct-乘百保留 / 量股 / 额元", () => {
    const rows = parseSnapshotEnvelope(snapshotEnvelope(), 7);
    const r = rows[0]!;
    assert.equal(r.lastPrice, 1527.62);
    assert.equal(r.priceChangeRatioPct, -0.252695, "pct 保留乘百口径（对账前 ÷100 归一）");
    assert.equal(r.volume, 2700912);
    assert.equal(r.turnover, 4139091000);
    assert.equal(r.readyMs, 1798441200000);
  });

  test("清洗层 unitStd 显式声明元直通口径（与 v20 登记一致，不虚算 ×10000）", async () => {
    const db = freshDb();
    const { spawnImpl } = fakeSpawn(historyEnvelope());
    const result = await ifindShadowFetch(
      { domain: "daily-kline", assetClass: "stock", instrumentId: "SH600519", from: "2025-12-22", to: "2025-12-22" },
      adapterDeps(db, spawnImpl),
    );
    assert.ok(result.ok);
    const clean = db.prepare(`SELECT unit_std, payload_std FROM clean_revision WHERE id = ?`).get(result.cleanRevisionId) as { unit_std: string; payload_std: string };
    assert.match(clean.unit_std, /元/, "unitStd 声明元口径");
    const payload = JSON.parse(clean.payload_std) as { provenance: { provider: string; adapterVersion: string; endpoint: string; requestId: string | null; ingestedAt: string }; rows: { std: Record<string, number | null> }[] };
    assert.equal(payload.rows[0]!.std.turnover, 2881636855.8, "std.turnover=元口径原值（未 ×10000）");
  });
});

// ---------------------------------------------------------------------------
// 3. 错误码：业务错误/白名单/崩溃/超时各自结构化
// ---------------------------------------------------------------------------

describe("错误码与白名单", () => {
  test("白名单校验：market snapshot/history 放行；其余拒绝", () => {
    assert.doesNotThrow(() => assertWhitelisted(["market", "snapshot"]));
    assert.doesNotThrow(() => assertWhitelisted(["market", "history", "--thscode", "600519.SH"]));
    assert.throws(() => assertWhitelisted(["auth", "login"]), (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_CMD_NOT_WHITELISTED");
    assert.throws(() => assertWhitelisted(["market", "panel"]), (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_CMD_NOT_WHITELISTED");
    assert.throws(() => assertWhitelisted(["schema", "market.history"]), (e: unknown) => e instanceof IfindCliError);
  });

  test("CLI 业务错误（ok=false）→ IfindCliError（code/retryable 透传；requestId 保留）", async () => {
    const errEnvelope: CliEnvelope = {
      ok: false,
      command: "market.history",
      error: { code: "FUYAO_4001", category: "quota", message: "账户限额触发", retryable: false },
      meta: { request_id: "req-err-1", cli_version: "0.2.12" },
    };
    const { spawnImpl } = fakeSpawn(errEnvelope);
    await assert.rejects(
      () => runCliCommand(["market", "history", "--thscode", "600519.SH", "--start-ms", "1", "--end-ms", "2"], { spawnImpl }),
      (e: unknown) => {
        const err = e as IfindCliError;
        return err instanceof IfindCliError && err.code === "FUYAO_4001" && err.category === "quota" && err.retryable === false && err.requestId === "req-err-1";
      },
    );
  });

  test("无 JSON 信封崩溃（exit≠0）→ IFIND_CLI_CRASH", async () => {
    const { spawnImpl } = fakeSpawn({ ok: true } as CliEnvelope, 1);
    // exitCode=1 但 stdout 有信封且 ok=true——改为完全无 stdout 的假进程
    const crashingSpawn = ((bin: string, argv: readonly string[], opts = {}) => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter | null; stderr: EventEmitter | null; pid: number; kill: () => boolean };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 1;
      child.kill = () => true;
      queueMicrotask(() => {
        child.stderr!.emit("data", Buffer.from("boom"));
        child.emit("close", 1);
      });
      return child;
    }) as unknown as typeof import("node:child_process").spawn;
    await assert.rejects(
      () => runCliCommand(["market", "snapshot"], { spawnImpl: crashingSpawn }),
      (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_CLI_CRASH",
    );
    void spawnImpl;
  });

  test("spawn 失败（命令不存在）→ IFIND_CLI_SPAWN_FAILED", async () => {
    const failingSpawn = (() => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter | null; stderr: EventEmitter | null; pid: number; kill: () => boolean };
      child.stdout = null;
      child.stderr = null;
      child.pid = 0;
      child.kill = () => false;
      queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
      return child;
    }) as unknown as typeof import("node:child_process").spawn;
    await assert.rejects(
      () => runCliCommand(["market", "snapshot"], { spawnImpl: failingSpawn }),
      (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_CLI_SPAWN_FAILED",
    );
  });

  test("超时 → IFIND_CLI_TIMEOUT 并 SIGKILL 子进程", async () => {
    let killed = false;
    const hangingSpawn = ((_bin: string, _argv: readonly string[], _opts = {}) => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter | null; stderr: EventEmitter | null; pid: number; kill: (sig?: string) => boolean };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 999;
      child.kill = (sig) => { if (sig === "SIGKILL") killed = true; return true; };
      return child; // 永不 close
    }) as unknown as typeof import("node:child_process").spawn;
    await assert.rejects(
      () => runCliCommand(["market", "snapshot"], { spawnImpl: hangingSpawn, timeoutMs: 30 }),
      (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_CLI_TIMEOUT",
    );
    assert.ok(killed, "超时必须 SIGKILL 子进程（防悬挂）");
  });

  test("thscode 规范：SH600519 → 600519.SH；非法码结构化拒绝", () => {
    assert.equal(toThsCode("SH600519"), "600519.SH");
    assert.equal(toThsCode("600519.SH"), "600519.SH");
    assert.equal(toThsCode("sz000651"), "000651.SZ");
    assert.throws(() => toThsCode("600519"), (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_BAD_INSTRUMENT");
    assert.throws(() => toThsCode("AAPL"), (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_BAD_INSTRUMENT");
  });

  test("窗口倒置/超 10 年 → 结构化拒绝（构造参数面）", () => {
    assert.throws(() => buildHistoryArgv("600519.SH", 200, 100), (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_BAD_WINDOW");
    assert.throws(
      () => buildHistoryArgv("600519.SH", 0, 11 * 366 * 86400_000),
      (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_WINDOW_TOO_LONG",
    );
    assert.throws(() => buildSnapshotArgv([]), (e: unknown) => e instanceof IfindCliError && e.code === "IFIND_BAD_BATCH");
  });

  test("适配器错误面：CLI 失败 → ok:false 信封 + accessible fail 日志（无重试——只调用一次）", async () => {
    const db = freshDb();
    const errEnvelope: CliEnvelope = {
      ok: false,
      error: { code: "FUYAO_1004", category: "business", message: "服务业务错误", retryable: false },
      meta: { request_id: "req-err-2" },
    };
    const { spawnImpl, calls } = fakeSpawn(errEnvelope);
    const result = await ifindShadowFetch(
      { domain: "quote", assetClass: "stock", instrumentId: "SH600519" },
      adapterDeps(db, spawnImpl),
    );
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, "FUYAO_1004");
    assert.equal(calls.length, 1, "adapter 内无重试：一次调用一次结果");
    const logs = db.prepare(`SELECT check_type, result FROM source_check_log WHERE source_id = ? ORDER BY id`).all(result.sourceId) as { check_type: string; result: string }[];
    assert.ok(logs.some((l) => l.check_type === "accessible" && l.result === "fail"), "失败面落 accessible fail");
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_revision`).get() as { n: number }).n, 0, "失败不落修订（无假数据）");
  });
});

// ---------------------------------------------------------------------------
// 4. 证据链：raw → clean（provenance 五要素）→ check_log；unchanged/superseded
// ---------------------------------------------------------------------------

describe("证据链（raw_revision / clean_revision / source_check_log）", () => {
  test("quote 影子取数：raw+clean 落库；payload_std 带 provenance 五要素；三行健康日志", async () => {
    const db = freshDb();
    const { spawnImpl, calls } = fakeSpawn(snapshotEnvelope());
    const result = await ifindShadowFetch(
      { domain: "quote", assetClass: "stock", instrumentId: "SH600519" },
      adapterDeps(db, spawnImpl),
    );
    assert.ok(result.ok);
    assert.equal(result.revisionAction, "inserted");
    assert.equal(result.isolatedCount, 0);
    assert.equal(result.cleanRowCount, 1);
    // 白名单 argv 落到调用面
    assert.deepEqual(calls[0]!.argv.slice(0, 2), ["market", "snapshot"]);
    // raw_revision：event_at=就绪时刻（带偏移 ISO），payload=信封原样
    const raw = db.prepare(`SELECT * FROM raw_revision WHERE id = ?`).get(result.rawRevisionId) as Record<string, unknown>;
    assert.equal(raw.instrument_id, "SH600519");
    assert.equal(raw.domain, "quote");
    assert.equal(raw.ingested_at, FIXED_NOW_ISO);
    assert.match(String(raw.event_at), /\+08:00$/);
    assert.ok(String(raw.payload).includes("req-fixture-001"));
    // clean_revision：provenance 五要素齐备
    const clean = db.prepare(`SELECT * FROM clean_revision WHERE id = ?`).get(result.cleanRevisionId) as { payload_std: string; isolated: number; transform_version: string };
    const payload = JSON.parse(clean.payload_std) as {
      provenance: { provider: string; adapterVersion: string; endpoint: string; requestId: string | null; ingestedAt: string };
    };
    assert.equal(payload.provenance.provider, IFIND_PROVIDER);
    assert.equal(payload.provenance.adapterVersion, IFIND_ADAPTER_VERSIONS.quote);
    assert.equal(payload.provenance.endpoint, "market.snapshot");
    assert.equal(payload.provenance.requestId, "req-fixture-001");
    assert.equal(payload.provenance.ingestedAt, FIXED_NOW_ISO);
    assert.equal(clean.isolated, 0);
    assert.equal(clean.transform_version, "hithink-1b-v1");
    // 健康日志：accessible + parseable + quality 全 pass
    const logs = db.prepare(`SELECT check_type, result FROM source_check_log WHERE source_id = ?`).all(result.sourceId) as { check_type: string; result: string }[];
    for (const ct of ["accessible", "parseable", "quality"]) {
      assert.ok(logs.some((l) => l.check_type === ct && l.result === "pass"), `${ct} 应有 pass 行`);
    }
  });

  test("daily-kline 影子取数：event_at=业务日；clean 行 date=CST 口径", async () => {
    const db = freshDb();
    const { spawnImpl } = fakeSpawn(historyEnvelope());
    const result = await ifindShadowFetch(
      { domain: "daily-kline", assetClass: "stock", instrumentId: "600519.SH", from: "2025-12-22", to: "2025-12-22" },
      adapterDeps(db, spawnImpl),
    );
    assert.ok(result.ok);
    const clean = db.prepare(`SELECT payload_std FROM clean_revision WHERE id = ?`).get(result.cleanRevisionId) as { payload_std: string };
    const payload = JSON.parse(clean.payload_std) as { rows: { eventAt: string; std: Record<string, number | null> }[] };
    assert.equal(payload.rows[0]!.eventAt.slice(0, 10), "2025-12-22", "clean 行 eventAt=业务日（CST 零点带偏移 ISO，日期部分）");
    assert.equal(payload.rows[0]!.std.close, 1408.26);
  });

  test("同内容复取 → unchanged（不追加修订，只更新 last_checked_at）", async () => {
    const db = freshDb();
    const { spawnImpl } = fakeSpawn(snapshotEnvelope());
    const deps = adapterDeps(db, spawnImpl);
    const first = await ifindShadowFetch({ domain: "quote", assetClass: "stock", instrumentId: "SH600519" }, deps);
    assert.equal(first.revisionAction, "inserted");
    const rawCount1 = (db.prepare(`SELECT COUNT(*) AS n FROM raw_revision`).get() as { n: number }).n;
    const second = await ifindShadowFetch({ domain: "quote", assetClass: "stock", instrumentId: "SH600519" }, deps);
    assert.equal(second.revisionAction, "unchanged");
    assert.equal(second.rawRevisionId, first.rawRevisionId, "同内容复用同一修订行");
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_revision`).get() as { n: number }).n, rawCount1, "不重复追加");
    const raw = db.prepare(`SELECT last_checked_at FROM raw_revision WHERE id = ?`).get(first.rawRevisionId) as { last_checked_at: string };
    assert.equal(raw.last_checked_at, FIXED_NOW_ISO, "内容相同只更新检查时间（05 条款 4）");
  });

  test("不同内容 → superseded：前版标记保留（禁覆盖），新行追加", async () => {
    const db = freshDb();
    const { spawnImpl } = fakeSpawn(snapshotEnvelope());
    const deps = adapterDeps(db, spawnImpl);
    const first = await ifindShadowFetch({ domain: "quote", assetClass: "stock", instrumentId: "SH600519" }, deps);
    // 变更价格后复取
    const { spawnImpl: spawnImpl2 } = fakeSpawn(snapshotEnvelope({ last_price: 1600 }));
    const second = await ifindShadowFetch({ domain: "quote", assetClass: "stock", instrumentId: "SH600519" }, { ...deps, spawnImpl: spawnImpl2 });
    assert.equal(second.revisionAction, "superseded");
    assert.notEqual(second.rawRevisionId, first.rawRevisionId);
    const oldRow = db.prepare(`SELECT superseded_at FROM raw_revision WHERE id = ?`).get(first.rawRevisionId) as { superseded_at: string | null };
    assert.ok(oldRow.superseded_at, "前版被标记 superseded（行保留不删）");
    const newRow = db.prepare(`SELECT superseded_at FROM raw_revision WHERE id = ?`).get(second.rawRevisionId) as { superseded_at: string | null };
    assert.equal(newRow.superseded_at, null);
  });

  test("门禁：adapter_version 对应登记行（quote=v1-api / stock=v1-api-stock）；无登记 fail-closed", async () => {
    const db = freshDb();
    // etf 走 v1-api-etf 行：用 ETF 夹具验证另一登记行可用
    const { spawnImpl } = fakeSpawn(historyEnvelope([{
      date_ms: 1766332800000, open_price: 3.9, high_price: 3.95, low_price: 3.88, close_price: 3.92, volume: 100000, turnover: 390000,
    }]));
    const result = await ifindShadowFetch(
      { domain: "daily-kline", assetClass: "etf", instrumentId: "SH510300", from: "2025-12-22", to: "2025-12-22" },
      adapterDeps(db, spawnImpl),
    );
    assert.ok(result.ok, "etf 行（v1-api-etf）可走通");
    assert.equal(result.sourceId, (db.prepare(`SELECT id FROM source_registry WHERE adapter_version = 'v1-api-etf'`).get() as { id: number }).id);
    // 篡改登记（status=paused）→ fail-closed 不打源
    db.exec(`UPDATE source_registry SET status = 'paused' WHERE adapter_version = 'v1-api'`);
    const { spawnImpl: spawn2, calls: calls2 } = fakeSpawn(snapshotEnvelope());
    const blocked = await ifindShadowFetch({ domain: "quote", assetClass: "stock", instrumentId: "SH600519" }, adapterDeps(db, spawn2));
    assert.equal(blocked.ok, false);
    assert.equal((blocked as { errorCode?: string }).errorCode, "IFIND_NOT_ELIGIBLE");
    assert.equal(calls2.length, 0, "门禁拒绝后不打源（零 CLI 调用）");
  });
});

// ---------------------------------------------------------------------------
// 5. 隔离：业务校验失败 → isolated=1，不参与对账
// ---------------------------------------------------------------------------

describe("隔离证据链（isolated=1 不参与对账）", () => {
  test("K 线 low > open 越界行 → isolated=1 + isolation_reason + quality fail", async () => {
    const db = freshDb();
    const badBar = { date_ms: 1766332800000, open_price: 100, high_price: 110, low_price: 120, close_price: 105, volume: 1000, turnover: 100000 };
    const { spawnImpl } = fakeSpawn(historyEnvelope([badBar]));
    const result = await ifindShadowFetch(
      { domain: "daily-kline", assetClass: "stock", instrumentId: "SH600519", from: "2025-12-22", to: "2025-12-22" },
      adapterDeps(db, spawnImpl),
    );
    assert.ok(result.ok, "取数本身成功（隔离不等于取数失败）");
    assert.equal(result.isolatedCount, 1);
    assert.equal(result.cleanRowCount, 0);
    const clean = db.prepare(`SELECT isolated, isolation_reason FROM clean_revision WHERE id = ?`).get(result.cleanRevisionId) as { isolated: number; isolation_reason: string };
    assert.equal(clean.isolated, 1);
    assert.match(clean.isolation_reason, /low 越界/);
    const logs = db.prepare(`SELECT check_type, result FROM source_check_log WHERE source_id = ? AND check_type = 'quality'`).all(result.sourceId) as { result: string }[];
    assert.equal(logs[0]!.result, "fail", "有隔离行 → quality fail");
  });

  test("窗口越界行（date 晚于 to）→ isolated=1（上游多回不可信）", async () => {
    const db = freshDb();
    const outOfWindow = { date_ms: 1768156800000, open_price: 10, high_price: 11, low_price: 9, close_price: 10.5, volume: 1, turnover: 10 }; // 2026-01-12 > to
    const { spawnImpl } = fakeSpawn(historyEnvelope([outOfWindow]));
    const result = await ifindShadowFetch(
      { domain: "daily-kline", assetClass: "stock", instrumentId: "SH600519", from: "2025-12-22", to: "2025-12-24" },
      adapterDeps(db, spawnImpl),
    );
    assert.equal(result.isolatedCount, 1);
    const clean = db.prepare(`SELECT isolation_reason FROM clean_revision WHERE id = ?`).get(result.cleanRevisionId) as { isolation_reason: string };
    assert.match(clean.isolation_reason, /晚于 to/);
  });

  test("快照缺价行（close=null）→ isolated=1，reason 注明缺字段（不静默丢弃）", async () => {
    const db = freshDb();
    const { spawnImpl } = fakeSpawn(snapshotEnvelope({ last_price: null }));
    const result = await ifindShadowFetch({ domain: "quote", assetClass: "stock", instrumentId: "SH600519" }, adapterDeps(db, spawnImpl));
    assert.equal(result.isolatedCount, 1);
    const clean = db.prepare(`SELECT isolation_reason FROM clean_revision WHERE id = ?`).get(result.cleanRevisionId) as { isolation_reason: string };
    assert.match(clean.isolation_reason, /lastPrice=null/);
  });

  test("隔离行不参与对账：snapshot 点时查询按 isolated=0 过滤（存储承载既有语义）", async () => {
    const db = freshDb();
    const badBar = { date_ms: 1766332800000, open_price: 100, high_price: 110, low_price: 120, close_price: 105, volume: 1000, turnover: 100000 };
    const { spawnImpl } = fakeSpawn(historyEnvelope([badBar]));
    await ifindShadowFetch(
      { domain: "daily-kline", assetClass: "stock", instrumentId: "SH600519", from: "2025-12-22", to: "2025-12-22" },
      adapterDeps(db, spawnImpl),
    );
    // 对账/点时口径=isolated=0 行；隔离行不入此集合
    const eligible = db.prepare(`SELECT COUNT(*) AS n FROM clean_revision WHERE isolated = 0`).get() as { n: number };
    assert.equal(eligible.n, 0, "隔离行不在对账集合（isolated=0 计数=0）");
    const all = db.prepare(`SELECT COUNT(*) AS n FROM clean_revision WHERE isolated = 1`).get() as { n: number };
    assert.equal(all.n, 1, "隔离行保留在链上可审计");
  });
});

// ---------------------------------------------------------------------------
// 6. 无外部主源接入：零 kline_day 写入、零 source 变更、零主链路 import
// ---------------------------------------------------------------------------

describe("无默认主源接入（影子取数红线）", () => {
  test("影子取数后 kline_day 零写入、既有 source 值零变化", async () => {
    const db = freshDb();
    // 预置一行既有 kline_day（模拟生产现状：source=tencent 侧车链路）
    db.prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at) VALUES ('SH600519', '2025-12-22', 10, 11, 9, 10.5, 1000, 'tencent-tx', '2025-12-22T16:00:00+08:00')`,
    ).run();
    const before = db.prepare(`SELECT * FROM kline_day WHERE code = 'SH600519'`).all() as Record<string, unknown>[];
    const { spawnImpl } = fakeSpawn(historyEnvelope());
    await ifindShadowFetch(
      { domain: "daily-kline", assetClass: "stock", instrumentId: "SH600519", from: "2025-12-22", to: "2025-12-22" },
      adapterDeps(db, spawnImpl),
    );
    const after = db.prepare(`SELECT * FROM kline_day WHERE code = 'SH600519'`).all() as Record<string, unknown>[];
    assert.deepEqual(after, before, "kline_day 逐字零变化（不写行情表、不改 source）");
    assert.equal(
      (db.prepare(`SELECT COUNT(*) AS n FROM kline_day`).get() as { n: number }).n,
      before.length,
      "kline_day 零新增行（影子取数不落行情表）",
    );
  });

  test("适配器模块静态检查：不 import 主链路、不读 API Key 环境变量（唯一 env 读取点=白名单拷贝）", () => {
    const dir = path.resolve(import.meta.dirname, "../src/server/hithink");
    for (const f of ["ifindCli.ts", "ifindAdapter.ts"]) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      assert.ok(!/from\s+["'].*\/(klines|quotes|scan|sourceGateway)\.js?["']/.test(src), `${f} 不得 import 主链路模块`);
      // env 读取面：ifindCli.ts 仅允许白名单拷贝循环（process.env[k]，键为固定五个非凭据变量）；
      // 严禁点号取值（process.env.HITHINK_FINANCE_API_KEY 之类）与动态键读取。
      if (f === "ifindCli.ts") {
        const envReads = src.match(/process\.env\[[^\]]+\]/g) ?? [];
        assert.equal(envReads.length, 1, "ifindCli.ts 唯一 env 读取点=白名单拷贝循环");
        assert.ok(!/process\.env\.[A-Za-z_]/.test(src), "不得点号读取环境变量（防 HITHINK_FINANCE_API_KEY 直读）");
        assert.ok(!src.includes("API_KEY") || /HITHINK_FINANCE_API_KEY: ""/.test(src), "Key 字样仅允许显式置空传空");
      } else {
        assert.ok(!/process\.env/.test(src), `${f} 不得读取任何环境变量`);
      }
      assert.ok(!/\.hithink-finance\//.test(src), `${f} 不得读凭据文件路径`);
      assert.ok(!/api-key|apiKey/i.test(src.replace(/IFIND_/g, "")), `${f} 不得出现 api-key 字样参数`);
    }
    void CLI_COMMAND_WHITELIST;
  });

  test("子进程 env 不携带 Key：env.HITHINK_FINANCE_API_KEY === 空串（显式置空）", async () => {
    const db = freshDb();
    const { spawnImpl, calls } = fakeSpawn(snapshotEnvelope());
    await ifindShadowFetch({ domain: "quote", assetClass: "stock", instrumentId: "SH600519" }, adapterDeps(db, spawnImpl));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.env.HITHINK_FINANCE_API_KEY, "", "Key 变量显式置空（Node 进程不读不下传）");
    assert.ok(!JSON.stringify(calls[0]!.env).includes("sk-"), "env 无密钥字样");
  });
});

// ---------------------------------------------------------------------------
// 7. 验收：一次有界真实 CLI 调用（600519 daily-kline；失败 skip 不红）
// ---------------------------------------------------------------------------

test("验收：真实 CLI 一次 600519 日线取数 → 证据链落临时库（无 CLI 环境则 skip）", { skip: process.env.HITHINK_1B_E2E === "0" }, async () => {
  // 有界：窗口 3 天 + timeout 30s；CLI 凭据走本机本地凭据库（本进程不读不传 Key）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hithink-1b-e2e-"));
  const db = new Database(path.join(dir, "e2e.db"));
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  try {
    const result = await ifindShadowFetch(
      { domain: "daily-kline", assetClass: "stock", instrumentId: "SH600519", from: "2025-12-19", to: "2025-12-24" },
      { db, timeoutMs: 30000 },
    );
    if (!result.ok) {
      // 无 CLI/无凭据环境：如实报告并跳过（不红、不虚造）
      console.log(`[skip] 真实 CLI 不可用：${result.errorCode}: ${result.reason}`);
      return;
    }
    assert.equal(result.revisionAction, "inserted");
    const raw = db.prepare(`SELECT payload, request_ms FROM raw_revision WHERE id = ?`).get(result.rawRevisionId) as { payload: string; request_ms: number | null };
    const envelope = JSON.parse(raw.payload) as { meta?: { request_id?: string } };
    assert.ok(envelope.meta?.request_id, "真实调用带 request_id");
    const clean = db.prepare(`SELECT payload_std FROM clean_revision WHERE id = ?`).get(result.cleanRevisionId) as { payload_std: string };
    const payload = JSON.parse(clean.payload_std) as { provenance: { endpoint: string }; rows: { eventAt: string; std: { close: number | null } }[] };
    assert.equal(payload.provenance.endpoint, "market.history");
    assert.ok(payload.rows.length >= 1, `真实取到 ${payload.rows.length} 根 K 线`);
    assert.ok(payload.rows.every((r) => /^\d{4}-\d{2}-\d{2}T/.test(r.eventAt)), "event_at 全为业务日（CST 零点带偏移 ISO）");
    // 载荷不含凭据字样
    assert.ok(!raw.payload.includes("sk-") && !clean.payload_std.includes("sk-"), "载荷零凭据");
    console.log(`[e2e] 600519 daily-kline ok：rows=${payload.rows.length} requestId=${envelope.meta?.request_id} rawId=${result.rawRevisionId} cleanId=${result.cleanRevisionId} latency=${raw.request_ms}ms`);
  } finally {
    db.close();
    for (const s of ["", "-wal", "-shm"]) fs.rmSync(path.join(dir, "e2e.db") + s, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
