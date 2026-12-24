/**
 * S2-T07 PM 四轮复检修复（round 5）· 先红测试（msg_ca4008125a89 两项 P0 残留）
 * ================================
 *
 * 1. P0 多标的/多域快照被误判 digest 篡改：round-4 的头 digest 校验只拿「当前 code」的
 *    行摘要（pointInTimeQuery 按 instrument 过滤），却与整张 snapshot.digest 比较
 *    （store.ts 头 digest=整张清单行摘要排序 SHA-256）——同快照两个 actual 标的时，
 *    执行任一标的都 409 SNAPSHOT_DIGEST_MISMATCH（阻断 W3 14 只 ETF 快照）。
 *    修复：头 digest 用整张 snapshot_item 清单（全 domain×instrument）复算；执行行情仍按
 *    目标标的过滤（pointInTimeQuery 带 instrumentId）。多标的/多域回归 + 破坏测试。
 *
 * 2. P0 冻结清单存在但载荷解析为零行时错误回退活表：round-4 的 allRows.length===0 分支
 *    未区分 frozenItems.length===0——快照有该标的 actual 冻结行但 payload_std=[]（或不可
 *    解析/全非法行）时，静默降级活表且 reason 谎称「快照无该标的冻结清单」。
 *    修复：冻结清单存在（frozenItems.length>0）时 fail-closed——抛 UNAVAILABLE_AT_TIME 422
 *    （载荷不可用），绝不静默活表兜底；仅 frozenItems.length===0（快照确无该标的清单，
 *    历史夹具/未冻结域）才显式降级 live。先红 + 破坏测试。
 *
 * 已过项维持：单标的夹具四项 / rebuilt 拒绝 / digest 篡改拒绝 / provenance / TARGET=16。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { executeRun, canonicalJson, type ExecutionInput } from "../src/server/execution/engine.ts";
import { freezeSnapshot, type SnapshotGapRow } from "../src/server/snapshot/store.ts";
import {
  day,
  freshMigratedDb,
  insertKlines,
  seedSnapshot,
  seededCostRuleId,
  seededRulesVersionId,
  seedRevision,
} from "./execution-helpers.ts";

// ---------------------------------------------------------------------------
// 夹具（沿用 r4；r5 专属：多标的/多域冻结链构造）
// ---------------------------------------------------------------------------

const CROSS_CLOSES = [10, 10, 10, 10, 10.5, 11.5, 10, 10, 10];

function crossDays(code: string): ReturnType<typeof day>[] {
  return CROSS_CLOSES.map((p, i) =>
    day(code, `2026-03-${String(i + 1).padStart(2, "0")}`, { open: p, high: p, low: p, close: p }),
  );
}

type DayRow = { date: string; open: number; high: number; low: number; close: number };

function engineInput(db: ReturnType<typeof freshMigratedDb>, o: Partial<ExecutionInput> = {}): ExecutionInput {
  const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
  return {
    db,
    snapshotId: "snap-r5",
    revisionId: revId,
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
    engineId: "execution-v1",
    code: "SH510300",
    strategy: "ma_cross",
    strategyParams: { fast: 2, slow: 3 },
    initialCapital: 10000,
    signalScript: undefined,
    ...o,
  };
}

/** 单条修订行（payload=日 K 序列 JSON）；返回 clean_revision id */
function insertChainRevision(
  db: Database.Database,
  o: { code: string; days: DayRow[]; ingestedAt: string; payloadOverride?: string; domain?: string },
): number {
  const domain = o.domain ?? "daily-kline";
  const src = db.prepare(`SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain=?`).get(domain) as { id: number };
  const payload = o.payloadOverride ?? JSON.stringify(o.days.map((r) => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, volume: 10000 })));
  const lastDay = o.days[o.days.length - 1]!.date;
  const raw = db
    .prepare(
      `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
       VALUES (?, ?, ?, ?, ?, ?, 'dg-r5', ?)`,
    )
    .run(src.id, o.code, domain, lastDay, o.ingestedAt, o.ingestedAt, payload);
  const clean = db
    .prepare(`INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks) VALUES (?, 'tv-r5', '元', ?, '{}')`)
    .run(Number(raw.lastInsertRowid), payload);
  return Number(clean.lastInsertRowid);
}

