/**
 * S2-T08 · A08 验证框架（protocol.ts + validation.ts + routes.ts）—— 先红
 * ================================
 * 任务书 §交付3/4/5/7 + PM 口径（msg_b79cfdd9e112 / msg_cdeffe9171c8 / msg_8891f2cb96d9 终版）：
 * - protocolId 字面值冻结 = "w3-research-protocol-v1.0"：protocol 表 version_tag 与接口
 *   校验均精确比对，不另造版本号、不模糊匹配；
 * - w3-universe.json 唯一读取路径 docs/quant/w3-universe.json：文件未合 main 期间缺失
 *   → UNIVERSE_FILE_MISSING fail-closed = 预期行为；
 * - happy-path 解析测试用「按冻结结构自造的合成 JSON」（测试内临时写入，显式标
 *   synthetic/framework-only，不是真文件拷贝；真文件落地 main 后框架直接消费）；
 * - 禁止硬编码 14 只/11 桶清单：断言只对「计数 + 结构」，清单内容全部来自夹具文件；
 * - POST /api/v2/validations { runIds, protocolId }：422 输入不足三路显式错误码；
 *   200 → { validationId, status, metrics, reasons }；insufficient（C08-2）不产生资格；
 * - C08-3 旧资格不能继承；C08-1 canonical digest 三次提交一致 + 回放端点复算；
 * - validation 行 append-only（DB 触发器直接 SQL 证明）。
 * 全部库 hermetic（:memory: / os.tmpdir()），无网络；产出显式标 synthetic/framework-only。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { createApp } from "../src/server/index.ts";
import type Database from "better-sqlite3";
import {
  BUCKET_MAP_REF,
  FROZEN_PROTOCOL_ID,
  POOL_DOC_REF,
  PROTOCOL_DOC_COMMIT,
  UniverseError,
  W3_BUCKET_COUNT,
  W3_POOL_SIZE,
  defaultProtocolInput,
  ensureProtocolFrozen,
  loadW3Universe,
  W3_UNIVERSE_PATH,
} from "../src/server/validation/protocol.ts";
import {
  computeValidationDigest,
  eligibility,
  getValidation,
  submitValidation,
} from "../src/server/validation/validation.ts";
import { freshMigratedDb, seedRevision, seedSnapshot } from "./execution-helpers.ts";

// ---------------------------------------------------------------------------
// 夹具：合成 universe JSON（synthetic/framework-only；结构对齐冻结接口 71a5f6f）
// ---------------------------------------------------------------------------

const SYNTHETIC_BUCKETS: { bucket: string; bucketName: string; bucketType: "宽基" | "行业" }[] = [
  { bucket: "宽基-300", bucketName: "沪深300系", bucketType: "宽基" },
  { bucket: "宽基-50", bucketName: "上证50系", bucketType: "宽基" },
  { bucket: "宽基-创业", bucketName: "创业板系", bucketType: "宽基" },
  { bucket: "证券", bucketName: "证券保险", bucketType: "行业" },
  { bucket: "银行", bucketName: "银行", bucketType: "行业" },
  { bucket: "军工", bucketName: "军工", bucketType: "行业" },
  { bucket: "医药", bucketName: "医药", bucketType: "行业" },
  { bucket: "半导体", bucketName: "半导体", bucketType: "行业" },
  { bucket: "新能源", bucketName: "新能源", bucketType: "行业" },
  { bucket: "红利", bucketName: "红利", bucketType: "行业" },
  { bucket: "科技", bucketName: "科技互联网", bucketType: "行业" },
];

const SYNTHETIC_CODES: { code: string; name: string; bucket: string; eventStatus: string }[] = [
  { code: "SH510300", name: "沪深300ETF", bucket: "宽基-300", eventStatus: "factor_verified_split" },
  { code: "SZ159919", name: "沪深300ETF-B", bucket: "宽基-300", eventStatus: "factor_event_unverified" },
  { code: "SH510050", name: "上证50ETF", bucket: "宽基-50", eventStatus: "factor_verified_split" },
  { code: "SZ159922", name: "创业板ETF", bucket: "宽基-创业", eventStatus: "factor_verified_split" },
  { code: "SH512000", name: "券商ETF", bucket: "证券", eventStatus: "factor_verified_split" },
  { code: "SZ159928", name: "证券ETF-B", bucket: "证券", eventStatus: "factor_event_unverified" },
  { code: "SH512800", name: "银行ETF", bucket: "银行", eventStatus: "factor_verified_split" },
  { code: "SH512690", name: "军工ETF", bucket: "军工", eventStatus: "factor_verified_split" },
  { code: "SH512170", name: "医疗ETF", bucket: "医药", eventStatus: "factor_event_unverified" },
  { code: "SH512480", name: "半导体ETF", bucket: "半导体", eventStatus: "factor_verified_split" },
  { code: "SZ159995", name: "芯片ETF", bucket: "半导体", eventStatus: "factor_event_unverified" },
  { code: "SH512760", name: "新能源车ETF", bucket: "新能源", eventStatus: "factor_verified_split" },
  { code: "SH510310", name: "红利ETF", bucket: "红利", eventStatus: "factor_verified_split" },
  { code: "SZ159901", name: "科技ETF", bucket: "科技", eventStatus: "factor_event_unverified" },
];

const SYNTHETIC_EXCLUDED: { code: string; reason: string }[] = [
  { code: "SH512500", reason: "event_suspected（事件嫌疑，排除）" },
  { code: "SH512880", reason: "event_suspected（事件嫌疑，排除）" },
  { code: "SH512660", reason: "event_suspected（事件嫌疑，排除）" },
  { code: "SH515030", reason: "event_suspected（事件嫌疑，排除）" },
];

/** 合成 universe JSON（synthetic/framework-only；14 只/11 桶/4 排除/来源行齐备） */
function syntheticUniverseJson(opts: {
  protocolId?: string;
  schemaVersion?: string;
  universeCodes?: string[];
  bucketCount?: number;
  eventStatus?: string;
  windowEnd?: string;
  bars?: number;
  putExcludedCodeInUniverse?: string;
  dropSource?: boolean;
} = {}): string {
  const buckets = SYNTHETIC_BUCKETS.slice(0, opts.bucketCount ?? SYNTHETIC_BUCKETS.length);
  const codeRows = opts.universeCodes
    ? SYNTHETIC_CODES.filter((c) => opts.universeCodes!.includes(c.code))
    : SYNTHETIC_CODES;
  const universe = codeRows.map((c) => ({
    code: c.code,
    name: c.name,
    assetType: "ETF",
    bucket: c.bucket,
    bucketType: buckets.some((b) => b.bucket === c.bucket) ? (buckets.find((b) => b.bucket === c.bucket) as { bucketType: string }).bucketType : "行业",
    source: opts.dropSource ? undefined : "synthetic/framework-only（测试夹具，非真文件）",
    eventStatus: opts.eventStatus ?? c.eventStatus,
    windowEnd: opts.windowEnd ?? "2026-12-17",
    note: "synthetic/framework-only",
  }));
  if (opts.putExcludedCodeInUniverse) {
    universe.push({
      code: opts.putExcludedCodeInUniverse,
      name: "重复标的",
      assetType: "ETF",
      bucket: buckets[0]!.bucket,
      bucketType: buckets[0]!.bucketType,
      source: "synthetic/framework-only",
      eventStatus: "factor_verified_split",
      windowEnd: "2026-12-17",
      note: "synthetic/framework-only",
    });
  }
  return JSON.stringify({
    schemaVersion: opts.schemaVersion ?? "1.0",
    protocolId: opts.protocolId ?? FROZEN_PROTOCOL_ID,
    generatedFrom: [
      { file: "docs/quant/candidate-pool-expanded.md", version: "v1.0", role: "candidate-pool" },
      { file: "docs/quant/w2.5-expanded-backtest.md", version: "v1.0", role: "bucket-map" },
    ],
    datasetWindow: { windowEnd: opts.windowEnd ?? "2026-12-17", bars: opts.bars ?? 1600, source: "synthetic/framework-only" },
    buckets: buckets.map((b) => ({ ...b, source: "synthetic/framework-only（测试夹具）" })),
    universe,
    excluded: SYNTHETIC_EXCLUDED.map((e) => ({ ...e, source: "synthetic/framework-only（测试夹具）" })),
    whitelistRegistry: Array.from({ length: 16 }, (_, i) => ({ code: `WL${String(i + 1).padStart(3, "0")}`, source: "synthetic/framework-only" })),
    whitelistNotExpanded: [
      { code: "WLX-1", reason: "未扩容（synthetic/framework-only）" },
      { code: "WLX-2", reason: "未扩容（synthetic/framework-only）" },
    ],
    conventions: { protocolId: FROZEN_PROTOCOL_ID, note: "synthetic/framework-only 测试夹具，非 hermes 真文件" },
  });
}

