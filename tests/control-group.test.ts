/**
 * S2-T08 · 对照组 observational 三硬检查（§交付8 + 协议 §5a + 任务书 §口径 a/b/c）
 * ================================
 * 对照组（海龟 N55 完整离场、量能过滤开关）= observational：
 * - 不进 Ω 回归锁（无历史锚，Δ 锁逻辑上不可定义）、不参与可用/达标判定；
 * - 实现于 src/server/validation/control.ts（T08 独占目录；backtest.ts/execution 零改动）：
 *   N55 通道离场（close < N55 日最低价通道下轨，exitMode 对照）与量能过滤（volume ≥ 1.5×
 *   MA20 量）为框架侧变体判定器，仅在对照组校验中使用，不改主口径引擎语义；
 * - 三重内部校验（协议 §5a②）：
 *   (a) 卖出笔数：N55 组 ≤ MA20 降级组（N55 通道下轨更低 → 离场不早于 MA20 → 卖出不多）；
 *   (b) 同一买点逐回合离场日：N55 ≥ MA20（同回合 N55 离场日不早于 MA20 组）；兼抓 §8.2
 *       门控坑——N55 离场门控必须 i ≥ max(lookback, exitLookback)=55：若前 55 根内出现
 *       N55 离场（门控未生效）或整段无任何离场且持仓跨越第 55 根仍未离场（门控永久抑制），
 *       属实现错误信号，测试红 = 上报；
 *   (c) 量能开启组 buyDates ⊆ 关闭组（量能过滤更严 → 入场子集）；
 * - DD/总收益只登记事实（写入校验结果元数据），不作错误信号；
 * - 数据全部合成（hermetic 合成 K 线），产出显式标 synthetic/framework-only；
 * - 同引擎（createSignalEvaluator 判定面共用 import，不重写算法）、同数据、同窗口，
 *   仅开关不同（协议 §5a① 内部一致性）。
 *
 * 先红证据：scratch/evidence/t08-red-control.log
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import {
  compareControlVariants,
  computeN55Exits,
  computeVolumeFilteredBuys,
} from "../src/server/validation/control.ts";
import { freshMigratedDb } from "./execution-helpers.ts";
import type { KlineRow } from "../shared/types.js";
import { FIXED_NOW } from "./execution-helpers.ts";

/**
 * 合成放大锯齿行情（synthetic/framework-only）：4 个周期，每周期 rise 25 日至峰顶
 * TOPS[k]、崩慷 10 日至谷底 BOTS[k]（各期谷底递低且低于前 55 根所有低点 → N55 通道
 * 必然触发），末尾补 3 根平价 bar 让最后一次通道跌破信号能在次日开盘成交离场。
 * 量能：金叉买点 02-13/03-21 放量 3×（其便量能过滤后仍有幸存买点，子集关系非空洞）。
 * 143 bars，总窗口 > 2×55 → 门控窗（i≥54）后仍有离场机会。
 */
function syntheticTrendRows(): KlineRow[] {
  const rows: KlineRow[] = [];
  const TOPS = [18, 26, 32, 38];
  const BOTS = [8, 7.5, 7, 6.5];
  const push = (close: number, volume = 10000) => {
    const c = Math.round(close * 100) / 100;
    rows.push({
      code: "SH510300",
      date: isoDay(rows.length),
      open: c,
      high: c + 0.2,
      low: c - 0.2,
      close: c,
      volume,
      source: "fixture",
      updatedAt: FIXED_NOW,
    });
  };
  for (let k = 0; k < TOPS.length; k++) {
    const from = k === 0 ? 10 : BOTS[k - 1]!;
    for (let j = 0; j < 25; j++) push(from + ((TOPS[k]! - from) * j) / 24);
    for (let j = 0; j < 10; j++) push(TOPS[k]! - ((TOPS[k]! - BOTS[k]!) * (j + 1)) / 10);
  }
  // 末尾 3 根平价 bar：最后一次 N55 通道跌破信号（close 6.5 < 通道 6.8）在次日开盘成交
  for (let j = 0; j < 3; j++) push(6.5);
  // 金叉买点放量（按日历序，无金叉日恒量 10000）：量能开启组非空真子集
  const volumeSpike: Record<string, number> = {
    "2026-02-13": 30000,
    "2026-03-21": 30000,
  };
  for (const r of rows) {
    const v = volumeSpike[r.date];
    if (v) r.volume = v;
  }
  return rows;
}

