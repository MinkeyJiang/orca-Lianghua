/**
 * 统一撮合引擎（execution-v1）—— 执行结果正式持久化（F1b，PM handoff msg_edbc6bd3f85a）
 * ================================
 * persistRun 从 routes.ts 私有函数提取为 execution 层正式导出：production POST 路径
 * （routes.ts）、tests（recheck-f1 等回归锁）、平台主跑脚本（scratch/mainrun/w3-mainrun.ts）
 * 三方调用同一实现——删除两处逐字复制的 INSERT 事务（F1 复审阻塞：复制件只能证明复制件
 * 可用，不能证明 routes 持久化链路闭合）。
 *
 * 落库语义（不变，逐字自 routes.persistRun 迁移）：
 * - run 头：四引用 + engine_id/status/code/strategy + params_json/params_digest
 *   （P1 复现性）+ data_source/degraded_reason（P0 provenance；v18 起容 'preloaded'）；
 * - fill_event：逐笔（UNIQUE(run_id,seq)）；equity：逐日净值（UNIQUE(run_id,day)）；
 * - 事务内原子写入（db.transaction）；append-only 账本（只 INSERT，无 UPDATE/DELETE）。
 */

import type Database from "better-sqlite3";
import type { ExecutionResult } from "./engine.js";

/** 执行结果落库（run 头 + fill_event + equity；事务内原子写入；返回新 run id） */
export function persistRun(
  db: Database.Database,
  result: ExecutionResult,
  code: string,
  strategy: string,
  initialCapital: number,
  createdAt: string,
): number {
  const tx = db.transaction(() => {
    const head = db
      .prepare(
        `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        result.snapshotId,
        result.revisionId,
        result.costId,
        result.rulesId,
        result.engineId,
        result.status === "done" ? "done" : "failed",
        code,
        strategy,
        // P1 run 复现性（PM 复检）：canonical 参数快照持久化（不再写 NULL）——
        // 后续读取/重放只认 run 内快照，不回读 registry（strategy_revision 行无 append-only 保障）
        result.paramsJson,
        // v16 一次到位（PM 三轮复检阻塞 4）：digest 同落库——run 行可独立复验，重放前置校验依据
        result.paramsDigest,
        // P0 provenance（PM 三轮复检阻塞 3；F1/v18 起 data_source 容 'preloaded'）：
        // 数据源/降级原因持久化——GET/replay 与 POST 一致的依据
        result.dataSource,
        result.degradedReason,
        initialCapital,
        result.finalEquity,
        createdAt,
      );
    const runId = Number(head.lastInsertRowid);
    const insFill = db.prepare(
      `INSERT INTO fill_event (run_id, seq, trade_date, action, shares, price, fee, cash_after, reject_reason, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const f of result.fills) {
      insFill.run(runId, f.seq, f.tradeDate, f.action, f.shares, f.price, f.fee, f.cashAfter, f.rejectReason, f.reason, createdAt);
    }
    const insEq = db.prepare(`INSERT INTO equity (run_id, day, equity) VALUES (?, ?, ?)`);
    for (const e of result.equity) {
      insEq.run(runId, e.day, e.equity);
    }
    return runId;
  });
  return tx();
}
