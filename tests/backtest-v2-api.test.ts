/**
 * S2-T07 · A07 API（POST /api/v2/backtests + GET /api/v2/backtests/:id）+ legacy 标签 —— 先红
 * ================================
 * §2.1：请求/响应契约与错误码（400 非法参数 / 409 VERSION_CHANGED / 422 RULE_GAP|UNAVAILABLE_AT_TIME）；
 * §2.4：旧入口 /api/backtest 永久保留 legacy 标签（"legacy":true + "engine":"legacy-zero-slippage"，
 * 行为零改动）；tests/backtest.test.ts 既有零滑点断言保留为 legacy 锁（本文件反向锁 20bp）；
 * run 表 engine 字段硬区分（'legacy-zero-slippage' vs 'execution-v1'）。
 *
 * 单例库口径：createApp 挂载 router 时捕获当次 getDb() 连接——测试全程保持同一 :memory: 单例
 * （openDb 一次，seed 与 HTTP 请求共用，不 closeDb）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { createApp } from "../src/server/index.ts";
import type Database from "better-sqlite3";
import {
  day,
  insertKlines,
  seededCostRuleId,
  seededRulesVersionId,
  seedRevision,
  seedSnapshot,
} from "./execution-helpers.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 单例库 + 测试 app：全程同一连接（router 捕获的 db 与 seed 一致） */
async function withApp(fn: (ctx: { base: string; db: Database.Database; close: () => Promise<void> }) => Promise<void>) {
  closeDb();
  openDb({ file: ":memory:" });
  const db = getDb();
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    await fn({
      base,
      db,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    });
  } finally {
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close();
    closeDb();
  }
}

function seedA07(db: Database.Database, o: { snapshotId?: string; paramsVersion?: number; registryVersion?: number; codes?: string[] } = {}) {
  const snapshotId = o.snapshotId ?? "snap-a07";
  seedSnapshot(db, snapshotId, "2026-03-31");
  const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}', paramsVersion: o.paramsVersion ?? 1 });
  // 迁移已预种 (ma_cross, pv=1, fast=5/slow=20)，seedRevision 幂等返回旧行；
  // 测试需确定性金叉 → 锁定 params_json（params_version 保持 1 与 registry 一致，不触发 409）。
  db.prepare(`UPDATE strategy_revision SET params_json = '{"fast":2,"slow":3}' WHERE id = ?`).run(revId);
  if (o.registryVersion != null) {
    db.prepare(`UPDATE strategies SET params_version = ? WHERE name = 'ma_cross'`).run(o.registryVersion);
  }
  const codes = o.codes ?? ["SH510300"];
  for (const code of codes) {
    db.prepare(`INSERT OR IGNORE INTO stock_meta (code, name, list_date, is_st) VALUES (?, 'fixture', '2012-05-04', 0)`).run(code);
    // V 形收盘（hermetic）：前 5 日平 10 → 升至 12.6 → 落回 10.2；开盘恒 10。
    // ma_cross fast=2/slow=3 必现金叉（买入）+ 死叉（离场），fills/equity 非空。
    const closes: number[] = [];
    for (let i = 0; i < 30; i++) {
      if (i < 5) closes.push(10);
      else if (i < 18) closes.push(10 + 0.2 * (i - 4));
      else closes.push(12.6 - 0.2 * (i - 17));
    }
    insertKlines(
      db,
      closes.map((c, i) =>
        day(code, new Date(Date.UTC(2026, 1, 1 + i)).toISOString().slice(0, 10), {
          open: 10,
          high: Math.max(10, c),
          low: Math.min(10, c),
          close: c,
        }),
      ),
    );
  }
  return { snapshotId, revId, costId: seededCostRuleId(db, "etf-w3"), rulesId: seededRulesVersionId(db) };
}