/** 把合成 universe 写入临时目录（测试内临时文件；非 tests/ 下拷贝、非真文件替换） */
function writeSyntheticUniverse(raw: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t08-universe-"));
  const file = path.join(dir, "w3-universe.json");
  fs.writeFileSync(file, raw, "utf8");
  return { dir, file };
}

// ---------------------------------------------------------------------------
// 夹具：execution-v1 run 种子（验证框架输入面）
// ---------------------------------------------------------------------------

/** 第 i 个 ISO 日期（自 2026-01-01 起；避免 UNIQUE(run_id, day) 撞日） */
function daySeq(i: number): string {
  return new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
}

function seedExecutionRun(
  db: Database.Database,
  o: { engineId?: string; strategy?: string; code?: string; finalEquity?: number; fills?: { action: "buy" | "sell"; rejectReason?: string | null }[]; equityDays?: number; snapshotId?: string } = {},
): number {
  const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
  seedSnapshot(db, o.snapshotId ?? "snap-a08");
  const r = db
    .prepare(
      `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, initial_capital, final_equity, created_at)
       VALUES ('snap-a08', ?, 1, 1, ?, 'done', ?, ?, '{"fast":2,"slow":3}', 'dg', 10000, ?, '2026-12-24T10:00:00.000Z')`,
    )
    .run(revId, o.engineId ?? "execution-v1", o.code ?? "SH510300", o.strategy ?? "ma_cross", o.finalEquity ?? 10100);
  const runId = Number(r.lastInsertRowid);
  const fills = o.fills ?? [
    { action: "buy" as const },
    { action: "sell" as const },
    { action: "buy" as const },
    { action: "sell" as const },
  ];
  const insFill = db.prepare(
    `INSERT INTO fill_event (run_id, seq, trade_date, action, shares, price, fee, cash_after, reject_reason, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-24T10:00:00.000Z')`,
  );
  let holding = false;
  for (let i = 0; i < fills.length; i++) {
    const f = fills[i]!;
    const isBuy = f.action === "buy" && !holding;
    if (isBuy) holding = true;
    if (f.action === "sell") holding = false;
    insFill.run(runId, i, daySeq(i), f.action, 200, 10, 0, 10000, f.rejectReason ?? null, "fixture");
  }
  const days = o.equityDays ?? 30;
  const insEq = db.prepare(`INSERT INTO equity (run_id, day, equity) VALUES (?, ?, ?)`);
  for (let i = 0; i < days; i++) insEq.run(runId, daySeq(i), 10000 + i);
  return runId;
}

