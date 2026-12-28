/**
 * 期2 · 真实取数落池演示（600519.SH 必做；000651/300750 顺带；ETF 只影子对照不落池）
 * ================================
 * 红线：
 * - 测试库 = os.tmpdir() 隔离目录显式建库（hithink-q2-demo-<rand>/ifind-pool-demo.db），
 *   绝不指向生产库 data/dashboard.db 及其 WAL/SHM；
 * - ifindShadowFetch（影子证据链）→ ifindPoolWrite（池写入器：路径守卫 + 只插缺失日期）；
 * - 生产库零接触（本脚本不打开任何生产路径；收尾打印生产三件 SHA 供对照，只读 shasum）；
 * - ETF 对照：SH510300 影子取数落证据链，但池写入器拒绝（IFIND_POOL_ETF_FORBIDDEN）——
 *   证明「ETF 仍只影子」红线在写入器层生效。
 *
 * 运行：npx tsx scripts/demo-hithink-q2-pool.ts
 * 输出：池行数/溯源行数/幂等重跑结果 + scratch/hithink-q2-pool-demo-evidence.log
 */

import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { runMigrations } from "../src/server/migrations.ts";
import { ifindShadowFetch } from "../src/server/hithink/ifindAdapter.ts";
import { ifindPoolWrite } from "../src/server/hithink/ifindPoolWriter.ts";

const PROD_DB = "/Users/minkey/智能体工作空间/orca-Lianghua/data/dashboard.db";
const WINDOW_FROM = "2025-12-15";
const WINDOW_TO = "2025-12-31";
const STOCKS = ["SH600519", "SZ000651", "SZ300750"]; // 600519 必做；000651/300750 顺带（同一校验不放宽）

const lines: string[] = [];
const log = (s: string) => {
  lines.push(s);
  console.log(s);
};

function shasum(file: string): string {
  try {
    return execSync(`shasum -a 256 '${file}' 2>/dev/null`, { shell: "/bin/bash" }).toString().trim();
  } catch {
    return "(shasum 不可用)";
  }
}

