/**
 * S1-T05-D · C05 三场景端到端验收（经网关全链）
 * ================================================
 * 与 T05-B 的 C05 引擎层用例（t05b-quality.test.ts）不同，本文件从「网关取数」入口
 * 走全链：gateway.fetchCached（资格门禁/预算/重试/熔断/缓存修订链）→ 从网关返回载荷
 * 构造 CleanCandidate → reconcileDomain 仲裁落库。零网络、零生产库（:memory: 真迁移库）。
 *
 * 三场景（05「多源对账与仲裁」+ 12 验收规划 C05）：
 * - E2E-1 两包装同上游（同 upstream_family 两条登记行）→ 单族一票，不产生 conflict，
 *   如实标单源（independentFamilies=1）；
 * - E2E-2 两独立源收盘差一跳（10.20 vs 10.21，tick=0.01）→ conflict 落库三件套
 *   （candidates 全集原值并列 + tolerance + delta）+ researchAllowed=false + 修订链零改动；
 * - E2E-3 503×3 → 熔断 cooldown → 熔断期 fetchCached 不打源、直接缓存标注降级
 *   （hit-degraded 返回旧批次内容）→ 冷却期满单请求试探 → 两轮连续质量通过 → active
 *   → 新批次重验并追加修订；旧批次 conflict 行与修订行内容零改动（禁覆盖）。
 *
 * 失败先行（红）：E2E-3 的「熔断期 fetchCached 不打源」与「取数成功喂恢复质量轮」
 * 在网关实现前红（fetchCached 缺冷却短路、缺 probing 质量回填），
 * 见 scratch/evidence/t05d-red-c05e2e.log；实现后全绿。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { freshDb, FIXED_NOW_MS, FIXED_NOW, seedIdOf } from "./t05c-gateway-helpers.ts";
import {
  createSourceGateway,
  type GatewayResponse,
  type GatewayFetchResult,
} from "../src/server/gateway/sourceGateway.ts";
import { reconcileDomain } from "../src/server/quality/reconciliation.ts";
import type { CleanCandidate } from "../src/server/quality/types.ts";

const D_OLD = "2026-12-17"; // 旧批次交易日（周五，fixtureCalendar 内交易日）
const D_NEW = "2026-12-18"; // 新批次交易日
const TICK = 0.01;
const INSTR = "SH600519";

/** 测试专用登记行（e2e 源；与 v11 种子并存，仅 :memory: 库；entitlement=unknown 与生产一致） */
function addRegistryRow(
  db: Database.Database,
  o: { provider: string; family: string; domain: string },
): number {
  const info = db
    .prepare(
      `INSERT INTO source_registry
         (provider, upstream_family, domain, asset_class, region, adapter_version, unit_mapping,
          timezone, budget_ms, entitlement_id, entitlement_status, purpose, status, notes, created_at, updated_at)
       VALUES (?, ?, ?, 'stock', 'CN', 'v1-e2e', '{}',
               'Asia/Shanghai', NULL, NULL, 'unknown', 'explore', 'active', 'T05-D e2e 测试行', ?, ?)`,
    )
    .run(o.provider, o.family, o.domain, FIXED_NOW, FIXED_NOW);
  return Number(info.lastInsertRowid);
}

/** 注入式响应（200=成功载荷；503=暂时失败——network 类可重试） */
function resp(status: number, body: unknown): GatewayResponse {
  return {
    status,
    ok: status === 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
    latencyMs: 1,
  };
}

const okExec =
  (body: unknown) =>
  async (): Promise<GatewayResponse> =>
    resp(200, body);

/** 网关结果 → 对账候选（全链胶水：修订链载荷 → CleanCandidate，不得虚造值） */
function cand(id: number, family: string, eventAt: string, r: GatewayFetchResult): CleanCandidate {
  assert.equal(r.ok, true, `网关取数必须成功：${r.reason ?? ""}`);
  const data = r.data as { close: number };
  assert.equal(typeof data.close, "number", "载荷须含 close 数值");
  return {
    sourceId: id,
    family,
    instrumentId: INSTR,
    domain: "close_ohlc",
    eventAt,
    values: { close: data.close },
  };
}