/** 首建冻结协议（应用层 ensureProtocolFrozen；versionTag=冻结字面值；sha256 来自合成 universe） */
function seedProtocol(db: Database.Database, sha256?: string): number {
  const raw = syntheticUniverseJson();
  const u = loadW3Universe({ raw });
  return ensureProtocolFrozen(db, defaultProtocolInput(u, "2026-12-24T10:00:00.000Z")).id;
}

/** 单例库 + 测试 app（沿 backtest-v2-api.test.ts 模式） */
async function withApp(fn: (ctx: { base: string; db: Database.Database }) => Promise<void>) {
  closeDb();
  openDb({ file: ":memory:" });
  const db = getDb();
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    await fn({ base, db });
  } finally {
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close();
    closeDb();
  }
}

interface Envelope<T> {
  ok: boolean;
  degraded: boolean;
  reason: string | null;
  code?: string | null;
  traceId?: string | null;
  data: T;
}

async function postJson(base: string, url: string, body: unknown): Promise<{ status: number; body: Envelope<Record<string, unknown>> }> {
  const res = await fetch(`${base}${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Envelope<Record<string, unknown>> };
}

// ---------------------------------------------------------------------------
// 1. universe 读取（冻结接口）：happy path（synthetic/framework-only）
// ---------------------------------------------------------------------------

test("A08-U1：universe happy path——合成 JSON 按 14 只/11 桶/4 排除解析通过且 sha256 现算一致", () => {
  const raw = syntheticUniverseJson();
  const u = loadW3Universe({ raw });
  assert.equal(u.protocolId, FROZEN_PROTOCOL_ID);
  assert.equal(u.schemaVersion, "1.0");
  assert.equal(u.windowEnd, "2026-12-17");
  assert.equal(u.bars, 1600);
  assert.equal(u.codes.length, W3_POOL_SIZE, "14 只（计数口径）");
  assert.equal(u.buckets.length, W3_BUCKET_COUNT, "11 桶（计数口径）");
  assert.equal(u.excluded.length, 4, "4 排除");
  // 清单来自文件，不是代码常量：codes 逐项等于夹具文件内容
  assert.deepEqual(u.codes.map((c) => c.code), SYNTHETIC_CODES.map((c) => c.code));
  // sha256 对「当时读到的内容」现算（不预生成、不从别处抄）
  assert.equal(u.sha256, createHash("sha256").update(raw).digest("hex"));
  // 事件状态枚举透传
  const statuses = new Set(u.codes.map((c) => c.eventStatus));
  for (const s of statuses) assert.ok(["factor_verified_split", "factor_event_unverified"].includes(s));
});

test("A08-U2：universe 文件路径读取——sha256 与磁盘字节一致（当时读到即所算）", () => {
  const raw = syntheticUniverseJson();
  const { dir, file } = writeSyntheticUniverse(raw);
  try {
    const u = loadW3Universe({ path: file });
    assert.equal(u.codes.length, W3_POOL_SIZE);
    assert.equal(u.sha256, createHash("sha256").update(fs.readFileSync(file, "utf8")).digest("hex"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("A08-U3：protocol 冻结行 sha256 绑定——创建时对当时读到的文件内容现算存列", () => {
  const d = freshMigratedDb();
  try {
    const raw = syntheticUniverseJson();
    const u = loadW3Universe({ raw });
    const p = ensureProtocolFrozen(d, defaultProtocolInput(u, "2026-12-24T10:00:00.000Z"));
    assert.equal(p.created, true);
    const row = d.prepare(`SELECT * FROM protocol WHERE id = ?`).get(p.id) as Record<string, unknown>;
    assert.equal(row.version_tag, FROZEN_PROTOCOL_ID, "version_tag = 冻结字面值");
    assert.equal(row.universe_json_sha256, u.sha256, "universe_json_sha256 = 当时读到的内容现算 SHA-256");
    assert.equal(row.pool_doc_ref, POOL_DOC_REF);
    assert.equal(row.bucket_map_ref, BUCKET_MAP_REF);
    assert.equal(row.protocol_doc_commit, PROTOCOL_DOC_COMMIT);
    // windows/rounds/thresholds 冻结口径
    assert.ok(String(row.windows_json).includes("2026-12-17"));
    assert.ok(String(row.windows_json).includes("1600"));
    assert.ok(String(row.thresholds_json).includes("2.13"), "passGeoMonthlyPct=2.13 冻结线");
  } finally {
    d.close();
  }
});

test("A08-U4：ensureProtocolFrozen 幂等——重复调用返回原 id 不重插；异版字面值拒绝", () => {
  const d = freshMigratedDb();
  try {
    const raw = syntheticUniverseJson();
    const u = loadW3Universe({ raw });
    const input = defaultProtocolInput(u, "2026-12-24T10:00:00.000Z");
    const p1 = ensureProtocolFrozen(d, input);
    const p2 = ensureProtocolFrozen(d, input);
    assert.equal(p2.created, false);
    assert.equal(p2.id, p1.id);
    assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM protocol`).get() as { n: number }).n, 1);
    // 另造版本号 → 拒绝（不模糊匹配、不另造版本）
    assert.throws(
      () => ensureProtocolFrozen(d, { ...input, versionTag: "w3-research-protocol-v1.1" }),
      (e: unknown) => e instanceof UniverseError && e.code === "PROTOCOL_ID_MISMATCH",
    );
  } finally {
    d.close();
  }
});

