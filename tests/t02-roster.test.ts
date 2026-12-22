/**
 * S0 T02：统一策略入口（R02/C02）失败测试先行
 * ================================
 * E03：显式传策略列表时（index.ts:264-273 旧实现）scan 组 full、清空 exitOnly、
 * 给空参数表 → 跳过常规名册和已存参数；paused/retired 内置名可能被当全量策略；
 * 自定义名称登记成功不代表可执行。
 *
 * R02 定稿语义：
 * - 显式点名与定时执行走同一 effectiveRoster 解析（请求名 ∩ 可执行名册 + paramsVersion 校验）；
 * - 手动选择只可缩小运行范围，不得扩大权限（显式选择不扩大权限）；
 * - 参数一律用 registry 当前 paramsVersion 装配（不接受调用方自带参数覆盖运行）；
 * - expectedVersions 与 registry 不符 → 409 VERSION_CHANGED；
 * - paused 显式点名：只处理离场义务（buy=0，exit 带 pausedExit 标记落库）；
 * - retired 显式点名：409 RETIRED，不可复活；
 * - 未知名 → 422 拒绝；enable 激活校验依赖不足 → 422 DEPENDENCY；
 * - 离场义务完整：任何点名组合下 exitOnly 不得被清空（点名 paused 也走离场）；
 * - 六条旧约束 + 两条新增保护逐项可观察拒绝。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import {
  runScan,
  getScanResults,
  resolveEffectiveRoster,
  DEFAULT_STRATEGIES,
} from "../src/server/scan.ts";
import type { StockMeta } from "../src/server/scan.ts";
type ResolveRosterFn = (
  db: unknown,
  requested?: string[] | undefined,
  expectedVersions?: Record<string, number> | undefined,
) => { full: string[]; exitOnly: string[]; fallbackDefault: boolean };
/** T02 新增导出（先红）：实现落地前用动态 import 探测，缺导出时跳过对应断言 */
async function resolveEffectiveRosterImpl(
  db: unknown,
  requested?: string[],
  expectedVersions?: Record<string, number>,
): Promise<ReturnType<ResolveRosterFn>> {
  const mod = (await import("../src/server/scan.ts")) as unknown as {
    resolveEffectiveRoster: ResolveRosterFn;
  };
  return mod.resolveEffectiveRoster(db, requested, expectedVersions);
}
const resolveEffectiveRoster = (
  db: unknown,
  requested?: string[],
  expectedVersions?: Record<string, number>,
): ReturnType<ResolveRosterFn> => {
  // 实现已落地：同步经动态导入读取（ESM 下同步读取单例模块安全）
  const mod = syncImportScan() as { resolveEffectiveRoster: ResolveRosterFn };
  return mod.resolveEffectiveRoster(db, requested, expectedVersions);
};
import { createRequire } from "node:module";
function syncImportScan(): { resolveEffectiveRoster: ResolveRosterFn } {
  const req = createRequire(import.meta.url);
  return req("../src/server/scan.ts") as { resolveEffectiveRoster: ResolveRosterFn };
}
import { pause, retire, get as registryGet, enable } from "../src/server/quant/strategyRegistry.ts";

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

const T0 = "2026-12-16";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t02-roster-"));
  const file = path.join(dir, "meta.json");
  fs.writeFileSync(file, JSON.stringify(metas), "utf8");
  return file;
}

const RISING = [...Array(20).fill(10), 10.5];

// ---------------------------------------------------------------------------
// R02-1：显式点名走统一名册解析（不再 scan 组 full / 清空 exitOnly / 空参数表）
// ---------------------------------------------------------------------------

