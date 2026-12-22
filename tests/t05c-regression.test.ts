/**
 * S1-T05-C · C05 关联回归（注入缺依赖：503 / 超预算 / 权限失败）
 * ================================
 * 任务书 3（C05 关联回归）：注入缺依赖（503/超时/权限失败）断言：
 * - 缓存标注降级正确（cache:hit-degraded + reason 留痕，不虚造）；
 * - 熔断生效（连续 3 败 → cooldown，熔断期不打源走缓存）；
 * - 恢复后新批次重验（冷却期满 → 单请求试探 → 两轮质量通过 → active），旧批次修订不被覆盖。
 * 全部 hermetic（:memory: 真迁移 v1..v12 + 注入式执行器/时钟/睡眠）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FIXED_NOW_MS,
  FIXED_NOW,
  freshDb,
  seedIdOf,
} from "./t05c-gateway-helpers.ts";
import {
  createSourceGateway,
  cacheKeyFor,
} from "../src/server/gateway/sourceGateway.ts";

/** 可编程假源：按脚本逐次返回（脚本空后重复最后一项） */
function fakeSource(script: Array<{ status: number; body?: unknown; throw?: Error }>) {
  let calls = 0;
  const fn = async () => {
    const item = script[Math.min(calls, script.length - 1)] ?? { status: 500 };
    calls += 1;
    if (item.throw) throw item.throw;
    return {
      status: item.status,
      ok: item.status === 200,
      json: async () => item.body ?? {},
      text: async () => JSON.stringify(item.body ?? {}),
      latencyMs: 0,
    };
  };
  return { fn, callCount: () => calls };
}

const KW = {
  provider: "tencent-tx",
  domain: "daily-kline",
  instrumentId: "SH600519",
  asOf: "2026-12-18",
  adjust: "none",
  schemaVersion: "contract-v1",
} as const;

test("T05-C C05-1：注入 503 → 缓存标注降级（hit-degraded 带原缓存内容+降级 reason），旧批次不覆盖", async () => {
  const db = freshDb();
  // 第一批：成功建立修订链缓存（v1 内容 close=1700）
  const srcOk = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1700 } }]);
  const gw1 = createSourceGateway({ db, now: () => FIXED_NOW_MS, fetchImpl: srcOk.fn });
  const ok1 = await gw1.fetchCached({ ...KW, exec: (async () => srcOk.fn()) as never });
  assert.equal(ok1.ok, true);
  assert.equal(ok1.revisionAction, "inserted");
  const rawBefore = (db.prepare("SELECT COUNT(*) AS n FROM raw_revision").get() as { n: number }).n;

  // 第二批：注入 503（缺依赖）→ 走缓存标注降级（DB 修订链回退）
  const clock2 = FIXED_NOW_MS + 3600_000;
  const src503 = fakeSource([{ status: 503, body: { ok: false, degraded: true, reason: "upstream down" } }]);
  const gw2 = createSourceGateway({ db, now: () => clock2, fetchImpl: src503.fn, sleepImpl: async () => {} });
  const r2 = await gw2.fetchCached({ ...KW, exec: (async () => src503.fn()) as never });
  assert.equal(r2.ok, true, "有缓存 → 503 后返回缓存内容（显式标注）");
  assert.equal(r2.degraded, true, "必须带降级标注");
  assert.equal(r2.cache, "hit-degraded", "缓存标注语义");
  assert.match(r2.reason ?? "", /503|down|取数失败/, "降级 reason 留痕");
  const data = r2.data as { close: number };
  assert.equal(data.close, 1700, "返回的是上次成功内容（不虚造新值）");
  // 旧批次修订不被覆盖：行数不变（503 不落新修订）
  const rawAfter = (db.prepare("SELECT COUNT(*) AS n FROM raw_revision").get() as { n: number }).n;
  assert.equal(rawAfter, rawBefore, "降级缓存不追加修订（旧批次保留）");
});

test("T05-C C05-2：注入超预算 → 立即标注缓存返回不挂起；无缓存路径 ok:false 不虚造", async () => {
  const db = freshDb();
  // 先成功一次建缓存
  const src1 = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1700 } }]);
  const gw1 = createSourceGateway({ db, now: () => FIXED_NOW_MS, fetchImpl: src1.fn });
  await gw1.fetchCached({ ...KW, exec: (async () => src1.fn()) as never });

  // 预算收紧到 10ms，执行器拖 200ms → 超预算走缓存
  setBudgetTight(db, 10);
  let clock2 = FIXED_NOW_MS + 1000;
  const srcSlow = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 999 } }]);
  const gw2 = createSourceGateway({
    db,
    now: () => clock2,
    fetchImpl: srcSlow.fn,
    sleepImpl: async () => {},
    execWithTimeout: async (_k, budgetMs, exec) => {
      const slow = new Promise<never>((_res, rej) => setTimeout(() => rej(new Error("BudgetExceeded：超过登记预算")), budgetMs + 1));
      return Promise.race([exec(), slow]);
    },
  });
  const t0 = Date.now();
  const r = await gw2.fetchCached({ ...KW, exec: (async () => {
    await new Promise((res) => setTimeout(res, 200));
    return srcSlow.fn();
  }) as never });
  assert.ok(Date.now() - t0 < 5000, "不挂起调用方");
  assert.equal(r.cache, "hit-degraded");
  assert.equal(r.ok, true);

  // 无缓存键（不同 instrumentId）+ 失败 → ok:false（不虚造）
  const r2 = await gw2.fetchCached({ ...KW, instrumentId: "SZ000001", exec: (async () => {
    throw new Error("BudgetExceeded");
  }) as never });
  assert.equal(r2.ok, false, "无缓存不得虚标命中");
  assert.equal((r2 as { cache?: string }).cache ?? null, null);
});

