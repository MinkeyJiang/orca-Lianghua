import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb } from "../src/server/db.ts";
import { createApp } from "../src/server/index.ts";

async function startTestApp(opts: { offline?: boolean } = {}) {
  let app: ReturnType<typeof createApp>;
  closeDb(); // 每个用例独立内存库，避免单例跨用例污染
  openDb({ file: ":memory:" });
  if (opts.offline) {
    // 离线用例：依赖注入假的 syncKlines，避免测试期真实联网污染数据。
    // ESM 命名导出不可赋值，因此不能直接改模块对象（会 TypeError）。
    const fakeSync = async (): Promise<
      Awaited<ReturnType<typeof import("../src/server/klines.ts")["syncKlines"]>>
    > => ({
      code: "", fetched: 0, inserted: 0, updated: 0, latestDate: null, rangeStart: null, rangeEnd: null,
    });
    app = createApp({ syncKlines: fakeSync });
  } else {
    app = createApp();
  }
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

test("API：/api/backtest 的 count 真正控制回测窗口（⑦）", async () => {
  const { server, base } = await startTestApp({ offline: true });
  try {
    // 顶置 300 根日K 到内存库，然后分别用 count=40 / count=250 回测
    const total = 300;
    const { getDb } = await import("../src/server/db.ts");
    const ins = getDb().prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const tx = getDb().transaction(() => {
      let price = 10;
      for (let i = 0; i < total; i++) {
        price *= 1.001; // 缓慢上行，保证有金叉
        const date = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
        ins.run("SH510500", date, price, price, price, price, 10000, "test", "2026-01-01T00:00:00Z");
      }
    });
    tx();

    const post = async (count: number) => {
      const res = await fetch(`${base}/api/backtest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "SH510500", strategy: "ma_cross", initialCapital: 100000, count }),
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    const small = await post(40);
    const large = await post(250);
    // ⑦ 旧行为：count 只影响拉取，回测总是用 800 根 → 两者区间相同；新行为：区间应不同
    assert.equal(small.startDate, new Date(Date.UTC(2025, 0, total - 40 + 1)).toISOString().slice(0, 10), `count=40 应从第 ${total - 40 + 1} 根开始，实际 ${small.startDate}`);
    assert.equal(large.startDate, new Date(Date.UTC(2025, 0, total - 250 + 1)).toISOString().slice(0, 10));
    assert.equal(small.equity.length, 40);
    assert.equal(large.equity.length, 250);
    // 品种判定随 code 透传（①）
    assert.equal(small.instrumentType, "etf");
  } finally {
    server.close();
    closeDb();
  }
});

test("API：/api/backtest 校验非法参数", async () => {
  const { server, base } = await startTestApp();
  try {
    const bad = await fetch(`${base}/api/backtest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "NOPE!", initialCapital: 100000 }),
    });
    assert.equal(bad.status, 400);
    const neg = await fetch(`${base}/api/backtest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "SH510500", initialCapital: -5 }),
    });
    assert.equal(neg.status, 400);
  } finally {
    server.close();
    closeDb();
  }
});
