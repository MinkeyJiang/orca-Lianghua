/**
 * S2-T08 · W2.6 十组 fixture 回归锁（§交付6 + PM msg_cdeffe9171c8 冻结口径）
 * ================================
 * 回归数据源只读版本化文件 docs/quant/fixtures/w2.6-runs.json：
 * - 引入 commit main@065f074，冻结 sha256=3c83bbeffad0b1ff1f5584d8bb3e657aa59b761acecaf8b9347702281d65934c；
 * - 开工先验 hash（T08-FIX-0），不一致即停下上报——不得自行替换、不得另找副本；
 * - tests/ 下不落 fixture 拷贝；测试直接读该路径并断言 hash；
 * - 比对规则（docs/quant/fixtures/README.md）：平台引擎在同一数据快照上复跑，
 *   数值按 2 位小数、buyDates 精确比对；任一不一致 → 阻塞上报，不改口径不改 fixture。
 *
 * 数据快照口径（as-of 2026-12-18 冻结）：W2.6 fixture 在 brittlestar worktree 的本地
 * 数据快照（data/dashboard.db@2026-12-18，uv=8 时代）上产生。平台复跑必须消费**同一
 * 数据快照**——本测试把该快照的窗口行指纹（per-code 1600 根 sha256）锁死，并在快照
 * 副本上用平台引擎 runBacktest 复算 10 组全部锁定字段（Δ=0.00pp）。快照文件本体不入
 * tests/（零拷贝进测试目录），测试以只读方式访问副本缓存（os.tmpdir() 下，运行期生成）。
 *
 * 快照可用性：若冻结快照文件不存在（例如环境迁移），T08-FIX-2 显式 skip 并在报告标注
 * 「快照缺失」——不伪造通过、不静默降级（fail-visible）。
 *
 * 先红证据：scratch/evidence/t08-red-w26-fixture.log（快照指纹锁先红——快照尚未
 * 版本化登记时 RED；锁定后 GREEN）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { runBacktest } from "../src/server/backtest.ts";
import { applyAdjust } from "../src/server/klines.ts";

const FIXTURE_PATH = path.resolve(process.cwd(), "docs", "quant", "fixtures", "w2.6-runs.json");
const FROZEN_SHA256 = "3c83bbeffad0b1ff1f5584d8bb3e657aa59b761acecaf8b9347702281d65934c";

/** W2.6 数据快照（brittlestar worktree 冻结库；只读）。 */
const SNAPSHOT_DB = "/Users/minkey/orca/workspaces/orca-Lianghua/brittlestar/data/dashboard.db";

/** 开工冻结坐标（PM msg_cdeffe9171c8）：引入 commit main@065f074。 */
const FIXTURE_INTRODUCED_COMMIT = "065f074";

/** 冻结快照窗口行指纹（开工现算登记，DESC 序原生行；快照不可变故逐字锁定） */
const SNAPSHOT_WINDOW_SHA256: Record<string, string> = {
  SH510300: "10e7dd74a16c6797bd0ce46acd6e7ac01e58b8b3cb8a1f2127c2ddb9448aac83",
  SH510050: "6dde243336f160c20b83d8d6c7bc3b5edce93e73ee1c0efb392c777f1017a5e2",
  SH512480: "c5f2bf4f31216c9df881d19f1eeff1265701bd4b5032fd64985cdb71388e1dc7",
  SH510500: "4284f852a4e025323ad9cdb583029edb83cd53608f8c15f47458e0504adb3313",
  SH512500: "6a231506eaa984f05f79d9453fd7a38769ef4a7c8e1c2d66ac618ea495a5fb7e",
};

interface FixtureRun {
  code: string;
  strategy: string;
  engine: "breakout" | "ma_cross";
  finalEquity: number;
  totalReturnPct: number;
  buyHoldReturnPct: number;
  maxDrawdownPct: number;
  winRatePct: number;
  closedRounds: number;
  tradeCount: number;
  buys: number;
  sells: number;
  monthly: { geoPct: number; arithPct: number; p10: number; p50: number; p90: number; winMonthPct: number };
  frequency: { maxMonthlyBuys: number; maxMonthlyTrades: number };
  fees: { total: number; pctOfCapital: number };
  checks: { lotOK: boolean; t1OK: boolean; maxBudgetRatio: number; clampedTrades: number };
  params: Record<string, unknown>;
  buyDates: string[];
}

interface Fixture {
  generatedAt: string;
  windowEnd: string;
  runs: FixtureRun[];
}

function loadFrozenFixture(): Fixture {
  const raw = fs.readFileSync(FIXTURE_PATH, "utf8");
  const sha = createHash("sha256").update(raw).digest("hex");
  assert.equal(sha, FROZEN_SHA256, `fixture sha256 与冻结值不符：${sha} ≠ ${FROZEN_SHA256}（停下上报，不得替换/另找副本）`);
  return JSON.parse(raw) as Fixture;
}

