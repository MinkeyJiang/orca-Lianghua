/**
 * S1-T05-B · C05 三场景 hermetic 演示（12 验收规划对照）
 * =====================================================
 * 以脚本形式固化 C05 验收演示（除测试外可独立重放给主管/PM 看）：
 *   C05-1  两包装同上游 → 判单源（不互投信任票）；
 *   C05-2  两个独立最终收盘差一跳 → 冲突并列 + researchAllowed=false；
 *   C05-3  503 后恢复 → 重验新批次不改旧批次。
 * 运行：node_modules/.bin/tsx scratch/c05-demo.ts（隔离 :memory: 库，零网络零生产库写入）
 */

import Database from "better-sqlite3";
import { ensureQualityFixtureTables, seedSource } from "../src/server/quality/fixture.ts";
import { runHealthCheck } from "../src/server/quality/healthEngine.ts";
import { reconcileDomain, createRecoveryTracker } from "../src/server/quality/reconciliation.ts";

const NOW = "2026-12-18T15:30:00+08:00";
const D = "2026-12-18";
const cal = (d: string) => {
  const day = new Date(`${d}T00:00:00Z`).getUTCDay();
  return { available: true, trading: d === "2026-12-25" ? false : day !== 0 && day !== 6 };
};

function header(t: string) {
  console.log(`\n=== ${t} ===`);
}

// ---- C05-1：两包装同上游 → 判单源 ----
header("C05-1 两包装同上游（东财族两道包装）→ 单源，不互投信任票");
{
  const db = new Database(":memory:");
  ensureQualityFixtureTables(db);
  const s1 = seedSource(db, { provider: "em-wrap-a", family: "eastmoney", domain: "close_ohlc" });
  const s2 = seedSource(db, { provider: "em-wrap-b", family: "eastmoney", domain: "close_ohlc" });
  const [v] = await reconcileDomain({
    db, domain: "close_ohlc", instrumentId: "SH600519", eventAt: D, now: NOW, tick: 0.01,
    candidates: [
      { sourceId: s1, family: "eastmoney", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.20 } },
      { sourceId: s2, family: "eastmoney", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.50 } },
    ],
  });
  console.log(`independentFamilies=${v.independentFamilies}（1=单源） conflict=${v.conflict ? "有" : "无"} consensus.close=${v.consensus?.close}`);
  console.log(`→ 产品展示口径：单源可用，标「单源仅探索」；两包装值不同不产生冲突（一票制）`);
  db.close();
}

// ---- C05-2：两独立源差一跳 → 冲突并列 ----
header("C05-2 两独立最终收盘差一跳（10.20 vs 10.21）→ conflict 并列 + 禁研究");
{
  const db = new Database(":memory:");
  ensureQualityFixtureTables(db);
  const s1 = seedSource(db, { provider: "tushare", family: "tushare", domain: "close_ohlc" });
  const s2 = seedSource(db, { provider: "tencent", family: "tencent", domain: "close_ohlc" });
  const [v] = await reconcileDomain({
    db, domain: "close_ohlc", instrumentId: "SH600519", eventAt: D, now: NOW, tick: 0.01,
    candidates: [
      { sourceId: s1, family: "tushare", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.20, open: 10.00, high: 10.30, low: 9.90 } },
      { sourceId: s2, family: "tencent", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.21, open: 10.00, high: 10.30, low: 9.90 } },
    ],
  });
  console.log(`conflict id=${v.conflict?.id} researchAllowed=${v.researchAllowed}`);
  console.log(`candidates 原值并列：${JSON.stringify(v.conflict?.candidates.map((c) => ({ family: c.family, close: c.values.close })))}`);
  console.log(`tolerance=${JSON.stringify(v.conflict?.tolerance)} delta=${JSON.stringify(v.conflict?.delta)}`);
  console.log(`→ 产品展示口径：冲突原值并列展示，不取均值，冲突字段 researchAllowed=false，已创建 issue`);
  db.close();
}