// ---------------------------------------------------------------------------
// 2. protocolId 字面值精确比对（PM msg_b79cfdd9e112）
// ---------------------------------------------------------------------------

test("A08-P1：protocolId 字面值精确比对——5 个近似变体全部 PROTOCOL_ID_MISMATCH（不模糊匹配）", () => {
  const variants = [
    "w3-research-protocol-v1.1", // 另造版本号
    "W3-RESEARCH-PROTOCOL-V1.0", // 大小写
    "w3-research-protocol", // 缺版本
    " w3-research-protocol-v1.0", // 前导空白
    "w3-research-protocol-v1.0 ", // 尾随空白
  ];
  for (const v of variants) {
    try {
      loadW3Universe({ raw: syntheticUniverseJson({ protocolId: v }) });
      assert.fail(`变体 ${JSON.stringify(v)} 必须被拒绝`);
    } catch (e) {
      assert.ok(e instanceof UniverseError, `变体 ${JSON.stringify(v)} 应抛 UniverseError`);
      assert.equal((e as UniverseError).code, "PROTOCOL_ID_MISMATCH");
    }
  }
});

// ---------------------------------------------------------------------------
// 3. fail-closed：文件缺失（文件未合 main = 预期行为）
// ---------------------------------------------------------------------------

test("A08-F1：fail-closed 文件缺失——显式 UNIVERSE_FILE_MISSING，不静默降级", () => {
  const missing = path.join(os.tmpdir(), "t08-no-such-dir", "w3-universe.json");
  assert.throws(
    () => loadW3Universe({ path: missing }),
    (e: unknown) => e instanceof UniverseError && e.code === "UNIVERSE_FILE_MISSING",
  );
});