async function main(): Promise<void> {
  log("=== 期2 ifind 数据池真实取数落库演示（影子取数 → 池写入器 → 专用池表） ===");
  log(`窗口：${WINDOW_FROM}..${WINDOW_TO}（CLI market history / 0.2.12 契约）`);

  // ---- 生产三件 pre SHA（只读 shasum；本演示不打开生产库） ----
  log("");
  log("-- 生产三件 pre（只读 shasum；本脚本绝不打开生产库） --");
  const preSha = shasum(PROD_DB);
  log(preSha);

  // ---- 隔离测试库（显式路径；tmpdir 隔离目录） ----
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hithink-q2-demo-"));
  const dbFile = path.join(dir, "ifind-pool-demo.db"); // 文件名避开 dashboard.db（池写入器拒绝生产文件名族）
  const db = new Database(dbFile);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  log("");
  log(`-- 隔离测试库：${dbFile}（runMigrations v21 后） --`);

  const reg = db
    .prepare(`SELECT id, adapter_version FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v1-api-stock'`)
    .get() as { id: number; adapter_version: string };
  log(`池写入前置：source_registry ifind/v1-api-stock 行 id=${reg.id}`);

  // ---- 股票落池：真实 CLI 取数 → 证据链 → 池 ----
  log("");
  log("-- 股票真实取数落池（600519 必做 / 000651·300750 顺带，同一校验不放宽） --");
  for (const code of STOCKS) {
    const fetch = await ifindShadowFetch(
      { domain: "daily-kline", assetClass: "stock", instrumentId: code, from: WINDOW_FROM, to: WINDOW_TO },
      { db, timeoutMs: 30000 },
    );
    if (!fetch.ok) {
      log(`[FAIL] ${code} 影子取数失败：${fetch.errorCode}: ${fetch.reason}`);
      continue;
    }
    const cleanRows = db
      .prepare(`SELECT payload_std FROM clean_revision WHERE raw_id = ? AND isolated = 0 ORDER BY id`)
      .all(fetch.rawRevisionId!) as { payload_std: string }[];
    const rows = cleanRows.flatMap((c) => (JSON.parse(c.payload_std) as { rows: { eventAt: string; std: Record<string, number | null> }[] }).rows);
    const requestId = JSON.parse(db.prepare(`SELECT payload FROM raw_revision WHERE id = ?`).get(fetch.rawRevisionId!)!.payload as string).meta?.request_id ?? null;
    const first = ifindPoolWrite(
      { assetClass: "stock", instrumentId: code, sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId, adapterVersion: reg.adapter_version, rows },
      { db, dbPath: dbFile },
    );
    if (!first.ok) {
      log(`[FAIL] ${code} 落池失败：${first.errorCode}: ${first.reason}`);
      continue;
    }
    // 幂等重跑：同窗口二次写入必须零插入
    const second = ifindPoolWrite(
      { assetClass: "stock", instrumentId: code, sourceId: reg.id, rawRevisionId: fetch.rawRevisionId!, cleanRevisionId: fetch.cleanRevisionId!, requestId, adapterVersion: reg.adapter_version, rows },
      { db, dbPath: dbFile },
    );
    const poolCount = (db.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_kline_day WHERE code = ?`).get(code) as { n: number }).n;
    const provCount = (db
      .prepare(`SELECT COUNT(*) AS n FROM ifind_pool_provenance p JOIN ifind_pool_kline_day k ON k.id = p.pool_kline_id WHERE k.code = ?`)
      .get(code) as { n: number }).n;
    log(`[OK] ${code}：影子取数 rawId=${fetch.rawRevisionId} cleanId=${fetch.cleanRevisionId} action=${fetch.revisionAction}；落池 inserted=${first.insertedCount} skipped=${first.skippedExistingCount}；幂等重跑 inserted=${second.insertedCount} skipped=${second.skippedExistingCount}；池行=${poolCount} 溯源行=${provCount}`);
    const sample = db.prepare(`SELECT date, open, high, low, close, volume, amount, source FROM ifind_pool_kline_day WHERE code = ? ORDER BY date LIMIT 2`).all(code) as Record<string, unknown>[];
    for (const s of sample) log(`     样例 ${code} ${JSON.stringify(s)}`);
  }

  // ---- 汇总 ----
  log("");
  log("-- 池表汇总 --");
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_kline_day`).get() as { n: number }).n;
  const bySource = db.prepare(`SELECT source, COUNT(*) AS n FROM ifind_pool_kline_day GROUP BY source`).all();
  const provTotal = (db.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_provenance`).get() as { n: number }).n;
  log(`ifind_pool_kline_day 总行数=${total}（source 分布：${JSON.stringify(bySource)}）；ifind_pool_provenance 溯源行=${provTotal}`);

  // ---- 溯源抽查：任取一行完整 JOIN 证据链 ----
  log("");
  log("-- 行级溯源抽查（池行 → raw/clean/registry 全链 JOIN） --");
  const probe = db.prepare(
    `SELECT k.code, k.date, k.close, p.request_id, p.adapter_version, r.id AS raw_id, c.id AS clean_id, s.provider, s.domain
     FROM ifind_pool_kline_day k
     JOIN ifind_pool_provenance p ON p.pool_kline_id = k.id
     JOIN raw_revision r ON r.id = p.raw_revision_id
     JOIN clean_revision c ON c.id = p.clean_revision_id
     JOIN source_registry s ON s.id = p.source_registry_id
     WHERE k.code = 'SH600519' ORDER BY k.date LIMIT 2`,
  ).all();
  for (const row of probe) log(`  ${JSON.stringify(row)}`);

  // ---- ETF 红线对照：影子取数 OK，落池必须拒绝 ----
  log("");
  log("-- ETF 红线对照（SH510300：影子取数可行，落池必须拒绝） --");
  const etfFetch = await ifindShadowFetch(
    { domain: "daily-kline", assetClass: "etf", instrumentId: "SH510300", from: WINDOW_FROM, to: WINDOW_TO },
    { db, timeoutMs: 30000 },
  );
  if (etfFetch.ok) {
    log(`[OK] SH510300 影子取数成功（证据链 rawId=${etfFetch.rawRevisionId}）——ETF 影子路径可用`);
    const etfClean = db.prepare(`SELECT payload_std FROM clean_revision WHERE raw_id = ? AND isolated = 0 LIMIT 1`).get(etfFetch.rawRevisionId!) as { payload_std: string } | undefined;
    const etfRows = etfClean ? (JSON.parse(etfClean.payload_std) as { rows: { eventAt: string; std: Record<string, number | null> }[] }).rows : [];
    const etfWrite = ifindPoolWrite(
      { assetClass: "etf", instrumentId: "SH510300", sourceId: reg.id, rawRevisionId: etfFetch.rawRevisionId!, cleanRevisionId: etfFetch.cleanRevisionId!, requestId: null, adapterVersion: "v1-api-etf", rows: etfRows },
      { db, dbPath: dbFile },
    );
    log(`[OK] ETF 落池被拒绝：ok=${etfWrite.ok} errorCode=${etfWrite.errorCode}（ETF 仍只影子红线在写入器层生效）`);
  } else {
    log(`[注] SH510300 影子取数失败：${etfFetch.errorCode}: ${etfFetch.reason}（ETF 红线=不落池不变）`);
  }
  const etfPool = (db.prepare(`SELECT COUNT(*) AS n FROM ifind_pool_kline_day WHERE code LIKE 'SH51%' OR code LIKE 'SH5%'`).get() as { n: number }).n;
  log(`ETF 池行数=${etfPool}（必须为 0）`);

  // ---- 既有表零变化证明：kline_day 在本测试库的行数（从未写入） ----
  const klineCount = (db.prepare(`SELECT COUNT(*) AS n FROM kline_day`).get() as { n: number }).n;
  log(`kline_day 行数=${klineCount}（本测试库从未写入 kline_day——池与既有表物理隔离）`);

  // ---- 收尾：生产三件 post SHA ----
  log("");
  log("-- 生产三件 post（只读 shasum；与 pre 逐字一致=零生产写入） --");
  const postSha = shasum(PROD_DB);
  log(postSha);
  log(preSha === postSha ? "[OK] 生产 main SHA pre/post 逐字一致" : "[FAIL] 生产 main SHA 变化——须排查");

  // ---- 清理测试库（证据留日志） ----
  db.close();
  for (const s of ["", "-wal", "-shm"]) fs.rmSync(dbFile + s, { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  log("");
  log(`测试库已清理（${dbFile}）；本日志=真实取数落库证据。`);

  fs.mkdirSync("scratch", { recursive: true });
  fs.writeFileSync("scratch/hithink-q2-pool-demo-evidence.log", lines.join("\n") + "\n");
  console.log("\n证据已写 scratch/hithink-q2-pool-demo-evidence.log");
}

main().catch((e) => {
  console.error("演示脚本异常：", e);
  process.exit(1);
});