/** 多标的冻结：一次 freezeSnapshot 携带多标的（可含多域）的 actual 修订——返回快照头 + gaps */
function freezeMultiChain(
  db: Database.Database,
  o: { chains: { code: string; days: DayRow[]; ingestedAt: string; payloadOverride?: string; domain?: string }[]; asOf: string; decisionAt: string },
): { snapshotId: string; excluded: SnapshotGapRow[] } {
  const revisionIds = o.chains.map((c) => insertChainRevision(db, { ...c, ingestedAt: c.ingestedAt }));
  const domains = [...new Set(o.chains.map((c) => c.domain ?? "daily-kline"))];
  const fz = freezeSnapshot({
    asOf: o.asOf,
    decisionAt: o.decisionAt,
    universeId: "scan",
    domains,
    revisionIds,
    db,
  });
  return { snapshotId: fz.snapshotId, excluded: fz.excluded };
}

// ---------------------------------------------------------------------------
// 阻塞 1（P0）：多标的快照头 digest 误判——单标的行摘要 vs 整清单头 digest
// ---------------------------------------------------------------------------

test("R5-1 前置：同快照两条 actual 冻结行（SH510300+SH510050）——头 digest=整张清单摘要（store 语义在案）", () => {
  const db = freshMigratedDb();
  try {
    const ingested = "2026-03-09T14:55:00+08:00";
    const decisionAt = "2026-03-09T15:00:00+08:00";
    const fz = freezeMultiChain(db, {
      chains: [
        { code: "SH510300", days: crossDays("SH510300"), ingestedAt: ingested },
        { code: "SH510050", days: crossDays("SH510050"), ingestedAt: ingested },
      ],
      asOf: "2026-03-09",
      decisionAt,
    });
    assert.equal(fz.excluded.length, 0, "前置：双 actual 无 gap");
    const items = db
      .prepare(`SELECT COUNT(*) AS n FROM snapshot_item WHERE snapshot_id = ?`)
      .get(fz.snapshotId) as { n: number };
    assert.equal(items.n, 2, "前置：快照清单 2 行（两标的各一）");
  } finally {
    db.close();
  }
});

test("R5-1 P0：多标的同快照执行 SH510300——不得误判 SNAPSHOT_DIGEST_MISMATCH（头 digest=整清单复算）", () => {
  const db = freshMigratedDb();
  try {
    const ingested = "2026-03-09T14:55:00+08:00";
    const decisionAt = "2026-03-09T15:00:00+08:00";
    const fz = freezeMultiChain(db, {
      chains: [
        { code: "SH510300", days: crossDays("SH510300"), ingestedAt: ingested },
        { code: "SH510050", days: crossDays("SH510050"), ingestedAt: ingested },
      ],
      asOf: "2026-03-09",
      decisionAt,
    });
    // round-4 缺陷：执行 SH510300 时头 digest（整清单）≠ 单标的行摘要复算 → 409 误判
    const res = executeRun(engineInput(db, { snapshotId: fz.snapshotId, code: "SH510300" }));
    assert.equal(res.dataSource, "frozen", "多标的快照单标的执行必须走冻结路径（round-4 误判 409 此处红）");
    assert.equal(res.degraded, false);
    assert.ok(res.fills.some((f) => f.action === "buy" && !f.rejectReason), "金叉序列正常成交");
  } finally {
    db.close();
  }
});

test("R5-1 P0：多标的同快照执行 SH510050 同样通过（两标的互不干扰，W3 快照不被阻断）", () => {
  const db = freshMigratedDb();
  try {
    const ingested = "2026-03-09T14:55:00+08:00";
    const fz = freezeMultiChain(db, {
      chains: [
        { code: "SH510300", days: crossDays("SH510300"), ingestedAt: ingested },
        { code: "SH510050", days: crossDays("SH510050"), ingestedAt: ingested },
      ],
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
    });
    const res = executeRun(engineInput(db, { snapshotId: fz.snapshotId, code: "SH510050" }));
    assert.equal(res.dataSource, "frozen");
    assert.ok(res.fills.some((f) => f.action === "buy" && !f.rejectReason));
  } finally {
    db.close();
  }
});