// ---------------------------------------------------------------------------
// E2E-1 两包装同上游 → 单族一票（C05-1 经网关）
// ---------------------------------------------------------------------------

test("T05-D C05-E2E-1：两包装同上游（同 family 两登记行）经网关取数 → 单族一票不冲突，如实标单源", async () => {
  const db = freshDb();
  // 同一上游（eastmoney）的两个包装各自登记（05 条款 1：包装结果不互投信任票）
  const idA = addRegistryRow(db, { provider: "wrap-a", family: "eastmoney", domain: "daily-kline" });
  const idB = addRegistryRow(db, { provider: "wrap-b", family: "eastmoney", domain: "daily-kline" });
  const gw = createSourceGateway({ db, now: () => FIXED_NOW_MS });
  const kw = { instrumentId: INSTR, asOf: D_NEW, adjust: "none", schemaVersion: "contract-v1" } as const;

  // 两包装各自取数（值不同：同一上游两道包装的适配偏差），各自落独立修订链
  const rA = await gw.fetchCached({ provider: "wrap-a", domain: "daily-kline", ...kw, exec: okExec({ close: 10.2 }) });
  const rB = await gw.fetchCached({ provider: "wrap-b", domain: "daily-kline", ...kw, exec: okExec({ close: 10.5 }) });
  assert.equal(rA.revisionAction, "inserted", "包装 A 首取落修订");
  assert.equal(rB.revisionAction, "inserted", "包装 B 首取落修订（独立登记行独立链，互不覆盖）");

  // 全链对账：两候选进引擎，同族归一
  const verdicts = await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: INSTR,
    eventAt: D_NEW,
    now: FIXED_NOW,
    tick: TICK,
    candidates: [cand(idA, "eastmoney", D_NEW, rA), cand(idB, "eastmoney", D_NEW, rB)],
  });
  assert.equal(verdicts.length, 1, "同族并成一票：单 verdict");
  const v = verdicts[0]!;
  assert.equal(v.independentFamilies, 1, "独立源族数=1（同上游包装不互投信任票）");
  assert.equal(v.conflict, undefined, "单族不同值不产生 conflict（一票制）");
  assert.equal(v.researchAllowed, true, "单源可用 → 可研究（展示层须如实标单源/仅探索）");
  assert.equal(v.consensus?.close, 10.5, "族内取最后候选为代表（注入顺序=优先级）");
  const n = db.prepare("SELECT COUNT(*) AS n FROM conflict").get() as { n: number };
  assert.equal(n.n, 0, "conflict 表零写入");
  db.close();
});

// ---------------------------------------------------------------------------
// E2E-2 两独立源差一跳 → 冲突三件套（C05-2 经网关）
// ---------------------------------------------------------------------------

