/**
 * S1-T05-C · source-gated 取数网关（预算/重试/熔断/缓存修订链）
 * ================================
 * 失败测试先行：本文件在 gateway 实现前应红（模块不存在 / 行为缺失），
 * 实现后全绿。全部用例 hermetic（:memory: 真迁移库 + 注入式 fetch/时钟）。
 *
 * 任务书 1.1-1.5 逐条映射：
 * - G1 资格门禁：读 source_registry 判资格（无登记/拒绝/过期/停用 → fail-closed 不打源）；
 * - G2 预算统一：以 source_registry.budget_ms 为准（注入超时执行器）；
 * - G3 重试纪律：网关层唯一重试负责人——暂时错误退避 1s/3s 加抖动最多 2 次；
 *   权限（entitlement/quota）失败不重试（B 引擎分类延续）；
 * - G4 熔断与恢复：连续 3 次失败 → 停 60s → 单请求试探 → 两轮质量通过 → active
 *   （B RecoveryTracker 接线：熔断期取数直接缓存降级，不打源）；
 * - G5 缓存键规范：asOf/adjust/schema/entitlement 四要素 + single-flight；
 *   内容相同只更新最后检查时间；不同内容追加修订并标记前版（禁覆盖）；
 * - G6 预算超时先返回已标注缓存（degraded 标注），不挂起调用方。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FIXED_NOW_MS,
  FIXED_NOW,
  fixtureCalendar,
  freshDb,
  seedIdOf,
  setBudget,
} from "./t05c-gateway-helpers.ts";
import {
  createSourceGateway,
  cacheKeyFor,
  type GatewayFetchResult,
} from "../src/server/gateway/sourceGateway.ts";

/** 可编程假源：按脚本逐次返回（脚本空后重复最后一项） */
function fakeSource(script: Array<{ status: number; body?: unknown; delayMs?: number; throw?: Error }>) {
  let calls = 0;
  const callStarts: number[] = [];
  const fn = async () => {
    const item = script[Math.min(calls, script.length - 1)] ?? { status: 500 };
    callStarts.push(Date.now());
    calls += 1;
    if (item.delayMs) await new Promise((r) => setTimeout(r, item.delayMs));
    if (item.throw) throw item.throw;
    return {
      status: item.status,
      ok: item.status === 200,
      json: async () => item.body ?? {},
      text: async () => JSON.stringify(item.body ?? {}),
      latencyMs: 0,
    };
  };
  return { fn, callCount: () => calls, callStarts };
}

function withTemp<T>(fn: (db: ReturnType<typeof freshDb>) => Promise<T> | T): Promise<T> {
  const db = freshDb();
  return Promise.resolve(fn(db));
}

// ---------------------------------------------------------------------------
// G1 资格门禁（fail-closed）
// ---------------------------------------------------------------------------

test("T05-C G1：无登记行 → fail-closed 拒绝且不打源（打源计数=0）", async () => {
  await withTemp(async (db) => {
    const gw = createSourceGateway({ db, now: () => FIXED_NOW_MS });
    let upstreamCalls = 0;
    const r = await gw.fetch({
      provider: "no-such-provider",
      domain: "quote",
      // 注入的执行器若被调用则计数
      exec: (async () => {
        upstreamCalls += 1;
        return { status: 200, ok: true, json: async () => ({}), text: async () => "{}" };
      }) as never,
    });
    assert.equal(r.ok, false, "无登记必须拒绝");
    assert.equal(r.degraded, true);
    assert.match(r.reason ?? "", /未登记|registry/i);
    assert.equal(upstreamCalls, 0, "fail-closed：不得打源");
    assert.equal(r.failClosed, true, "须标 fail-closed（与降级缓存区分）");
  });
});

