/**
 * board-fe-2 §1-②：行业数据源接入单测（v22 迁移 + backfillIndustry + industryBreakdown）
 * 不联网（fetchIndustryMap 注入替身）；:memory: 库。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import { backfillIndustry, industryBreakdown } from "../src/server/industry.ts";
import {
  normalizeIndustryMap,
  createAkshareIndustryClient,
  _resetIndustryMapCache,
} from "../src/server/akshare.ts";

/** v21 库（industry 列加入前）构造：手动建 stock_meta 旧行形态 */
function openV21Db(): Database.Database {
  const d = new Database(":memory:");
  d.pragma("journal_mode = WAL");
  runMigrations(d, { targetVersion: 21 });
  d.prepare(
    `CREATE TABLE IF NOT EXISTS stock_meta (
       code TEXT PRIMARY KEY, name TEXT, list_date TEXT, is_st INTEGER DEFAULT 0
     );`,
  ).run();
  return d;
}

test("v22 迁移：stock_meta 增 industry 可空列，旧行保留零破坏", () => {
  const d = openV21Db();
  d.prepare(
    `INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('SH600519', '贵州茅台', '2001-08-27', 0)`,
  ).run();
  runMigrations(d, { targetVersion: 22 });
  const cols = (d.prepare(`PRAGMA table_info(stock_meta)`).all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("industry"));
  const row = d.prepare(`SELECT * FROM stock_meta WHERE code = 'SH600519'`).get() as { name: string; industry: string | null };
  assert.equal(row.name, "贵州茅台"); // 旧行保留
  assert.equal(row.industry, null); // 新列默认 NULL（不虚构）
  assert.equal(d.pragma("user_version", { simple: true }), 22);
  d.close();
});

test("v22 迁移：幂等重跑零变化；TARGET_SCHEMA_VERSION=22", () => {
  assert.equal(TARGET_SCHEMA_VERSION, 22);
  const d = new Database(":memory:");
  d.pragma("journal_mode = WAL");
  runMigrations(d);
  runMigrations(d); // 重跑
  const cols = (d.prepare(`PRAGMA table_info(stock_meta)`).all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("industry"));
  assert.equal(d.pragma("user_version", { simple: true }), 22);
  d.close();
});

function seedMeta(d: Database.Database, codes: string[]): void {
  const stmt = d.prepare(`INSERT OR IGNORE INTO stock_meta (code, name, list_date, is_st) VALUES (?, '测试', NULL, 0)`);
  for (const c of codes) stmt.run(c);
}

test("backfillIndustry：映射回填 stock_meta.industry；meta 缺行如实披露不插入", async () => {
  const d = new Database(":memory:");
  d.pragma("journal_mode = WAL");
  runMigrations(d);
  seedMeta(d, ["SH600519", "SZ000651"]);
  const fetchIndustryMap = async () => ({
    ok: true as const,
    degraded: false as const,
    data: {
      count: 3,
      source: "ths-industry-cons",
      mapping: { SH600519: "酿酒行业", SZ000651: "家用电器", HK00700: "资讯科技业" },
    },
  });
  const r = await backfillIndustry({ db: d, fetchIndustryMap });
  assert.equal(r.ok, true);
  assert.equal(r.data!.updated, 2);
  assert.equal(r.data!.mappedTotal, 3);
  assert.deepEqual(r.data!.missingInMeta, ["HK00700"]); // meta 无行：如实披露
  assert.ok(r.data!.coverageNote.includes("港股"));
  const ind = (code: string) =>
    (d.prepare(`SELECT industry FROM stock_meta WHERE code = ?`).get(code) as { industry: string | null }).industry;
  assert.equal(ind("SH600519"), "酿酒行业");
  assert.equal(ind("SZ000651"), "家用电器");
  d.close();
});

test("backfillIndustry：幂等重跑同值零变化", async () => {
  const d = new Database(":memory:");
  d.pragma("journal_mode = WAL");
  runMigrations(d);
  seedMeta(d, ["SH600519"]);
  const fetchIndustryMap = async () => ({
    ok: true as const,
    degraded: false as const,
    data: { count: 1, source: "ths", mapping: { SH600519: "酿酒行业" } },
  });
  const r1 = await backfillIndustry({ db: d, fetchIndustryMap });
  const r2 = await backfillIndustry({ db: d, fetchIndustryMap });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.data!.updated, 1); // 覆盖写同值（changes=1）语义稳定
  d.close();
});

test("backfillIndustry：侧车降级 → ok:false + reason（不虚构）", async () => {
  const d = new Database(":memory:");
  d.pragma("journal_mode = WAL");
  runMigrations(d);
  const fetchIndustryMap = async () => ({ ok: false as const, degraded: true as const, reason: "侧车不可达：connection refused" });
  const r = await backfillIndustry({ db: d, fetchIndustryMap });
  assert.equal(r.ok, false);
  assert.equal(r.degraded, true);
  assert.ok(r.reason!.includes("侧车不可达"));
  assert.equal(r.data, null);
  d.close();
});