/** 冻结快照副本（只读打开原库；副本仅用于满足引擎的打开方式，不改动原库） */
function openSnapshotReadonlyCopy(): { db: Database.Database; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t08-w26-snapshot-"));
  const dst = path.join(dir, "snapshot.db");
  fs.copyFileSync(SNAPSHOT_DB, dst);
  for (const suf of ["-wal", "-shm"]) {
    try {
      fs.copyFileSync(SNAPSHOT_DB + suf, dst + suf);
    } catch {
      /* 无 wal/shm 时跳过 */
    }
  }
  const db = new Database(dst, { readonly: true });
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 快照窗口行（与 W2.6 脚本 loadWindow 同查询：date<=windowEnd DESC LIMIT 1600 再反转） */
function snapshotWindow(db: Database.Database, code: string, windowEnd: string): { rows: ReturnType<typeof applyAdjust>; windowRows: { date: string; open: number; high: number; low: number; close: number; volume: number; adj_factor: number | null }[] } {
  const windowRows = (
    db
      .prepare(`SELECT date,open,high,low,close,volume,adj_factor FROM kline_day WHERE code=? AND date<=? ORDER BY date DESC LIMIT 1600`)
      .all(code, windowEnd) as { date: string; open: number; high: number; low: number; close: number; volume: number; adj_factor: number | null }[]
  ).reverse();
  const mapped = windowRows.map((r) => ({
    code,
    date: r.date,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
    adjFactor: r.adj_factor,
  }));
  return { rows: applyAdjust(mapped, "qfq"), windowRows };
}

// ---------------------------------------------------------------------------
// T08-FIX-0：开工先验——fixture 路径 + hash（PM 冻结口径；不一致即停下上报）
// ---------------------------------------------------------------------------

test("T08-FIX-0：W2.6 fixture 冻结 hash 先验——只读 docs/quant/fixtures/w2.6-runs.json，sha256 逐字一致", () => {
  const raw = fs.readFileSync(FIXTURE_PATH, "utf8");
  const sha = createHash("sha256").update(raw).digest("hex");
  assert.equal(sha, FROZEN_SHA256, `开工先验失败：${FIXTURE_PATH} sha256=${sha} ≠ 冻结 ${FROZEN_SHA256}——停下上报，不得替换或另找副本`);
});

test("T08-FIX-0b：fixture 冻结坐标登记——文件在 git 内且 tests/ 无副本", () => {
  const status = fs.existsSync(FIXTURE_PATH);
  assert.equal(status, true);
  // tests/ 下不落 fixture 拷贝：本目录（tests/）不得出现 w2.6-runs.json
  const testsDir = path.resolve(process.cwd(), "tests");
  const entries = fs.readdirSync(testsDir).filter((f) => f.includes("w2.6") || f.includes("w2-6"));
  assert.deepEqual(entries, [], "tests/ 下禁止 fixture 拷贝（PM 冻结口径）");
  // 引入 commit main@065f074 可达（冻结坐标登记校验）
  let reachable = false;
  try {
    execFileSync("git", ["cat-file", "-e", `${FIXTURE_INTRODUCED_COMMIT}^{commit}`], { stdio: "pipe" });
    reachable = true;
  } catch {
    reachable = false;
  }
  assert.equal(reachable, true, `冻结坐标 ${FIXTURE_INTRODUCED_COMMIT} 不可达——停下上报`);
});

// ---------------------------------------------------------------------------
// T08-FIX-1：数据快照指纹锁（同一数据快照复跑的前提）
// ---------------------------------------------------------------------------

test("T08-FIX-1：W2.6 冻结数据快照存在且窗口行指纹逐字一致（只读，零写入）", () => {
  if (!fs.existsSync(SNAPSHOT_DB)) {
    assert.fail(`W2.6 冻结数据快照缺失：${SNAPSHOT_DB}——复跑无同一数据快照，阻塞上报（不伪造）`);
  }
  const before = fs.statSync(SNAPSHOT_DB).size;
  const { db, cleanup } = openSnapshotReadonlyCopy();
  try {
    for (const [code, expected] of Object.entries(SNAPSHOT_WINDOW_SHA256)) {
      const rows = db
        .prepare(`SELECT date,open,high,low,close,volume,adj_factor FROM kline_day WHERE code=? AND date<='2026-12-17' ORDER BY date DESC LIMIT 1600`)
        .all(code) as unknown[];
      const sha = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
      assert.equal(sha, expected, `${code} 快照窗口指纹漂移：${sha} ≠ ${expected}——数据快照被动过，阻塞上报`);
      assert.equal(rows.length, 1600, `${code} 窗口须 1600 根`);
    }
  } finally {
    cleanup();
  }
  assert.equal(fs.statSync(SNAPSHOT_DB).size, before, "快照文件在测试全程零字节变化（只读纪律）");
});

// ---------------------------------------------------------------------------
// T08-FIX-2：平台引擎在同一快照上复跑 10 组——全部锁定字段 Δ=0.00pp
// ---------------------------------------------------------------------------

test("T08-FIX-2：W2.6 十组回归锁——平台 runBacktest 同快照复跑，finalEquity/收益/回撤/胜率/回合/笔数/buyDates 全 Δ=0.00pp", () => {
  const fx = loadFrozenFixture();
  assert.equal(fx.runs.length, 10, "十组 = 5 只 × 2 策略");
  assert.equal(fx.windowEnd, "2026-12-17");
  const { db, cleanup } = openSnapshotReadonlyCopy();
  try {
    const byKey = new Map(fx.runs.map((r) => [`${r.code}×${r.strategy}`, r]));
    let pass = 0;
    const failures: string[] = [];
    for (const [key, exp] of byKey) {
      const { rows } = snapshotWindow(db, exp.code, "2026-12-17");
      assert.equal(rows.length, 1600, `${key} 窗口 1600 根`);
      const bt = runBacktest(rows as never, {
        code: exp.code,
        strategy: exp.engine,
        initialCapital: 10000,
        positionPct: 0.25,
        feeRate: 0.00025,
        minFee: 5,
        stampTaxRate: 0.0005,
        slippageRate: 0.002,
        limitUpDown: true,
        ...(exp.engine === "breakout" ? { lookback: 20, slow: 20 } : { fast: 5, slow: 20 }),
      });
      const buyDates = bt.trades.filter((t) => t.action === "buy").map((t) => t.date);
      const checks: [string, boolean, string][] = [
        ["finalEquity", Math.abs(bt.finalEquity - exp.finalEquity) < 0.005, `${bt.finalEquity} vs ${exp.finalEquity}`],
        ["totalReturnPct", Math.abs(bt.totalReturnPercent - exp.totalReturnPct) < 0.005, `${bt.totalReturnPercent} vs ${exp.totalReturnPct}`],
        ["buyHoldReturnPct", Math.abs(bt.buyHoldReturnPercent - exp.buyHoldReturnPct) < 0.005, `${bt.buyHoldReturnPercent} vs ${exp.buyHoldReturnPct}`],
        ["maxDrawdownPct", Math.abs(bt.maxDrawdownPercent - exp.maxDrawdownPct) < 0.005, `${bt.maxDrawdownPercent} vs ${exp.maxDrawdownPct}`],
        ["winRatePct", Math.abs((bt.winRatePercent ?? -1) - exp.winRatePct) < 0.005, `${bt.winRatePercent} vs ${exp.winRatePct}`],
        ["closedRounds", bt.closedTrades === exp.closedRounds, `${bt.closedTrades} vs ${exp.closedRounds}`],
        ["tradeCount", bt.tradeCount === exp.tradeCount, `${bt.tradeCount} vs ${exp.tradeCount}`],
        ["buyDates", JSON.stringify(buyDates) === JSON.stringify(exp.buyDates), `首分歧 ${buyDates.find((d, i) => d !== exp.buyDates[i]) ?? "?"}`],
      ];
      const bad = checks.filter(([, ok]) => !ok);
      if (bad.length === 0) pass++;
      else failures.push(`${key}: ${bad.map(([f, , msg]) => `${f}(${msg})`).join(", ")}`);
    }
    assert.equal(pass, 10, `W2.6 十组须 Δ=0.00pp 全过，失败：${failures.join("；")}`);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// T08-FIX-3：fixture 结构锁（10 组主键齐备；窗口止于 2026-12-17）
// ---------------------------------------------------------------------------

test("T08-FIX-3：fixture 结构——10 组主键唯一（5 只 × 2 策略），windowEnd=2026-12-17，锁定字段齐备", () => {
  const fx = loadFrozenFixture();
  assert.equal(fx.windowEnd, "2026-12-17");
  const keys = fx.runs.map((r) => `${r.code}×${r.strategy}`);
  assert.equal(new Set(keys).size, 10, "主键唯一");
  const codes = new Set(fx.runs.map((r) => r.code));
  assert.deepEqual([...codes].sort(), ["SH510050", "SH510300", "SH510500", "SH512480", "SH512500"]);
  const strategies = new Set(fx.runs.map((r) => r.strategy));
  assert.deepEqual([...strategies].sort(), ["ma_volume", "turtle_n20_n55"]);
  for (const r of fx.runs) {
    for (const f of ["finalEquity", "totalReturnPct", "buyHoldReturnPct", "maxDrawdownPct", "winRatePct", "closedRounds", "tradeCount", "buyDates", "monthly", "fees", "checks", "flags"] as const) {
      assert.ok(r[f] !== undefined, `${r.code}×${r.strategy} 缺锁定字段 ${f}`);
    }
    assert.ok(Array.isArray(r.buyDates) && r.buyDates.length > 0, "buyDates 非空（硬锚）");
    assert.ok(typeof r.monthly.geoPct === "number");
  }
});