test("T05-C G1b：entitlement=denied / status=paused → 拒绝且不打源（权限失败不降级放行）", async () => {
  await withTemp(async (db) => {
    const srcId = seedIdOf(db, "tencent-tx", "daily-kline");
    db.prepare("UPDATE source_registry SET entitlement_status='denied' WHERE id=?").run(srcId);
    const gw = createSourceGateway({ db, now: () => FIXED_NOW_MS });
    let upstreamCalls = 0;
    const r = await gw.fetch({
      provider: "tencent-tx",
      domain: "daily-kline",
      exec: (async () => {
        upstreamCalls += 1;
        return { status: 200, ok: true, json: async () => ({}), text: async () => "{}" };
      }) as never,
    });
    assert.equal(r.ok, false);
    assert.equal(r.failClosed, true, "denied 不得按普通降级放行");
    assert.match(r.reason ?? "", /entitlement|权限|denied/i);
    assert.equal(upstreamCalls, 0, "权限失败不打源");
  });
});

// ---------------------------------------------------------------------------
// G2 预算统一（budget_ms 为准）
// ---------------------------------------------------------------------------

test("T05-C G2：预算以 source_registry.budget_ms 为准（腾讯 20000 登记值注入执行器）", async () => {
  await withTemp(async (db) => {
    const srcId = seedIdOf(db, "tencent-tx", "daily-kline");
    const reg = db.prepare("SELECT budget_ms FROM source_registry WHERE id=?").get(srcId) as { budget_ms: number };
    assert.equal(reg.budget_ms, 20000, "前置：A 登记腾讯 daily-kline 预算 20000");
    let usedTimeout = -1;
    const gw = createSourceGateway({
      db,
      now: () => FIXED_NOW_MS,
      execWithTimeout: async (_key, budgetMs, exec) => {
        usedTimeout = budgetMs;
        return exec();
      },
    });
    await gw.fetch({
      provider: "tencent-tx",
      domain: "daily-kline",
      exec: (async () => ({ status: 200, ok: true, json: async () => ({ close: 1 }), text: async () => "{}" })) as never,
    });
    assert.equal(usedTimeout, 20000, "网关必须把登记预算传给执行器");
  });
});

test("T05-C G2b：东财 quote 预算 4000 / 侧车 25000 与登记一致（A 登记值回归锁）", async () => {
  await withTemp(async (db) => {
    const em = db.prepare("SELECT budget_ms FROM source_registry WHERE provider='eastmoney-push2' AND domain='quote'").get() as { budget_ms: number };
    const sc = db.prepare("SELECT budget_ms FROM source_registry WHERE provider='akshare-sidecar' AND domain='meta'").get() as { budget_ms: number };
    assert.equal(em.budget_ms, 4000);
    assert.equal(sc.budget_ms, 25000);
  });
});

// ---------------------------------------------------------------------------
// G3 重试纪律（网关唯一重试负责人；退避 1s/3s 加抖动最多 2 次）
// ---------------------------------------------------------------------------

test("T05-C G3：暂时网络错误 → 总调用=3（首试+2 重试），退避间隔≈1s、3s（含抖动窗口）", async () => {
  await withTemp(async (db) => {
    const src = fakeSource([{ throw: new Error("boom") }, { throw: new Error("boom") }, { status: 200, body: { sourceAt: FIXED_NOW, close: 1 } }]);
    const sleepLog: number[] = [];
    const gw = createSourceGateway({
      db,
      now: () => FIXED_NOW_MS,
      fetchImpl: src.fn,
      sleepImpl: async (ms) => sleepLog.push(ms),
      jitter: 0, // 固定抖动=0 便于断言基线退避
    });
    const r = await gw.fetch({
      provider: "tencent-tx",
      domain: "daily-kline",
      exec: (async () => src.fn()) as never,
    });
    assert.equal(src.callCount(), 3, `首试+最多两次重试=3，实际 ${src.callCount()}`);
    assert.deepEqual(sleepLog.slice(0, 2), [1000, 3000], "退避 1s、3s");
    assert.equal(r.ok, true, "第三次成功应返回成功");
  });
});