test("T05-D C05-E2E-2：两独立源收盘差一跳（10.20 vs 10.21）经网关取数 → conflict 三件套 + researchAllowed=false + 修订链零改动", async () => {
  const db = freshDb();
  const idA = addRegistryRow(db, { provider: "e2e-tushare", family: "tushare", domain: "daily-kline" });
  const idB = addRegistryRow(db, { provider: "e2e-tencent", family: "tencent", domain: "daily-kline" });
  const gw = createSourceGateway({ db, now: () => FIXED_NOW_MS });
  const kw = { instrumentId: INSTR, asOf: D_NEW, adjust: "none", schemaVersion: "contract-v1" } as const;

  // 两独立源各取一票：10.20 vs 10.21（差 1 tick）
  const rA = await gw.fetchCached({ provider: "e2e-tushare", domain: "daily-kline", ...kw, exec: okExec({ close: 10.2 }) });
  const rB = await gw.fetchCached({ provider: "e2e-tencent", domain: "daily-kline", ...kw, exec: okExec({ close: 10.21 }) });
  const revBefore = db.prepare("SELECT * FROM raw_revision ORDER BY id").all();

  const verdicts = await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: INSTR,
    eventAt: D_NEW,
    now: FIXED_NOW,
    tick: TICK,
    candidates: [cand(idA, "tushare", D_NEW, rA), cand(idB, "tencent", D_NEW, rB)],
  });
  assert.equal(verdicts.length, 1);
  const v = verdicts[0]!;
  assert.equal(v.independentFamilies, 2, "两独立族");
  assert.equal(v.comparable, true, "同标的同交易日同基准 → 可比");
  assert.ok(v.conflict, "收盘域按 tick 量化后严格相等——差一跳=冲突");
  assert.equal(v.researchAllowed, false, "冲突字段禁止研究（05）");

  // 冲突三件套落库：candidates 全集原值并列 + tolerance + delta
  const row = db.prepare("SELECT * FROM conflict WHERE id = ?").get(v.conflict!.id) as {
    domain: string;
    candidates: string;
    tolerance: string;
    delta: string;
    status: string;
    resolution: string | null;
  };
  assert.equal(row.domain, "close_ohlc");
  const cands = JSON.parse(row.candidates) as { sourceId: number; family: string; values: { close: number } }[];
  assert.equal(cands.length, 2, "candidates 全集（原值并列，不取均值不删改）");
  assert.deepEqual(
    cands.map((c) => c.values.close).sort((a, b) => a - b),
    [10.2, 10.21],
    "两侧原值都在",
  );
  assert.ok("close" in (JSON.parse(row.tolerance) as Record<string, number>), "tolerance 在");
  assert.ok("close" in (JSON.parse(row.delta) as Record<string, number>), "delta 在");
  assert.equal(row.status, "open");
  assert.equal(row.resolution, null);

  // 对账不改修订链：旧批次零改动（不删不改）
  const revAfter = db.prepare("SELECT * FROM raw_revision ORDER BY id").all();
  assert.deepEqual(revAfter, revBefore, "对账落冲突不触碰修订链");
  db.close();
});

// ---------------------------------------------------------------------------
// E2E-3 503 → 熔断 → 缓存标注降级 → 试探恢复 → 新批次重验不改旧批次（C05-3 经网关）
// ---------------------------------------------------------------------------

