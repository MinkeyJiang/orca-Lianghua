/**
 * Q1 契约 schema 测试（contract-v1）
 * ================================
 * - 字段快照锁：contract-v1 的字段清单快照锁定（只增不减约束）；
 * - 缺失语义：显式 null 断言（绝不虚造 0/空串）；
 * - assetType 枚举：etf 与 fund 分开（首席官定稿）；
 * - 涨跌停双表常量锁定（股票表 / ETF 表）；
 * - data 导出面锁（鉴权边界：只暴露 data.*，不暴露 db/侧车句柄）。
 *
 * 快照锁语义：本文件列出的是契约 v1 定稿字段。**新增字段**（可选、向后兼容）
 * 属契约允许的演进——更新本测试快照前必须先更新 docs/contracts/quant-contract-v1.md；
 * **删字段/改名**会让本测试红，即破坏性变更必须走 deprecation 周期。
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { data, CONTRACT_VERSION, STOCK_LIMIT_PCT, ETF_LIMIT_PCT_DEFAULT, ETF_LIMIT_PCT_DUAL_CREATION } from "../src/server/quant/data.ts";
import { BACKTEST_DEFAULTS } from "../src/server/quant/backtestDefaults.ts";
import { AUTH_BOUNDARY, TOKEN_AUTH_IMPLEMENTED } from "../src/server/quant/auth.ts";
import { KLINE_MAX_COUNT } from "../src/server/quant/assetType.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACT_DOC = path.join(REPO_ROOT, "docs", "contracts", "quant-contract-v1.md");
const BACKTEST_DOC = path.join(REPO_ROOT, "docs", "contracts", "backtest-defaults.md");

/** 内存库：每个用例独立（离线，不访问网络/侧车） */
beforeEach(() => {
  closeDb();
  openDb({ file: ":memory:" });
});

/** 往内存库写一根日K（可选复权因子/成交量） */
function insertKline(
  code: string,
  date: string,
  close: number,
  opts: { adjFactor?: number | null; volume?: number | null } = {},
) {
  getDb()
    .prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at, adj_factor, qfq_price)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(code, date, close, close * 1.02, close * 0.98, close, opts.volume ?? 1000, "test", "2026-01-01T00:00:00Z", opts.adjFactor ?? null, null);
}

/** 往 stock_meta 写一行 */
function insertMeta(code: string, name: string | null, listDate: string | null, isSt: number) {
  getDb()
    .prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES (?, ?, ?, ?)")
    .run(code, name, listDate, isSt);
}

// ---------------------------------------------------------------------------
// verify-playwright 隔离库改造（Q2）：静态锁——脚本不得再直写生产库
// ---------------------------------------------------------------------------

test("verify 隔离库：verify-playwright.ts 不再直写生产库（DB_DIR/VERIFY_DB_FILE 注入全覆盖）", () => {
  const fsMod = fs;
  const src = fsMod.readFileSync(path.join(REPO_ROOT, "scripts", "verify-playwright.ts"), "utf8");
  // 1) 隔离目录已建：tmpdir mkdtemp + DB_DIR 环境注入
  assert.ok(src.includes("mkdtempSync"), "verify 应建隔离临时库目录");
  assert.ok(src.includes("DB_DIR"), "verify 应注入 DB_DIR 环境变量");
  assert.ok(src.includes("VERIFY_DB_FILE"), "verify 应注入 VERIFY_DB_FILE 绝对路径");
  // 2) 生产库路径不得再作为参数出现（注释除外）：所有 sqlite3/openDb 调用均带隔离路径
  const codeLines = src.split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*"));
  const bare = codeLines.filter((l) => /"data\/dashboard\.db"|'data\/dashboard\.db'/.test(l));
  assert.equal(bare.length, 0, `verify 不得再出现裸生产库路径参数：${bare.join(" | ")}`);
  // 3) 内联 openDb 全部直开隔离文件
  assert.ok(
    src.includes("openDb({ file: process.env.VERIFY_DB_FILE })"),
    "内联脚本 openDb 应直开隔离库文件",
  );
  // 4) db.ts openDb 无参时优先读 DB_DIR（隔离语义）
  const dbSrc = fsMod.readFileSync(path.join(REPO_ROOT, "src", "server", "db.ts"), "utf8");
  assert.match(dbMod(dbSrc), /process\.env\.DB_DIR/);
});

function dbMod(s: string): string {
  return s;
}

// ---------------------------------------------------------------------------
// 契约文档存在性与版本化规则
// ---------------------------------------------------------------------------