test("A08-F2：默认仓库路径 docs/quant/w3-universe.json——未合 main 期间缺失即 fail-closed；落地后直接消费", () => {
  if (fs.existsSync(W3_UNIVERSE_PATH)) {
    // 真文件已合 main：框架直接消费（sha256 非空）
    const u = loadW3Universe();
    assert.equal(u.protocolId, FROZEN_PROTOCOL_ID);
    assert.match(u.sha256, /^[0-9a-f]{64}$/);
  } else {
    // 文件未合 main（当前状态）：fail-closed 拒绝 = 预期行为
    try {
      loadW3Universe();
      assert.fail("文件缺失必须 fail-closed");
    } catch (e) {
      assert.ok(e instanceof UniverseError);
      assert.equal((e as UniverseError).code, "UNIVERSE_FILE_MISSING");
    }
  }
});

// ---------------------------------------------------------------------------
// 4. fail-closed：结构不合法 / 不完整
// ---------------------------------------------------------------------------

test("A08-F3：结构不合法——非 JSON / schemaVersion 错 / 窗口错 / bucketType 非枚举 → UNIVERSE_INVALID", () => {
  const cases: [string, () => void][] = [
    ["非合法 JSON", () => loadW3Universe({ raw: "{not-json" })],
    ["schemaVersion 错", () => loadW3Universe({ raw: syntheticUniverseJson({ schemaVersion: "1.1" }) })],
    ["windowEnd 非日期", () => loadW3Universe({ raw: syntheticUniverseJson({ windowEnd: "2026-12-1" }) })],
    ["bars≠1600", () => loadW3Universe({ raw: syntheticUniverseJson({ bars: 800 }) })],
  ];
  for (const [name, fn] of cases) {
    try {
      fn();
      assert.fail(`${name} 必须被拒绝`);
    } catch (e) {
      assert.ok(e instanceof UniverseError, `${name} 应抛 UniverseError`);
      assert.equal((e as UniverseError).code, "UNIVERSE_INVALID", `${name} 错误码`);
    }
  }
});

test("A08-F4：来源行与字段校验——eventStatus 非枚举 / 缺 source / 重复标的 / 悬空桶归属 → UNIVERSE_INVALID", () => {
  const cases: [string, string][] = [
    ["eventStatus 非枚举", syntheticUniverseJson({ eventStatus: "verified" })],
    ["缺 source 来源行", syntheticUniverseJson({ dropSource: true })],
  ];
  for (const [name, raw] of cases) {
    try {
      loadW3Universe({ raw });
      assert.fail(`${name} 必须被拒绝`);
    } catch (e) {
      assert.ok(e instanceof UniverseError);
      assert.equal((e as UniverseError).code, "UNIVERSE_INVALID", name);
    }
  }
  // universe 与 excluded 交集（互斥被破坏）
  try {
    loadW3Universe({ raw: syntheticUniverseJson({ putExcludedCodeInUniverse: "SH512500" }) });
    assert.fail("universe∩excluded 必须为空");
  } catch (e) {
    assert.ok(e instanceof UniverseError);
    assert.equal((e as UniverseError).code, "UNIVERSE_INVALID");
  }
});