test("T05-C G3b：权限失败（403）不重试 → 总调用=1；429 同样不重试", async () => {
  await withTemp(async (db) => {
    const src403 = fakeSource([{ status: 403 }]);
    const gw = createSourceGateway({ db, now: () => FIXED_NOW_MS, fetchImpl: src403.fn, sleepImpl: async () => {} });
    const r = await gw.fetch({
      provider: "tencent-tx",
      domain: "daily-kline",
      exec: (async () => src403.fn()) as never,
    });
    assert.equal(src403.callCount(), 1, "403 权限失败不重试");
    assert.equal(r.ok, false);
    assert.equal(r.accessFailureKind, "entitlement");

    const src429 = fakeSource([{ status: 429 }]);
    const gw2 = createSourceGateway({ db, now: () => FIXED_NOW_MS, fetchImpl: src429.fn, sleepImpl: async () => {} });
    await gw2.fetch({
      provider: "tencent-tx",
      domain: "daily-kline",
      exec: (async () => src429.fn()) as never,
    });
    assert.equal(src429.callCount(), 1, "429 配额失败不重试");
  });
});

test("T05-C G3c：重试后仍失败 → 降级返回（ok:false），不抛出（调用方零重试依赖网关）", async () => {
  await withTemp(async (db) => {
    const src = fakeSource([{ throw: new Error("x") }]);
    const gw = createSourceGateway({ db, now: () => FIXED_NOW_MS, fetchImpl: src.fn, sleepImpl: async () => {} });
    const r = await gw.fetch({
      provider: "tencent-tx",
      domain: "daily-kline",
      exec: (async () => src.fn()) as never,
    });
    assert.equal(r.ok, false);
    assert.equal(r.degraded, true);
    assert.equal(src.callCount(), 3, "恒 3 次后放弃");
    assert.equal(r.failClosed ?? false, false, "网络失败是降级不是 fail-closed");
  });
});

// ---------------------------------------------------------------------------
// G4 熔断与恢复（B RecoveryTracker 接线）
// ---------------------------------------------------------------------------

test("T05-C G4：连续 3 次失败 → 熔断（后续请求不打源走缓存降级）；冷却期满单请求试探；两轮质量通过 → 恢复打源", async () => {
  await withTemp(async (db) => {
    const src = fakeSource([{ throw: new Error("x") }]);
    let clock = FIXED_NOW_MS;
    const gw = createSourceGateway({ db, now: () => clock, fetchImpl: src.fn, sleepImpl: async () => {} });
    const kw = { provider: "tencent-tx", domain: "daily-kline" } as const;
    // 前 3 次请求：每次都打源且失败（累计 3 连败）
    for (let i = 0; i < 3; i++) {
      const r = await gw.fetch({ ...kw, exec: (async () => src.fn()) as never });
      assert.equal(r.ok, false);
      clock += 1000;
    }
    const callsAfterTripped = src.callCount();
    assert.ok(callsAfterTripped >= 3, "前置：至少 3 次真实调用");
    // 熔断期：直接缓存降级，不打源
    const r4 = await gw.fetch({ ...kw, exec: (async () => src.fn()) as never });
    assert.equal(src.callCount(), callsAfterTripped, "熔断期不得打源");
    assert.equal(r4.ok, false);
    assert.match(r4.reason ?? "", /熔断|cooldown/i, "降级原因须标熔断");

    // 冷却期满 + 探测成功两轮质量通过 → 恢复
    clock += 61_000;
    const src2 = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1 } }]);
    // 恢复流程：试探放行（1 次试探调用）
    const probeAllowed = gw.tryProbe("tencent-tx:daily-kline");
    assert.equal(probeAllowed, true, "冷却期满应放行单请求试探");
    const r5 = await gw.fetch({ ...kw, exec: (async () => src2.fn()) as never, probe: true });
    assert.equal(r5.ok, true, "试探成功");
    gw.recordProbeResult("tencent-tx:daily-kline", true);
    gw.recordQualityPass("tencent-tx:daily-kline");
    gw.recordQualityPass("tencent-tx:daily-kline");
    assert.equal(gw.state("tencent-tx:daily-kline"), "active", "两轮质量通过后恢复 active");
    // 恢复后正常打源
    const r6 = await gw.fetch({ ...kw, exec: (async () => src2.fn()) as never });
    assert.equal(r6.ok, true);
  });
});

