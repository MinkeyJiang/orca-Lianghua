/**
 * 期2 · hithink-source-1a · ifind 专用数据池写入器 —— 测试
 * ================================
 * 任务条款覆盖：
 * - 测试库路径守卫：非绝对路径/:memory: 拒绝（IFIND_POOL_BAD_DB_PATH——抛出前不写任何表）；
 * - 生产路径拒绝：生产绝对路径/realpath 变体/文件名族（dashboard.db/-wal/-shm）全拒
 *   （IFIND_POOL_PROD_PATH_REJECTED；写入信封错误码，零写入）；
 * - 幂等不重复：同窗口二次写入 skipped=N inserted=0，行数不变；
 * - source/provenance 完整：池行 source='ifind'（CHECK 锁定）；溯源行五元组齐
 *   （registry/raw/clean + request_id/adapter_version）且 JOIN 回读一致；
 * - 既有表零变化：kline_day 行数/内容零变化（写入前后逐行全等）；source_registry 零变化；
 * - ETF 零写入：assetClass=etf 拒绝且两池表零行；
 * - v21 迁移：空库/存量库可应用、幂等、既有表 DDL 摘要 v21 前后逐字一致（纯新增两表）；
 * - 无效行不入池（隔离行/四价不齐/越界行拒绝，不静默）。
 * 全部 hermetic：os.tmpdir() 文件库（池写入器要求显式测试库路径，:memory: 被拒）+
 * fixture 信封假 spawn，零网络零生产库。
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import { ifindShadowFetch, type IfindAdapterDeps } from "../src/server/hithink/ifindAdapter.ts";
import {
  ifindPoolWrite,
  IFIND_POOL_SOURCE,
  type IfindPoolWriterDeps,
} from "../src/server/hithink/ifindPoolWriter.ts";
import type { CliEnvelope } from "../src/server/hithink/ifindCli.ts";

// ---------------------------------------------------------------------------
// 夹具：临时文件库（显式测试库路径）+ 假 spawn
// ---------------------------------------------------------------------------

function makeTempDbFile(prefix: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, file: path.join(dir, "pool-test.db") };
}

function openTestDb(file: string): Database.Database {
  const d = new Database(file);
  d.pragma("journal_mode = WAL");
  d.pragma("foreign_keys = ON");
  runMigrations(d);
  return d;
}

function cleanupTemp(t: { dir: string; file: string }): void {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(t.file + suffix, { force: true });
  fs.rmSync(t.dir, { recursive: true, force: true });
}

const FIXED_NOW_MS = Date.parse("2026-12-28T07:00:00Z");
const FIXED_NOW_ISO = "2026-12-28T15:00:00+08:00";

/** history 信封 fixture：三根 K 线（2025-12-22..24），字段与 0.2.12 CLI 契约一致 */
function historyEnvelope(bars?: Record<string, unknown>[]): CliEnvelope {
  return {
    ok: true,
    command: "market.history",
    data: {
      timestamp: 1766419200000,
      item: bars ?? [
        { date_ms: 1766332800000, open_price: 1410, high_price: 1414.14, low_price: 1406.58, close_price: 1408.26, volume: 2042565, turnover: 2881636855.8 },
        { date_ms: 1766419200000, open_price: 1408, high_price: 1416, low_price: 1402, close_price: 1407.86, volume: 2451354, turnover: 3445377031.98 },
        { date_ms: 1766505600000, open_price: 1405, high_price: 1411, low_price: 1398.5, close_price: 1400.9, volume: 2525356, turnover: 3533253565.21 },
      ],
    },
    meta: { request_id: "req-pool-001", source: "remote", count: bars?.length ?? 3, truncated: false, schema_version: "1" },
  };
}