test("T02：paused 策略显式点名重扫 —— buy=0 + exit 带 pausedExit 标记落库（离场义务完整）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    pause("ma_cross");
    const summary = runScan({ date: T0, log: false, strategies: ["ma_cross"] });
    // 显式点名 paused 策略：不得当全量策略（buy 必须为 0）
    const rows = getScanResults(T0).filter((r) => r.strategy === "ma_cross");
    assert.ok(
      rows.every((r) => r.signal.type !== "buy"),
      "paused 显式点名不得产出 buy 信号（旧实现 strategies=[ma_cross] 走 full 组）",
    );
    // 有信号时必须是 exit 且带 pausedExit 标记
    for (const r of rows) {
      const sig = r.signal as Record<string, unknown>;
      assert.equal(sig.type, "exit");
      assert.equal(sig.pausedExit, true, "paused 离场信号必须带 pausedExit 标记落库");
    }
    // summary 不得把 paused 当全量：strategies 仍列出（离场义务），但计划必须标注 exit-only
    assert.ok(summaryListsExitOnly(summary, "ma_cross"));
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T02：retired 策略显式点名 → 409 RETIRED 拒绝，不可复活，零执行", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    retire("breakout");
    const before = getDb().prepare("SELECT COUNT(*) AS n FROM scan_results WHERE date = ?").get(T0) as { n: number };
    assert.throws(
      () => runScan({ date: T0, log: false, strategies: ["breakout"] }),
      (err: Error & { status?: number }) => err.status === 409 && /retired/i.test(err.message),
      "retired 显式点名必须 409（旧实现可能当全量策略执行）",
    );
    const after = getDb().prepare("SELECT COUNT(*) AS n FROM scan_results WHERE date = ?").get(T0) as { n: number };
    assert.equal(after.n, before.n, "409 拒绝后零执行（不写 scan_results）");
    // 不可复活：混入 active 名也不能把 retired 带回调度
    assert.throws(
      () => runScan({ date: T0, log: false, strategies: ["breakout", "ma_cross"] }),
      (err: Error & { status?: number }) => err.status === 409,
    );
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T02：未知名显式点名 → 422 拒绝（不静默忽略，不回退全量）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    assert.throws(
      () => runScan({ date: T0, log: false, strategies: ["nope_x" as never] }),
      (err: Error & { status?: number }) => err.status === 422,
      "未知名必须 422（旧实现静默忽略未知名甚至回退 undefined→全量）",
    );
    // 全未知列表（旧实现 valid.length===0 → strategies=undefined → 全量扫描）：必须拒绝而非全量
    assert.throws(
      () => runScan({ date: T0, log: false, strategies: ["nope_x" as never, "nope_y" as never] }),
      (err: Error & { status?: number }) => err.status === 422,
    );
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T02：expectedVersions 与 registry 不符 → 409 VERSION_CHANGED；一致 → 正常执行", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    // registry 当前 paramsVersion=1（seed）
    assert.throws(
      () =>
        runScan({
          date: T0,
          log: false,
          strategies: ["ma_cross"],
          expectedVersions: { ma_cross: 999 },
        }),
      (err: Error & { status?: number }) =>
        err.status === 409 && /VERSION_CHANGED/i.test(err.message),
      "expectedVersions 不符必须 409 VERSION_CHANGED",
    );
    // 版本一致 → 正常执行
    const summary = runScan({
      date: T0,
      log: false,
      strategies: ["ma_cross"],
      expectedVersions: { ma_cross: registryGet("ma_cross").paramsVersion },
    });
    assert.equal(summary.date, T0);
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T02：显式点名不得扩大权限 —— 点名只能从名册中缩小范围（active 名单交集）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    pause("breakout");
    // 定时口径：full=[ma_cross] exitOnly=[breakout]
    const roster = resolveEffectiveRoster(getDb(), undefined);
    assert.deepEqual(roster.full, ["ma_cross"]);
    assert.deepEqual(roster.exitOnly, ["breakout"]);
    // 显式点名 [ma_cross]：只能得到名册内 ma_cross 的行为，不得给 breakout 开 buy
    const r2 = resolveEffectiveRoster(getDb(), ["ma_cross"]);
    assert.deepEqual(r2.full, ["ma_cross"]);
    assert.deepEqual(r2.exitOnly, [], "未点名 paused 策略即不在本次范围（缩小合法）");
    // 显式点名 [breakout]：paused 语义不得升级为 full
    const r3 = resolveEffectiveRoster(getDb(), ["breakout"]);
    assert.deepEqual(r3.full, [], "点名 paused 策略不得进入 full（不得扩大权限）");
    assert.deepEqual(r3.exitOnly, ["breakout"], "点名 paused → 仍 exit-only（离场义务）");
  } finally {
    closeDb();
  }
});

