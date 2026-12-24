/**
 * S1-T10：跟踪与复盘（A10 tracking 分母口径）——失败测试先行
 * ================================
 * 先红后绿：本文件在 trackingBatchQuery / backfillTrackerReturns 停牌语义 /
 * signal_tracker 批次引用列（v14）实现前应红；实现后全绿。
 * 全部 :memory: / os.tmpdir() 夹具，hermetic（隔离库、无网络）。
 *
 * 依据（任务书 §1/§3；E12 证据；C10 口径）：
 * - C10 主场景：3 候选 2 完成 T+1、1 完成 T+5 → 各期限独立分母（t1 分母=2、t5 分母=1；
 *   仅已回填进入各自分母）；A10 输出 eligibleN（应回填数）/ filledN（已回填数）分离；
 * - 停牌不顺延：第 5 个市场交易日停牌 → T+5 留空 null + missingReason，不取第 6 日
 *   （E12：「第 N 根 K 线」≠「第 N 个市场交易日」）；
 * - 旧批次不重计：按批次/版本隔离分母——新批次（新 job）不覆盖旧批次分母；
 * - 排除离场和拦截：只有 buy 候选进跟踪分母（exit/blocked 不进）；
 * - 市场日 vs K 行口径标注：统计口径显式标注（denominatorBasis）。
 *
 * 破坏矩阵（注入点 = 红转绿实现入口；详见 scratch/evidence/t10-red-index.md）：
 * | 用例 | 注入点 | 破坏方式 |
 * |---|---|---|
 * | C10 主场景 | signal-tracker.ts trackingBatchQuery（分母聚合） | 分母混杂（全部候选进两个分母 / 单一分母共用） |
 * | 停牌不顺延 | signal-tracker.ts closeOnMarketDay / backfillTrackerReturns（市场日定位） | 取第 N 根 K 线顺延到第 6 日（停牌被吞） |
 * | 旧批次不重计 | signal-tracker.ts trackingBatchQuery（jobId/revisionId 过滤） | 全表聚合跨批次污染旧分母 |
 * | 排除离场拦截 | signal-tracker.ts 登记（judgement==='buy' 过滤）+ 分母（status） | exit/blocked 行进分母 |
 * | A10 schema | src/server/trackingRoutes.ts（信封规范） | 非 v2 信封 / 缺 eligibleN/filledN |
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import {
  ensureJobsForRun,
  claimJob,
  commitJobEvents,
} from "../src/server/scanJobs.ts";
import {
  registerSignalsFromJobEvents,
  closeOnMarketDay,
  backfillTrackerReturns,
} from "../src/server/signal-tracker.ts";

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

const D = "2026-12-16"; // 信号日（周三）
const NOW = "2026-12-16T08:00:00.000Z";

/** 插入 kline_day（date 显式给定；缺行=停牌场景由调用方控制） */
function seedKline(code: string, date: string, close: number): void {
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(code, date, close, close, close * 0.995, close, 10000, "test", NOW);
}

/**
 * 建一个 job 并提交若干 candidate 事件（buy/exit）与 blocked 事件，然后按事件认领登记。
 * 返回根 jobId。raw_event_json 含 close/riskDowngraded（与 scan.ts 留痕形态一致）。
 * 同库多次调用：每次用递增 jobType 造新 runKey → 新 job（模拟「新批次」；同 runKey 会幂等返回原 job），
 * 并用不同 workerId 避免租约 409。同 (jobId,事件) 重复投递幂等由 T03-B 保证。
 */
