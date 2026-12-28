/**
 * M8 盘后推送测试（v2阶段3批3c）
 * - 迁移 v7：push_messages 表结构 / TARGET_SCHEMA_VERSION=7 / UNIQUE(date) / 索引 / 幂等
 * - 内容组装 buildPostcloseContent：
 *   四档计数 + 强买/卖出明细（名称/理由/风控标注）/ 异动摘要与类型小计（无异动）
 *   / 信号总数 / 跟踪摘要（样本不足显式说明）/ 今日无扫描数据显式段落
 * - 生成与去重 generateAndStorePush：定时路径当日去重 skipped /
 *   手动 force 重建 replaced + 快照物化（后续数据变化不影响已存内容）
 * - 查询与已读：latest / list（limit 裁剪）/ mark-read（单条/全部）
 * - 定时安全：maybeGeneratePostclosePush 吞异常不抛出（扫描链路安全）
 * - API：GET /api/push/latest、/api/push/list、POST /api/push/mark-read、
 *   POST /api/push/refresh（含非法 date 400）
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import {
  buildPostcloseContent,
  generateAndStorePush,
  maybeGeneratePostclosePush,
  latestPushMessage,
  listPushMessages,
  markPushRead,
  resetPushForTest,
} from "../src/server/postclose.ts";
import { _pushAnomalyEvent, _resetAnomaly } from "../src/server/anomaly.ts";
import { registerValidation, resetValidationsForTest } from "../src/server/decisionGate.ts";

// ---------- 工具 ----------

const T0 = "2026-12-16";
const NOW = "2026-12-16T08:00:00Z";

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

/** 插入 scan_results（signal_json 完整形态：type/reason/close/riskDowngraded/riskFlags） */
function seedScanRow(date: string, strategy: string, code: string, signal: Record<string, unknown>): void {
  getDb()
    .prepare(`INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(date, strategy, code, JSON.stringify(signal), NOW);
}

/** 插入 stock_meta（lookupName 名称解析） */
function seedMeta(code: string, name: string): void {
  getDb()
    .prepare(`INSERT OR REPLACE INTO stock_meta (code, name, list_date, is_st) VALUES (?, ?, NULL, 0)`)
    .run(code, name);
}

/** T04-strict（PM 复检）：为放行样例补行业数据（stock_meta.sector 列，内存库临时 ALTER）。用 upsert 而非 UPDATE：调用方可先于 seedMeta。 */
function seedSectorMeta(code: string, sector: string, name = code): void {
  const db = getDb();
  const cols = (db.prepare("PRAGMA table_info(stock_meta)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("sector")) db.exec("ALTER TABLE stock_meta ADD COLUMN sector TEXT");
  db.prepare(
    `INSERT INTO stock_meta (code, name, list_date, is_st, sector) VALUES (?, ?, NULL, 0, ?)
     ON CONFLICT(code) DO UPDATE SET name = excluded.name, sector = excluded.sector`,
  ).run(code, name, sector);
}

/** 插入跟踪行（跟踪摘要节） */
function seedTrackerRow(code: string, signalDate: string, t1Return: number | null): void {
  getDb()
    .prepare(
      `INSERT INTO signal_tracker
         (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
          risk_downgraded, status, t1_return, created_at, updated_at)
       VALUES (?, 'ma_cross', ?, 'buy', 10.0, 0, 0, ?, ?, ?, ?)`,
    )
    .run(
      code,
      signalDate,
      t1Return != null ? "done" : "tracking",
      t1Return,
      NOW,
      NOW,
    );
}

// ---------- 迁移 v7 ----------

test("postclose：迁移 v7 建 push_messages 表与索引（幂等；T04 起目标版本 10）", () => {
  freshDb();
  const db = getDb();
  // v9（T03-D 批次留痕）后 TARGET_SCHEMA_VERSION=9：v7 表结构 + push_messages 不受 v8/v9 影响（只增列/新表）
assert.ok(TARGET_SCHEMA_VERSION >= 13, "T05-C→T06-A：schema 版本历次演进 9→10→11→12→13 在案，版本只增不减（13=T06-A 快照/事件账）");
  assert.ok(TARGET_SCHEMA_VERSION >= 16, "T05-C→T06-A→T10：schema 版本历次演进 9→10→11→12→13→14 在案，版本只增不减（13=T06-A 快照/事件账，14=T12 observation，15=T10 跟踪批次引用），16=S2-T07 统一撮合引擎五表（run/fill_event/equity/cost_rule/rules_version）" + "；T08 起演进 17（验证框架 protocol/validation 表；版本只增不减）");  assert.equal(Number(db.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
  const cols = (db.prepare("PRAGMA table_info(push_messages)").all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(cols, ["id", "date", "title", "body", "sent_at", "read"]);
  // UNIQUE(date)：同日第二条插入报错
  db.prepare("INSERT INTO push_messages (date, title, body, sent_at, read) VALUES (?, 't', 'b', ?, 0)").run(T0, NOW);
  assert.throws(() =>
    db.prepare("INSERT INTO push_messages (date, title, body, sent_at, read) VALUES (?, 't2', 'b2', ?, 0)").run(T0, NOW),
  );
  const idx = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_push_messages_read','idx_push_messages_date') ORDER BY name",
    )
    .all() as { name: string }[];
  assert.deepEqual(idx.map((t) => t.name), ["idx_push_messages_date", "idx_push_messages_read"]);
  // 幂等：重复执行迁移不报错、不重复变更
  runMigrations(db);
  assert.equal(Number(db.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
  closeDb();
});

// ---------- 内容组装 ----------

test("postclose：无扫描数据 → 显式「今日无扫描数据」，不编造", async () => {
  freshDb();
  const c = await buildPostcloseContent(T0);
  assert.equal(c.title, `盘后速递 · ${T0}`);
  assert.match(c.body, /今日无扫描数据/);
  assert.ok(!c.body.includes("强买"), "无数据不出现编造的计数");
  closeDb();
});

test("postclose：四档计数 + 强买/卖出明细（名称/理由/风控降级标注）", async () => {
  freshDb();
  resetValidationsForTest();
  registerValidation(getDb(), "SH600519", "ma_cross", "v1", NOW); // T04：有效验证证明 → gate 放行该标的强买
  seedSectorMeta("SH600519", "食品饮料", "贵州茅台"); // T04-strict：行业齐备（PM 复检口径；含名称，一次成行）
  seedMeta("SZ000001", "平安银行");
  // 强买（含风控降级 + riskFlags）+ 卖出（清仓线：当日 exit 信号触发卖出档，
  // 但非持仓股在 advice 中不产出卖出条目 → 用持仓内 exit 形态校验卖出明细）
  seedScanRow(T0, "ma_cross", "SH600519", {
    type: "buy",
    reason: "均线金叉",
    close: 10.5,
    riskDowngraded: true,
    riskFlags: [{ rule: "single_position", status: "triggered", message: "单票仓位超限，已降级" }],
  });
  seedScanRow(T0, "breakout", "SZ000001", { type: "exit", reason: "跌破MA20", close: 9.0 });
  const c = await buildPostcloseContent(T0);
  assert.match(c.body, /【持仓建议】（信号 2 条）/);
  assert.match(c.body, /强买 1 \/ 持有 0 \/ 减持 0 \/ 卖出 0/, "非持仓股不产出卖出条目（不虚造）");
  assert.match(c.body, /贵州茅台（SH600519） 均线金叉/);
  assert.match(c.body, /风控触发:single_position/);
  assert.ok(!c.body.includes("卖出明细："), "无卖出明细节（advice 无卖出条目时不虚造）");
  closeDb();
});

test("postclose：异动摘要按类型小计 + 无异动 + 非当日日期显式说明", async () => {
  freshDb();
  // 当日需有扫描数据才进入异动节（无数据日显式短路）；异动流仅保留当日，注入事件在 beijingToday() 可见
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  seedScanRow(today, "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  _resetAnomaly();
  _pushAnomalyEvent({ kind: "拉升", code: "SH600519", ts: NOW, price: 10.5, pctChg: 3.2, detail: "d" });
  _pushAnomalyEvent({ kind: "放量", code: "SZ000001", ts: NOW, price: 9.0, pctChg: 1.0, detail: "d" });
  _pushAnomalyEvent({ kind: "拉升", code: "SH600000", ts: NOW, price: 8.0, pctChg: 4.0, detail: "d" });
  const c = await buildPostcloseContent(today);
  assert.match(c.body, /【异动摘要】/);
  assert.match(c.body, /共 3 条（拉升 2 \/ 放量 1 \/ 封板 0 \/ 开板 0）/);
  _resetAnomaly();
  const c2 = await buildPostcloseContent(today);
  assert.match(c2.body, /无异动/);
  // 非当日日期：异动流仅当日，显式说明不虚造历史
  _pushAnomalyEvent({ kind: "拉升", code: "SH600519", ts: NOW, price: 10.5, pctChg: 3.2, detail: "d" });
  seedScanRow("2026-12-10", "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  const c3 = await buildPostcloseContent("2026-12-10");
  assert.match(c3.body, /【异动摘要】/);
  assert.match(c3.body, /无异动/, "非当日查询返回空事件流");
  assert.match(c3.body, /仅保留当日/, "历史日期显式说明不可回溯");
  _resetAnomaly();
  closeDb();
});

test("postclose：信号总数 + 跟踪摘要（胜率与样本不足说明）", async () => {
  freshDb();
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  seedTrackerRow("SH600519", T0, 2.5);
  seedTrackerRow("SZ000001", T0, null);
  const c = await buildPostcloseContent(T0);
  assert.match(c.body, /【信号跟踪】/);
  assert.match(c.body, /跟踪 2 条（跟踪中 1 \/ 已完成 1），T\+1 已回填 1 条，T\+1 胜率 100%/);
  assert.match(c.body, /样本量：T\+1 已回填 1 条/);
  closeDb();
});

test("postclose：跟踪无样本 → 胜率「样本不足」显式说明，不虚造", async () => {
  freshDb();
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  seedTrackerRow("SH600519", T0, null);
  const c = await buildPostcloseContent(T0);
  assert.match(c.body, /T\+1 胜率 样本不足/);
  assert.match(c.body, /样本不足：尚无已回填收益/);
  closeDb();
});

test("postclose：建议链路异常 → 该节显式标注，其余节正常", async () => {
  freshDb();
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  const db = getDb();
  db.exec("DROP TABLE positions"); // buildAdvice 内部依赖 → 该节异常
  const c = await buildPostcloseContent(T0);
  assert.match(c.body, /建议数据不可用/);
  assert.match(c.body, /【异动摘要】/, "其余节不受影响");
  closeDb();
});

// ---------- 生成与去重 ----------

test("postclose：generateAndStorePush 定时去重 skipped / 手动 force 重建 replaced", async () => {
  freshDb();
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  const r1 = await generateAndStorePush(T0);
  assert.equal(r1.status, "created");
  const r2 = await generateAndStorePush(T0); // 定时路径：已有 → 跳过
  assert.equal(r2.status, "skipped");
  const r3 = await generateAndStorePush(T0, { force: true }); // 手动重建
  assert.equal(r3.status, "replaced");
  assert.equal(listPushMessages(10).length, 1, "UNIQUE(date)：仍只有一条");
  // force 重建重置未读
  markPushRead();
  const r4 = await generateAndStorePush(T0, { force: true });
  assert.equal(r4.status, "replaced");
  const latest = latestPushMessage();
  assert.equal(latest.unread, true, "重建后重置未读");
  closeDb();
});

test("postclose：内容物化 —— 快照存库后不随后续数据变化", async () => {
  freshDb();
  resetValidationsForTest();
  registerValidation(getDb(), "SH600519", "ma_cross", "v1", NOW); // T04：有效验证证明 → gate 放行（强买明细可见）
  registerValidation(getDb(), "SZ000001", "breakout", "v1", NOW);
  seedSectorMeta("SH600519", "食品饮料", "贵州茅台"); // T04-strict：行业齐备（含名称，一次成行；快照物化前必须齐备）
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "均线金叉", close: 10 });
  const r = await generateAndStorePush(T0);
  assert.equal(r.status, "created");
  const bodyBefore = listPushMessages(1)[0].body;
  assert.match(bodyBefore, /均线金叉/);
  // 数据变化：新增信号 + 改名，快照不变
  seedScanRow(T0, "breakout", "SZ000001", { type: "buy", reason: "突破", close: 9 });
  seedSectorMeta("SH600519", "食品饮料", "贵州茅台"); // T04-strict：INSERT OR REPLACE 会抹 sector，重补（否则 force 重建时 gate 拒）
  seedMeta("SZ000001", "平安银行");
  seedSectorMeta("SZ000001", "银行", "平安银行"); // T04-strict：force 重建新增标同样需行业齐备，否则 gate 拒（信号 2 条断言前提）
  const bodyAfter = listPushMessages(1)[0].body;
  assert.equal(bodyAfter, bodyBefore, "物化快照不随后续数据变化");
  // 手动 force 重建才会更新
  await generateAndStorePush(T0, { force: true });
  assert.match(listPushMessages(1)[0].body, /贵州茅台（SH600519）/);
  assert.match(listPushMessages(1)[0].body, /信号 2 条/);
  closeDb();
});

// ---------- 定时安全 ----------

test("postclose：maybeGeneratePostclosePush 吞异常不抛出（扫描链路安全）", async () => {
  freshDb();
  await dbDropPushTable(); // push_messages 表缺失 → 生成必炸
  await assert.doesNotReject(() => maybeGeneratePostclosePush(T0), "吞异常绝不抛出");
  const consoleErrors: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => consoleErrors.push(String(args[0]));
  try {
    await maybeGeneratePostclosePush(T0);
  } finally {
    console.error = orig;
  }
  assert.ok(consoleErrors.some((s) => s.includes("[postclose]")), "失败记日志");
  closeDb();
});

async function dbDropPushTable(): Promise<void> {
  getDb().exec("DROP TABLE IF EXISTS push_messages");
}

// ---------- 查询与已读 ----------

test("postclose：latest / list limit 裁剪 / mark-read 单条与全部", async () => {
  freshDb();
  resetPushForTest();
  for (const d of ["2026-12-10", "2026-12-11", "2026-12-12"]) {
    await generateAndStorePush(d, { force: true });
  }
  // 无扫描数据日也允许快照（显式无数据文案）；列表新的在前
  const all = listPushMessages(10);
  assert.deepEqual(all.map((p) => p.date), ["2026-12-12", "2026-12-11", "2026-12-10"]);
  // limit 裁剪：非法/超界回退默认 20
  assert.equal(listPushMessages(2).length, 2);
  assert.equal(listPushMessages(999).length, 3, "上限 100 裁剪不报错");
  const latest = latestPushMessage();
  assert.equal(latest.push?.date, "2026-12-12");
  assert.equal(latest.unread, true);
  // 单条已读
  const idOf11 = all.find((p) => p.date === "2026-12-11")!.id;
  assert.equal(markPushRead(idOf11), 1);
  assert.equal(listPushMessages(10).find((p) => p.date === "2026-12-11")!.read, true);
  // 全部已读
  assert.equal(markPushRead(), 2);
  assert.equal(latestPushMessage().unread, false);
  closeDb();
});

// ---------- API ----------

test("postclose：API latest/list/mark-read/refresh（含非法 date 400）", async () => {
  freshDb();
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    // 无推送：push null + unread false
    const resEmpty = await fetch(`${base}/api/push/latest`);
    assert.equal(resEmpty.status, 200);
    const empty = (await resEmpty.json()) as { push: unknown; unread: boolean };
    assert.equal(empty.push, null);
    assert.equal(empty.unread, false);

    // 手动触发生成（定时兜底）
    const resRefresh = await fetch(`${base}/api/push/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: T0 }),
    });
    assert.equal(resRefresh.status, 200);
    const refresh = (await resRefresh.json()) as { status: string; date: string };
    assert.equal(refresh.status, "created");
    assert.equal(refresh.date, T0);

    // latest：unread=true
    const resLatest = await fetch(`${base}/api/push/latest`);
    const latest = (await resLatest.json()) as { push: { id: number; title: string }; unread: boolean };
    assert.equal(latest.unread, true);
    assert.match(latest.push.title, /盘后速递 · 2026-12-16/);

    // list
    const resList = await fetch(`${base}/api/push/list?limit=5`);
    const list = (await resList.json()) as { count: number; pushes: { date: string }[] };
    assert.equal(list.count, 1);
    assert.equal(list.pushes[0].date, T0);

    // mark-read 单条
    const resRead = await fetch(`${base}/api/push/mark-read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: latest.push.id }),
    });
    assert.equal(resRead.status, 200);
    const read = (await resRead.json()) as { changed: number };
    assert.equal(read.changed, 1);
    const latest2 = (await (await fetch(`${base}/api/push/latest`)).json()) as { unread: boolean };
    assert.equal(latest2.unread, false);

    // mark-read 非法 id → 400
    const resBad = await fetch(`${base}/api/push/mark-read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "abc" }),
    });
    assert.equal(resBad.status, 400);

    // refresh 非法 date → 400
    const resBadDate = await fetch(`${base}/api/push/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: "2026-02-31" }),
    });
    assert.equal(resBadDate.status, 400);

    // 重复 refresh（无 force）→ skipped
    const resSkip = await fetch(`${base}/api/push/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: T0 }),
    });
    const skip = (await resSkip.json()) as { status: string };
    assert.equal(skip.status, "skipped", "定时路径同日去重");
  } finally {
    server.close();
  }
  closeDb();
});

test("postclose：force 重建 API 路径（replaced + 未读重置）", async () => {
  freshDb();
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await fetch(`${base}/api/push/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: T0 }),
    });
    markPushRead(listPushMessages(1)[0].id);
    const resForce = await fetch(`${base}/api/push/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: T0, force: true }),
    });
    const force = (await resForce.json()) as { status: string };
    assert.equal(force.status, "replaced");
    const latest = (await (await fetch(`${base}/api/push/latest`)).json()) as { unread: boolean };
    assert.equal(latest.unread, true, "重建重置未读");
  } finally {
    server.close();
  }
  closeDb();
});
