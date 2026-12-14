import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb } from "../src/server/db.ts";
import { createApp } from "../src/server/index.ts";

async function startTestApp() {
  closeDb(); // 每个用例独立内存库，避免单例跨用例污染
  openDb({ file: ":memory:" });
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  return { server, base };
}

test("API：持仓增改删", async () => {
  const { server, base } = await startTestApp();
  try {
    const res1 = await fetch(`${base}/api/positions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "700", quantity: 100, costPrice: 300 }),
    });
    assert.equal(res1.status, 201);
    const created = await res1.json();
    assert.equal(created.code, "HK00700");

    const res2 = await fetch(`${base}/api/positions/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 200 }),
    });
    assert.equal(res2.status, 200);
    const updated = await res2.json();
    assert.equal(updated.quantity, 200);

    const resDel = await fetch(`${base}/api/positions/${created.id}`, { method: "DELETE" });
    assert.equal(resDel.status, 200);

    const resMissing = await fetch(`${base}/api/positions/${created.id}`, { method: "DELETE" });
    assert.equal(resMissing.status, 404);
  } finally {
    server.close();
    closeDb();
  }
});

test("API：pnlPercent 契约为已乘100的百分数", async () => {
  const { server, base } = await startTestApp();
  try {
    const seed = await fetch(`${base}/api/positions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "SH510500", quantity: 10000, costPrice: 6.2 }),
    });
    assert.equal(seed.status, 201);
    const res = await fetch(`${base}/api/positions`);
    const view = await res.json();
    const p = view.positions[0];
    assert.ok(p, "应有持仓行");
    if (p.quote && p.quote.now > 0) {
      const cost = p.quantity * p.costPrice;
      const expected = ((p.quantity * p.quote.now - cost) / cost) * 100;
      assert.ok(
        Math.abs(p.pnlPercent - expected) < 0.01,
        `pnlPercent=${p.pnlPercent} 应约等于 ${expected.toFixed(2)}（百分数单位，不做二次缩放）`,
      );
      const weightSum = view.positions.reduce((acc, x) => acc + (x.weightPercent ?? 0), 0);
      if (view.summary.missingQuoteCodes.length === 0) {
        assert.ok(Math.abs(weightSum - 100) < 0.5, `仓位占比之和应约100，实际 ${weightSum}`);
      }
    }
  } finally {
    server.close();
  }
});

test("API：GET /api/positions 返回看板结构", async () => {
  const { server, base } = await startTestApp();
  try {
    // 空持仓：不触发网络
    const res = await fetch(`${base}/api/positions`);
    assert.equal(res.status, 200);
    const view = await res.json();
    assert.ok(Array.isArray(view.positions));
    assert.ok(view.summary && "totalMarketValue" in view.summary);
    assert.equal(view.positions.length, 0);
  } finally {
    server.close();
  }
});

test("API：自选增删与去重", async () => {
  const { server, base } = await startTestApp();
  try {
    const res = await fetch(`${base}/api/watchlist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "SH600519" }),
    });
    assert.equal(res.status, 201);

    const dup = await fetch(`${base}/api/watchlist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "SH600519" }),
    });
    assert.equal(dup.status, 409);

    const list = await (await fetch(`${base}/api/watchlist`)).json();
    assert.equal(list.length, 1);

    const del = await fetch(`${base}/api/watchlist/SH600519`, { method: "DELETE" });
    assert.equal(del.status, 200);
  } finally {
    server.close();
  }
});

test("API：参数校验返回 400", async () => {
  const { server, base } = await startTestApp();
  try {
    const res = await fetch(`${base}/api/positions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "BAD!", quantity: 1, costPrice: 1 }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.ok(body.error);
  } finally {
    server.close();
  }
});