let t10JobTypeSeq = 0;
function seedJobWithCandidates(
  date: string,
  candidates: { code: string; judgement: string; close?: number | null; riskDowngraded?: boolean }[],
  opts: { revisionId?: number } = {},
): number {
  void opts;
  const db = getDb();
  t10JobTypeSeq += 1;
  const jobs = ensureJobsForRun(db, date, ["ma_cross"], { now: NOW, jobType: `scan-t10-${t10JobTypeSeq}` });
  const job = jobs.get("ma_cross")!;
  const workerId = `worker-t10-${t10JobTypeSeq}`;
  const claimed = claimJob(db, job.id, workerId, NOW) ?? job;
  const events = candidates.map((c) => ({
    code: c.code,
    eventType: (c.judgement === "blocked" ? "blocked" : "candidate") as "candidate" | "blocked",
    outcome: (c.judgement === "blocked" ? "missing" : "evaluated") as "missing" | "evaluated",
    judgement: c.judgement === "blocked" ? null : c.judgement,
    reason: c.judgement === "blocked" ? "预热不足：数据不足不判定" : null,
    rawEventJson:
      c.judgement === "blocked"
        ? null
        : JSON.stringify({ type: c.judgement, close: c.close ?? null, riskDowngraded: c.riskDowngraded === true }),
  }));
  commitJobEvents(
    db,
    claimed,
    workerId,
    events,
    { planned: candidates.length, excluded: 0, evaluated: candidates.length, missing: 0, failed: 0 },
    { now: NOW },
  );
  registerSignalsFromJobEvents(date, job.id);
  return job.id;
}