test("R5-1 P0：多域快照（daily-kline+factor）单标的执行不被误判（域过滤后头 digest 仍整清单复算）", () => {
  const db = freshMigratedDb();
  try {
    const ingested = "2026-03-09T14:55:00+08:00";
    const fz = freezeMultiChain(db, {
      chains: [
        { code: "SH510300", days: crossDays("SH510300"), ingestedAt: ingested },
        { code: "SH510300", days: crossDays("SH510300"), ingestedAt: ingested, domain: "factor" },
      ],
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
    });
    // 快照清单含 daily-kline + factor 两域两行；执行只消费 daily-kline 域
    const res = executeRun(engineInput(db, { snapshotId: fz.snapshotId, code: "SH510300" }));
    assert.equal(res.dataSource, "frozen", "多域快照单域执行不得误判篡改（round-4 单标的摘要 vs 整清单 digest 红）");
    assert.ok(res.fills.some((f) => f.action === "buy" && !f.rejectReason));
  } finally {
    db.close();
  }
});

test("R5-1 直接破坏测试：多标的快照篡改其中非执行标的的载荷 → 执行标的仍必须拒绝（整清单校验不放松）", () => {
  const db = freshMigratedDb();
  try {
    const ingested = "2026-03-09T14:55:00+08:00";
    const fz = freezeMultiChain(db, {
      chains: [
        { code: "SH510300", days: crossDays("SH510300"), ingestedAt: ingested },
        { code: "SH510050", days: crossDays("SH510050"), ingestedAt: ingested },
      ],
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
    });
    // 篡改「非执行标的」SH510050 的 payload_std——整清单 digest 复算失配 → 执行 SH510300 必须拒绝
    //（头 digest 校验修复后口径是整清单，任一行被改都失配；这是防篡改强度不放松的直接证明）
    const target = db
      .prepare(`SELECT c.id AS cid FROM snapshot_item si JOIN clean_revision c ON c.id = si.clean_revision_id
                WHERE si.snapshot_id = ? AND si.instrument_id = 'SH510050'`)
      .get(fz.snapshotId) as { cid: number };
    db.prepare(`UPDATE clean_revision SET payload_std = ? WHERE id = ?`).run("[]", target.cid);
    assert.throws(
      () => executeRun(engineInput(db, { snapshotId: fz.snapshotId, code: "SH510300" })),
      (err: unknown) => (err as Error & { code?: string }).code === "SNAPSHOT_DIGEST_MISMATCH",
      "多标的快照任一载荷被篡改 → 执行任一标的都必须 SNAPSHOT_DIGEST_MISMATCH（整清单口径）",
    );
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 阻塞 2（P0）：冻结清单存在但载荷解析为零行 → fail-closed，不得静默活表
// ---------------------------------------------------------------------------

/** 造「actual 冻结行 + payload_std=[]（空数组）」的快照 */
function freezeEmptyPayload(db: Database.Database): string {
  const fz = freezeMultiChain(db, {
    chains: [{ code: "SH510300", days: crossDays("SH510300"), ingestedAt: "2026-03-09T14:55:00+08:00", payloadOverride: "[]" }],
    asOf: "2026-03-09",
    decisionAt: "2026-03-09T15:00:00+08:00",
  });
  assert.equal(fz.excluded.length, 0, "前置：空 payload 冻结为 actual（store 层不解析业务载荷）");
  return fz.snapshotId;
}

test("R5-2 P0：冻结清单存在但 payload_std=[] → fail-closed（UNAVAILABLE_AT_TIME），绝不 dataSource=live", () => {
  const db = freshMigratedDb();
  try {
    // 同日活表有 K 线（round-4 缺陷：此时静默 live 且谎称「快照无该标的冻结清单」）
    insertKlines(db, crossDays("SH510300"));
    const snapId = freezeEmptyPayload(db);
    const item = db
      .prepare(`SELECT COUNT(*) AS n FROM snapshot_item WHERE snapshot_id = ? AND instrument_id = 'SH510300'`)
      .get(snapId) as { n: number };
    assert.equal(item.n, 1, "前置：快照确有该标的 actual 冻结行");
    assert.throws(
      () => executeRun(engineInput(db, { snapshotId: snapId })),
      (err: unknown) => {
        const e = err as Error & { code?: string };
        return e.code === "UNAVAILABLE_AT_TIME" && /冻结清单存在但载荷不可用|payload/.test(e.message);
      },
      "冻结清单存在但载荷为零行 → 必须 UNAVAILABLE_AT_TIME fail-closed（round-4 静默 live 此处红）",
    );
  } finally {
    db.close();
  }
});

test("R5-2 P0：载荷不可解析（非法 JSON）→ 同样 fail-closed 不得 live", () => {
  const db = freshMigratedDb();
  try {
    insertKlines(db, crossDays("SH510300"));
    const fz = freezeMultiChain(db, {
      chains: [{ code: "SH510300", days: crossDays("SH510300"), ingestedAt: "2026-03-09T14:55:00+08:00", payloadOverride: "{{{not-json" }],
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
    });
    assert.throws(
      () => executeRun(engineInput(db, { snapshotId: fz.snapshotId })),
      (err: unknown) => (err as Error & { code?: string }).code === "UNAVAILABLE_AT_TIME",
      "载荷不可解析 → UNAVAILABLE_AT_TIME（不静默 live）",
    );
  } finally {
    db.close();
  }
});

test("R5-2 P0：载荷全非法行（缺 close 数值）→ fail-closed 不得 live", () => {
  const db = freshMigratedDb();
  try {
    insertKlines(db, crossDays("SH510300"));
    const fz = freezeMultiChain(db, {
      chains: [{
        code: "SH510300",
        days: crossDays("SH510300"),
        ingestedAt: "2026-03-09T14:55:00+08:00",
        payloadOverride: JSON.stringify([{ date: "2026-03-01", open: 10, high: 10, low: 10 }]), // 缺 close
      }],
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
    });
    assert.throws(
      () => executeRun(engineInput(db, { snapshotId: fz.snapshotId })),
      (err: unknown) => (err as Error & { code?: string }).code === "UNAVAILABLE_AT_TIME",
      "载荷全非法行（零可用行）→ UNAVAILABLE_AT_TIME（不静默 live）",
    );
  } finally {
    db.close();
  }
});

test("R5-2 对照：快照确无该标的冻结清单（frozenItems.length===0）→ 显式降级 live 保持不变", () => {
  const db = freshMigratedDb();
  try {
    // seedSnapshot 仅头行（无 snapshot_item）→ 快照确无该标的清单 → live 降级语义保留
    seedSnapshot(db, "snap-r5-live", "2026-03-31");
    insertKlines(db, crossDays("SH510300"));
    const res = executeRun(engineInput(db, { snapshotId: "snap-r5-live" }));
    assert.equal(res.dataSource, "live", "无冻结清单 → live 降级（既有语义不变）");
    assert.equal(res.degraded, true);
    assert.ok(res.fills.length > 0);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 已过项维持：单标的 actual 快照执行不受头 digest 口径修复影响
// ---------------------------------------------------------------------------

test("R5-3 维持锁：单标的 actual 快照（round-3/4 夹具）执行照常 frozen（头 digest 口径修复零误伤）", () => {
  const db = freshMigratedDb();
  try {
    const days = crossDays("SH510300");
    insertKlines(db, days);
    const fz = freezeMultiChain(db, {
      chains: [{ code: "SH510300", days, ingestedAt: "2026-03-09T14:55:00+08:00" }],
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
    });
    const a = executeRun(engineInput(db, { snapshotId: fz.snapshotId }));
    const b = executeRun(engineInput(db, { snapshotId: fz.snapshotId }));
    assert.equal(a.dataSource, "frozen");
    assert.equal(b.dataSource, "frozen");
    assert.equal(canonicalJson(b.fills), canonicalJson(a.fills), "单标的快照两跑逐位一致");
  } finally {
    db.close();
  }
});