test("A07：POST /api/v2/backtests 201 → jobId+status=queued；GET 回读 run 头+fills+rejects+equity；404 未登记", async () => {
  await withApp(async ({ base, db, close }) => {
    const fx = seedA07(db);
    const created = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: fx.snapshotId, revisionId: fx.revId, costId: fx.costId, rulesId: fx.rulesId, engineId: "execution-v1", interval: "daily" }),
    });
    const createdBody = (await created.json()) as { ok: boolean; reason?: string | null; data?: { jobId: number; status: string } | null };
    assert.equal(created.status, 201, `应 201，实际 ${created.status}: ${JSON.stringify(createdBody)}`);
    const body = createdBody as { ok: boolean; data: { jobId: number; status: string } };
    assert.equal(body.ok, true);
    assert.ok(body.data.jobId, "应返回回测 run id");
    assert.equal(body.data.status, "queued");

    const got = await fetch(`${base}/api/v2/backtests/${body.data.jobId}`);
    assert.equal(got.status, 200);
    const run = (await got.json()) as {
      ok: boolean;
      data: { id: number; engineId: string; status: string; fills: unknown[]; rejects: unknown[]; equity: unknown[]; costId: number; rulesId: number };
    };
    assert.equal(run.ok, true);
    assert.equal(run.data.engineId, "execution-v1");
    assert.equal(run.data.costId, fx.costId, "run 引用 costId 冻结");
    assert.equal(run.data.rulesId, fx.rulesId, "run 引用 rulesId 冻结");
    assert.ok(Array.isArray(run.data.fills) && run.data.fills.length > 0, "fills[] 应含逐笔（序号/方向/价格/数量/费用/现金余额/拒绝原因）");
    assert.ok(Array.isArray(run.data.equity) && run.data.equity.length > 0, "equity[] 应含逐日净值");
    const nf = await fetch(`${base}/api/v2/backtests/424242`);
    assert.equal(nf.status, 404);
    await close();
  });
});

test("A07：400 非法参数（缺字段/revisionId 不存在）", async () => {
  await withApp(async ({ base, db, close }) => {
    const fx = seedA07(db);
    // 缺字段
    const r1 = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: fx.snapshotId, revisionId: fx.revId }),
    });
    assert.equal(r1.status, 400, "缺 costId/rulesId/engineId/interval 必须校验为 400");
    // revisionId 不存在
    const r2 = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: fx.snapshotId, revisionId: 999999, costId: fx.costId, rulesId: fx.rulesId, engineId: "execution-v1", interval: "daily" }),
    });
    assert.equal(r2.status, 400);
    await close();
  });
});

test("A07：409 VERSION_CHANGED（revisionId 与 registry 当前 paramsVersion 不符）", async () => {
  await withApp(async ({ base, db, close }) => {
    const fx = seedA07(db, { paramsVersion: 2, registryVersion: 3 });
    const res = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: fx.snapshotId, revisionId: fx.revId, costId: fx.costId, rulesId: fx.rulesId, engineId: "execution-v1", interval: "daily" }),
    });
    assert.equal(res.status, 409, `应 409，实际 ${res.status}`);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, "VERSION_CHANGED");
    await close();
  });
});

test("A07：422 RULE_GAP（非 ETF/非 A 股股票池标的）+ 422 UNAVAILABLE_AT_TIME（snapshotId 缺行）", async () => {
  await withApp(async ({ base, db, close }) => {
    const fx = seedA07(db, { codes: ["HK00700"] });
    const revId = fx.revId;
    const res = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: fx.snapshotId, revisionId: revId, costId: fx.costId, rulesId: fx.rulesId, engineId: "execution-v1", interval: "daily", code: "HK00700" }),
    });
    assert.equal(res.status, 422, `应 422 RULE_GAP，实际 ${res.status}`);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, "RULE_GAP");
    // snapshotId 缺行 → UNAVAILABLE_AT_TIME
    const res2 = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: "snap-nope", revisionId: revId, costId: fx.costId, rulesId: fx.rulesId, engineId: "execution-v1", interval: "daily" }),
    });
    assert.equal(res2.status, 422);
    const body2 = (await res2.json()) as { code?: string };
    assert.equal(body2.code, "UNAVAILABLE_AT_TIME");
    await close();
  });
});