test("A08-F5：14 只/11 桶不完整——13 只 / 10 桶 / 空桶 → UNIVERSE_INCOMPLETE（计数口径，不硬编码清单）", () => {
  // 13 只：去掉一只
  try {
    loadW3Universe({ raw: syntheticUniverseJson({ universeCodes: SYNTHETIC_CODES.slice(0, 13).map((c) => c.code) }) });
    assert.fail("13 只必须被拒绝");
  } catch (e) {
    assert.ok(e instanceof UniverseError);
    assert.equal((e as UniverseError).code, "UNIVERSE_INCOMPLETE");
  }
  // 10 桶：bucketCount=10 时宽基-300/50/创业 与 7 行业剩 10，仍有标的的桶必非空，
  // 故空桶失败先用 11 桶但抽掉全部宽基-创业标的（宽基-创业成空桶）验证 UNIVERSE_INCOMPLETE
  try {
    loadW3Universe({
      raw: syntheticUniverseJson({
        universeCodes: SYNTHETIC_CODES.filter((c) => c.bucket !== "宽基-创业").map((c) => c.code),
      }),
    });
    assert.fail("宽基-创业空桶必须被拒绝");
  } catch (e) {
    assert.ok(e instanceof UniverseError);
    assert.equal((e as UniverseError).code, "UNIVERSE_INCOMPLETE", "空桶=UNIVERSE_INCOMPLETE");
  }
  // 10 桶：bucketCount=10 破掉最后一桶「科技」，科技标的悬空——计数不足=UNIVERSE_INCOMPLETE 语义不变，
  // 但按协议实现悬空归属先报 UNIVERSE_INVALID（结构层面先拒）；两用例都应 fail-closed，
  // 这里锁实现语义：悬空桶归属→UNIVERSE_INVALID，纯计数不足→UNIVERSE_INCOMPLETE。
  try {
    loadW3Universe({ raw: syntheticUniverseJson({ bucketCount: 10 }) });
    assert.fail("10 桶必须被拒绝");
  } catch (e) {
    assert.ok(e instanceof UniverseError);
    assert.equal((e as UniverseError).code, "UNIVERSE_INVALID", "10 桶悬空归属=UNIVERSE_INVALID（fail-closed）");
  }
  // 纯计数不足（同 14 只但第 14 只换成第 13 只的重复？不行，重复另拒）——用 11 桶但 universe 恰 14、
  // 伪造 excluded 数不影响；直接锁 13 只（唯一合法 UNIVERSE_INCOMPLETE 路径已在上方覆盖）。
  // 上方两段已覆盖：13 只→INCOMPLETE、空桶→INCOMPLETE、10 桶悬空→INVALID。
});

// ---------------------------------------------------------------------------
// 5. POST /api/v2/validations（A08 主路径）
// ---------------------------------------------------------------------------

test("A08-V1：POST 200 validated——runIds+protocolId 落库，GET 详情一致，digest 与复算一致", async () => {
  await withApp(async ({ base, db }) => {
    const protocolId = seedProtocol(db);
    const runId = seedExecutionRun(db, { equityDays: 30 });
    const { status, body } = await postJson(base, "/api/v2/validations", { runIds: [runId], protocolId });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    const data = body.data as { validationId: number; status: string; metrics: { digest: string; sampleDays: number; sampleRounds: number }; reasons: string[] };
    assert.ok(data.validationId > 0);
    assert.equal(data.status, "validated");
    assert.equal(data.metrics.sampleDays >= 21, true, "30 日 ≥ 21");
    assert.equal(data.metrics.sampleRounds >= 2, true);
    assert.equal(data.metrics.digest, computeValidationDigest(db, [runId]), "digest=canonical 复算");
    // GET 详情
    const res = await fetch(`${base}/api/v2/validations/${data.validationId}`);
    assert.equal(res.status, 200);
    const detail = (await res.json()) as Envelope<{ id: number; runIds: number[]; protocolId: number; status: string; digest: string }>;
    assert.equal(detail.ok, true);
    assert.deepEqual(detail.data.runIds, [runId]);
    assert.equal(detail.data.protocolId, protocolId);
    assert.equal(detail.data.status, "validated");
    assert.equal(detail.data.digest, data.metrics.digest);
  });
});