function isoDay(i: number): string {
  return new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// (a)+(b)：N55 组 vs MA20 降级组
// ---------------------------------------------------------------------------

test("T08-CTRL-1：(a) 卖出笔数 N55 组 ≤ MA20 降级组；回撤/收益登记事实不作错误信号", () => {
  const rows = syntheticTrendRows();
  const ma20 = computeN55Exits(rows, { mode: "ma20" });
  const n55 = computeN55Exits(rows, { mode: "n55", exitLookback: 55, lookback: 20 });
  assert.ok(
    n55.sells.length <= ma20.sells.length,
    `卖出笔数 N55(${n55.sells.length}) 须 ≤ MA20(${ma20.sells.length})——方向反=实现错误信号`,
  );
  // DD/总收益只登记（存在且为数值），不参与判定
  assert.equal(typeof n55.maxDrawdownPct, "number");
  assert.equal(typeof ma20.maxDrawdownPct, "number");
});

test("T08-CTRL-2：(b) 同一买点逐回合离场日 N55 ≥ MA20（同一 buyDate 配对，N55 不早于 MA20）", () => {
  const rows = syntheticTrendRows();
  const ma20 = computeN55Exits(rows, { mode: "ma20" });
  const n55 = computeN55Exits(rows, { mode: "n55", exitLookback: 55, lookback: 20 });
  // 同一买点配对（协议 §5a②(b) 口径）：buyDate 相同的回合，离场日 N55 ≥ MA20
  const maByBuy = new Map(
    ma20.rounds.filter((r) => r.exitDate != null).map((r) => [r.buyDate, r]),
  );
  let compared = 0;
  for (const r of n55.rounds) {
    if (r.exitDate == null) continue;
    const m = maByBuy.get(r.buyDate);
    if (!m || m.exitDate == null) continue;
    compared++;
    assert.ok(
      r.exitDate >= m.exitDate,
      `同一买点 ${r.buyDate} 离场日 N55(${r.exitDate}) 须 ≥ MA20(${m.exitDate})——方向反=实现错误信号`,
    );
  }
  assert.ok(
    compared >= 3,
    `同买点可比回合须 ≥ 3（实际 ${compared}）——合成行情须让两变体多次同买点开仓`,
  );
});

test("T08-CTRL-3：§8.2 门控坑抓取——N55 离场门控 i≥max(lookback,exitLookback)=55 必须生效", () => {
  const rows = syntheticTrendRows();
  const n55 = computeN55Exits(rows, { mode: "n55", exitLookback: 55, lookback: 20 });
  // 聚合路径与底层判定面打通（PM 退回修 2）：compareControlVariants().gateOk 必须
  // 真实执行 §8.2 idx 检查——正常结果 gateOk=true，篡改早离场的坏结果 gateOk=false
  const ma20 = computeN55Exits(rows, { mode: "ma20" });
  const aggOk = compareControlVariants({
    ma20,
    n55,
    volumeOff: computeVolumeFilteredBuys(rows, { volumeFilter: false }),
    volumeOn: computeVolumeFilteredBuys(rows, { volumeFilter: true }),
    rows,
  });
  assert.equal(aggOk.gateOk, true, "正常合成结果聚合 gateOk 必须 true（§8.2 检查通过）");
  // 坏结果注入：把离场日改到窗口首根（idx=0 < 54）→ 聚合 gateOk 必须翻红
  const badN55 = {
    ...n55,
    rounds: n55.rounds.map((r, i) =>
      i === 0 && r.exitDate != null ? { ...r, exitDate: rows[0]!.date } : r,
    ),
  };
  const aggBad = compareControlVariants({
    ma20,
    n55: badN55,
    volumeOff: computeVolumeFilteredBuys(rows, { volumeFilter: false }),
    volumeOn: computeVolumeFilteredBuys(rows, { volumeFilter: true }),
    rows,
  });
  assert.equal(aggBad.gateOk, false, "早于 idx54 的坏离场必须令聚合 gateOk=false（§8.2 门控检查真实生效）");
  // 坏结果注入 2：离场日不在窗口内（结果与数据面不一致）→ fail-closed 翻红
  const ghostN55 = {
    ...n55,
    rounds: n55.rounds.map((r, i) =>
      i === 0 && r.exitDate != null ? { ...r, exitDate: "2099-01-01" } : r,
    ),
  };
  const aggGhost = compareControlVariants({
    ma20,
    n55: ghostN55,
    volumeOff: computeVolumeFilteredBuys(rows, { volumeFilter: false }),
    volumeOn: computeVolumeFilteredBuys(rows, { volumeFilter: true }),
    rows,
  });
  assert.equal(aggGhost.gateOk, false, "离场日不在窗口内的不一致结果必须 gateOk=false（fail-closed）");
  // 坑形态 1：前 55 根内出现 N55 离场 = 门控未生效（i>=lookback 错写）
  for (const r of n55.rounds) {
    const idx = rows.findIndex((row) => row.date === r.exitDate);
    assert.ok(
      idx === -1 || idx >= 54,
      `N55 离场 ${r.exitDate} 落在前 55 根内（idx=${idx}）——门控未按 i≥max(lookback,exitLookback)=55 生效（§8.2 坑），阻塞上报`,
    );
  }
  // 坑形态 2：第 55 根之后行情已深度跌破通道下轨却整段无离场 = 门控永久抑制离场
  // （合成行情每次崩慷段谷底低于前 55 根所有低点 → 第 55 根后必须出现离场，
  //   且 143 bars 内至少 1 次实际离场）
  assert.ok(n55.rounds.length >= 1 && n55.sells.length >= 1, "N55 变体必须在崩慷段产生离场");
  for (const r of n55.rounds) {
    if (r.exitDate == null) continue;
    const idx = rows.findIndex((row) => row.date === r.exitDate);
    assert.ok(
      idx >= 54,
      `N55 离场 ${r.exitDate}（idx=${idx}）未落在第 55 根之后——门控永久抑制/提前=§8.2 坑，阻塞上报`,
    );
  }
});

// ---------------------------------------------------------------------------
// (c)：量能开关组
// ---------------------------------------------------------------------------

test("T08-CTRL-4：(c) 量能开启组 buyDates ⊆ 关闭组（同引擎同数据仅开关不同）", () => {
  const rows = syntheticTrendRows();
  const off = computeVolumeFilteredBuys(rows, { volumeFilter: false });
  const on = computeVolumeFilteredBuys(rows, { volumeFilter: true });
  const offSet = new Set(off.buyDates);
  for (const d of on.buyDates) {
    assert.ok(offSet.has(d), `量能开启组买点 ${d} 不在关闭组内——方向反=实现错误信号`);
  }
  assert.ok(off.buyDates.length >= on.buyDates.length, "关闭组买点数 ≥ 开启组");
  // 内部一致性（协议 §5a①）：同窗口、同引擎判定面、输出元数据同构
  assert.equal(off.windowBars, on.windowBars);
  // 非空洞：量能放量买点幸存（否则子集关系空洞成立）
  assert.ok(on.buyDates.length >= 1, "量能开启组须有 ≥1 个幸存买点（合成放量保证非空洞）");
  assert.ok(off.buyDates.length > on.buyDates.length, "关闭组买点数须严格大于开启组（过滤真实生效）");
});

test("T08-CTRL-5：对照组 observational 零回归锁——比较结果不写入 validation/protocol 表（框架面）", () => {
  const d = freshMigratedDb();
  try {
    const rows = syntheticTrendRows();
    const ma20 = computeN55Exits(rows, { mode: "ma20" });
    const n55 = computeN55Exits(rows, { mode: "n55", exitLookback: 55, lookback: 20 });
    compareControlVariants({ ma20, n55, volumeOff: computeVolumeFilteredBuys(rows, { volumeFilter: false }), volumeOn: computeVolumeFilteredBuys(rows, { volumeFilter: true }), rows });
    const n = (d.prepare(`SELECT COUNT(*) AS n FROM validation`).get() as { n: number }).n;
    const p = (d.prepare(`SELECT COUNT(*) AS n FROM protocol`).get() as { n: number }).n;
    assert.equal(n, 0, "对照组校验零 validation 写入（observational，不进回归锁）");
    assert.equal(p, 0, "对照组校验零 protocol 写入");
  } finally {
    d.close();
  }
});
