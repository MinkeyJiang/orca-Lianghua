/**
 * S1-T05-C · 接线与预算对齐测试（超时不一致核实 / 接线点 / 日历语义）
 * ================================
 * 失败测试先行（对齐部分先红：sidecarTimeouts 现值 4/20s 与登记预算不一致）；
 * 全部用例 hermetic。
 *
 * 任务书 1.6（超时对齐）：Node 侧超时 ≥ 侧车预算（25s）才不互相截断；
 * 对齐基准 = source_registry.budget_ms（A 登记：东财 4000 / 腾讯 20000-25000 / 侧车 25000）。
 * 侧车 app.py:38 AK_TIMEOUT=25s（只读核实，不改侧车）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// W1 超时对齐：sidecarTimeouts 常量 ≥ 侧车预算 25s（Node 超时 ≥ 侧车预算才不互相截断）
// ---------------------------------------------------------------------------

test("T05-C W1：sidecarTimeouts.ts 各接口超时 ≥ 25s（对齐 source_registry.budget_ms=侧车 25000）", () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "server", "quant", "sidecarTimeouts.ts"), "utf8");
  // 解析 SIDECAR_TIMEOUT_BY_API 表的毫秒值
  const tableMatch = src.match(/SIDECAR_TIMEOUT_BY_API\s*=\s*\{([\s\S]*?)\} as const/);
  assert.ok(tableMatch, "sidecarTimeouts.ts 应有 SIDECAR_TIMEOUT_BY_API 常量表");
  const entries = [...tableMatch[1]!.matchAll(/(\w+):\s*(\d+)/g)];
  assert.ok(entries.length >= 5, "应含 limitPool/limitHeight/breakRate/themeMap/factors 等接口");
  for (const [, api, msRaw] of entries) {
    const ms = Number(msRaw);
    assert.ok(
      ms >= 25_000,
      `${api} 超时 ${ms}ms < 侧车预算 25000ms——Node 侧先超时会互相截断（E09 不一致未对齐）`,
    );
  }
  // 默认值同样对齐
  const defMatch = src.match(/SIDECAR_TIMEOUT_MS\s*=\s*(\d+)/);
  assert.ok(defMatch, "应有 SIDECAR_TIMEOUT_MS 默认值");
  assert.ok(Number(defMatch[1]) >= 25_000, `默认超时 ${defMatch[1]}ms < 25000ms`);
});

test("T05-C W1b：sidecar app.py AK_TIMEOUT=25s（只读核实，不改侧车——对齐基准）", () => {
  const py = fs.readFileSync(path.join(ROOT, "sidewinder", "akshare-sidecar", "app.py"), "utf8");
  const m = py.match(/AK_TIMEOUT\s*=\s*([\d.]+)/);
  assert.ok(m, "app.py 应有 AK_TIMEOUT 常量");
  assert.equal(Number(m[1]), 25.0, "侧车上游超时预算 25s（Node 侧对齐基准；侧车零改动红线）");
});

// ---------------------------------------------------------------------------
// W2 接线点：akshare.ts 经 source-gated gateway（资格门禁先于任何网络调用）
// ---------------------------------------------------------------------------

test("T05-C W2：akshare.ts 已接 source-gated gateway（imports sourceGateway）", () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "server", "akshare.ts"), "utf8");
  assert.match(src, /sourceGateway/, "akshare.ts 必须 import 网关模块");
  assert.match(src, /createSourceGateway|sourceGateway\./, "akshare.ts 必须经网关发起取数");
});

test("T05-C W3：quotes.ts / spot.ts / klines.ts / anomaly.ts / scan.ts 接线点存在", () => {
  for (const f of ["quotes.ts", "spot.ts", "klines.ts", "anomaly.ts", "scan.ts"]) {
    const src = fs.readFileSync(path.join(ROOT, "src", "server", f), "utf8");
    assert.match(src, /sourceGateway|gateway/, `${f} 必须引用网关（source-gated gateway 接线）`);
  }
});

test("T05-C W4：网关是唯一重试负责人（akshare.ts 不再自带客户端级重试循环）", () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "server", "akshare.ts"), "utf8");
  // akshare 客户端单飞（single-flight in-flight dedup）保留；但不得自带「重试 N 次」循环
  assert.doesNotMatch(src, /for\s*\(.*retr|while\s*\(.*attempt/i, "调用方文件不得自带重试循环（网关唯一负责人）");
});

// ---------------------------------------------------------------------------
// W5 日历语义：休市不视为超时 + 15:30 候选检查点 + 缺域 partial/blocked
// ---------------------------------------------------------------------------

test("T05-C W5：shouldTriggerScheduledScan 非交易日不触发（现有行为锁定：非交易日不产生虚假今日记录）", async () => {
  const { shouldTriggerScheduledScan, refreshTradeCalendar, resetTradeCalendarForTest } = await import("../src/server/scan.ts");
  const Database = (await import("better-sqlite3")).default;
  const { runMigrations } = await import("../src/server/migrations.ts");
  resetTradeCalendarForTest();
  // 注入真实日历：只含 2026-12-18（2026-12-25 不在日历 = 休市）
  await refreshTradeCalendar({ fetcher: async () => ({ ok: true, degraded: false, tradeDates: ["2026-12-18"] }), force: true });
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  // 2026-12-25 是周五但日历不在集合——当日 16:00（已过 15:30）
  const holidayAfterCutoff = new Date("2026-12-25T08:00:00.000Z"); // 北京 16:00
  assert.equal(shouldTriggerScheduledScan(holidayAfterCutoff, db, "2026-12-25"), false, "非交易日不得触发扫描（无虚假今日记录）");
  resetTradeCalendarForTest();
  db.close();
});

test("T05-C W6：gateway 预算登记值与 sidecarTimeouts 对齐基准一致（Node 侧 ≥ 25s 逐接口）", async () => {
  const { SIDECAR_TIMEOUT_BY_API, SIDECAR_TIMEOUT_MS } = await import("../src/server/quant/sidecarTimeouts.ts");
  for (const [api, ms] of Object.entries(SIDECAR_TIMEOUT_BY_API)) {
    assert.ok((ms as number) >= 25_000, `${api}=${ms} < 25000`);
  }
  assert.ok(SIDECAR_TIMEOUT_MS >= 25_000, `SIDECAR_TIMEOUT_MS=${SIDECAR_TIMEOUT_MS} < 25000`);
});
