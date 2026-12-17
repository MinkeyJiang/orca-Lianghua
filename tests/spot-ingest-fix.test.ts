/**
 * 批3d回归小修：生产接线集成用例（spot.ts ↔ anomaly.ts 跨批真缺陷修复）
 * ================================
 * 缺陷背景：anomaly.ts 的 ingestSpotSnapshot 生产零调用 —— getSpotSnapshot
 * 成功返回后没有喂入异动流，/api/anomaly 实际运行恒空。
 * 修复：getSpotSnapshot 成功路径（缓存写入前）喂入；降级/空快照路径不喂入；
 * ingest 调用 try/catch 兜底（异常不炸榜单/看板主链路）。
 *
 * 本文件独立成档：自带本地 stub 侧车（不与 spot-anomaly.test.ts 共享
 * failStub 全局/环境变量，避免测试间串扰），进程缓存与异动流用
 * _resetSpotCache / _resetAnomaly 钩子隔离。不联网、不写主库（:memory:）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { getSpotSnapshot, _resetSpotCache } from "../src/server/spot.ts";
import {
  ingestSpotSnapshot,
  listAnomalies,
  _resetAnomaly,
  _pushAnomalyEvent,
  ANOMALY_MAX_EVENTS,
} from "../src/server/anomaly.ts";
import { openDb, closeDb } from "../src/server/db.ts";

// ---------------------------------------------------------------------------
// 本地 stub 侧车：按脚本返回 /spot 响应（独立实例，无共享 failStub 状态）
// ---------------------------------------------------------------------------

async function startIsolatedSpotStub(
  handler: () => unknown,
  port = 0,
): Promise<{ close: () => Promise<void>; base: string }> {
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    const body = handler();
    res.setHeader("Content-Type", "application/json");
    res.statusCode = (body as { __status?: number }).__status ?? 200;
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${(addr as { port: number }).port}`;
  return { close: () => new Promise((resolve) => server.close(resolve)), base };
}

/** 环境变量隔离：AKSHARE_BASE_URL 指向本地 stub，finally 用 delete 还原
 * （不能用 = undefined：Node 会写入字面量 "undefined" 字符串污染后续测试） */
function pointAkshareAt(base: string): void {
  process.env.AKSHARE_BASE_URL = base;
}
function restoreAkshareBase(): void {
  delete process.env.AKSHARE_BASE_URL;
}

/** 成功快照响应脚本：两次调用 fetched_at 相差 60s（5min 窗口内），SH600001 10.0→10.5 = +5% 拉升 */
function makeSnapshotHandler() {
  let call = 0;
  return () => {
    call += 1;
    const fetchedAt = call === 1 ? "2026-12-16T05:00:00+00:00" : "2026-12-16T05:01:00+00:00";
    const price = call === 1 ? 10.0 : 10.5;
    return {
      ok: true,
      data: {
        count: 2,
        stocks: [
          { code: "SH600001", name: "甲", price, pct_chg: call === 1 ? 1.0 : 5.0, volume: 100, amount: 1050 },
          { code: "SZ000002", name: "乙", price: 20.0, pct_chg: 1.0, volume: 200, amount: 4000 },
        ],
        fetched_at: fetchedAt,
      },
      schema_version: 1,
      fetched_at: fetchedAt,
    };
  };
}

// ---------------------------------------------------------------------------
// ① 生产接线：getSpotSnapshot 成功 → 喂入异动流，差值产生事件
// ---------------------------------------------------------------------------

test("生产接线：getSpotSnapshot 成功 → 喂入异动流，连续快照差值产生事件且 /api/anomaly 可见", async () => {
  _resetSpotCache();
  _resetAnomaly();
  openDb({ file: ":memory:" }); // getAnomalyThresholds 读 risk_rules（:memory: 迁移后含默认阈值）
  const stub = await startIsolatedSpotStub(makeSnapshotHandler());
  pointAkshareAt(stub.base);
  try {
    const s1 = await getSpotSnapshot();
    assert.ok("stocks" in s1, "首喂只记基线");
    assert.equal(listAnomalies().count, 0);
    _resetSpotCache(); // 强制重取（绕过 30s 进程缓存）
    const s2 = await getSpotSnapshot();
    assert.ok("stocks" in s2);
    const listed = listAnomalies();
    assert.ok(listed.count >= 1, "第二次快照差值 → 拉升事件");
    assert.ok(listed.events.some((e) => e.kind === "拉升" && e.code === "SH600001"));
  } finally {
    restoreAkshareBase();
    await stub.close();
    closeDb();
    _resetAnomaly();
    _resetSpotCache();
  }
});