/** 直插跟踪行（精确控制批次引用与回填态） */
function seedTrackerRow(
  code: string,
  signalDate: string,
  opts: {
    strategy?: string;
    triggerPrice?: number | null;
    missing?: boolean;
    riskDowngraded?: boolean;
    jobId?: number | null;
    revisionId?: number | null;
    snapshotId?: string | null;
    t1?: number | null;
    t5?: number | null;
  } = {},
): number {
  const res = getDb()
    .prepare(
      `INSERT INTO signal_tracker
         (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
          risk_downgraded, status, t1_return, t5_return, batch_job_id, revision_id, snapshot_id, created_at, updated_at)
       VALUES (?, ?, ?, 'buy', ?, ?, ?, 'tracking', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      code,
      opts.strategy ?? "ma_cross",
      signalDate,
      opts.missing || opts.triggerPrice == null ? null : (opts.triggerPrice as number),
      opts.missing || opts.triggerPrice == null ? 1 : 0,
      opts.riskDowngraded ? 1 : 0,
      opts.t1 ?? null,
      opts.t5 ?? null,
      opts.jobId ?? null,
      opts.revisionId ?? null,
      opts.snapshotId ?? null,
      NOW,
      NOW,
    );
  return Number(res.lastInsertRowid);
}

// ---------------------------------------------------------------------------
// C10 主场景：各期限独立分母（先红：现实现无 eligibleN/filledN，分母混杂）
// ---------------------------------------------------------------------------

test("T10 C10 主场景：3 候选 2 完成 T+1、1 完成 T+5 → 分母 t1=2 / t5=1（各期限独立，仅已回填进入）", async () => {
  freshDb();
  const db = getDb();
  // 三个 buy 候选（同日同策略），触发价均为 10
  seedJobWithCandidates(D, [
    { code: "SH600001", judgement: "buy", close: 10 },
    { code: "SH600002", judgement: "buy", close: 10 },
    { code: "SH600003", judgement: "buy", close: 10 },
  ]);
  // 后续市场日 K 线齐备（12-17/18/21/22/23 五个市场日）
  const days = ["2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22", "2026-12-23"];
  for (const code of ["SH600001", "SH600002", "SH600003"]) {
    days.forEach((d, i) => seedKline(code, d, 10 + i + 1));
  }
  // 手工模拟回填结果（批次分母统计的输入，不依赖回填实现）：
  // 候选1：T+1 与 T+5 都已回填；候选2：仅 T+1；候选3：两者皆 null
  db.prepare("UPDATE signal_tracker SET t1_return = 5,  t5_return = 25 WHERE code = 'SH600001'").run();
  db.prepare("UPDATE signal_tracker SET t1_return = -2, t5_return = NULL WHERE code = 'SH600002'").run();

  const { trackingBatchQuery } = await import("../src/server/signal-tracker.ts");
  const r = trackingBatchQuery({});
  assert.equal(r.records.length, 3, "三条 buy 候选全部在跟踪清单");
  // 分母口径（C10）：各期限独立、仅已回填进入各自分母
  assert.equal(r.eligibleN, 3, "应回填数 = 登记在册 buy 候选数（3）");
  assert.equal(r.filledN.t1, 2, "T+1 已回填数 = 2（分母 2）");
  assert.equal(r.filledN.t5, 1, "T+5 已回填数 = 1（分母 1）");
  // 胜率：T+1 已回填 2 条（+5%/-2%）→ 1 胜 1 负 = 50%；T+5 已回填 1 条（+25%）→ 100%
  assert.equal(r.t1WinRate, 50);
  assert.equal(r.t5WinRate, 100);
  assert.ok(r.denominatorBasis, "统计口径显式标注（市场日或 K 行）");
  closeDb();
});

// ---------------------------------------------------------------------------
// 停牌不顺延：第 5 个市场交易日停牌 → T+5 null + missingReason，不取第 6 日
// ---------------------------------------------------------------------------

test("T10 停牌不顺延：第 5 个市场交易日停牌 → T+5 null + missingReason，不取第 6 日", () => {
  freshDb();
  const db = getDb();
  // 信号日 2026-12-16（周三）；后续市场日：12-17(四)/18(五)/21(一)/22(二)/23(三)/24(四)
  // 停牌：12-23（第 5 个市场交易日）无 K 线；12-24 有 K 线
  seedKline("SH600519", "2026-12-17", 11);
  seedKline("SH600519", "2026-12-18", 12);
  seedKline("SH600519", "2026-12-21", 12);
  seedKline("SH600519", "2026-12-22", 13);
  // 12-23 停牌（无 K 线）
  seedKline("SH600519", "2026-12-24", 14);
  // T+5 应定位 12-23（第 5 个市场交易日）→ 无 K 线 → null + missingReason，绝不取 12-24
  const t5 = closeOnMarketDay("SH600519", D, 5);
  assert.equal(t5, null, "第 5 个市场交易日停牌 → null（不取第 6 日）");
  const t1 = closeOnMarketDay("SH600519", D, 1);
  assert.ok(t1 && t1.date === "2026-12-17", "T+1 正常（第 1 个市场日有 K 线）");
  // 回填后行级标注：t5_return null + t5_missing_reason 可见
  const id = seedTrackerRow("SH600519", D, { triggerPrice: 10 });
  backfillTrackerReturns();
  const row = db.prepare("SELECT * FROM signal_tracker WHERE id = ?").get(id) as Record<string, unknown>;
  assert.equal(row.t5_return, null, "T+5 留空");
  assert.ok(
    (row.t5_missing_reason as string | null) == null || typeof row.t5_missing_reason === "string",
    "missing_reason 列可查询",
  );
  assert.ok(
    row.t5_missing_reason != null && String(row.t5_missing_reason).length > 0,
    "停牌缺价必须带 missingReason（不静默）",
  );
  assert.equal(row.status, "tracking", "T+5 未回填保持 tracking（不虚结算）");
  closeDb();
});

// ---------------------------------------------------------------------------
// 旧批次不重计：新批次后旧批次分母不变（批次/版本隔离）
// ---------------------------------------------------------------------------

test("T10 旧批次不重计：新批次（新 job）登记后，旧批次分母/统计不变", async () => {
  freshDb();
  const db = getDb();
  // 旧批次：2 候选，都回填 T+1
  const job1 = seedJobWithCandidates(D, [
    { code: "SH600001", judgement: "buy", close: 10 },
    { code: "SH600002", judgement: "buy", close: 10 },
  ]);
  db.prepare(`UPDATE signal_tracker SET t1_return = 5, t5_return = 20 WHERE batch_job_id IS NOT NULL`).run();

  const { trackingBatchQuery } = await import("../src/server/signal-tracker.ts");
  const before = trackingBatchQuery({ jobId: job1 });
  assert.equal(before.filledN.t1, 2);

  // 新批次（新 job）：1 候选（不同代码），T+1 未回填
  const job2 = seedJobWithCandidates(D, [{ code: "SZ000001", judgement: "buy", close: 9 }]);

  // 旧批次分母不变：仍 2/2；未被新批次污染
  const afterOld = trackingBatchQuery({ jobId: job1 });
  assert.equal(afterOld.records.length, 2, "旧批次记录数不变");
  assert.equal(afterOld.filledN.t1, 2, "旧批次 T+1 分母仍 2（不重计）");
  assert.equal(afterOld.eligibleN, 2, "旧批次应回填数仍 2");
  // 新批次独立分母：1 候选 0 回填
  const afterNew = trackingBatchQuery({ jobId: job2 });
  assert.equal(afterNew.records.length, 1, "新批次记录独立");
  assert.equal(afterNew.eligibleN, 1, "新批次应回填 1");
  assert.equal(afterNew.filledN.t1, 0, "新批次已回填 0");
  // 全局视图（无过滤）= 两批次合计 3 条
  assert.equal(trackingBatchQuery({}).records.length, 3, "无过滤时可见全部批次");
  closeDb();
});

// ---------------------------------------------------------------------------
// 排除离场和拦截：只有 buy 候选进跟踪分母
// ---------------------------------------------------------------------------

test("T10 排除离场拦截：exit/blocked 信号不进跟踪也不进分母，只有 buy 进", async () => {
  freshDb();
  const db = getDb();
  seedJobWithCandidates(D, [
    { code: "SH600001", judgement: "buy", close: 10 },
    { code: "SH600004", judgement: "exit", close: 9 }, // 离场信号
    { code: "SH600005", judgement: "blocked" }, // 被拦截（blocked 事件）
    { code: "SH600006", judgement: "buy", close: 10, riskDowngraded: true }, // 风控降级仍是 buy 候选
  ]);
  const { trackingBatchQuery } = await import("../src/server/signal-tracker.ts");
  const r = trackingBatchQuery({});
  const codes = r.records.map((x: { code: string }) => x.code).sort();
  assert.deepEqual(codes, ["SH600001", "SH600006"], "只有 buy 候选进跟踪（exit/blocked 排除）");
  assert.equal(r.eligibleN, 2, "分母只含 buy 候选（2）");
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM signal_tracker").get() as { n: number }).n,
    2,
    "exit/blocked 不入 signal_tracker",
  );
  closeDb();
});

// ---------------------------------------------------------------------------
// 版本引用可追溯：登记行绑定 revisionId/snapshotId（T03-B 延续）
// ---------------------------------------------------------------------------

test("T10 版本引用可追溯：跟踪行带 batch_job_id/revision_id/snapshot_id，按 revisionId 可过滤", async () => {
  freshDb();
  const db = getDb();
  const jobId = seedJobWithCandidates(D, [{ code: "SH600001", judgement: "buy", close: 10 }]);
  const rev = db
    .prepare("SELECT strategy_revision_id AS r FROM job WHERE id = ?")
    .get(jobId) as { r: number };
  const row = db
    .prepare("SELECT batch_job_id, revision_id, snapshot_id FROM signal_tracker LIMIT 1")
    .get() as Record<string, unknown>;
  assert.equal(row.batch_job_id, jobId, "批次引用可追溯");
  assert.equal(row.revision_id, rev.r, "修订引用与 job 一致（裁定⑤延续）");
  assert.ok(row.snapshot_id != null, "快照引用可追溯");
  const { trackingBatchQuery } = await import("../src/server/signal-tracker.ts");
  const byRev = trackingBatchQuery({ revisionId: rev.r });
  assert.equal(byRev.records.length, 1, "按 revisionId 过滤可查");
  const byNone = trackingBatchQuery({ revisionId: rev.r + 999 });
  assert.equal(byNone.records.length, 0, "不存在的修订 → 空集");
  closeDb();
});

// ---------------------------------------------------------------------------
// A10 API：GET /api/v2/tracking 信封规范 + t1Date/t5Date + 缺价保留 null
// ---------------------------------------------------------------------------

test("T10 A10 API：GET /api/v2/tracking 信封规范（records/t1Date/t5Date/eligibleN/filledN）", async () => {
  freshDb();
  const db = getDb();
  seedJobWithCandidates(D, [
    { code: "SH600001", judgement: "buy", close: 10 },
    { code: "SH600002", judgement: "buy", close: null }, // 缺价：trigger_price_missing=1
  ]);
  // 候选1 回填 T+1（12-17 收盘 11 → +10%）
  db.prepare(
    "UPDATE signal_tracker SET t1_return = 10, t1_date = '2026-12-17' WHERE code = 'SH600001'",
  ).run();

  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const res = await fetch(`${base}/api/v2/tracking`);
    assert.equal(res.status, 200, "A10 端点可达");
    const body = (await res.json()) as {
      ok?: boolean;
      degraded?: boolean;
      reason?: string | null;
      traceId?: string | null;
      data?: {
        records: { code: string; t1Return: number | null; t5Return: number | null; missingReason: string | null }[];
        t1Date: string | null;
        t5Date: string | null;
        eligibleN: number;
        filledN: { t1: number; t5: number };
        denominatorBasis: string;
      };
    };
    assert.equal(body.ok, true, "v2 信封 ok");
    assert.equal(typeof body.degraded, "boolean", "v2 信封 degraded");
    assert.ok("reason" in (body as Record<string, unknown>), "v2 信封 reason 字段在");
    assert.ok(body.data, "v2 信封 data");
    assert.equal(body.data!.records.length, 2);
    assert.equal(body.data!.eligibleN, 2, "应回填数 = 2（buy 候选）");
    assert.equal(body.data!.filledN!.t1, 1, "T+1 已回填 1");
    assert.equal(body.data!.filledN!.t5, 0, "T+5 未回填 0");
    assert.equal(body.data!.t1Date, "2026-12-17", "t1Date = T+1 市场日");
    assert.equal(body.data!.t5Date, null, "t5Date 未回填为 null（不虚造）");
    // 缺价保留 null 与 missingReason，不推移日期
    const missing = body.data!.records.find((x) => x.code === "SH600002");
    assert.ok(missing, "缺价行仍在 records");
    assert.equal(missing!.t1Return, null, "缺价行 T+1 保留 null");
    assert.ok(
      missing!.missingReason == null || typeof missing!.missingReason === "string",
      "missingReason 字段在行级",
    );
    assert.ok(body.data!.denominatorBasis.includes("市场日") || body.data!.denominatorBasis.includes("K行"),
      "统计口径显式标注（市场日或 K 行）");
  } finally {
    server.close();
  }
  closeDb();
});

test("T10 A10 API：jobId/revisionId/cursor/type 参数生效 + 非法值 400", async () => {
  freshDb();
  const db = getDb();
  const job1 = seedJobWithCandidates(D, [{ code: "SH600001", judgement: "buy", close: 10 }]);
  seedJobWithCandidates(D, [{ code: "SH600002", judgement: "buy", close: 10 }]);

  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const r1 = await fetch(`${base}/api/v2/tracking?jobId=${job1}`);
    const b1 = (await r1.json()) as { data?: { records: unknown[]; eligibleN: number } };
    assert.equal(r1.status, 200);
    assert.equal(b1.data!.records.length, 1, "jobId 过滤生效");
    assert.equal(b1.data!.eligibleN, 1);

    const r2 = await fetch(`${base}/api/v2/tracking?type=buy`);
    const b2 = (await r2.json()) as { data?: { records: unknown[] } };
    assert.equal(r2.status, 200);
    assert.equal(b2.data!.records.length, 2, "type=buy 全量");

    // cursor 分页：limit=1 → nextCursor 非空，翻页到第 2 条
    const r3 = await fetch(`${base}/api/v2/tracking?limit=1`);
    const b3 = (await r3.json()) as { data?: { records: unknown[]; cursor: string | null } };
    assert.equal(r3.status, 200);
    assert.equal(b3.data!.records.length, 1, "limit=1 裁剪");
    if (b3.data!.cursor) {
      const r4 = await fetch(`${base}/api/v2/tracking?cursor=${encodeURIComponent(b3.data!.cursor)}&limit=10`);
      const b4 = (await r4.json()) as { data?: { records: unknown[] } };
      assert.equal(b4.data!.records.length, 1, "cursor 翻页取到剩余 1 条");
    }

    const rBad = await fetch(`${base}/api/v2/tracking?jobId=abc`);
    assert.equal(rBad.status, 400, "非法 jobId → 400 INVALID_JOB_ID");
    const rBad2 = await fetch(`${base}/api/v2/tracking?cursor=x9`);
    assert.equal(rBad2.status, 400, "非法 cursor → 400 INVALID_CURSOR");
    const rBad3 = await fetch(`${base}/api/v2/tracking?type=!!`);
    assert.equal(rBad3.status, 400, "非法 type → 400");
  } finally {
    server.close();
  }
  closeDb();
});