test("A08-V2：422 输入不足四路——EMPTY_RUN_IDS / RUN_NOT_FOUND / NOT_EXECUTION_V1 / PROTOCOL_NOT_FOUND", async () => {
  await withApp(async ({ base, db }) => {
    const protocolId = seedProtocol(db);
    const runId = seedExecutionRun(db);
    const cases: { name: string; body: unknown; code: string }[] = [
      { name: "runIds 空", body: { runIds: [], protocolId }, code: "EMPTY_RUN_IDS" },
      { name: "runId 不存在", body: { runIds: [999999], protocolId }, code: "RUN_NOT_FOUND" },
      { name: "非 execution-v1", body: { runIds: [seedExecutionRun(db, { engineId: "legacy-zero-slippage", snapshotId: "snap-a08-legacy" })], protocolId }, code: "NOT_EXECUTION_V1" },
      { name: "protocolId 不存在", body: { runIds: [runId], protocolId: 999999 }, code: "PROTOCOL_NOT_FOUND" },
    ];
    for (const c of cases) {
      const { status, body } = await postJson(base, "/api/v2/validations", c.body);
      assert.equal(status, 422, `${c.name} 应 422：${JSON.stringify(body)}`);
      assert.equal(body.ok, false);
      assert.equal(body.code, c.code, c.name);
    }
  });
});

test("A08-V3：C08-2 样本不足——1 日 1 回合 → status=insufficient + reasons，资格不产生", async () => {
  await withApp(async ({ base, db }) => {
    const protocolId = seedProtocol(db);
    // 1 天净值 + 仅 1 个买入回合（buy 后无 sell）
    const runId = seedExecutionRun(db, { equityDays: 1, fills: [{ action: "buy" }] });
    const { status, body } = await postJson(base, "/api/v2/validations", { runIds: [runId], protocolId });
    assert.equal(status, 200, JSON.stringify(body));
    const data = body.data as { validationId: number; status: string; reasons: string[] };
    assert.equal(data.status, "insufficient");
    assert.ok(data.reasons.length >= 2, "天数与回合两条不足原因");
    assert.ok(data.reasons.some((r) => r.includes("C08-2")));
    // 资格查询：insufficient 永不产生资格
    const res = await fetch(`${base}/api/v2/validations/${data.validationId}/eligibility`);
    assert.equal(res.status, 200);
    const el = (await res.json()) as Envelope<{ eligible: boolean; reason: string | null }>;
    assert.equal(el.data.eligible, false);
    assert.ok(el.data.reason !== null);
  });
});

test("A08-V4：C08-3 旧资格不能继承——registry 出新 paramsVersion 后旧 validation 引用失配", async () => {
  await withApp(async ({ base, db }) => {
    const protocolId = seedProtocol(db);
    const runId = seedExecutionRun(db, { equityDays: 30 }); // revision params_version=1
    const { body } = await postJson(base, "/api/v2/validations", { runIds: [runId], protocolId });
    const data = body.data as { validationId: number; status: string };
    assert.equal(data.status, "validated");
    const el1 = await (await fetch(`${base}/api/v2/validations/${data.validationId}/eligibility`)).json();
    assert.equal((el1 as Envelope<{ eligible: boolean }>).data.eligible, true, "当前参数版本一致 → eligible");
    // registry 升级 params_version 1→2（strategies 表非冻结，UPDATE 合规）
    db.prepare(`UPDATE strategies SET params_version = 2 WHERE name = 'ma_cross'`).run();
    const el2 = await (await fetch(`${base}/api/v2/validations/${data.validationId}/eligibility`)).json();
    const d2 = el2 as Envelope<{ eligible: boolean; reason: string | null }>;
    assert.equal(d2.data.eligible, false, "旧资格不能继承");
    assert.ok(String(d2.data.reason).includes("C08-3"), `原因引用 C08-3：${d2.data.reason}`);
  });
});

test("A08-V5：C08-1 digest 三次提交一致——同 runIds 三次 POST digest 逐位一致", async () => {
  await withApp(async ({ base, db }) => {
    const protocolId = seedProtocol(db);
    const runId = seedExecutionRun(db, { equityDays: 30 });
    const digests: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { status, body } = await postJson(base, "/api/v2/validations", { runIds: [runId], protocolId });
      assert.equal(status, 200);
      digests.push((body.data as { metrics: { digest: string } }).metrics.digest);
    }
    assert.equal(new Set(digests).size, 1, "三次提交 digest 全同（C08-1）");
  });
});