test("T05-D C05-E2E-3：成功批次→503×3 熔断→缓存标注降级→单请求试探+两轮质量通过恢复→新批次重验落修订，旧批次零改动", async () => {
  const db = freshDb();
  // 源 A = v11 真登记 tencent-tx（family tencent）；源 B = e2e tushare（family tushare）
  const idA = seedIdOf(db, "tencent-tx", "daily-kline");
  const idB = addRegistryRow(db, { provider: "e2e-tushare", family: "tushare", domain: "daily-kline" });
  let clock = FIXED_NOW_MS;
  const gw = createSourceGateway({ db, now: () => clock, sleepImpl: async () => {} }); // 退避不真睡
  const kwA = { provider: "tencent-tx", domain: "daily-kline", instrumentId: INSTR, adjust: "none", schemaVersion: "contract-v1" } as const;
  const kwB = { provider: "e2e-tushare", domain: "daily-kline", instrumentId: INSTR, adjust: "none", schemaVersion: "contract-v1" } as const;

  // —— 旧批次（12-17）：两源 9.90 vs 9.95 → 冲突落库 ——
  const oldA = await gw.fetchCached({ ...kwA, asOf: D_OLD, exec: okExec({ close: 9.9 }) });
  const oldB = await gw.fetchCached({ ...kwB, asOf: D_OLD, exec: okExec({ close: 9.95 }) });
  const [oldVerdict] = await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: INSTR,
    eventAt: D_OLD,
    now: FIXED_NOW,
    tick: TICK,
    candidates: [cand(idA, "tencent", D_OLD, oldA), cand(idB, "tushare", D_OLD, oldB)],
  });
  assert.ok(oldVerdict.conflict, "前置：旧批次差 5 分 → 冲突落库");
  const oldConflictBefore = db.prepare("SELECT * FROM conflict WHERE id = ?").get(oldVerdict.conflict!.id);
  const oldRevBefore = db.prepare("SELECT * FROM raw_revision WHERE event_at = ? ORDER BY id").all(D_OLD);
  assert.equal(oldRevBefore.length, 2, "前置：旧批次两行修订");

  // —— 成功批次（12-18 首取）：A=10.20 建缓存与修订链（503 降级的缓存来源）——
  const ok1 = await gw.fetchCached({ ...kwA, asOf: D_NEW, exec: okExec({ close: 10.2 }) });
  assert.equal(ok1.revisionAction, "inserted", "成功批次落修订");

  // —— 503×3（每次取数含网关重试）→ 连续三败 → 熔断 cooldown ——
  let upstreamCalls = 2; // 旧批次两源各一次成功调用
  const failExec = async (): Promise<GatewayResponse> => {
    upstreamCalls += 1;
    return resp(503, { reason: "upstream 503" });
  };
  for (let i = 0; i < 3; i++) {
    const r = await gw.fetchCached({ ...kwA, asOf: D_NEW, exec: failExec });
    assert.equal(r.ok, true, "有缓存 → 降级仍返回缓存内容（不虚造不炸调用方）");
    assert.equal(r.cache, "hit-degraded", "失败降级必须显式标注缓存命中");
    assert.equal((r.data as { close: number }).close, 10.2, "降级返回同日缓存内容（不跨 asOf 回退昨日值）");
    clock += 1000;
  }
  assert.equal(gw.state("tencent-tx:daily-kline"), "cooldown", "连续三次失败 → 停 60 秒");

  // —— 熔断期 fetchCached 不打源，直接缓存标注降级（05：熔断期取数走缓存标注降级）——
  const callsAtCooldown = upstreamCalls;
  const rC = await gw.fetchCached({ ...kwA, asOf: D_NEW, exec: failExec });
  assert.equal(upstreamCalls, callsAtCooldown, "熔断期 fetchCached 不得打源（恢复语义：停 60 秒硬节流）");
  assert.equal(rC.ok, true);
  assert.equal(rC.degraded, true, "熔断期返回必须带降级标注");
  assert.equal(rC.cache, "hit-degraded", "熔断期返回已标注缓存");
  assert.equal((rC.data as { close: number }).close, 10.2, "熔断期缓存内容=成功批次值（不虚造新值）");

  // —— 冷却期满：单请求试探 → probing → 两轮连续质量通过（经取数数据路径回填）→ active ——
  clock += 61_000;
  assert.equal(gw.tryProbe("tencent-tx:daily-kline"), true, "冷却期满放行单请求试探");
  const rProbe = await gw.fetch({ ...kwA, asOf: D_NEW, probe: true, exec: okExec({ close: 10.3 }) });
  assert.equal(rProbe.ok, true, "试探成功（单请求；上游恢复给出新内容）");
  gw.recordProbeResult("tencent-tx:daily-kline", true);
  assert.equal(gw.state("tencent-tx:daily-kline"), "probing", "试探通过 → 两轮质量验证");
  const q1 = await gw.fetchCached({ ...kwA, asOf: D_NEW, exec: okExec({ close: 10.3 }) });
  assert.equal(q1.ok, true);
  assert.equal(q1.revisionAction, "superseded", "恢复后新内容追加修订并标记前版（增量补齐，禁覆盖）");
  assert.equal(gw.state("tencent-tx:daily-kline"), "probing", "一轮质量通过仍需第二轮");
  const q2 = await gw.fetchCached({ ...kwA, asOf: D_NEW, exec: okExec({ close: 10.3 }) });
  assert.equal(q2.ok, true);
  assert.equal(q2.revisionAction, "unchanged", "同内容只更新最后检查时间，不重复追加");
  assert.equal(gw.state("tencent-tx:daily-kline"), "active", "两轮连续质量通过 → 恢复 active（恢复≠改绿灯）");

  // —— 新批次（12-18）重验：B 源同取 10.30 → 一致无新冲突 ——
  const qB = await gw.fetchCached({ ...kwB, asOf: D_NEW, exec: okExec({ close: 10.3 }) });
  assert.equal(qB.revisionAction, "inserted");
  const [newVerdict] = await reconcileDomain({
    db,
    domain: "close_ohlc",
    instrumentId: INSTR,
    eventAt: D_NEW,
    now: FIXED_NOW,
    tick: TICK,
    candidates: [cand(idA, "tencent", D_NEW, q1), cand(idB, "tushare", D_NEW, qB)],
  });
  assert.equal(newVerdict.conflict, undefined, "新批次两源一致 → 无冲突");
  assert.equal(newVerdict.researchAllowed, true);

  // —— 旧批次零改动：conflict 行与旧修订行逐字节不变（不删不改不覆盖）——
  const oldConflictAfter = db.prepare("SELECT * FROM conflict WHERE id = ?").get(oldVerdict.conflict!.id);
  assert.deepEqual(oldConflictAfter, oldConflictBefore, "旧批次 conflict 行逐字节不变（不删不改）");
  const oldRevAfter = db.prepare("SELECT * FROM raw_revision WHERE event_at = ? ORDER BY id").all(D_OLD);
  assert.deepEqual(oldRevAfter, oldRevBefore, "旧批次修订行逐字节不变（asOf 隔离：新批次不触碰旧链）");
  db.close();
});

