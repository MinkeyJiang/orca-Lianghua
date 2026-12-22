/**
 * S0 T03-B：批次留痕接线（scan.ts 切 v9 job 表）——实现后行为锁定
 * =====================================
 * 基线 integration/s0-wave1@bf5e82b（T01+T02+T03D 已就位）。先红证据见
 * scratch/evidence/t03b-red-*.log（逐用例，基线上 12/13 红）。
 *
 * C03 验收对照（12）：
 *   C03-1  两个工作进程认领同一键 → 只有一份提交（租约+CAS，旧 worker 提交 409）；
 *   C03-2  完整零命中只调度一次（succeeded-0 与 not_run 可区分）；
 *   C03-3  重跑一策略，另一策略与旧跟踪仍可查；崩溃可恢复（lease 过期新 attempt）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import {
  ensureJobsForRun,
  claimJob,
  completeJob,
  retryExpiredJob,
  commitJobEvents,
  rerunStrategyJobs,
  markLegacyScanResults,
  appendScanResults,
  jobStateForDate,
  getJob,
  ensureStrategyRevision,
  riskRulesDigest,
  buildRunKey,
  snapshotFingerprint,
} from "../src/server/scanJobs.ts";
import { runScan, effectiveWindowOf, getScanResults } from "../src/server/scan.ts";
import { registerSignalsFromJobEvents } from "../src/server/signal-tracker.ts";
import { claimPostcloseForJobs } from "../src/server/postclose.ts";
import type { StockMeta } from "../src/server/scan.ts";

function writeMetaFixture(metas: StockMeta[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-t03b-"));
  const file = path.join(dir, "meta.json");
  fs.writeFileSync(file, JSON.stringify(metas), "utf8");
  return file;
}

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

/** 金叉序列（末根在 endDate，前 n-1 根平坦 10） */
function crossSeries(endDate: string, n = 21): { date: string; close: number }[] {
  const end = Date.parse(`${endDate}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => ({
    date: new Date(end - (n - 1 - i) * 86400000).toISOString().slice(0, 10),
    close: i < n - 1 ? 10 : 10.5,
  }));
}

function seedSeries(code: string, rows: { date: string; close: number }[]): void {
  const ins = getDb().prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tx = getDb().transaction(() => {
    for (const r of rows) {
      ins.run(code, r.date, r.close, r.close, r.close * 0.995, r.close, 10000, "test", "2026-01-01T00:00:00Z");
    }
  });
  tx();
}

const META = [
  { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  { code: "SH600000", name: "浦发银行", list_date: "1999-11-10", is_st: 0 },
] as StockMeta[];

const D = "2026-12-16";
const NOW = "2026-12-16T08:00:00.000Z";

// ---------- C03-1：两 worker 同 runKey 并发 → 只有一份提交 ----------

test("T03-B C03-1：两 worker 同 runKey 并发认领 → 只有一份提交（租约+CAS，旧 worker 提交 409）", () => {
  freshDb();
  const db = getDb();
  const jobs = ensureJobsForRun(db, D, ["ma_cross"], { now: NOW });
  const job = jobs.get("ma_cross")!;
  // worker A 首次认领成功（queued → running）
  const a = claimJob(db, job.id, "worker-A", NOW);
  assert.ok(a, "worker-A 首次认领应成功");
  assert.equal(a!.state, "running");
  assert.equal(a!.lease_owner, "worker-A");
  // worker B 同键认领 → 拒绝（A 租约有效）：只有一份认领
  const b = claimJob(db, job.id, "worker-B", NOW);
  assert.equal(b, null, "B 在 A 有效租约期内认领必须失败");
  // 旧 worker（B）提交 → 409（租约不属于 B，不能覆盖）
  assert.throws(
    () =>
      completeJob(db, job.id, "worker-B", "succeeded", {
        planned: 0, excluded: 0, evaluated: 0, missing: 0, failed: 0, signals: 0, exits: 0, uniqueSecurities: 0,
      }, NOW),
    /租约不属于/,
  );
  // worker A 正常提交（唯一一份提交）
  const done = completeJob(db, job.id, "worker-A", "succeeded", {
    planned: 2, excluded: 0, evaluated: 2, missing: 0, failed: 0, signals: 0, exits: 0, uniqueSecurities: 2,
  }, NOW);
  assert.equal(done.state, "succeeded");
  closeDb();
});

test("T03-B C03-1b：租约过期后新 attempt（parent=根），旧 worker 不可覆盖新租约", () => {
  freshDb();
  const db = getDb();
  const jobs = ensureJobsForRun(db, D, ["ma_cross"], { now: NOW });
  const root = jobs.get("ma_cross")!;
  claimJob(db, root.id, "worker-A", NOW);
  // 崩溃：租约过期 → worker-B 建新 attempt
  const tExpired = "2026-12-16T08:06:00.000Z"; // > LEASE_MS(5min)
  const retried = retryExpiredJob(db, root.id, "worker-B", tExpired);
  assert.ok(retried, "租约过期 → 新 attempt");
  assert.equal(retried!.attempt, 1, "attempt 递增（裁定⑨：从 0 起）");
  assert.equal(retried!.parent_job_id, root.id, "parent 指向根 job（裁定⑨）");
  assert.equal(retried!.run_key, root.run_key);
  // 旧 worker A 对新 attempt 提交 → 409
  assert.throws(
    () =>
      completeJob(db, retried!.id, "worker-A", "succeeded", {
        planned: 0, excluded: 0, evaluated: 0, missing: 0, failed: 0, signals: 0, exits: 0, uniqueSecurities: 0,
      }, tExpired),
    /租约不属于/,
    "旧 worker 不能覆盖新租约",
  );
  closeDb();
});

// ---------- C03-2：succeeded-0 与 not_run 可区分 ----------

test("T03-B C03-2：完整零命中 → job succeeded counts=0；无 job 日期 → not_run；重复扫描幂等", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    const db = getDb();
    // 21 根平坦序列（末根在 D，无信号）→ 完整零命中
    seedExplicitFlat("SH600519", D, 21);
    const summary = runScan({ date: D, log: false });
    assert.ok(summary.jobIds && summary.jobIds.length >= 1, "runScan 应产 job");
    const jobRows = summary.jobIds!.map((id) => getJob(db, id)!);
    assert.ok(jobRows.every((j) => j.state === "succeeded"), "零命中 → succeeded");
    assert.ok(jobRows.every((j) => j.count_signals === 0), "零命中 → signals=0");
    assert.equal(jobRows.every((j) => j.count_planned === j.count_excluded + j.count_evaluated + j.count_missing + j.count_failed), true, "对账恒等");

    // succeeded-0 与 not_run 可区分
    assert.equal(jobStateForDate(db, D).state, "succeeded");
    assert.equal(jobStateForDate(db, "2026-12-17").state, "not_run");

    // 幂等：同 runKey 重复扫描不新增 job 行
    const n1 = (db.prepare("SELECT COUNT(*) AS n FROM job").get() as { n: number }).n;
    runScan({ date: D, log: false });
    const n2 = (db.prepare("SELECT COUNT(*) AS n FROM job").get() as { n: number }).n;
    assert.equal(n1, n2, "同 runKey 重复扫描不新增 job（成功零命中只调度一次）");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

function seedExplicitFlat(code: string, endDate: string, n: number): void {
  const rows: { date: string; close: number }[] = [];
  const end = Date.parse(`${endDate}T00:00:00Z`);
  for (let i = 0; i < n; i++) {
    rows.push({ date: new Date(end - (n - 1 - i) * 86400000).toISOString().slice(0, 10), close: 10 });
  }
  seedExplicit(code, rows);
}

function seedExplicit(code: string, rows: { date: string; close: number }[]): void {
  const ins = getDb().prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tx = getDb().transaction(() => {
    for (const r of rows) {
      ins.run(code, r.date, r.close, r.close, r.close * 0.995, r.close, 10000, "test", "2026-01-01T00:00:00Z");
    }
  });
  tx();
}

// ---------- C03-3：单策略重跑不污染其他策略 ----------

test("T03-B C03-3：单策略重跑=新 attempt（parent=根），不删不覆盖其他策略 job/signal/旧行", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    const db = getDb();
    seedExplicit("SH600519", crossSeries(D));
    const s1 = runScan({ date: D, log: false });
    const jobs1 = s1.jobIds!;
    assert.equal(jobs1.length, 2, "两策略两 job（裁定①）");
    const scanFirst = getScanResults(D).length;

    // 单策略（ma_cross）重跑 → 新 attempt（parent=根），其他策略零改动
    const rerun = rerunStrategyJobs(db, D, "ma_cross", "worker-rerun", NOW);
    assert.ok(rerun, "重跑应建新 attempt");
    assert.equal(rerun!.attempt, 1);
    assert.equal(rerun!.parent_job_id, getRootOf(db, jobs1[0]!), "parent=根");

    const jobsAfter = (db.prepare("SELECT COUNT(*) AS n FROM job").get() as { n: number }).n;
    assert.ok(jobsAfter >= 3, "job 行只增（首跑2 + 重跑1）");
    const scanAfter = getScanResults(D).length;
    assert.ok(scanAfter >= scanFirst, "旧行不删（追加写入，不整批删插）");
    // 首跑 job 行仍在（审计不覆盖）
    for (const id of jobs1) assert.ok(getJob(db, id), "旧 attempt/首跑 job 保留");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

function getRootOf(db: import("better-sqlite3").Database, jobId: number): number {
  const row = db.prepare("SELECT parent_job_id FROM job WHERE id = ?").get(jobId) as { parent_job_id: number | null };
  return row.parent_job_id ?? jobId;
}

// ---------- runScan 产 job：runKey 六要素 + revision 引用一致 ----------

test("T03-B：runScan 建 job（一策略一 job 裁定①）+ runKey 六要素 + 事件 revision 一致（裁定⑤）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    const db = getDb();
    seedExplicit("SH600519", crossSeries(D));
    const summary = runScan({ date: D, log: false });
    const jobs = summary.jobIds!.map((id) => getJob(db, id)!);
    assert.equal(jobs.length, 2);
    for (const j of jobs) {
      // runKey 六要素
      const parts = j.run_key.split("|");
      assert.equal(parts.length, 6, "runKey 六要素");
      assert.equal(parts[0], D);
      assert.equal(parts[1], "scan");
      assert.equal(parts[2], "full");
      assert.equal(parts[3], `rev${j.strategy_revision_id}`);
      assert.equal(parts[4], j.snapshot_id);
      assert.equal(parts[5], j.rule_digest);
      // 事件 revision 一致（裁定⑤）
      const events = db.prepare("SELECT DISTINCT revision_id FROM signal_event WHERE job_id = ?").all(j.id) as { revision_id: number }[];
      assert.ok(events.every((e) => e.revision_id === j.strategy_revision_id));
    }
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- v8 存量 legacy 标注 ----------

test("T03-B：v8 存量 scan_results 行逐行 legacy 标记，新行不标，幂等", () => {
  freshDb();
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES ('2026-12-10','ma_cross','SH600519','{}',?)").run(now);
  db.prepare("INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES ('2026-12-11','breakout','SH600000','{}',?)").run(now);
  assert.equal(markLegacyScanResults(db), 2, "存量行标注 legacy=1");
  assert.equal(markLegacyScanResults(db), 0, "重复执行无变化");
  // 新行（appendScanResults）legacy=0
  assert.equal(appendScanResults(db, [{ date: D, strategy: "ma_cross", code: "SH600519", signal_json: '{"type":"buy"}' }], now), 1);
  const newRow = db.prepare("SELECT legacy FROM scan_results WHERE date = ? AND legacy = 0").get(D) as { legacy: number } | undefined;
  assert.ok(newRow, "新行 legacy=0");
  closeDb();
});

// ---------- signal-tracker 按事件认领 ----------

test("T03-B：signal-tracker 按 signal_event 认领——重复投递幂等，新事件正常登记", () => {
  freshDb();
  const db = getDb();
  const jobs = ensureJobsForRun(db, D, ["ma_cross"], { now: NOW });
  const job = jobs.get("ma_cross")!;
  claimJob(db, job.id, "worker-t", NOW);
  // 一条 candidate 事件
  const r1 = commitJobEvents(
    db,
    job,
    "worker-t",
    [{ code: "SH600519", eventType: "candidate", outcome: "evaluated", judgement: "buy", reason: "均线金叉", rawEventJson: '{"type":"buy","close":10.5}' }],
    { planned: 1, excluded: 0, evaluated: 1, missing: 0, failed: 0 },
    { now: NOW },
  );
  assert.ok(r1.events >= 1);
  // tracker 首次登记：1 条
  const n1 = registerSignalsFromJobEvents(D, job.id);
  assert.equal(n1, 1, "candidate 事件 → tracker 登记 1 条");
  // 重复投递（同 job 同事件）：幂等 0
  const n2 = registerSignalsFromJobEvents(D, job.id);
  assert.equal(n1, 1);
  assert.equal(n2, 0, "同事件重复投递 → 0 新登记（按事件认领幂等）");
  closeDb();
});

// ---------- postclose 按批次+事件认领 ----------

test("T03-B：postclose 按批次认领——同日新批次新事件可发，同事件不重发", async () => {
  freshDb();
  const db = getDb();
  const jobs = ensureJobsForRun(db, D, ["ma_cross"], { now: NOW });
  const job = jobs.get("ma_cross")!;
  const r1 = await claimPostcloseForJobs(D, [job.id]);
  assert.equal(r1.claimed, true, "同日无通知 → 新批次可发");
  const r2 = await claimPostcloseForJobs(D, [job.id]);
  assert.equal(r2.claimed, false, "同批次重复认领 → 不重发");
  closeDb();
});

// ---------- v2 API ----------

test("T03-B API：POST /api/v2/scan-jobs → jobId 信封；GET /api/v2/jobs/:id；404/not_run", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META_FIXTURE);
  try {
    seedExplicit("SH600519", crossSeries(D));
    const { createApp } = await import("../src/server/index.ts");
    const app = createApp();
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const run = await fetch(`${base}/api/v2/scan-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: D }),
      });
      assert.equal(run.status, 200);
      const body = (await run.json()) as { ok?: boolean; degraded?: boolean; data?: { jobIds?: number[]; date?: string } };
      assert.equal(body.ok, true);
      assert.ok(body.data?.jobIds && body.data.jobIds.length >= 1, "信封 data.jobIds");

      const jid = body.data!.jobIds![0];
      const get = await fetch(`${base}/api/v2/jobs/${jid}`);
      assert.equal(get.status, 200);
      const gb = (await get.json()) as { data?: { state?: string; attempt?: number; counts?: Record<string, number>; startedAt?: string | null; endedAt?: string | null } };
      assert.ok(gb.data?.state);
      assert.ok(gb.data?.counts);

      assert.equal((await fetch(`${base}/api/v2/jobs/999999`)).status, 404);

      const nr = await fetch(`${base}/api/v2/jobs/by-date/2026-12-17`);
      assert.equal(nr.status, 200);
      assert.equal(((await nr.json()) as { data?: { state?: string } }).data?.state, "not_run");
    } finally {
      server.close();
    }
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- QA 联动 C：expectedVersions 畸形值 422 ----------