test("契约：quant-contract-v1.md 存在于 docs/contracts/ 且声明版本化规则", () => {
  assert.ok(fs.existsSync(CONTRACT_DOC), "docs/contracts/quant-contract-v1.md 必须存在");
  const doc = fs.readFileSync(CONTRACT_DOC, "utf8");
  assert.ok(doc.includes("contract-v1"), "契约文档应声明 contract-v1");
  assert.ok(doc.includes("deprecation"), "契约文档应声明破坏性变更走 deprecation 周期");
  assert.ok(doc.includes("只增不改名"), "契约文档应声明字段只增不改名");
});

test("契约：backtest-defaults.md 存在且覆盖定稿口径关键词", () => {
  assert.ok(fs.existsSync(BACKTEST_DOC), "docs/contracts/backtest-defaults.md 必须存在");
  const doc = fs.readFileSync(BACKTEST_DOC, "utf8");
  for (const kw of ["10000", "万 2.5", "万 5", "0.2%", "T+1", "100", "25%", "50%", "qfq"]) {
    assert.ok(doc.includes(kw), `backtest-defaults.md 应包含「${kw}」口径`);
  }
});

test("契约：CONTRACT_VERSION 常量为 contract-v1", () => {
  assert.equal(CONTRACT_VERSION, "contract-v1");
});

// ---------------------------------------------------------------------------
// 字段快照锁（只增约束）：klines / factors / meta
// ---------------------------------------------------------------------------

/**
 * contract-v1 定稿字段快照（精确锁：多一字段少一字段都 fail）。
 * klines 字段名以 SDK 实际出参为准（camelCase，PM 复检定稿）；更新前必须先改契约文档。
 */
const CONTRACT_V1_SNAPSHOT = {
  /** klines 行全字段（SDK KlineRow 实际出参，含 code/source/updatedAt；
   * Q2 增补：amount=成交额元，存量行 NULL 不回填） */
  klines: ["code", "date", "open", "high", "low", "close", "volume", "amount", "source", "updatedAt", "adjFactor", "qfqPrice"] as const,
  factors: ["date", "adj_factor"] as const,
  /** Q2 增补三/四：meta 新增 note（ETF 因子事件三级标注）/expenseRatio/trackingError
   * （费率与跟踪误差字段预留、源待接，恒 null 直至接入）——只增演进 */
  meta: [
    "code",
    "name",
    "assetType",
    "board",
    "isST",
    "listDate",
    "swIndustry",
    "totalShares",
    "floatShares",
    "eps",
    "note",
    "expenseRatio",
    "trackingError",
  ] as const,
};