// ---------------------------------------------------------------------------
// G5 缓存键规范 + single-flight + 修订链（禁覆盖）
// ---------------------------------------------------------------------------

test("T05-C G5：缓存键含 asOf/adjust/schema/entitlement 四要素（同参同键，异参异键）", async () => {
  const base = { provider: "tencent-tx", domain: "daily-kline", instrumentId: "SH600519" };
  const k1 = cacheKeyFor({ ...base, asOf: "2026-12-18", adjust: "qfq", schemaVersion: "contract-v1", entitlement: "unknown" });
  const k2 = cacheKeyFor({ ...base, asOf: "2026-12-18", adjust: "qfq", schemaVersion: "contract-v1", entitlement: "unknown" });
  const k3 = cacheKeyFor({ ...base, asOf: "2026-12-17", adjust: "qfq", schemaVersion: "contract-v1", entitlement: "unknown" });
  const k4 = cacheKeyFor({ ...base, asOf: "2026-12-18", adjust: "none", schemaVersion: "contract-v1", entitlement: "unknown" });
  const k5 = cacheKeyFor({ ...base, asOf: "2026-12-18", adjust: "qfq", schemaVersion: "contract-v2", entitlement: "unknown" });
  const k6 = cacheKeyFor({ ...base, asOf: "2026-12-18", adjust: "qfq", schemaVersion: "contract-v1", entitlement: "granted" });
  assert.equal(k1, k2, "同参同键");
  assert.notEqual(k1, k3, "asOf 参与键");
  assert.notEqual(k1, k4, "adjust 参与键");
  assert.notEqual(k1, k5, "schema 版本参与键");
  assert.notEqual(k1, k6, "授权范围参与键（隔离用户与历史时点）");
});

test("T05-C G5b：并发相同请求合并（single-flight：N 并发只 1 次打源）", async () => {
  await withTemp(async (db) => {
    const src = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1 }, delayMs: 30 }]);
    const gw = createSourceGateway({ db, now: () => FIXED_NOW_MS, fetchImpl: src.fn });
    const kw = { provider: "tencent-tx", domain: "daily-kline", instrumentId: "SH600519", asOf: "2026-12-18", adjust: "none", schemaVersion: "contract-v1" } as const;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => gw.fetchCached({ ...kw, exec: (async () => src.fn()) as never })),
    );
    assert.equal(src.callCount(), 1, `single-flight：5 并发只 1 次打源，实际 ${src.callCount()}`);
    for (const r of results) assert.equal(r.ok, true);
  });
});

test("T05-C G5c：内容相同只更新最后检查时间（不追加修订）；不同内容追加修订并标记前版（禁覆盖）", async () => {
  await withTemp(async (db) => {
    const src1 = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1700 } }]);
    const gw = createSourceGateway({ db, now: () => FIXED_NOW_MS, fetchImpl: src1.fn });
    const kw = { provider: "tencent-tx", domain: "daily-kline", instrumentId: "SH600519", asOf: "2026-12-18", adjust: "none", schemaVersion: "contract-v1" } as const;

    const r1 = await gw.fetchCached({ ...kw, exec: (async () => src1.fn()) as never });
    assert.equal(r1.ok, true);
    assert.equal(r1.revisionAction, "inserted", "首次落修订");
    const firstRawId = r1.rawId!;

    // 相同内容再取：只更新检查时间，不追加修订
    const r2 = await gw.fetchCached({ ...kw, exec: (async () => src1.fn()) as never });
    assert.equal(r2.revisionAction, "unchanged", "内容相同 → unchanged");
    assert.equal(r2.rawId, firstRawId, "同一修订行");
    assert.ok(r2.lastCheckedAt, "最后检查时间已更新");

    // 不同内容：追加修订并标记前版（原行保留禁覆盖）
    let clock2 = FIXED_NOW_MS + 3600_000;
    const src2 = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1700.5 } }]);
    const gw2 = createSourceGateway({ db, now: () => clock2, fetchImpl: src2.fn });
    const r3 = await gw2.fetchCached({ ...kw, exec: (async () => src2.fn()) as never });
    assert.equal(r3.revisionAction, "superseded", "内容不同 → 追加修订并标记前版");

    const rows = db
      .prepare("SELECT id, response_digest, superseded_at FROM raw_revision WHERE instrument_id='SH600519' AND domain='daily-kline' ORDER BY id")
      .all() as { id: number; response_digest: string | null; superseded_at: string | null }[];
    assert.ok(rows.length >= 2, `应有 ≥2 条修订，实际 ${rows.length}`);
    assert.equal(rows[0]!.id, firstRawId, "前版保留（禁覆盖）");
    assert.ok(rows[0]!.superseded_at, "前版被标记 superseded");
    // raw_revision 需有 superseded_at 列（本批加列）
    const cols = (db.pragma("table_info(raw_revision)") as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("superseded_at"), "raw_revision 须有 superseded_at 标记列");
  });
});