test("T02：显式点名时参数仍用 registry 装配（不接受空参数表/调用方覆盖）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    // lookback=10：平坦 12 根 + 末日上行 → 突破买入；默认 lookback=20 → 无信号
    seedSeries("SH600519", [...Array(12).fill(10), 10.5]);
    const db = getDb();
    db.prepare("UPDATE strategies SET params_json = ? WHERE name = 'breakout'").run(JSON.stringify({ lookback: 10, slow: 20 }));
    // 显式点名 breakout：参数必须来自 registry（lookback=10 触发突破），
    // 旧实现显式点名时 paramTable=new Map()（空参数表）→ lookback 回退默认 20 → 无信号
    const summary = runScan({ date: T0, log: false, strategies: ["breakout"], riskEvaluation: false });
    const rows = getScanResults(T0).filter((r) => r.strategy === "breakout");
    assert.ok(rows.length >= 1, "显式点名必须使用 registry 已存参数（lookback=10 应触发突破）");
    assert.equal(rows[0]!.signal.type, "buy");
    assert.ok(summary.strategies.includes("breakout"));
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T02：全退役后显式点名 → 零执行且不回填默认策略", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    retire("ma_cross");
    retire("breakout");
    // 全 retired：显式点名（无论点名什么）必须拒绝，不得回退默认集执行
    assert.throws(
      () => runScan({ date: T0, log: false, strategies: ["ma_cross"] }),
      (err: Error & { status?: number }) => err.status === 409,
    );
    // 定时口径：全退役不回退默认策略 → 空扫描（零执行）
    const summary = runScan({ date: T0, log: false });
    assert.deepEqual(summary.strategies, [], "全退役不回填默认策略（R2 P1 定稿延续）");
    assert.equal(summary.signals, 0);
    // 无显式点名且表为空行的场景由旧测试锁定（回退默认），此处锁「有行但全 retired」不回退
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T02：resolveEffectiveRoster —— 定时与显式同一解析；未知/退役/版本冲突分类拒绝", () => {
  freshDb();
  try {
    const db = getDb();
    // 定时口径（无点名）：active→full，paused→exitOnly，retired 不参与
    pause("breakout");
    const r1 = resolveEffectiveRoster(db, undefined);
    assert.deepEqual(r1.full, ["ma_cross"]);
    assert.deepEqual(r1.exitOnly, ["breakout"]);
    // 未知名 → 422
    assert.throws(
      () => resolveEffectiveRoster(db, ["ghost"]),
      (err: Error & { status?: number }) => err.status === 422 && /未知策略|未注册/.test(err.message),
    );
    // retired → 409
    retire("ma_cross");
    assert.throws(
      () => resolveEffectiveRoster(db, ["ma_cross"]),
      (err: Error & { status?: number }) => err.status === 409 && /retired/i.test(err.message),
    );
    // 版本冲突 → 409 VERSION_CHANGED
    assert.throws(
      () => resolveEffectiveRoster(db, ["breakout"], { breakout: 999 }),
      (err: Error & { status?: number }) => err.status === 409 && /VERSION_CHANGED/i.test(err.message),
    );
  } finally {
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// 六条旧约束 + 两条新增保护（破坏输入必须观察到拒绝）
// ---------------------------------------------------------------------------

test("T02 保护①：参数更新递增版本（updateParams）", async () => {
  freshDb();
  try {
    const v0 = registryGet("ma_cross").paramsVersion;
    const { updateParams } = await import("../src/server/quant/strategyRegistry.ts");
    const after = updateParams("ma_cross", { fast: 7 });
    assert.equal(after.paramsVersion, v0 + 1);
    assert.equal(after.status, "active", "更新不改变启停（保护②同源断言）");
  } finally {
    closeDb();
  }
});

test("T02 保护②：参数更新不改变启停（paused 改参后仍 paused）", async () => {
  freshDb();
  try {
    pause("breakout");
    const { updateParams } = await import("../src/server/quant/strategyRegistry.ts");
    const after = updateParams("breakout", { lookback: 12 });
    assert.equal(after.status, "paused", "参数更新不得唤醒 paused");
    assert.equal(after.enabled, false);
  } finally {
    closeDb();
  }
});

test("T02 保护③：暂停后离场仍落库（paused 显式重扫 exit+pausedExit）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    // FALLING：末日死叉/跌破均线 → exit 信号（FALLING 序列见 scan.test.ts 口径）
    seedSeries("SH600519", [...Array(20).fill(10), 9.5]);
    pause("ma_cross");
    const summary = runScan({ date: T0, log: false, strategies: ["ma_cross"] });
    const rows = getScanResults(T0).filter((r) => r.strategy === "ma_cross");
    assert.ok(rows.length >= 1, "paused 离场信号必须落库（暂停离场仍落库）");
    for (const r of rows) {
      const sig = r.signal as Record<string, unknown>;
      assert.equal(sig.type, "exit");
      assert.equal(sig.pausedExit, true);
    }
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T02 保护④：全退役不启用默认策略（定时口径零执行）", () => {
  freshDb();
  try {
    retire("ma_cross");
    retire("breakout");
    const roster = resolveEffectiveRoster(getDb(), undefined);
    assert.deepEqual(roster.full, [], "全退役 → full 空");
    assert.deepEqual(roster.exitOnly, []);
    assert.equal(roster.fallbackDefault, false, "不得回填默认策略");
  } finally {
    closeDb();
  }
});

test("T02 保护⑤：不可复活（retired enable 409）", async () => {
  freshDb();
  try {
    retire("breakout");
    await assert.rejects(
      () => enable("breakout", {}),
      (err: Error & { status?: number }) => err.status === 409 && /不可复活/.test(err.message),
    );
  } finally {
    closeDb();
  }
});

test("T02 保护⑥：启用二次检查 —— required_data 不可得 → 422 DEPENDENCY", async () => {
  freshDb();
  try {
    // 本地无 K 线（:memory: 空库）→ klines 域不可得 → 422
    await assert.rejects(
      () => enable("ma_cross", {}),
      (err: Error & { status?: number }) => err.status === 422,
    );
  } finally {
    closeDb();
  }
});

test("T02 保护⑦：显式选择不扩大权限（paused 点名不得产出 buy；retired 点名拒绝）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    pause("ma_cross");
    // paused 显式点名：即使调用方期望全量，也只得到 exit-only
    const summary = runScan({ date: T0, log: false, strategies: ["ma_cross"] });
    const rows = getScanResults(T0).filter((r) => r.strategy === "ma_cross");
    assert.ok(rows.every((r) => r.signal.type !== "buy"), "显式点名 paused 不得出现 buy");
    assert.ok(summaryListsExitOnly(summary, "ma_cross"));
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// API 层（index.ts 策略列表入口）
// ---------------------------------------------------------------------------

test("T02 API：POST /api/scan/run 显式点名 retired → 409；未知 → 422；版本不符 → 409 VERSION_CHANGED", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    const { createApp } = await import("../src/server/index.ts");
    const app = createApp();
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      retire("breakout");
      // retired 显式点名 → 409
      const r1 = await fetch(`${base}/api/scan/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: T0, strategies: ["breakout"] }),
      });
      assert.equal(r1.status, 409, "retired 显式点名 API 必须 409");
      // 未知名 → 422
      const r2 = await fetch(`${base}/api/scan/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: T0, strategies: ["nope"] }),
      });
      assert.equal(r2.status, 422, "未知名 API 必须 422（旧实现静默忽略→全量）");
      // 版本不符 → 409 VERSION_CHANGED
      const r3 = await fetch(`${base}/api/scan/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          date: T0,
          strategies: ["ma_cross"],
          expectedVersions: { ma_cross: 42 },
        }),
      });
      assert.equal(r3.status, 409);
      const b3 = (await r3.json()) as { error: string };
      assert.match(b3.error, /VERSION_CHANGED/i);
      // 版本一致 → 200
      const v = registryGet("ma_cross").paramsVersion;
      const r4 = await fetch(`${base}/api/scan/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: T0, strategies: ["ma_cross"], expectedVersions: { ma_cross: v } }),
      });
      assert.equal(r4.status, 200);
    } finally {
      server.close();
    }
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- 工具 ----------

/** RunScanSummary 需要能区分 full 与 exit-only（T02 新增字段）：
 *  summary.exitOnlyStrategies 应列出 exit-only 策略；显式点名 paused 时必须包含点名名。 */
function summaryListsExitOnly(
  summary: { exitOnly?: string[]; strategies: string[] },
  name: string,
): boolean {
  return Array.isArray(summary.exitOnly) && summary.exitOnly.includes(name);
}