// ---------------------------------------------------------------------------
// G5d 回归：asOf（历史时点）参与修订链行选取（05 条款 4 缓存键隔离历史时点）
// ---------------------------------------------------------------------------

test("T05-D G5d：不同 asOf 修订互不覆盖——今日落修订不得标记昨日行为前版；失败缓存回退不得跨 asOf 回昨日载荷", async () => {
  const db = freshDb();
  const gw = createSourceGateway({ db, now: () => FIXED_NOW_MS, sleepImpl: async () => {} }); // 退避不真睡
  const kw = { provider: "tencent-tx", domain: "daily-kline", instrumentId: INSTR, adjust: "none", schemaVersion: "contract-v1" } as const;

  // 昨日（12-17）与今日（12-18）各自落修订
  const rOld = await gw.fetchCached({ ...kw, asOf: D_OLD, exec: okExec({ close: 9.9 }) });
  assert.equal(rOld.revisionAction, "inserted");
  const rNew = await gw.fetchCached({ ...kw, asOf: D_NEW, exec: okExec({ close: 10.2 }) });
  assert.equal(rNew.revisionAction, "inserted", "新 asOf 首取是 inserted（不得因昨日行存在而误标 superseded）");
  assert.notEqual(rNew.rawId, rOld.rawId, "两 asOf 两行修订");
  const oldRow = db.prepare("SELECT superseded_at FROM raw_revision WHERE id = ?").get(rOld.rawId) as { superseded_at: string | null };
  assert.equal(oldRow.superseded_at, null, "昨日行不得被今日落修订误标前版（跨 asOf 污染）");

  // 今日取数失败 → 缓存回退必须给今日内容（不给昨日 9.9——历史时点隔离）
  const r503 = await gw.fetchCached({ ...kw, asOf: D_NEW, exec: okExec2(503, { reason: "down" }) });
  assert.equal(r503.cache, "hit-degraded");
  assert.equal((r503.data as { close: number }).close, 10.2, "失败缓存回退按 asOf 取同日内容");
  db.close();
});

/** 503 响应（独立小助手：避免与 okExec 混用） */
function okExec2(status: number, body: unknown) {
  return async (): Promise<GatewayResponse> => resp(status, body);
}