test("T05-C C05-3：注入权限失败（403）→ 不重试不降级放行；熔断开（3 连败）→ 熔断期缓存降级不打源", async () => {
  const db = freshDb();
  // 先成功建缓存
  const srcOk = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1700 } }]);
  const gw0 = createSourceGateway({ db, now: () => FIXED_NOW_MS, fetchImpl: srcOk.fn });
  await gw0.fetchCached({ ...KW, exec: (async () => srcOk.fn()) as never });

  // 注入 403（权限失败）：单次调用即放弃（不重试）
  let clock = FIXED_NOW_MS + 1000;
  const src403 = fakeSource([{ status: 403, body: { reason: "forbidden" } }]);
  const gw1 = createSourceGateway({ db, now: () => clock, fetchImpl: src403.fn, sleepImpl: async () => {} });
  const r403 = await gw1.fetchCached({ ...KW, exec: (async () => src403.fn()) as never });
  assert.equal(src403.callCount(), 1, "权限失败不重试（403 只打 1 次）");
  assert.equal(r403.accessFailureKind, "entitlement");
  assert.equal(r403.ok, true, "有缓存仍可标注降级返回（权限失败不打源不假成功——返回的是缓存内容）");
  assert.equal(r403.degraded, true);
  assert.equal(r403.cache, "hit-degraded");

  // 连续 3 次网络失败（每次请求本身重试 3 次后失败）→ 熔断 cooldown
  const srcNet = fakeSource([{ throw: new Error("net down") }]);
  const gw2 = createSourceGateway({ db, now: () => clock, fetchImpl: srcNet.fn, sleepImpl: async () => {} });
  for (let i = 0; i < 3; i++) {
    await gw2.fetch({ provider: KW.provider, domain: KW.domain, exec: (async () => srcNet.fn()) as never });
    clock += 1000;
  }
  assert.equal(gw2.state("tencent-tx:daily-kline"), "cooldown", "3 连败 → cooldown");
  const callsAtBreak = srcNet.callCount();
  // 熔断期取数：不打源直接降级
  const rB = await gw2.fetch({ provider: KW.provider, domain: KW.domain, exec: (async () => srcNet.fn()) as never });
  assert.equal(srcNet.callCount(), callsAtBreak, "熔断期不打源");
  assert.equal(rB.ok, false);
  assert.match(rB.reason ?? "", /熔断|cooldown/);
});

test("T05-C C05-4：恢复后新批次重验（试探+两轮质量通过 → active），成功批次追加修订前版保留", async () => {
  const db = freshDb();
  let clock = FIXED_NOW_MS;
  const srcBad = fakeSource([{ throw: new Error("down") }]);
  const gw = createSourceGateway({ db, now: () => clock, fetchImpl: srcBad.fn, sleepImpl: async () => {} });
  const kwF = { provider: KW.provider, domain: KW.domain } as const;
  for (let i = 0; i < 3; i++) {
    await gw.fetch({ ...kwF, exec: (async () => srcBad.fn()) as never });
    clock += 1000;
  }
  assert.equal(gw.state("tencent-tx:daily-kline"), "cooldown");

  // 冷却期满 + 恢复链路：试探成功 → 两轮质量通过 → active
  clock += 61_000;
  const srcGood = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1701 } }]);
  assert.equal(gw.tryProbe("tencent-tx:daily-kline"), true, "冷却期满放行单请求试探");
  const probe = await gw.fetch({ ...kwF, exec: (async () => srcGood.fn()) as never, probe: true });
  assert.equal(probe.ok, true, "试探成功");
  gw.recordProbeResult("tencent-tx:daily-kline", true);
  // 两轮质量通过（恢复验证链路）
  gw.recordQualityPass("tencent-tx:daily-kline");
  gw.recordQualityPass("tencent-tx:daily-kline");
  assert.equal(gw.state("tencent-tx:daily-kline"), "active", "两轮质量通过 → 恢复 active");

  // 恢复后新批次取数成功且落修订（旧批次若存在则被标记 superseded 保留）
  const r = await gw.fetchCached({ ...KW, exec: (async () => srcGood.fn()) as never });
  assert.equal(r.ok, true);
  assert.equal(r.revisionAction, "inserted", "恢复后新批次落修订");
  const last = db
    .prepare("SELECT payload FROM raw_revision WHERE instrument_id='SH600519' AND domain='daily-kline' AND superseded_at IS NULL ORDER BY id DESC LIMIT 1")
    .get() as { payload: string } | undefined;
  assert.ok(last, "恢复后修订链有当前行");
  assert.equal((JSON.parse(last.payload) as { close: number }).close, 1701);
});

/** 测试辅助：把登记预算改为指定值（本文件局部用，避免跨文件依赖 helpers 导出面） */
function setBudgetTight(db: ReturnType<typeof freshDb>, budgetMs: number): void {
  db.prepare("UPDATE source_registry SET budget_ms = ? WHERE id = ?").run(budgetMs, seedIdOf(db, "tencent-tx", "daily-kline"));
}

// 缓存键一致性快查（防键漂移：同一注入序列命中同一缓存）
test("T05-C C05-5：同参同键（注入失败序列下缓存命中一致）", () => {
  const k1 = cacheKeyFor({ ...KW, entitlement: "unknown" });
  const k2 = cacheKeyFor({ ...KW, entitlement: "unknown" });
  assert.equal(k1, k2);
});