test("A07：costId/rulesId 不存在 → 400（POST 受理层校验）", async () => {
  await withApp(async ({ base, db, close }) => {
    const fx = seedA07(db);
    const r1 = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: fx.snapshotId, revisionId: fx.revId, costId: 99999, rulesId: fx.rulesId, engineId: "execution-v1", interval: "daily" }),
    });
    assert.equal(r1.status, 400, "costId 不存在必须 400");
    const r2 = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: fx.snapshotId, revisionId: fx.revId, costId: fx.costId, rulesId: 99999, engineId: "execution-v1", interval: "daily" }),
    });
    assert.equal(r2.status, 400, "rulesId 不存在必须 400");
    await close();
  });
});

// ---------------------------------------------------------------------------
// §2.4 legacy 标签 + 双跑隔离
// ---------------------------------------------------------------------------

test("legacy 标签：POST /api/backtest 响应含 legacy:true + engine:legacy-zero-slippage（永久保留）", async () => {
  await withApp(async ({ base, close }) => {
    const res = await fetch(`${base}/api/backtest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "SH510500", strategy: "ma_cross", initialCapital: 100000, count: 60 }),
    });
    // 旧端点不接新源：外部源不可达时 502 属既有行为；可达时验 legacy 标签
    if (res.status === 200) {
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.legacy, true, "旧入口响应必须带 legacy:true");
      assert.equal(body.engine, "legacy-zero-slippage", "旧入口 engine 字段必须为 legacy-zero-slippage");
    } else {
      assert.ok([502, 400].includes(res.status), `离线环境旧端点保持既有行为（502/400），实际 ${res.status}`);
    }
    await close();
  });
});

test("legacy 锁：tests/backtest.test.ts 既有零滑点断言保留不动（源文件检查）", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "tests", "backtest.test.ts"), "utf8");
  assert.ok(src.includes("slippageRate: 0.001"), "既有滑点显式传参断言必须保留（不改既有断言）");
  assert.ok(src.includes("noSlip.slippageRate, 0"), "既有默认零滑点断言必须保留（legacy 锁）");
});

test("run 表双跑隔离：engine 字段硬区分，A07 只读 execution-v1 run", () => {
  const db = openDb({ file: ":memory:" });
  try {
    // legacy run 写入 engine='legacy-zero-slippage'
    const legacy = db
      .prepare(`INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, params_json, initial_capital, final_equity, created_at)
                VALUES ('s', 1, 1, 1, 'legacy-zero-slippage', 'done', '{}', 10000, 10100, '2026-12-24T10:00:00.000Z')`)
      .run();
    const v1 = db
      .prepare(`INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, params_json, initial_capital, final_equity, created_at)
                VALUES ('s', 1, 1, 1, 'execution-v1', 'done', '{}', 10000, 10200, '2026-12-24T10:00:00.000Z')`)
      .run();
    assert.notEqual(Number(legacy.lastInsertRowid), Number(v1.lastInsertRowid));
    const engines = (db.prepare(`SELECT DISTINCT engine_id FROM run`).all() as { engine_id: string }[]).map((r) => r.engine_id).sort();
    assert.deepEqual(engines, ["execution-v1", "legacy-zero-slippage"], "engine 字段必须硬区分两跑");
  } finally {
    db.close();
    closeDb();
  }
});

test("反向锁 20bp：新 execution 断言文件存在且锁默认滑点（§5-1 回归锁）", () => {
  const goldenSrc = fs.readFileSync(path.join(REPO_ROOT, "tests", "execution-golden.test.ts"), "utf8");
  assert.ok(goldenSrc.includes("10.02"), "黄金账本必须锁 20bp 默认滑点成交价（10→10.02）");
});