// ---------------------------------------------------------------------------
// G6 超预算先返回已标注缓存
// ---------------------------------------------------------------------------

test("T05-C G6：上游超预算 → 立即返回已标注缓存（cache:hit-degraded），不挂起调用方", async () => {
  await withTemp(async (db) => {
    // 先成功一次建立缓存
    const src1 = fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1700 } }]);
    const kw = { provider: "tencent-tx", domain: "daily-kline", instrumentId: "SH600519", asOf: "2026-12-18", adjust: "none", schemaVersion: "contract-v1" } as const;
    const gw1 = createSourceGateway({ db, now: () => FIXED_NOW_MS, fetchImpl: src1.fn });
    const ok = await gw1.fetchCached({ ...kw, exec: (async () => src1.fn()) as never });
    assert.equal(ok.ok, true);

    // 第二次：执行器会拖 5s（超预算）——预算执行器把它截断并抛超时
    const gw2 = createSourceGateway({
      db,
      now: () => FIXED_NOW_MS + 1000,
      fetchImpl: fakeSource([{ status: 200, body: { sourceAt: FIXED_NOW, close: 1700 } }]).fn,
      execWithTimeout: async (_key, budgetMs, exec) => {
        // 模拟预算执行器：超预算抛 BudgetExceeded
        const slow = new Promise((_resolve, reject) => setTimeout(() => reject(new Error("BudgetExceeded")), budgetMs + 1));
        return Promise.race([exec(), slow]);
      },
      sleepImpl: async () => {},
    });
    // 把预算调到 10ms 保证必超
    setBudget(db, seedIdOf(db, "tencent-tx", "daily-kline"), 10);
    const t0 = Date.now();
    const r = await gw2.fetchCached({ ...kw, exec: (async () => {
      await new Promise((res) => setTimeout(res, 200));
      return { status: 200, ok: true, json: async () => ({ sourceAt: FIXED_NOW, close: 1700 }), text: async () => "{}" };
    }) as never });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5000, `不得挂起调用方（预算超时先返回），实际 ${elapsed}ms`);
    assert.equal(r.ok, true, "有缓存 → 返回缓存内容");
    assert.equal(r.cache, "hit-degraded", "必须显式标注缓存降级");
    assert.ok(r.reason, "带降级原因（缓存过期显式标注）");
  });
});

test("T05-C G6b：无缓存且超预算/失败 → ok:false 降级（有缓存才 hit-degraded，无缓存不虚造）", async () => {
  await withTemp(async (db) => {
    const gw = createSourceGateway({
      db,
      now: () => FIXED_NOW_MS,
      fetchImpl: fakeSource([{ throw: new Error("x") }]).fn,
      sleepImpl: async () => {},
    });
    const r = await gw.fetchCached({
      provider: "tencent-tx",
      domain: "daily-kline",
      instrumentId: "SH600519",
      asOf: "2026-12-18",
      adjust: "none",
      schemaVersion: "contract-v1",
      exec: (async () => ({ status: 500, ok: false, json: async () => ({}), text: async () => "{}" })) as never,
    });
    assert.equal(r.ok, false, "无缓存失败 → 降级");
    assert.equal((r as GatewayFetchResult & { cache?: string }).cache ?? null, null, "不得虚标缓存命中");
  });
});