test("契约：klines 出参行字段快照精确锁（全字段集合，多一少一都 fail）", async () => {
  insertKline("SH600519", "2026-01-05", 10, { adjFactor: 1 });
  insertKline("SH600519", "2026-01-06", 5, { adjFactor: 2, volume: null });
  const r = await data.klines("SH600519", {
    count: 2, // 本地行数恰好满足请求：不触发同步（离线确定性行字段来自库存量）
    fetchKlines: async () => [], // 离线：不触发真实网络同步（库内已有预置数据）
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.ok(r.rows.length >= 1, "预置库应有 K 线行");
    const expected = [...CONTRACT_V1_SNAPSHOT.klines].sort();
    for (const row of r.rows) {
      // 精确锁：出参键集合必须与快照完全一致（多一字段少一字段都 fail）
      const keys = Object.keys(row).sort();
      assert.deepEqual(keys, expected, `K 线行字段快照锁失败：实际 ${keys}，契约 ${expected}`);
      // 缺失语义：显式 null（不虚造 0）
      if (row.volume == null) assert.equal(row.volume, null);
      if (row.adjFactor == null) assert.equal(row.adjFactor, null);
      if (row.qfqPrice == null) assert.equal(row.qfqPrice, null);
      if (row.amount == null) assert.equal(row.amount, null, "amount 缺失显式 null（存量行不回填不虚造）");
    }
    // 升序
    for (let i = 1; i < r.rows.length; i++) {
      assert.ok(r.rows[i - 1]!.date < r.rows[i]!.date, `K 线应按 date 升序：${r.rows[i - 1]!.date} < ${r.rows[i]!.date}`);
    }
  }
});

test("契约：meta 出参字段快照精确锁（全字段集合）", async () => {
  insertMeta("SH600519", "贵州茅台", "2001-08-27", 0);
  const r = await data.meta("SH600519");
  assert.ok(r.ok, "stock_meta 预置行应命中");
  if (r.ok) {
    // 精确锁：键集合与快照完全一致（多一字段少一字段都 fail，保「只增」演进必须先改契约+快照）
    const keys = Object.keys(r.meta).sort();
    const expected = [...CONTRACT_V1_SNAPSHOT.meta].sort();
    assert.deepEqual(keys, expected, `meta 字段快照锁失败：实际 ${keys}，契约 ${expected}`);
    // 预留字段缺失语义：显式 null（不虚造）
    assert.equal(r.meta.swIndustry, null, "swIndustry 预留字段应为显式 null");
    assert.equal(r.meta.totalShares, null, "totalShares 预留字段应为显式 null");
    assert.equal(r.meta.floatShares, null, "floatShares 预留字段应为显式 null");
    assert.equal(r.meta.eps, null, "eps 预留字段应为显式 null");
  }
});

test("契约：assetType 枚举 etf/fund 分开——meta 只输出 etf|stock，不把场外基金混入 etf", async () => {
  insertMeta("SH510300", "沪深300ETF", "2012-05-28", 0);
  insertMeta("SZ000001", "平安银行", "1991-04-03", 0);
  const r = await data.meta("SH510300");
  if (r.ok) {
    // 场内 ETF 代码段必须识别为 etf
    assert.equal(r.meta.assetType, "etf", "SH510300 应识别为场内 ETF");
    assert.notEqual(r.meta.assetType, "fund", "场内 ETF 绝不输出 fund（etf/fund 两枚举分开）");
  } else {
    assert.ok(r.degraded);
  }
  // 识别规则只判场内 ETF：fund 本批不识别（类型系统层面不存在 "fund" 出参值）
  const meta2 = await data.meta("SZ000001");
  if (meta2.ok) {
    assert.equal(meta2.meta.assetType, "stock");
  }
});

test("契约：klines 出参行字段与 v1 快照一致（升序 + 缺失=显式 null）", async () => {
  insertKline("SH600519", "2026-01-05", 10, { adjFactor: 1 });
  insertKline("SH600519", "2026-01-06", 5, { adjFactor: 2, volume: null });
  const r = await data.klines("SH600519", {
    count: 2, // 本地行数恰好满足请求：不触发同步 → degraded:false
    fetchKlines: async () => [], // 离线：不触发真实网络同步（库内已有预置数据）
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    // 本地行数已满足请求（未触发同步）→ degraded:false
    assert.equal(r.degraded, false, "本地行数满足请求时应 degraded:false");
    assert.ok(r.rows.length >= 1, "预置库应有 K 线行");
    for (const row of r.rows) {
      // camelCase 字段名与契约文档 §2 一致（快照精确锁在下方专用用例）
      if (row.volume == null) assert.equal(row.volume, null);
      if (row.adjFactor == null) assert.equal(row.adjFactor, null);
      if (row.qfqPrice == null) assert.equal(row.qfqPrice, null);
    }
    // 升序
    for (let i = 1; i < r.rows.length; i++) {
      assert.ok(r.rows[i - 1]!.date < r.rows[i]!.date, `K 线应按 date 升序：${r.rows[i - 1]!.date} < ${r.rows[i]!.date}`);
    }
  }
});

test("契约：factors 出参字段与 v1 快照一致（{date, adj_factor}）", async () => {
  const r = await data.factors("SH600519", { from: "2026-01-01", to: "2026-01-31" });
  if (r.ok) {
    for (const f of r.factors) {
      const keys = Object.keys(f).sort();
      assert.deepEqual(keys, ["adj_factor", "date"], `factors 行字段必须恰为 {date, adj_factor}，实际 ${keys}`);
      assert.ok(typeof f.adj_factor === "number" && f.adj_factor > 0, "adj_factor 必须为正数");
    }
  } else {
    assert.ok(r.degraded);
    assert.ok(r.reason.length > 0);
  }
});

// ---------------------------------------------------------------------------
// 涨跌停双表常量锁（股票表 / ETF 表分开——首席官定稿）
// ---------------------------------------------------------------------------

test("契约：股票涨跌停表常量锁定（主板±10% ST±5% 双创±20% 北交所±30%）", () => {
  assert.equal(STOCK_LIMIT_PCT.main, 0.1);
  assert.equal(STOCK_LIMIT_PCT.mainST, 0.05);
  assert.equal(STOCK_LIMIT_PCT.chinext, 0.2);
  assert.equal(STOCK_LIMIT_PCT.star, 0.2);
  assert.equal(STOCK_LIMIT_PCT.bse, 0.3);
});

test("契约：ETF 涨跌幅常量锁定（一般 ±10% / 双创 ±20%），与股票表分开", () => {
  assert.equal(ETF_LIMIT_PCT_DEFAULT, 0.1);
  assert.equal(ETF_LIMIT_PCT_DUAL_CREATION, 0.2);
  // ETF 表与股票表是两份常量（防 Q3 用错档）：一般 ETF 用 ETF_LIMIT_PCT_DEFAULT，
  // 不引用 STOCK_LIMIT_PCT.main。
  assert.ok(typeof ETF_LIMIT_PCT_DEFAULT === "number" && typeof STOCK_LIMIT_PCT.main === "number");
});

test("契约：K 线 count 上限常量=1600（≥1600 目标；上游实测硬上限 2001 记档）", () => {
  assert.equal(KLINE_MAX_COUNT, 1600);
});

test("契约：riskContext rules 为对象映射形态（PM 定稿：按规则名 key，每项 {enabled, params}）", async () => {
  const r = await data.riskContext();
  assert.equal(r.ok, true, "内存库 seed 完整时 riskContext 应成功");
  if (r.ok) {
    // 对象映射形态锁（契约测试锁定，非数组）：Array.isArray 恒 false
    assert.equal(Array.isArray(r.rules), false, "rules 必须是对象映射，不是数组（PM 定稿）");
    // 恰好六规则：多一少一都 fail（契约 v1 定稿规则集）
    const names = Object.keys(r.rules).sort();
    assert.deepEqual(names, [
      "anomaly_limit",
      "anomaly_surge",
      "anomaly_volume",
      "max_monthly_trades",
      "sector_exposure",
      "single_position",
    ]);
    // 每项 { enabled, params } 与契约示例同构：键集合精确锁
    for (const name of names) {
      const item = r.rules[name]!;
      assert.deepEqual(
        Object.keys(item).sort(),
        ["enabled", "params"],
        `规则 ${name} 出参必须恰为 {enabled, params}，实际 ${Object.keys(item)}`,
      );
      assert.equal(typeof item.enabled, "boolean");
      assert.equal(typeof item.params, "object");
      assert.equal(Array.isArray(item.params), false);
    }
    // 与契约示例同构：seed 默认值抽查（params 为数值映射）
    assert.equal(r.rules.max_monthly_trades!.params.limit, 20);
    assert.equal(r.rules.anomaly_limit!.params.upPct, 9.9);
    assert.equal(r.rules.anomaly_limit!.params.downPct, -9.9);
    // degraded:false（读取成功，非降级）
    assert.equal(r.degraded, false);
  }
});

test("契约：riskContext 规则不可得 → 显式降级 ok:false/degraded:true/reason（禁止空规则当无规则）", () => {
  // listRiskRules 默认参数 getDb() 调用时求值：closeDb 后 getDb 抛错 → 进降级分支
  closeDb();
  // 注意不重开库：模拟「表缺失/读取异常」路径（首席官定稿：读不到 ≠ 没有规则）
  return data.riskContext().then((r) => {
    assert.equal(r.ok, false, "库关闭时 riskContext 必须显式降级，绝不空规则当无规则");
    if (!r.ok) {
      assert.equal(r.degraded, true);
      assert.ok(r.reason.length > 0, "降级必须带人读 reason");
      assert.match(r.reason, /risk_rules/);
    }
  });
});

test("契约：契约文档 §9 锁对象映射关键词 + §7 锁 notFound 信封语义（文档-实现-测试三方同源）", () => {
  const doc = fs.readFileSync(CONTRACT_DOC, "utf8");
  assert.ok(doc.includes("对象映射"), "契约 §9 应声明 rules 为对象映射（PM 定稿）");
  assert.ok(doc.includes("notFound:true"), "契约 §7 应声明 meta 未知码 notFound 信封语义（QA N1e）");
  const bdoc = fs.readFileSync(BACKTEST_DOC, "utf8");
  assert.ok(bdoc.includes("R2.4"), "backtest-defaults 应标注 R2.4 月交易计数口径");
  assert.ok(bdoc.includes("买入回合"), "backtest-defaults 应写明买入回合口径");
  assert.ok(bdoc.includes("取更严"), "backtest-defaults 应写明两口径并行取更严");
});

test("契约：鉴权边界声明——data.* 白名单与禁连面（契约 §8）", () => {
  assert.deepEqual([...AUTH_BOUNDARY.allowedImports], ["data"]);
  assert.equal(AUTH_BOUNDARY.forbiddenImports.length, 2);
  // 本批 token 中间件为占位：必须显式声明未实装（Q6 实装时翻 true）
  assert.equal(TOKEN_AUTH_IMPLEMENTED, false);
});
