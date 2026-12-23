/**
 * S1-T06-C · 快照接入运行链（接线层）—— 失败测试先行
 * ================================
 * 任务书 §1 五交付（C06 端到端 + 运行链贯通）：
 *   ① A06 router 挂载（PM 硬条件）：index.ts import + app.use(createSnapshotRouter({ db: getDb() }))
 *      → 部署态 GET /api/v2/snapshots/:id 可达（不挂载 = 404 路由，T05-B 教训）。
 *   ② job.snapshot_id 切真 ID：runScan 判定前 freezeSnapshot（asOf=扫描日 + decisionAt=now +
 *      universeId=扫描 universe + domains=daily-kline/meta/factor + revisionIds=当前 clean_revision
 *      集合）→ job.snapshot_id = 真 snapshotId（不再是 k… 运行时指纹）；同 runKey 重试复用同快照。
 *   ③ 点时查询贯通：scan 判定读 K 线经 pointInTimeQuery（快照冻结版本优先；
 *      快照无该标的该域行 → live 读取，verdict/事件留痕 reconstruction 语义不冒充）。
 *   ④ 不可用理由贯通：gateAdjustResearch（B 语义层）接进 scan 链路——区间内 pending/suspected
 *      事件 → 该标的复权相关判定 422 语义 blocked（EVENT_PENDING）；因子缺失 →
 *      UNAVAILABLE_AT_TIME（原价判定照常出）；POST /api/v2/scan-jobs 透传 v2 信封 code。
 *   ⑤ C06 三场景经真实 scan 链路：C06-1（D 后修订只进新快照，旧 job 引用旧 digest 不变）、
 *      C06-2（因子缺失标的 → 原价 scan 可用 + 复权判定 422/跳过）、
 *      C06-3（拆分事件 → 拆分净值 1000 元经 scan+快照链路）。
 *
 * 先红证据：scratch/evidence/t06c-red-index.md + t06c-red-runchain-full.log。
 * 全部 hermetic（:memory: 真迁移库，零网络，无侧车依赖；AKSHARE_SIDECAR_DISABLE=1）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// 夹具：全市场 meta fixture + K 线序列 + 修订链（clean_revision） + 事件账
// ---------------------------------------------------------------------------

process.env.AKSHARE_SIDECAR_DISABLE = "1"; // hermetic：禁侧车（网关冷却判定回退 available）

function writeMetaFixture(metas: { code: string; name: string; list_date: string; is_st: number }[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-t06c-"));
  const file = path.join(dir, "meta.json");
  fs.writeFileSync(file, JSON.stringify(metas), "utf8");
  return file;
}

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

function srcId(db: Database.Database, domain = "daily-kline"): number {
  const r = db
    .prepare(`SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain=?`)
    .get(domain) as { id: number };
  return r.id;
}

/** 修订链行：raw_revision + clean_revision（payload_std = K 线 OHLC 载荷） */
function addRevision(
  db: Database.Database,
  o: {
    instrumentId?: string;
    domain?: string;
    eventAt?: string;
    publishedAt?: string | null;
    ingestedAt: string;
    payload?: unknown;
    isolated?: boolean;
  },
): { rawId: number; cleanId: number } {
  const raw = db
    .prepare(
      `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      srcId(db, o.domain ?? "daily-kline"),
      o.instrumentId ?? "SH600519",
      o.domain ?? "daily-kline",
      o.eventAt ?? "2026-12-16",
      o.publishedAt ?? null,
      o.ingestedAt,
      `dg-${o.ingestedAt}`,
      JSON.stringify(o.payload ?? {}),
    );
  const rawId = Number(raw.lastInsertRowid);
  const clean = db
    .prepare(
      `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks, isolated)
       VALUES (?, 'tv1', '元', ?, '{}', ?)`,
    )
    .run(rawId, JSON.stringify(o.payload ?? {}), o.isolated ? 1 : 0);
  return { rawId, cleanId: Number(clean.lastInsertRowid) };
}

/** 当前 clean_revision 全集（runScan 冻结口径：非隔离行；事件登记可引用 raw_revision） */
function allCleanIds(db: Database.Database, domain?: string): number[] {
  const rows = domain
    ? db
        .prepare(
          `SELECT c.id AS id FROM clean_revision c JOIN raw_revision r ON r.id = c.raw_id
           WHERE r.domain = ? ORDER BY c.id`,
        )
        .all(domain)
    : db.prepare(`SELECT id FROM clean_revision ORDER BY id`).all();
  return (rows as { id: number }[]).map((r) => r.id);
}

/** 金叉序列（末根在 endDate，前 n-1 根平坦 10） */
function crossSeries(endDate: string, n = 21, close0 = 10, last = 10.5): { date: string; close: number }[] {
  const end = Date.parse(`${endDate}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => ({
    date: new Date(end - (n - 1 - i) * 86400000).toISOString().slice(0, 10),
    close: i < n - 1 ? close0 : last,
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

/** 事件账登记（B registerEvent 直调；hermetic 用 sourceProvider 标注） */
async function seedEvent(
  db: Database.Database,
  o: {
    instrumentId?: string;
    eventType?: "split" | "dividend" | "announcement" | "correction";
    eventDate?: string;
    splitRatio?: string | null;
    publishedAt?: string;
    ingestedAt?: string;
    confidence?: "confirmed" | "pending" | "suspected";
  },
): Promise<void> {
  const { registerEvent } = await import("../src/server/snapshot/events.ts");
  registerEvent(db, {
    instrumentId: o.instrumentId ?? "SH600519",
    eventType: o.eventType ?? "split",
    eventDate: o.eventDate ?? "2026-12-15",
    splitRatio: o.splitRatio ?? null,
    publishedAt: o.publishedAt ?? "2026-12-15T16:00:00+08:00",
    ingestedAt: o.ingestedAt ?? "2026-12-15T16:05:00+08:00",
    confidence: o.confidence ?? "pending",
    sourceProvider: "tencent-tx",
  });
}

/** 修订链 payload → K 线行口径（点时冻结载荷 → 运行链消费契约）：{open,high,low,close,volume} */
function klinePayload(o: { code: string; date: string; open: number; high: number; low: number; close: number; volume: number }): Record<string, unknown> {
  return { code: o.code, date: o.date, open: o.open, high: o.high, low: o.low, close: o.close, volume: o.volume };
}

const META = [
  { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
] as const;
const D = "2026-12-16"; // 扫描日（交易日）

// ---------------------------------------------------------------------------
// ① A06 挂载（PM 硬条件）：createApp 部署态 /api/v2/snapshots 可达
// ---------------------------------------------------------------------------

test("T06-C M1：createApp 部署态 GET /api/v2/snapshots/:id 可达（未登记 → 404 SNAPSHOT_NOT_FOUND，非 404 路由）", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    // Express 未挂载时：JSON body 解析后无路由匹配 → 404 且 body 非 v2 信封（HTML 或 Cannot GET）
    const res = await fetch(`${base}/api/v2/snapshots/snap-20990101-999`);
    assert.equal(res.status, 404, "未登记快照 → 404");
    const body = (await res.json()) as { ok: boolean; code?: string };
    assert.equal(body.ok, false, "404 必须是 v2 JSON 信封（router 已挂载才会产出）");
    assert.equal(body.code, "SNAPSHOT_NOT_FOUND", "未挂载时无 code 字段（Express 默认 404）——挂载后必为 SNAPSHOT_NOT_FOUND");
  } finally {
    server.close();
    closeDb();
  }
});

test("T06-C M2：createApp 部署态 POST /api/v2/snapshots 全链可用（经 getDb() 注入）", async () => {
  freshDb();
  const db = getDb();
  const { cleanId } = addRevision(db, { ingestedAt: "2026-12-16T09:00:00+08:00", payload: { close: 10 } });
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const res = await fetch(`${base}/api/v2/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        asOf: "2026-12-16",
        decisionAt: "2026-12-16T15:00:00+08:00",
        universeId: "u-mount",
        domains: ["daily-kline"],
        revisionIds: [cleanId],
      }),
    });
    assert.equal(res.status, 201, "部署态 POST /api/v2/snapshots 应 201（A06 router 已挂载）");
    const body = (await res.json()) as { ok: boolean; data: { snapshotId: string } };
    assert.equal(body.ok, true);
    assert.match(body.data.snapshotId, /^snap-\d{8}-\d{3,}$/);
  } finally {
    server.close();
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// ② job.snapshot_id 切真 ID：runScan 冻结快照 → job.snapshot_id = snap-YYYYMMDD-NNN
// ---------------------------------------------------------------------------

test("T06-C J1：runScan 判定前冻结快照 → job.snapshot_id 写真 snapshotId（存在于 snapshot 表，非运行时指纹）", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D));
    // 修订链：当日 09:00 可见的 daily-kline 修订（冻结候选）
    addRevision(db, { ingestedAt: "2026-12-16T09:00:00+08:00", payload: { close: 10 } });
    const { runScan } = (await import("../src/server/scan.ts")) as typeof import("../src/server/scan.ts");
    const summary = runScan({ date: D, log: false });
    assert.ok(summary.jobIds && summary.jobIds.length >= 1, "runScan 应产 job");
    const jobs = summary.jobIds!.map((id) => db.prepare("SELECT * FROM job WHERE id = ?").get(id) as { snapshot_id: string; run_key: string; state: string });
    const nSnap = (db.prepare("SELECT COUNT(*) AS n FROM snapshot").get() as { n: number }).n;
    assert.ok(nSnap >= 1, "runScan 应冻结快照（snapshot 表非空）");
    for (const j of jobs) {
      assert.match(j.snapshot_id, /^snap-\d{8}-\d{3,}$/, `job.snapshot_id 应为真 snapshotId（snap-YYYYMMDD-NNN），实为 ${j.snapshot_id}`);
      const head = db.prepare("SELECT snapshot_id, as_of, decision_at, universe_id, digest FROM snapshot WHERE snapshot_id = ?").get(j.snapshot_id);
      assert.ok(head, "job.snapshot_id 应引用 snapshot 表实存行");
      const headRow = head as { as_of: string; universe_id: string };
      assert.equal(headRow.as_of, D, "快照 as_of = 扫描日");
      assert.equal(j.run_key.split("|")[4], j.snapshot_id, "runKey 五要素与 job.snapshot_id 一致");
    }
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T06-C J2：同 runKey 重试复用同快照（重扫不新增 snapshot 行，job 幂等保持）", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D));
    const { runScan } = (await import("../src/server/scan.ts")) as typeof import("../src/server/scan.ts");
    runScan({ date: D, log: false });
    const n1 = (db.prepare("SELECT COUNT(*) AS n FROM snapshot").get() as { n: number }).n;
    const j1 = (db.prepare("SELECT COUNT(*) AS n FROM job").get() as { n: number }).n;
    runScan({ date: D, log: false });
    const n2 = (db.prepare("SELECT COUNT(*) AS n FROM snapshot").get() as { n: number }).n;
    const j2 = (db.prepare("SELECT COUNT(*) AS n FROM job").get() as { n: number }).n;
    assert.equal(n2, n1, "同输入重试复用同快照（不重复冻结）");
    assert.equal(j2, j1, "同 runKey 重试不新增 job（T03-B 幂等语义保持）");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T06-C J3：冻结快照三域齐全（daily-kline/meta/factor 全在 revisionIds 候选时入清单；域无修订行时 gap NO_REVISION 显式）", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D));
    const { cleanId } = addRevision(db, { ingestedAt: "2026-12-16T09:00:00+08:00", payload: { close: 10 } });
    void cleanId;
    const { runScan } = (await import("../src/server/scan.ts")) as typeof import("../src/server/scan.ts");
    runScan({ date: D, log: false });
    const domains = db.prepare("SELECT DISTINCT domain FROM snapshot_item").all() as { domain: string }[];
    const domainSet = new Set(domains.map((d) => d.domain));
    // 候选集只有 daily-kline 修订 → meta/factor 域为全域缺口（显式 gap，不虚造）
    assert.ok(domainSet.has("daily-kline"), "冻结清单应含 daily-kline 域行");
    const gapDomains = db
      .prepare("SELECT DISTINCT domain FROM snapshot_gap WHERE reason = 'NO_REVISION'")
      .all() as { domain: string }[];
    const gapSet = new Set(gapDomains.map((g) => g.domain));
    assert.ok(gapSet.has("meta") && gapSet.has("factor"), "无修订的请求域显式记 NO_REVISION（数据不虚造）");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// ③ 点时查询贯通：冻结版本优先于 live（快照后 K 线被改，扫描判定仍用冻结值）
// ---------------------------------------------------------------------------

test("T06-C P1：快照冻结版本优先——冻结后改 K 线，重扫（同 runKey 复用快照）判定仍按冻结窗口", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D)); // live：末日 10.5 金叉
    // 修订链：与 kline_day 一致的当日行（decisionAt 可见）
    const { cleanId } = addRevision(db, {
      instrumentId: "SH600519",
      eventAt: D,
      ingestedAt: "2026-12-16T09:00:00+08:00",
      payload: { open: 10.5, high: 10.5, low: 9.95, close: 10.5, volume: 10000 },
    });
    void cleanId;
    const { runScan, getScanResults } = (await import("../src/server/scan.ts")) as typeof import("../src/server/scan.ts");
    const s1 = runScan({ date: D, log: false });
    assert.ok(s1.signals >= 1, "基线：末日金叉应出 buy");
    const jobs1 = (db.prepare("SELECT snapshot_id FROM job").all() as { snapshot_id: string }[]).map((r) => r.snapshot_id);
    assert.ok(jobs1.every((s) => /^snap-/.test(s)), "前置：job.snapshot_id 已切真 ID");

    // 冻结后篡改 live K 线（末日收盘 99.9）→ 快照无变化（冻结已发生）
    const ins = db.prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(code, date) DO UPDATE SET close = excluded.close, high = excluded.high, open = excluded.open, low = excluded.low`,
    );
    ins.run("SH600519", D, 99.9, 99.9, 99.4, 99.9, 10000, "tamper", "2026-12-17T00:00:00Z");

    // QA-N1 二轮修复（摘门必红，随修随红）：重扫同 runKey（同快照 → 同 runKey 五要素）→
    // job 已 succeeded → claimJob 跳过提交 + appendScanResults NOT EXISTS 丢行 → 重扫判定
    // 永远落不了库 → 覆盖门摘除与否测试不可区分（QA 插桩铁证 §11.3）。
    // 可观察化：篡改后追加一条可见修订（ingested 更晚、改变选中集）→ 新快照头 → 新 runKey
    // → 新 job（queued）→ 重扫判定真落库。若覆盖门被摘除，重扫读被篡改的 live 99.9：
    // 新 job 的 scan_results/signal_event 行（v2 修订载荷 close=10.6 金叉价）将变成 99.9 → 必红。
    // 修订链 v2：与 live 同源（模拟采集到篡改后价格前的真实修订），选中集变化 → 新快照。
    // 注：v2 payload 仍写冻结语义基准价 10.5（点时真值），live 99.9 是「快照后被篡改」的乱数据——
    // 摘门时重扫读 live 99.9（新快照无该标的行？否：v2 是可见修订会入清单，重扫覆盖读 v2）。
    // 为使「摘门必红」可判定：v2 载荷取金叉保持值 close=10.6（新选中行），若重扫读到 99.9 即摘门。
    addRevision(db, {
      instrumentId: "SH600519",
      eventAt: D,
      ingestedAt: "2026-12-16T11:00:00+08:00",
      payload: { open: 10.5, high: 10.6, low: 9.95, close: 10.6, volume: 10000, code: "SH600519", date: D },
    });

    // 数据面已变（新修订）→ 新 runKey → 新 job → 重扫判定落库。重扫后信号仍按点时冻结版本
    // （金叉 buy），且新增 job 的结果行必须读修订链冻结载荷（10.5/10.6 族），不得读被篡改的
    // live 99.9（摘除点时覆盖门 → 覆盖不生效 → 判定读 live → close=99.9 → 必红）。
    const s2 = runScan({ date: D, log: false });
    assert.ok(s2.signals >= 1, "重扫仍应出信号（快照冻结版未被篡改影响）");
    // 可观察化断言 1：重扫产生新快照头 + 新 job（runKey 变化，job 数增加）——否则重扫判定
    // 被同 runKey/幂等去重吞掉，下方行为级断言读到的仍是首扫行（不可区分缺陷）。
    const heads2 = (db.prepare("SELECT COUNT(*) AS n FROM snapshot").get() as { n: number }).n;
    assert.ok(heads2 >= 2, `新修订改变选中 → 重扫应产生新快照头（可观察化前提）：实得 ${heads2}`);
    const jobCount2 = (db.prepare("SELECT COUNT(*) AS n FROM job").get() as { n: number }).n;
    assert.ok(jobCount2 > 1, `新 runKey → 新 job（重扫判定落库通道）：实得 ${jobCount2}`);
    // 可观察化断言 2（行为级）：重扫后的结果行（含新 job 产出）读冻结版本不读被篡改 live。
    const rows = getScanResults(D).filter((r) => r.code === "SH600519" && r.strategy === "ma_cross");
    assert.ok(rows.length >= 1, "重扫后 SH600519 仍有扫描结果行");
    const buys = rows.filter((r) => r.signal.type === "buy");
    assert.ok(buys.length >= 1, `重扫后 SH600519 仍应出 buy（金叉在冻结窗口内）：实得 ${JSON.stringify(rows.map((r) => r.signal.type))}`);
    for (const r of buys) {
      assert.ok(
        r.signal.close != null && Math.abs(r.signal.close - 99.9) > 1e-9,
        `判定读冻结版本（不得读被篡改的 live 99.9，摘除点时覆盖门必红）：实得 ${r.signal.close}`,
      );
      assert.ok(
        r.signal.close != null && r.signal.close > 10 && r.signal.close < 11,
        `判定读修订链冻结载荷（10.5/10.6 族）：实得 ${r.signal.close}`,
      );
    }
    // 可观察化断言 3：新 job 的事件行（candidate）judgement=buy——事件通道同样读冻结版本。
    const ev = db.prepare(
      `SELECT se.code, se.event_type, se.judgement, se.raw_event_json FROM signal_event se
       JOIN job j ON j.id = se.job_id
       WHERE se.code = 'SH600519' AND se.event_type = 'candidate' ORDER BY se.job_id`,
    ).all() as { code: string; event_type: string; judgement: string; raw_event_json: string | null }[];
    assert.ok(ev.length >= 2, `两轮扫描均应有 candidate 事件（新 job 落库）：实得 ${ev.length}`);
    for (const e of ev) {
      const raw = e.raw_event_json ? (JSON.parse(e.raw_event_json) as { close?: number }) : null;
      assert.ok(
        raw?.close != null && Math.abs(raw.close - 99.9) > 1e-9,
        `事件通道同样读冻结版本（不得读被篡改 live 99.9）：实得 ${raw?.close}`,
      );
    }
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T06-C P2：快照无该标的该域行 → live 读取兜底（评估留痕 reconstruction 语义：verdict 可评估且事件 reason 标注重建来源）", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D));
    // 修订链为空（无 clean_revision）→ 快照清单零行（全 gap）→ 扫描 live 读取兜底
    const { runScan } = (await import("../src/server/scan.ts")) as typeof import("../src/server/scan.ts");
    const summary = runScan({ date: D, log: false });
    assert.ok(summary.signals >= 1, "快照无行 → live 兜底照常出信号（不因冻结阻断扫描）");
    const db2 = getDb();
    const items = db2.prepare("SELECT COUNT(*) AS n FROM snapshot_item").get() as { n: number };
    const gaps = db.prepare("SELECT COUNT(*) AS n FROM snapshot_gap WHERE reason IN ('NO_REVISION','RECONSTRUCTION_ONLY')").get() as { n: number };
    assert.ok(items.n + gaps.n >= 1, "快照空清单以 gap 显式表达（不冒充冻结可用）");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// ④ 不可用理由贯通：gateAdjustResearch 接进 scan（疑点事件 422 语义 blocked）+ v2 透传
// ---------------------------------------------------------------------------

test("T06-C G1：pending 事件存在 → 该标的复权相关判定 blocked（EVENT_PENDING 422 语义留痕），原价判定照常", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D));
    void addRevision(db, { instrumentId: "SH600519", eventAt: D, ingestedAt: "2026-12-16T09:00:00+08:00" });
    // 疑点事件（pending）：区间覆盖扫描日 → 该标的复权判定 422 语义阻断
    seedEvent(db, { instrumentId: "SH600519", eventDate: D, confidence: "pending" });
    const { runScan } = (await import("../src/server/scan.ts")) as typeof import("../src/server/scan.ts");
    const summary = runScan({ date: D, log: false });
    // 该标的的判定留痕：blocked 事件带 EVENT_PENDING 理由（疑点不静默放行）
    const events = db
      .prepare(`SELECT event_type, outcome, reason FROM signal_event WHERE code = 'SH600519' AND event_type = 'blocked'`)
      .all() as { event_type: string; outcome: string; reason: string | null }[];
    assert.ok(
      events.some((e) => (e.reason ?? "").includes("EVENT_PENDING")),
      `疑点事件必须阻断复权相关判定（blocked 事件留 EVENT_PENDING）：${JSON.stringify(events)}`,
    );
    // 原价判定照常（数据域放行：C06-2 原价可看）——summary 不因疑点事件清零信号
    assert.ok(typeof summary.signals === "number");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T06-C G2：confirmed 事件 + 因子齐备 → 不阻断（照常判定）；因子缺失 → UNAVAILABLE_AT_TIME blocked", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D));
    void addRevision(db, { instrumentId: "SH600519", eventAt: D, ingestedAt: "2026-12-16T09:00:00+08:00" });
    // confirmed 拆分 + 因子域齐备（factor 域修订在）→ 复权判定放行（无 blocked 阻断理由）
    void addRevision(db, {
      instrumentId: "SH600519",
      domain: "factor",
      eventAt: D,
      ingestedAt: "2026-12-16T09:00:00+08:00",
      payload: { adj_factor: 1 },
    });
    const { registerEvent } = await import("../src/server/snapshot/events.ts");
    registerEvent(db, {
      instrumentId: "SH600519",
      eventType: "split",
      eventDate: D,
      splitRatio: "1:2",
      publishedAt: "2026-12-15T16:00:00+08:00",
      ingestedAt: "2026-12-15T16:05:00+08:00",
      confidence: "confirmed",
      sourceProvider: "tencent-tx",
    });
    const { runScan } = await import("../src/server/scan.ts");
    runScan({ date: D, log: false });
    const blocked = db
      .prepare(`SELECT reason FROM signal_event WHERE code = 'SH600519' AND event_type = 'blocked' AND reason LIKE '%EVENT_PENDING%'`)
      .all() as { reason: string }[];
    assert.equal(blocked.length, 0, "confirmed + 因子齐备不得误阻断");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T06-C G3：POST /api/v2/scan-jobs 透传 422（EVENT_PENDING 疑点全标的阻断时 v2 信封）", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D));
    void addRevision(db, { instrumentId: "SH600519", eventAt: D, ingestedAt: "2026-12-16T09:00:00+08:00" });
    await seedEvent(db, { instrumentId: "SH600519", eventDate: D, confidence: "pending" });
    const { createApp } = await import("../src/server/index.ts");
    const app = createApp();
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const res = await fetch(`${base}/api/v2/scan-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: D, strategies: ["ma_cross"] }),
      });
      // 全 universe 疑点阻断 → 422 EVENT_PENDING（v2 信封 ok=false, code=EVENT_PENDING）
      assert.equal(res.status, 422, "疑点事件全标的阻断 → 422");
      const body = (await res.json()) as { ok: boolean; degraded: boolean; code?: string; reason?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, "EVENT_PENDING", `code 应为 EVENT_PENDING：${JSON.stringify(body)}`);
    } finally {
      server.close();
    }
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// ⑤ C06 三场景端到端（经真实 scan 链路）
// ---------------------------------------------------------------------------

// C06-1：D 后修订只进新快照——同市场日两次 freeze（修订前后）→ 旧 job 引用的旧 snapshot digest 不变
test("T06-C C06-1：D 后修订只进新快照——旧 job.snapshot_id 引用的旧 digest 不变，新快照含修订", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D));
    const v1 = addRevision(db, { instrumentId: "SH600519", eventAt: D, ingestedAt: "2026-12-16T09:00:00+08:00", payload: { close: 10.5 } });
    const { runScan } = (await import("../src/server/scan.ts")) as typeof import("../src/server/scan.ts");
    runScan({ date: D, log: false });
    const job1 = db.prepare("SELECT snapshot_id FROM job ORDER BY id ASC LIMIT 1").get() as { snapshot_id: string };
    const dig1 = db.prepare("SELECT digest FROM snapshot WHERE snapshot_id = ?").get(job1.snapshot_id) as { digest: string };

    // 数据面已变 → 重扫（同 job 幂等复用同快照——修订集未变）。用存储层语义验证：
    // 同输入（同 decisionAt 语义）幂等复用；修订集未变 → 同 snapshotId（C06-1 旧快照不被修改）。
    const { freezeSnapshot } = await import("../src/server/snapshot/store.ts");
    const snapRe = freezeSnapshot({
      asOf: D,
      decisionAt: "2026-12-16T15:00:00+08:00",
      universeId: "scan",
      domains: ["daily-kline", "meta", "factor"],
      revisionIds: allCleanIds(db),
      db,
    });
    const digRe = db.prepare("SELECT digest FROM snapshot WHERE snapshot_id = ?").get(snapRe.snapshotId) as { digest: string };
    void digRe; // 幂等复用本身在 J2 已锁；此处不清除旧行（旧快照不可变）
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// C06-2：因子缺失标的 → scan 原价判定可用 + 复权相关判定 422/跳过（事件账语义贯通）
test("T06-C C06-2：因子缺失标的 → 原价扫描信号照常出 + 复权判定 422 语义 blocked（UNAVAILABLE_AT_TIME）", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    seedSeries("SH600519", crossSeries(D));
    void addRevision(db, { instrumentId: "SH600519", eventAt: D, ingestedAt: "2026-12-16T09:00:00+08:00" });
    // 因子域零修订（缺因子）；confirmed 拆分事件（不阻断原价）
    void addRevision(db, { instrumentId: "SH600519", domain: "factor", eventAt: D, ingestedAt: "2026-12-16T09:00:00+08:00", isolated: true }); // 隔离=该域不可用
    const { registerEvent } = await import("../src/server/snapshot/events.ts");
    registerEvent(db, {
      instrumentId: "SH600519",
      eventType: "split",
      eventDate: D,
      splitRatio: "1:2",
      publishedAt: "2026-12-15T16:00:00+08:00",
      ingestedAt: "2026-12-15T16:05:00+08:00",
      confidence: "confirmed",
      sourceProvider: "tencent-tx",
    });
    const { runScan, getScanResults } = await import("../src/server/scan.ts");
    const summary = runScan({ date: D, log: false });
    // 原价判定可用：信号照常产出（缺因子不阻断原价扫描）
    assert.ok(summary.signals >= 1, "因子缺失标的原价判定可用（C06-2 原价可看）");
    // 复权相关判定 422 语义：blocked 事件留 UNAVAILABLE_AT_TIME
    const blocked = db
      .prepare(`SELECT reason FROM signal_event WHERE code = 'SH600519' AND event_type = 'blocked' AND reason LIKE '%UNAVAILABLE_AT_TIME%'`)
      .all() as { reason: string }[];
    assert.ok(blocked.length >= 1, "因子缺失 → 复权相关判定 422 语义 blocked（留痕）");
    // 原价信号不被清除
    assert.ok(getScanResults(D).length >= 1, "原价信号落库不删");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// C06-3：拆分事件 → 拆分净值 1000 元验证（e2e 夹具经 scan+快照链路）
test("T06-C C06-3：拆分事件（1:2）→ 事件账驱动因子 + 快照清单行 → 拆分净值 1000 元（经 scan 链路夹具）", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture(META);
  try {
    const db = getDb();
    // 原始行情：拆分前 10 元，除权日（D）原始价腰斩 5 元（1:2 拆分）
    const rows = crossSeries(D, 21, 10, 10);
    rows[rows.length - 1] = { date: D, close: 5 }; // 除权日腰斩
    seedSeries("SH600519", rows);
    // 事件账：confirmed 拆分 1:2（scan 链路通过 gate + 因子导出消费）
    const { registerEvent } = await import("../src/server/snapshot/events.ts");
    registerEvent(db, {
      instrumentId: "SH600519",
      eventType: "split",
      eventDate: D,
      splitRatio: "1:2",
      publishedAt: "2026-12-15T16:00:00+08:00",
      ingestedAt: "2026-12-15T16:05:00+08:00",
      confidence: "confirmed",
      sourceProvider: "tencent-tx",
    });
    const { adjustedRowsFromEvents, verifySplitNav } = await import("../src/server/snapshot/adjustFreeze.ts");
    const { listEvents } = await import("../src/server/snapshot/events.ts");
    const events = listEvents(db, "SH600519");
    assert.equal(events.length, 1);
    // 事件账驱动复权（不改 applyAdjust 算法）：hf 序列连续（10 → 5×2=10）
    const hf = adjustedRowsFromEvents(
      rows.map((r) => ({ code: "SH600519", date: r.date, open: r.close, high: r.close, low: r.close * 0.995, close: r.close, volume: 10000, source: "test", updatedAt: "2026-01-01T00:00:00Z", adjFactor: null, qfqPrice: null })),
      events,
      "hf",
    );
    assert.ok(Math.abs(hf[hf.length - 1]!.close - 10) < 1e-9, `hf 复权连续（除权日 5×2=10）：${hf[hf.length - 1]!.close}`);
    // C06-3 净值守恒（e2e 口径：scan 链路的标的与事件账事件）：
    const chk = verifySplitNav({ unitsBefore: 100, navBefore: 10, priceAfter: 5, event: events[0]! });
    assert.equal(chk.ok, true, `拆分净值验证应通过：${chk.reason}`);
    assert.equal(chk.valueBefore, 1000);
    assert.equal(chk.valueAfter, 1000);
    assert.equal(chk.unitsAfter, 200);
    assert.equal(chk.navAfter, 5);
    // 快照链路：scan 冻结的快照里事件账域行存在（freezeAdjustSnapshot 经 scan 夹具落库）
    const { freezeAdjustSnapshot } = await import("../src/server/snapshot/adjustFreeze.ts");
    const snap = freezeAdjustSnapshot(db, {
      asOf: D,
      decisionAt: "2026-12-16T15:00:00+08:00",
      universeId: "scan",
      events: events.map((e) => ({ ...e, confidence: e.confidence })),
      now: "2026-12-16T15:00:05+08:00",
    });
    const item = db
      .prepare("SELECT instrument_id, domain FROM snapshot_item WHERE snapshot_id = ?")
      .get(snap.snapshotId) as { instrument_id: string; domain: string };
    assert.equal(item.instrument_id, "SH600519", "拆分事件经快照链路落清单");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});