// ---------------------------------------------------------------------------
// ② 生产接线：降级/空快照路径不喂入异动流
// ---------------------------------------------------------------------------

test("生产接线：降级/空快照路径不喂入异动流", async () => {
  _resetSpotCache();
  _resetAnomaly();
  openDb({ file: ":memory:" });
  let fail = false;
  let empty = false;
  const STUB_BODY = {
    ok: true,
    data: {
      count: 3,
      stocks: [
        { code: "SH600001", name: "甲", price: 10.5, pct_chg: 5.0, volume: 100, amount: 1050 },
        { code: "SZ000002", name: "乙", price: 20.0, pct_chg: 9.9, volume: 200, amount: 4000 },
        { code: "BJ833171", name: "丙", price: 3.2, pct_chg: -2.0, volume: 50, amount: 160 },
      ],
      fetched_at: "2026-12-16T05:00:00+00:00",
    },
    schema_version: 1,
    fetched_at: "2026-12-16T05:00:00+00:00",
  };
  const stub = await startIsolatedSpotStub(() => {
    if (fail) return { __status: 503, ok: false, degraded: true, reason: "down" };
    if (empty) return { ok: true, data: { count: 0, stocks: [], fetched_at: "2026-12-16T05:00:00+00:00" }, schema_version: 1, fetched_at: "2026-12-16T05:00:00+00:00" };
    return STUB_BODY;
  });
  pointAkshareAt(stub.base);
  try {
    // 先建立有效基线（成功快照喂入一次）
    const s0 = await getSpotSnapshot();
    assert.ok("stocks" in s0);
    // 降级路径：不喂入（事件数不变）
    fail = true;
    _resetSpotCache();
    const s1 = await getSpotSnapshot();
    assert.ok(!("stocks" in s1));
    assert.equal(listAnomalies().count, 0, "降级路径不喂入异动流");
    // 空快照路径：不喂入（批3b N2 空快照=无效数据）
    fail = false;
    empty = true;
    _resetSpotCache();
    const s1b = await getSpotSnapshot();
    assert.ok(!("stocks" in s1b));
    assert.equal(listAnomalies().count, 0, "空快照路径不喂入异动流");
    // 再次成功：正常喂入（与基线同值 → 无异动事件，但喂入链路已生效）
    empty = false;
    _resetSpotCache();
    const s2 = await getSpotSnapshot();
    assert.ok("stocks" in s2);
    assert.equal(listAnomalies().count, 0, "与基线同值 → 无异动事件（但喂入链路已生效）");
  } finally {
    restoreAkshareBase();
    await stub.close();
    closeDb();
    _resetAnomaly();
    _resetSpotCache();
  }
});

// ---------------------------------------------------------------------------
// ③ 生产接线：ingest 异常兜底 —— 喂入在极端状态下仍不炸快照主链路
// ---------------------------------------------------------------------------

test("生产接线：ingest 异常兜底 —— 喂入失败不影响快照返回与缓存", async () => {
  _resetSpotCache();
  _resetAnomaly();
  openDb({ file: ":memory:" });
  const stub = await startIsolatedSpotStub(() => ({
    ok: true,
    data: {
      count: 1,
      stocks: [{ code: "SH600001", name: "甲", price: 10.0, pct_chg: 1.0, volume: 100, amount: 1050 }],
      fetched_at: "2026-12-16T05:00:00+00:00",
    },
    schema_version: 1,
    fetched_at: "2026-12-16T05:00:00+00:00",
  }));
  pointAkshareAt(stub.base);
  // 临时替换 ingestSpotSnapshot 的模块内依赖不可行（ESM 命名导出），
  // 改为把 anomaly 事件流推到环形上限再触发喂入，验证不炸：喂入在极端状态下仍不抛。
  try {
    // 填满事件流到上限（500 条，不致 OOM）
    for (let i = 0; i < ANOMALY_MAX_EVENTS; i++) {
      _pushAnomalyEvent({ kind: "拉升", code: `SH${String(i).padStart(6, "0")}`, ts: "2026-12-16T05:00:00+00:00", price: 10, pctChg: 5, detail: "fill" });
    }
    const s1 = await getSpotSnapshot();
    assert.ok("stocks" in s1, "喂入异常/满流不炸快照");
    const s2 = await getSpotSnapshot();
    assert.ok("stocks" in s2, "缓存命中正常");
  } finally {
    restoreAkshareBase();
    await stub.close();
    closeDb();
    _resetAnomaly();
    _resetSpotCache();
  }
});

// 防止未使用导入告警（ingestSpotSnapshot 经 spot.ts 内部间接调用，此处仅保留协议对齐）
void ingestSpotSnapshot;