function fakeSpawn(envelope: CliEnvelope) {
  const spawnImpl = ((bin: string, argv: readonly string[], opts: { env?: NodeJS.ProcessEnv } = {}) => {
    void bin; void argv; void opts;
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter | null; stderr: EventEmitter | null; pid: number; kill: (sig?: string) => boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 12345;
    child.kill = () => true;
    queueMicrotask(() => {
      child.stdout!.emit("data", Buffer.from(JSON.stringify(envelope)));
      child.emit("close", 0);
    });
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  return spawnImpl;
}

function adapterDeps(db: Database.Database): IfindAdapterDeps {
  return { db, now: () => FIXED_NOW_MS, nowIso: () => FIXED_NOW_ISO, spawnImpl: fakeSpawn(historyEnvelope()), timeoutMs: 5000 };
}

interface PoolDeps extends IfindPoolWriterDeps {}

function poolDeps(db: Database.Database, dbPath: string, prodPaths?: readonly string[]): PoolDeps {
  return { db, dbPath, nowIso: () => FIXED_NOW_ISO, ...(prodPaths ? { prodPaths } : {}) };
}

/** 影子取数一次并返回写入器入参（clean 行过滤 isolated=0） */
async function shadowFetchOnce(db: Database.Database) {
  const fetch = await ifindShadowFetch(
    { domain: "daily-kline", assetClass: "stock", instrumentId: "SH600519", from: "2025-12-22", to: "2025-12-24" },
    adapterDeps(db),
  );
  assert.ok(fetch.ok, `影子取数应成功：${fetch.errorCode ?? ""} ${fetch.reason ?? ""}`);
  const cleanRows = db
    .prepare(`SELECT payload_std FROM clean_revision WHERE raw_id = ? AND isolated = 0 ORDER BY id`)
    .all(fetch.rawRevisionId!) as { payload_std: string }[];
  const rows = cleanRows.flatMap((c) => (JSON.parse(c.payload_std) as { rows: { eventAt: string; std: Record<string, number | null> }[] }).rows);
  return { fetch, rows };
}

function poolCount(db: Database.Database, code?: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_kline_day${code ? " WHERE code = ?" : ""}`).get(...(code ? [code] : [])) as { n: number }).n;
}

// ---------------------------------------------------------------------------
// 1. v21 迁移：池两表（可应用/幂等/既有表 DDL 零变化）
// ---------------------------------------------------------------------------

describe("v21 迁移（ifind 池两表）", () => {
  test("空库 0→21：两表存在，source CHECK 锁定 ifind；幂等重跑零变化", () => {
    const d = new Database(":memory:");
    d.pragma("foreign_keys = ON");
    try {
      assert.equal(TARGET_SCHEMA_VERSION, 22, "期2：TARGET 20→21（池两表）；board-fe-2 v22（行业列）追加；版本只增不减");
      runMigrations(d);
      assert.equal(Number(d.pragma("user_version", { simple: true })), 22);
      const tables = (d.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ifind_pool%' ORDER BY name`).all() as { name: string }[]).map((r) => r.name);
      assert.deepEqual(tables, ["ifind_pool_kline_day", "ifind_pool_provenance"], "恰好两池表");
      // source CHECK 锁定：非 ifind 写入必须被拒
      assert.throws(() => {
        d.prepare(`INSERT INTO ifind_pool_kline_day (code, date, open, high, low, close, source, ingested_at) VALUES ('SH600519', '2025-12-22', 1, 2, 0.5, 1.5, 'tencent', 'x')`).run();
      }, "CHECK (source = 'ifind') 应拒绝他源写入");
      // 幂等：重跑迁移零变化
      runMigrations(d);
      assert.equal(Number(d.pragma("user_version", { simple: true })), 22);
      assert.equal(poolCount(d), 0);
    } finally {
      d.close();
    }
  });

  test("v20 存量库 20→21：既有数据零丢失 + 既有表 DDL 摘要 v21 前后逐字一致（纯新增两表）", () => {
    const t = makeTempDbFile("hithink-q2-v20-");
    try {
      // 先建 v20 中点库再重开（openTestDb 直接跑到最新，不适用）
      const d0 = new Database(t.file);
      d0.pragma("journal_mode = WAL");
      d0.pragma("foreign_keys = ON");
      runMigrations(d0, { targetVersion: 20 });
      d0.close();
      const d = openTestDb(t.file);
      assert.equal(Number(d.pragma("user_version", { simple: true })), 22, "前置：openTestDb 已跑到最新（v22）——本测改用降级库重建面：另建 v20 中点库验证");
      d.close();

      // v20 中点造业务行（kline_day + registry），推进 v21 后逐字保留
      const t2 = makeTempDbFile("hithink-q2-v20b-");
      try {
        const d2raw = new Database(t2.file);
        d2raw.pragma("journal_mode = WAL");
        d2raw.pragma("foreign_keys = ON");
        runMigrations(d2raw, { targetVersion: 20 });
        d2raw.prepare(`INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at) VALUES ('SH600519', '2025-12-19', 1410, 1414, 1406, 1408.26, 20426, 'tencent', 'x')`).run();
        d2raw.prepare(`INSERT INTO positions (code, name, quantity, cost_price, created_at, updated_at) VALUES ('SH600519', '茅台', 100, 1400, 'x', 'x')`).run();
        // board-fe-2 裁定：v22 对 stock_meta ADD COLUMN（industry）会重写该表建表 SQL，
        // 摘要比对排除 stock_meta 行（既有列不变 + 只增列由 industry.test.ts/v14 断言锁定）
        const dropStockMeta = (rows: { type: string; name: string; sql: string }[]) =>
          rows.filter((r) => r.name !== "stock_meta")
            .map((r) => `${r.type}|${r.name}|${r.sql ?? ""}`).join("\n");
        const before = dropStockMeta(d2raw.prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all() as { type: string; name: string; sql: string }[]);
        const klineBefore = d2raw.prepare(`SELECT * FROM kline_day`).all();
        const posBefore = d2raw.prepare(`SELECT * FROM positions`).all();
        d2raw.close();

        const d2 = openTestDb(t2.file);
        assert.equal(Number(d2.pragma("user_version", { simple: true })), 22);
        const after = dropStockMeta(d2.prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '%ifind_pool%' ORDER BY type, name`).all() as { type: string; name: string; sql: string }[]);
        assert.equal(after, before, "既有对象 DDL 摘要 v21 前后逐字一致（新增池表及其索引、v22 stock_meta 行业列追加除外）");
        assert.deepEqual(d2.prepare(`SELECT * FROM kline_day`).all(), klineBefore, "kline_day 行零丢失");
        assert.deepEqual(d2.prepare(`SELECT * FROM positions`).all(), posBefore, "positions 行零丢失");
        d2.close();
      } finally {
        cleanupTemp(t2);
      }
    } finally {
      cleanupTemp(t);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. 路径守卫：测试库路径白名单面 + 生产路径拒绝
// ---------------------------------------------------------------------------

describe("路径守卫（只能接收明确测试库路径；拒绝生产库路径）", () => {
  test("生产库绝对路径拒绝：零写入（IFIND_POOL_PROD_PATH_REJECTED）", async () => {
    const t = makeTempDbFile("hithink-q2-prodpath-");
    try {
      const d = openTestDb(t.file);
      const { fetch, rows } = await shadowFetchOnce(d);
      const reg = d.prepare(`SELECT id FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number };
      // 模拟生产路径：注入假 prodPaths（不真碰生产库；hermetic）
      const fakeProd = path.join(os.tmpdir(), "hithink-q2-fakeprod", "dashboard.db");
      const result = ifindPoolWrite(
        { assetClass: "stock", instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId: "req-pool-001", adapterVersion: "v1-api-stock", rows },
        poolDeps(d, fakeProd, [fakeProd]),
      );
      assert.equal(result.ok, false);
      assert.equal(result.errorCode, "IFIND_POOL_PROD_PATH_REJECTED");
      assert.equal(poolCount(d), 0, "拒绝后池零行（零写入）");
      assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_provenance`).get() as { n: number }).n, 0, "溯源表零行");
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });

  test("默认生产路径族拒绝：文件名 dashboard.db/-wal/-shm 与字面路径（缺省 prodPaths 面）", async () => {
    const t = makeTempDbFile("hithink-q2-prodfam-");
    try {
      const d = openTestDb(t.file);
      const { fetch, rows } = await shadowFetchOnce(d);
      const reg = d.prepare(`SELECT id FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number };
      const base = { assetClass: "stock" as const, instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId: "req-pool-001", adapterVersion: "v1-api-stock", rows };
      // 文件名族变体（不带 prodPaths 注入——走缺省判定面：文件名 dashboard.db 直接命中）
      for (const name of ["dashboard.db", "dashboard.db-wal", "dashboard.db-shm"]) {
        const result = ifindPoolWrite(base, poolDeps(d, path.join(os.tmpdir(), "whatever", name)));
        assert.equal(result.ok, false, `${name} 应被拒绝`);
        assert.equal(result.errorCode, "IFIND_POOL_PROD_PATH_REJECTED", `${name} 错误码`);
      }
      assert.equal(poolCount(d), 0, "全部拒绝后池零行");
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });

  test("realpath 变体拒绝：symlink 指向生产路径命中拒绝（字面路径不同）", async () => {
    const t = makeTempDbFile("hithink-q2-symlink-");
    const prodT = makeTempDbFile("hithink-q2-symlink-prod-");
    try {
      const d = openTestDb(t.file);
      const { fetch, rows } = await shadowFetchOnce(d);
      const reg = d.prepare(`SELECT id FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number };
      // 真实存在的"生产"文件（临时目录里造一个 dashboard.db 文件，绝对安全）+ symlink 指向它
      const prodFile = path.join(prodT.dir, "dashboard.db");
      fs.writeFileSync(prodFile, "");
      const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "hithink-q2-link-"));
      const link = path.join(linkDir, "alias.db");
      fs.symlinkSync(prodFile, link);
      const result = ifindPoolWrite(
        { assetClass: "stock", instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId: "r", adapterVersion: "v1-api-stock", rows },
        poolDeps(d, link, [prodFile]),
      );
      assert.equal(result.ok, false, "symlink realpath 指向生产路径应拒绝");
      assert.equal(result.errorCode, "IFIND_POOL_PROD_PATH_REJECTED");
      fs.rmSync(linkDir, { recursive: true, force: true });
      d.close();
    } finally {
      cleanupTemp(t);
      cleanupTemp(prodT);
    }
  });

  test("非文件路径拒绝：:memory: 与相对路径（IFIND_POOL_BAD_DB_PATH 信封，零写入）", async () => {
    const t = makeTempDbFile("hithink-q2-mem-");
    try {
      const d = openTestDb(t.file);
      const { fetch, rows } = await shadowFetchOnce(d);
      const reg = d.prepare(`SELECT id FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number };
      const base = { assetClass: "stock" as const, instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId: "r", adapterVersion: "v1-api-stock", rows };
      for (const bad of [":memory:", "", "relative/pool.db", "./relative.db"]) {
        const result = ifindPoolWrite(base, poolDeps(d, bad));
        assert.equal(result.ok, false, `"${bad}" 应拒绝`);
        assert.equal(result.errorCode, "IFIND_POOL_BAD_DB_PATH", `"${bad}" 错误码`);
      }
      assert.equal(poolCount(d), 0);
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });

  test("池表缺失拒绝：未迁移库写入返回 IFIND_POOL_TABLE_MISSING", async () => {
    const t = makeTempDbFile("hithink-q2-notable-");
    try {
      const d = new Database(t.file); // 不跑迁移
      const result = ifindPoolWrite(
        { assetClass: "stock", instrumentId: "SH600519", sourceId: 1, rawRevisionId: 1, cleanRevisionId: 1, requestId: null, adapterVersion: "v1-api-stock", rows: [{ eventAt: "2025-12-22", std: { open: 1, high: 2, low: 0.5, close: 1.5 } }] },
        poolDeps(d, t.file),
      );
      assert.equal(result.ok, false);
      assert.equal(result.errorCode, "IFIND_POOL_TABLE_MISSING");
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. 写入语义：source/provenance 完整 + 幂等不重复 + 只插缺失日期
// ---------------------------------------------------------------------------

describe("池写入（来源标注 + 行级溯源 + 幂等）", () => {
  test("落池：source=ifind + 溯源五元组 JOIN 一致（registry/raw/clean 逐行可回溯）", async () => {
    const t = makeTempDbFile("hithink-q2-write-");
    try {
      const d = openTestDb(t.file);
      const { fetch, rows } = await shadowFetchOnce(d);
      const reg = d.prepare(`SELECT id, adapter_version FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number; adapter_version: string };
      const result = ifindPoolWrite(
        { assetClass: "stock", instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId: "req-pool-001", adapterVersion: reg.adapter_version, rows },
        poolDeps(d, t.file),
      );
      assert.ok(result.ok, `写入应成功：${result.errorCode ?? ""} ${result.reason ?? ""}`);
      assert.equal(result.insertedCount, 3);
      assert.equal(poolCount(d), 3);

      // source 标注：全部行 source='ifind'
      const poolRows = d.prepare(`SELECT * FROM ifind_pool_kline_day ORDER BY date`).all() as { id: number; code: string; date: string; source: string; open: number; close: number; volume: number | null; amount: number | null }[];
      assert.ok(poolRows.every((r) => r.source === IFIND_POOL_SOURCE && r.source === "ifind"), "全部行 source=ifind");
      assert.ok(poolRows.every((r) => r.code === "SH600519"));
      // 数值直通（元/股/额元；与 fixture 逐字一致）
      // eventAt 是带偏移 ISO（2025-12-22T00:00:00+08:00）——池行 date 取日期部分（CST 业务日）
      assert.equal(poolRows[0]!.date, "2025-12-22");
      assert.equal(poolRows[0]!.open, 1410);
      assert.equal(poolRows[0]!.close, 1408.26);
      assert.equal(poolRows[0]!.volume, 2042565);
      assert.equal(poolRows[0]!.amount, 2881636855.8);

      // 行级溯源：每池行有溯源行；五元组 JOIN 回读一致
      const provRows = d.prepare(
        `SELECT p.*, k.date, k.code FROM ifind_pool_provenance p JOIN ifind_pool_kline_day k ON k.id = p.pool_kline_id ORDER BY k.date`,
      ).all() as { source_registry_id: number; raw_revision_id: number; clean_revision_id: number; request_id: string | null; adapter_version: string; date: string; code: string }[];
      assert.equal(provRows.length, 3, "每池行一条溯源");
      assert.ok(provRows.every((p) => p.source_registry_id === reg.id && p.raw_revision_id === fetch.rawRevisionId && p.clean_revision_id === fetch.cleanRevisionId));
      assert.ok(provRows.every((p) => p.request_id === "req-pool-001" && p.adapter_version === "v1-api-stock"));
      // JOIN 回溯源链三表真实存在
      for (const p of provRows) {
        const r = d.prepare(`SELECT id FROM raw_revision WHERE id = ?`).get(p.raw_revision_id);
        const c = d.prepare(`SELECT id FROM clean_revision WHERE id = ?`).get(p.clean_revision_id);
        const s = d.prepare(`SELECT id FROM source_registry WHERE id = ?`).get(p.source_registry_id);
        assert.ok(r && c && s, `溯源行 ${p.date} 三表可 JOIN 回读`);
      }
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });

  test("幂等不重复：同窗口二次写入 inserted=0 skipped=3，行数/内容不变", async () => {
    const t = makeTempDbFile("hithink-q2-idem-");
    try {
      const d = openTestDb(t.file);
      const { fetch, rows } = await shadowFetchOnce(d);
      const reg = d.prepare(`SELECT id, adapter_version FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number; adapter_version: string };
      const base = { assetClass: "stock" as const, instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId: "req-pool-001", adapterVersion: reg.adapter_version, rows };
      const first = ifindPoolWrite(base, poolDeps(d, t.file));
      assert.ok(first.ok && first.insertedCount === 3);
      const before = d.prepare(`SELECT * FROM ifind_pool_kline_day ORDER BY date`).all();

      const second = ifindPoolWrite(base, poolDeps(d, t.file));
      assert.ok(second.ok, "二次写入应成功（幂等）");
      assert.equal(second.insertedCount, 0, "零插入");
      assert.equal(second.skippedExistingCount, 3, "三日全部跳过");
      assert.deepEqual(d.prepare(`SELECT * FROM ifind_pool_kline_day ORDER BY date`).all(), before, "行内容逐字不变");
      // 溯源表也不重复
      assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_provenance`).get() as { n: number }).n, 3);
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });

  test("只插缺失日期：已有 12-22 的库再写 12-22..24 → 仅补 12-23/24，12-22 行原样", async () => {
    const t = makeTempDbFile("hithink-q2-gapfill-");
    try {
      const d = openTestDb(t.file);
      const { fetch, rows } = await shadowFetchOnce(d);
      const reg = d.prepare(`SELECT id, adapter_version FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number; adapter_version: string };
      const base = { assetClass: "stock" as const, instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId: "req-pool-001", adapterVersion: reg.adapter_version, rows };
      // 预置 12-22 一行（内容不同值，验证绝不覆盖）
      d.prepare(`INSERT INTO ifind_pool_kline_day (code, date, open, high, low, close, volume, amount, source, ingested_at) VALUES ('SH600519', '2025-12-22', 999, 999, 999, 999, 1, 1, 'ifind', 'preset')`).run();
      const presetRow = d.prepare(`SELECT * FROM ifind_pool_kline_day WHERE date = '2025-12-22'`).get();

      const result = ifindPoolWrite(base, poolDeps(d, t.file));
      assert.ok(result.ok);
      assert.equal(result.insertedCount, 2, "只补缺失的 12-23/24");
      assert.equal(result.skippedExistingCount, 1, "已有 12-22 跳过");
      assert.deepEqual(d.prepare(`SELECT * FROM ifind_pool_kline_day WHERE date = '2025-12-22'`).get(), presetRow, "预置行逐字不变（绝不覆盖）");
      assert.equal(poolCount(d), 3);
      assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_provenance`).get() as { n: number }).n, 2, "溯源只对新增行");
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });

  test("无效行不入池：四价缺一/越界/负量行整批拒绝（不静默半写）", async () => {
    const t = makeTempDbFile("hithink-q2-invalid-");
    try {
      const d = openTestDb(t.file);
      const reg = d.prepare(`SELECT id, adapter_version FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number; adapter_version: string };
      const base = { assetClass: "stock" as const, instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: 1, cleanRevisionId: 1, requestId: null, adapterVersion: reg.adapter_version };
      const cases: { name: string; rows: { eventAt: string; std: Record<string, number | null> }[] }[] = [
        { name: "close=null", rows: [{ eventAt: "2025-12-22", std: { open: 1, high: 2, low: 0.5, close: null } }] },
        { name: "low>open", rows: [{ eventAt: "2025-12-22", std: { open: 1, high: 2, low: 1.5, close: 1.5 } }] },
        { name: "volume<0", rows: [{ eventAt: "2025-12-22", std: { open: 1, high: 2, low: 0.5, close: 1.5, volume: -5, turnover: 100 } }] },
        { name: "turnover<0", rows: [{ eventAt: "2025-12-22", std: { open: 1, high: 2, low: 0.5, close: 1.5, volume: 10, turnover: -1 } }] },
      ];
      for (const c of cases) {
        const result = ifindPoolWrite({ ...base, rows: c.rows }, poolDeps(d, t.file));
        assert.equal(result.ok, false, `${c.name} 应拒绝`);
        assert.equal(result.errorCode, "IFIND_POOL_INVALID_ROW", `${c.name} 错误码`);
      }
      assert.equal(poolCount(d), 0, "无效行零入池");
      assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_provenance`).get() as { n: number }).n, 0);
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });

  // D-期2 回归锁：批次含无效行时事务必须整体回滚——better-sqlite3 事务函数内 return
  // 会按正常返回提交（部分提交漏洞：已插入的合法行被提交、后续合法行被静默丢弃）。
  // 修复后校验失败 throw → 事务回滚 → 外层 catch 转错误信封；[合法,无效,合法] 必须零插入零跳过。
  test("D-期2 回归：[合法, 无效, 合法] 批次必须零插入零跳过（事务整体回滚，不出现部分提交）", async () => {
    const t = makeTempDbFile("hithink-q2-rollback-");
    try {
      const d = openTestDb(t.file);
      const { fetch, rows: cleanRows } = await shadowFetchOnce(d);
      const reg = d.prepare(`SELECT id, adapter_version FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number; adapter_version: string };
      // 用真实 clean 行改中间行制造无效（close=null），前后两行保持合法——[合法,无效,合法]
      const rows = cleanRows.map((r, i) => (i === 1 ? { ...r, std: { ...r.std, close: null } } : r));
      const result = ifindPoolWrite(
        {
          assetClass: "stock", instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!,
          requestId: "req-pool-001", adapterVersion: reg.adapter_version, rows,
        },
        poolDeps(d, t.file),
      );
      assert.equal(result.ok, false, "含无效行批次应拒绝");
      assert.equal(result.errorCode, "IFIND_POOL_INVALID_ROW");
      assert.match(result.reason ?? "", /12-23/, "错误信封应指明无效行日期");
      // 核心断言：零插入零跳过（12-22 合法行不得部分提交；12-24 不得被静默写入）
      assert.equal(poolCount(d), 0, "整批回滚：合法行（前/后）均零入池——零部分提交");
      assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_kline_day WHERE date = '2025-12-22'`).get() as { n: number }).n, 0, "排在无效行前的合法行不得部分提交");
      assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_kline_day WHERE date = '2025-12-24'`).get() as { n: number }).n, 0, "排在无效行后的合法行不得静默写入");
      assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_provenance`).get() as { n: number }).n, 0, "溯源表零行（回滚含溯源写入）");

      // 修复同一批（去掉无效行）后正常落池：回滚不留半态，不阻塞后续合法批次
      const retry = ifindPoolWrite(
        {
          assetClass: "stock", instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!,
          requestId: "req-pool-001", adapterVersion: reg.adapter_version,
          rows: rows.filter((_, i) => i !== 1),
        },
        poolDeps(d, t.file),
      );
      assert.ok(retry.ok && retry.insertedCount === 2, `回滚后合法批次应正常写入：${retry.errorCode ?? ""} ${retry.reason ?? ""}`);
      assert.equal(poolCount(d), 2);
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. 红线：既有表零变化 + ETF 零写入 + 不接主源（静态）
// ---------------------------------------------------------------------------

describe("期2 红线（既有表零变化 / ETF 零写入 / 不接主源）", () => {
  test("落池后 kline_day 零写入、既有 source 值零变化；source_registry 零变化", async () => {
    const t = makeTempDbFile("hithink-q2-zerowrite-");
    try {
      const d = openTestDb(t.file);
      // 预置 kline_day 既有行
      d.prepare(`INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at) VALUES ('SH600519', '2025-12-19', 1410, 1414, 1406, 1408.26, 20426, 'tencent', 'x')`).run();
      const klineBefore = d.prepare(`SELECT * FROM kline_day ORDER BY code, date`).all();
      const regBefore = d.prepare(`SELECT * FROM source_registry ORDER BY id`).all();

      const { fetch, rows } = await shadowFetchOnce(d);
      const reg = d.prepare(`SELECT id, adapter_version FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`).get() as { id: number; adapter_version: string };
      const result = ifindPoolWrite(
        { assetClass: "stock", instrumentId: "SH600519", sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId: "req-pool-001", adapterVersion: reg.adapter_version, rows },
        poolDeps(d, t.file),
      );
      assert.ok(result.ok && result.insertedCount === 3);

      assert.deepEqual(d.prepare(`SELECT * FROM kline_day ORDER BY code, date`).all(), klineBefore, "kline_day 逐字零变化");
      assert.deepEqual(d.prepare(`SELECT * FROM source_registry ORDER BY id`).all(), regBefore, "source_registry 逐字零变化");
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });

  test("ETF 零写入：assetClass=etf 拒绝（IFIND_POOL_ETF_FORBIDDEN），两池表零行", async () => {
    const t = makeTempDbFile("hithink-q2-etf-");
    try {
      const d = openTestDb(t.file);
      const result = ifindPoolWrite(
        { assetClass: "etf", instrumentId: "SH510300", sourceId: 1, rawRevisionId: 1, cleanRevisionId: 1, requestId: null, adapterVersion: "v1-api-etf", rows: [{ eventAt: "2025-12-22", std: { open: 4, high: 4.1, low: 3.9, close: 4.05 } }] },
        poolDeps(d, t.file),
      );
      assert.equal(result.ok, false);
      assert.equal(result.errorCode, "IFIND_POOL_ETF_FORBIDDEN", "ETF 应被池写入器拒绝（仍只影子）");
      assert.equal(poolCount(d), 0);
      assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_provenance`).get() as { n: number }).n, 0);
      d.close();
    } finally {
      cleanupTemp(t);
    }
  });

  test("静态锁：池写入器不 import 主链路、不被运行时服务引用（不自动替换现有行情链路）", () => {
    const writerSrc = fs.readFileSync(path.join(process.cwd(), "src", "server", "hithink", "ifindPoolWriter.ts"), "utf8");
    assert.ok(!/from\s+["'].*\/(klines|quotes|scan|sourceGateway|gateway)\.js?["']/.test(writerSrc), "不得 import 主链路模块");
    assert.ok(!/setInterval|cron|schedule/i.test(writerSrc.replace(/池写入器.*$/, "")), "不得含定时任务语汇");
    // 运行时服务不引用池写入器（server 入口/路由不 import）
    const serverFiles = ["src/server/index.ts", "src/server/routes.ts"];
    for (const f of serverFiles) {
      const p = path.join(process.cwd(), f);
      if (fs.existsSync(p)) {
        const src = fs.readFileSync(p, "utf8");
        assert.ok(!src.includes("ifindPoolWriter"), `${f} 不得 import 池写入器（不自动替换链路）`);
      }
    }
  });
});