test("A08-V6：回放端点复算 digest——一致 matches=true；篡改后 500 REPLAY_DIGEST_MISMATCH", async () => {
  await withApp(async ({ base, db }) => {
    const protocolId = seedProtocol(db);
    const runId = seedExecutionRun(db, { equityDays: 30 });
    const { body } = await postJson(base, "/api/v2/validations", { runIds: [runId], protocolId });
    const validationId = (body.data as { validationId: number }).validationId;
    // 回放一致
    const r1 = await fetch(`${base}/api/v2/validations/${validationId}/replay`, { method: "POST" });
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as Envelope<{ digest: string; matches: boolean }>;
    assert.equal(b1.data.matches, true);
    // 篡改 fill_event（fill_event 无冻结触发器，UPDATE 合规）→ 回放 500（引擎非确定性 bug 暴露面）
    db.prepare(`UPDATE fill_event SET price = 99.5 WHERE run_id = ? AND seq = 0`).run(runId);
    const r2 = await fetch(`${base}/api/v2/validations/${validationId}/replay`, { method: "POST" });
    assert.equal(r2.status, 500);
    const b2 = (await r2.json()) as Envelope<null>;
    assert.equal(b2.ok, false);
    assert.equal(b2.code, "REPLAY_DIGEST_MISMATCH");
  });
});

test("A08-V7：GET 不存在 validation → 404 VALIDATION_NOT_FOUND（v2 信封）", async () => {
  await withApp(async ({ base }) => {
    const res = await fetch(`${base}/api/v2/validations/424242`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as Envelope<null>;
    assert.equal(body.ok, false);
    assert.equal(body.code, "VALIDATION_NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// 6. append-only：直接 SQL 证明（V08-1）
// ---------------------------------------------------------------------------

test("A08-V8：V08-1 append-only 直接 SQL——UPDATE/DELETE validation 冻结行均 RAISE ABORT", () => {
  const d = freshMigratedDb();
  try {
    const raw = syntheticUniverseJson();
    const u = loadW3Universe({ raw });
    const pid = ensureProtocolFrozen(d, defaultProtocolInput(u, "2026-12-24T10:00:00.000Z")).id;
    const r1 = seedExecutionRun(d, { equityDays: 30, snapshotId: "snap-v8a" });
    const r2 = seedExecutionRun(d, { equityDays: 30, code: "SH510050", snapshotId: "snap-v8b" });
    const { validationId } = submitValidation(d, { runIds: [r1, r2], protocolId: pid });
    assert.equal(validationId > 0, true);
    assert.throws(
      () => d.prepare(`UPDATE validation SET status = 'validated' WHERE id = ?`).run(validationId),
      /freeze: validation/,
      "直接 UPDATE 必红",
    );
    assert.throws(
      () => d.prepare(`DELETE FROM validation WHERE id = ?`).run(validationId),
      /freeze: validation/,
      "直接 DELETE 必红",
    );
  } finally {
    d.close();
  }
});

test("A08-V9：service 层 submitValidation 输入不足三路显式错误码（非 HTTP 面）", () => {
  const d = freshMigratedDb();
  try {
    const raw = syntheticUniverseJson();
    const u = loadW3Universe({ raw });
    const pid = ensureProtocolFrozen(d, defaultProtocolInput(u, "2026-12-24T10:00:00.000Z")).id;
    assert.throws(() => submitValidation(d, { runIds: [], protocolId: pid }), (e: unknown) => e instanceof Error && (e as { code?: string }).code === "EMPTY_RUN_IDS");
    assert.throws(() => submitValidation(d, { runIds: [1], protocolId: 999 }), (e: unknown) => e instanceof Error && (e as { code?: string }).code === "PROTOCOL_NOT_FOUND");
    assert.throws(() => submitValidation(d, { runIds: [999999], protocolId: pid }), (e: unknown) => e instanceof Error && (e as { code?: string }).code === "RUN_NOT_FOUND");
    const legacyRun = seedExecutionRun(d, { engineId: "legacy-zero-slippage", equityDays: 30, snapshotId: "snap-v9c" });
    assert.throws(() => submitValidation(d, { runIds: [legacyRun], protocolId: pid }), (e: unknown) => e instanceof Error && (e as { code?: string }).code === "NOT_EXECUTION_V1");
    const r1 = seedExecutionRun(d, { equityDays: 30, snapshotId: "snap-v9a" });
    const r2 = seedExecutionRun(d, { equityDays: 30, code: "SH510050", snapshotId: "snap-v9b" });
    const ok = submitValidation(d, { runIds: [r1, r2], protocolId: pid });
    assert.ok(ok.validationId > 0);
  } finally {
    d.close();
  }
});

test("A08-V10：getValidation 不存在返回 null（service 面 404 前置）", () => {
  const d = freshMigratedDb();
  try {
    assert.equal(getValidation(d, 777), null);
  } finally {
    d.close();
  }
});