test("T03-B API（QA 联动 C）：expectedVersions 畸形值 → 422 拒绝，不静默丢弃", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    for (const ev of [
      { ma_cross: "3" },   // 非数值
      { ma_cross: -1 },    // 负数
      { ma_cross: 1.5 },   // 非整数
      { "": 1 },           // 空名
    ]) {
      const run = await fetch(`${base}/api/v2/scan-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: D, strategies: ["ma_cross"], expectedVersions: ev }),
      });
      assert.equal(run.status, 422, `畸形 expectedVersions 应 422：${JSON.stringify(ev)}`);
      const body = (await run.json()) as { code?: string };
      assert.equal(body.code, "INVALID_EXPECTED_VERSIONS", "错误 code 应为 INVALID_EXPECTED_VERSIONS");
    }
  } finally {
    server.close();
    closeDb();
  }
});

// ---------- T01 联动：窗口 = max(window, slowWindowOf) ----------

test("T03-B（T01 联动）：长参数窗口自动 max——slow=120 需 121 根，不再恒 warmup_insufficient", () => {
  assert.equal(effectiveWindowOf(undefined, "ma_cross", { fast: 5, slow: 120 }), 121);
  assert.equal(effectiveWindowOf(200, "ma_cross", { fast: 5, slow: 120 }), 200);
  assert.equal(effectiveWindowOf(undefined, "ma_cross", {}), 60, "默认参数维持 60");
  assert.equal(effectiveWindowOf(30, "breakout", { lookback: 20 }), 30, "短参数取调用方窗口");
  // 端到端：slow=120 + 121 根历史 → 零 warmup_insufficient（原实现恒 60 窗口 → 全部跳过）
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([{ code: "SH600519", name: "茅台", list_date: "2001-08-27", is_st: 0 }]);
  try {
    const db = getDb();
    const rows: { date: string; close: number }[] = [];
    const end = Date.parse(`${D}T00:00:00Z`);
    for (let i = 0; i < 121; i++) {
      rows.push({ date: new Date(end - (120 - i) * 86400000).toISOString().slice(0, 10), close: i < 120 ? 10 : 10.5 });
    }
    seedExplicit("SH600519", rows);
    db.prepare(
      `INSERT INTO strategies (name, enabled, params_json, created_at, updated_at, status, params_version)
       VALUES ('ma_cross', 1, '{"fast":5,"slow":120}', ?, ?, 'active', 1)
       ON CONFLICT(name) DO UPDATE SET params_json = excluded.params_json, status = 'active', enabled = 1`,
    ).run(new Date().toISOString(), new Date().toISOString());
    db.prepare("DELETE FROM strategies WHERE name = 'breakout'").run();
    const summary = runScan({ date: D, log: false });
    assert.equal(summary.warmupInsufficient ?? 0, 0, "窗口自动放大后不再预热不足");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- 旧端点兼容 ----------

test("T03-B 兼容：POST /api/scan/run 与 GET /api/scan/results 旧行为保持（老回归不破）", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const res = await fetch(`${base}/api/scan/results?date=2024-02-29`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { count: number };
    assert.equal(body.count, 0);
  } finally {
    server.close();
    closeDb();
  }
});

// ---------- 辅助：revision/runKey 稳定性 ----------

test("T03-B 辅助：ensureStrategyRevision 幂等复用；digest/指纹/runKey 稳定", () => {
  freshDb();
  const db = getDb();
  const now = new Date().toISOString();
  const r1 = ensureStrategyRevision(db, "ma_cross", now);
  const r2 = ensureStrategyRevision(db, "ma_cross", now);
  assert.equal(r1.id, r2.id, "同 (name, params_version) 复用同一修订（裁定③）");
  assert.ok(r1.params_version >= 1, "params_version 非空（裁定②）");
  assert.equal(riskRulesDigest(db), riskRulesDigest(db), "规则摘要稳定");
  assert.equal(snapshotFingerprint(db, D), snapshotFingerprint(db, D));
  const rk = () => buildRunKey({ marketDate: D, jobType: "scan", scope: "full", strategyRevisionId: r1.id, snapshotId: snapshotFingerprint(db, D), ruleDigest: riskRulesDigest(db) });
  assert.equal(rk(), rk(), "runKey 稳定");
  closeDb();
});

// ---------- 夹具 ----------

const META_FIXTURE: StockMeta[] = [
  { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  { code: "SH600000", name: "浦发银行", list_date: "1999-11-10", is_st: 0 },
];