test("backfillIndustry：空映射 → 降级（不虚构覆盖面）", async () => {
  const d = new Database(":memory:");
  d.pragma("journal_mode = WAL");
  runMigrations(d);
  const fetchIndustryMap = async () => ({
    ok: true as const,
    degraded: false as const,
    data: { count: 0, source: "ths", mapping: {} },
  });
  const r = await backfillIndustry({ db: d, fetchIndustryMap });
  assert.equal(r.ok, false);
  assert.ok(r.reason!.includes("空行业映射"));
  d.close();
});

test("industryBreakdown：行业聚合 + 缺失桶垫底 + 覆盖率如实", () => {
  const d = new Database(":memory:");
  d.pragma("journal_mode = WAL");
  runMigrations(d);
  seedMeta(d, ["SH600519", "SZ000651", "HK00700"]);
  d.prepare(`UPDATE stock_meta SET industry = '酿酒行业' WHERE code = 'SH600519'`).run();
  d.prepare(`UPDATE stock_meta SET industry = '家用电器' WHERE code = 'SZ000651'`).run();
  // HK00700 行业保持 NULL（港股无源，如实缺口）
  const positions = [
    { code: "SH600519", weightPercent: 30 },
    { code: "SZ000651", weightPercent: 20 },
    { code: "HK00700", weightPercent: 50 },
  ];
  const r = industryBreakdown(positions, { db: d });
  assert.deepEqual(r.coverage, { withIndustry: 2, total: 3 });
  assert.equal(r.rows.length, 3);
  // 缺失桶垫底（排序最后一行 industry=null，50%）
  const last = r.rows[r.rows.length - 1];
  assert.equal(last.industry, null);
  assert.equal(last.weightPercent, 50);
  assert.equal(last.count, 1);
  // 有行业行按权重降序
  const withInd = r.rows.filter((x) => x.industry != null);
  assert.deepEqual(withInd.map((x) => x.industry), ["酿酒行业", "家用电器"]);
  assert.equal(withInd[0].weightPercent, 30);
  d.close();
});

test("industryBreakdown：weightPercent 缺失行不聚合但计数保留", () => {
  const d = new Database(":memory:");
  d.pragma("journal_mode = WAL");
  runMigrations(d);
  seedMeta(d, ["SH600519"]);
  d.prepare(`UPDATE stock_meta SET industry = '酿酒行业' WHERE code = 'SH600519'`).run();
  const r = industryBreakdown([
    { code: "SH600519", weightPercent: null }, // 行情缺失：不参与权重聚合
  ], { db: d });
  assert.deepEqual(r.coverage, { withIndustry: 0, total: 1 });
  assert.equal(r.rows[0].weightPercent, 0);
  assert.equal(r.rows[0].count, 1);
  d.close();
});

// ---------------------------------------------------------------------------
// akshare.ts 行业客户端（normalize + 缓存语义）
// ---------------------------------------------------------------------------

test("normalizeIndustryMap：非法行丢弃、空值不虚构", () => {
  const out = normalizeIndustryMap({
    count: 99,
    source: "ths-industry-cons",
    mapping: { SH600519: "酿酒行业", BAD: "  ", NOTSTR: 42, "": "空code" },
  });
  assert.equal(out.mapping["SH600519"], "酿酒行业");
  assert.equal(out.mapping["BAD"], undefined); // 空白行业丢弃
  assert.equal(out.mapping["NOTSTR"], undefined); // 非字符串丢弃
  assert.equal(out.count, 99); // count 透传
  assert.equal(out.source, "ths-industry-cons");
  // 畸形载荷兜底
  const fallback = normalizeIndustryMap(null);
  assert.deepEqual(fallback.mapping, {});
  assert.equal(fallback.source, "unknown");
});

test("行业客户端：成功且非空才缓存；降级不缓存", async () => {
  _resetIndustryMapCache();
  let calls = 0;
  const okClient = createAkshareIndustryClient({
    fetchIndustryMap: async () => {
      calls += 1;
      return {
        ok: true as const,
        degraded: false as const,
        data: { count: 1, source: "ths", mapping: { SH600519: "酿酒行业" } },
      };
    },
  });
  await okClient.fetchIndustryMap();
  await okClient.fetchIndustryMap();
  assert.equal(calls, 1); // TTL 缓存命中

  _resetIndustryMapCache();
  let failCalls = 0;
  const failClient = createAkshareIndustryClient({
    fetchIndustryMap: async () => {
      failCalls += 1;
      return { ok: false as const, degraded: true as const, reason: "down" };
    },
  });
  await failClient.fetchIndustryMap();
  await failClient.fetchIndustryMap();
  assert.equal(failCalls, 2); // 降级不缓存
  _resetIndustryMapCache();
});