// ---- C05-3：503 后恢复 → 重验新批次不改旧批次 ----
header("C05-3 503 后恢复（三败→冷却60s→单请求试探→两轮质量通过→active）");
{
  const db = new Database(":memory:");
  ensureQualityFixtureTables(db);
  const s1 = seedSource(db, { provider: "tushare", family: "tushare", domain: "close_ohlc" });
  const s2 = seedSource(db, { provider: "tencent", family: "tencent", domain: "close_ohlc" });
  const tracker = createRecoveryTracker({ now: () => Date.parse(NOW) + 0 });

  // 旧批次（12-17）冲突已落库
  await reconcileDomain({
    db, domain: "close_ohlc", instrumentId: "SH600519", eventAt: "2026-12-17", now: NOW, tick: 0.01,
    candidates: [
      { sourceId: s1, family: "tushare", instrumentId: "SH600519", domain: "close_ohlc", eventAt: "2026-12-17", values: { close: 9.90 } },
      { sourceId: s2, family: "tencent", instrumentId: "SH600519", domain: "close_ohlc", eventAt: "2026-12-17", values: { close: 9.95 } },
    ],
  });
  const oldRow = db.prepare("SELECT * FROM conflict WHERE event_at='2026-12-17'").get();
  console.log(`旧批次(12-17) conflict 落库 id=${(oldRow as { id: number }).id} status=${(oldRow as { status: string }).status}`);

  // 503 全失败 → 三次 → 冷却
  for (let i = 0; i < 3; i++) tracker.recordFailure("src", NOW);
  console.log(`三次失败后 state=${tracker.state("src")}（停 60 秒）`);
  const probeOk = tracker.tryProbe("src", Date.parse(NOW) + 61_000);
  tracker.recordProbeResult("src", probeOk, Date.parse(NOW) + 62_000);
  console.log(`单请求试探通过 → state=${tracker.state("src")}（两轮质量验证）`);
  tracker.recordQualityPass("src", Date.parse(NOW) + 63_000);
  console.log(`一轮质量通过 → state=${tracker.state("src")}（仍需第二轮）`);
  tracker.recordQualityPass("src", Date.parse(NOW) + 64_000);
  console.log(`两轮连续质量通过 → state=${tracker.state("src")}（恢复≠改绿灯）`);

  // 新批次（12-18）重验：一致 → 新 verdict 无冲突；旧批次行原样
  const [v] = await reconcileDomain({
    db, domain: "close_ohlc", instrumentId: "SH600519", eventAt: D, now: NOW, tick: 0.01,
    candidates: [
      { sourceId: s1, family: "tushare", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.20 } },
      { sourceId: s2, family: "tencent", instrumentId: "SH600519", domain: "close_ohlc", eventAt: D, values: { close: 10.20 } },
    ],
  });
  const oldAfter = db.prepare("SELECT * FROM conflict WHERE event_at='2026-12-17'").get();
  console.log(`新批次(12-18)一致 conflict=${v.conflict ? "有" : "无"}；旧批次行原样=${JSON.stringify(oldAfter) === JSON.stringify(oldRow) ? "是" : "否"}`);
  console.log(`恢复检查点：${tracker.checkpoints("src").join(" → ")}`);
  db.close();
}

// ---- 附：HTTP 200 但解析失败（防「200 即健康」） ----
header("附 四级独立可辨：HTTP 200 但解析失败 → accessible=pass / parseable=fail");
{
  const db = new Database(":memory:");
  ensureQualityFixtureTables(db);
  const s = seedSource(db, { provider: "p", family: "famA", domain: "close_ohlc" });
  const res = await runHealthCheck({
    db, sourceId: s, instrumentId: "SH600519", domain: "close_ohlc", now: NOW, calendar: cal, tick: 0.01,
    fetchImpl: async () => ({ status: 200, ok: true, json: async () => { throw new Error("Unexpected token <"); }, text: async () => "<html>", latencyMs: 9 }),
  });
  for (const c of res.checks) console.log(`${c.checkType.padEnd(10)} ${c.result.padEnd(7)} ${c.detail}`);
  db.close();
}

console.log("\n（隔离 :memory: 库演示完毕，零网络、零生产库写入）");
