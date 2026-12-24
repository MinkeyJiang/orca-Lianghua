/**
 * A07 回测执行 router（S2-T07，§2.1/§2.4）—— 独立文件；集成时由 index.ts 挂载
 * ================================
 * - POST /api/v2/backtests：{ snapshotId, revisionId, costId, rulesId, engineId, interval }
 *     → 201 { ok, data: { jobId, status:"queued" } }
 *     → 400 非法参数（缺字段/类型错/revisionId 不存在/costId/rulesId 不存在）
 *     → 409 VERSION_CHANGED（revisionId 与 registry 当前 paramsVersion 不符）
 *     → 422 RULE_GAP（模型未覆盖品种）| UNAVAILABLE_AT_TIME（snapshotId 缺行）
 * - GET /api/v2/backtests/:id → run 头 + fills[] + rejects[] + equity[]；404 未登记
 * - 引擎硬绑定 execution-v1（A07 只读 execution-v1 run；legacy run 归旧入口）
 *
 * ★ 挂载步骤（T05-B 教训：挂载遗漏导致部署态 404）——index.ts：
 *   1) import { createBacktestV2Router } from "./execution/routes.js";
 *   2) createApp 内 observation 挂载行后加：app.use(createBacktestV2Router({ db: getDb() }));
 */

import { Router } from "express";
import type Database from "better-sqlite3";
import { executeRun, ENGINE_ID, type ExecutionInput } from "./engine.js";
import { HttpError } from "../../shared/codes.js";

export interface BacktestV2RouterDeps {
  db: Database.Database;
  /** 时刻注入（created_at；缺省真实时钟） */
  now?: () => string;
}

/** run 行（存储形态） */
interface RunDbRow {
  id: number;
  snapshot_id: string;
  revision_id: number;
  cost_id: number;
  rules_id: number;
  engine_id: string;
  status: string;
  code: string | null;
  strategy: string | null;
  params_json: string | null;
  initial_capital: number;
  final_equity: number | null;
  created_at: string;
}

export function createBacktestV2Router(deps: BacktestV2RouterDeps): Router {
  const router = Router();
  const db = deps.db;
  const now = deps.now ?? (() => new Date().toISOString());

  // POST /api/v2/backtests：受理（同步执行 execution-v1；status=queued → done）
  router.post("/api/v2/backtests", (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    // 400：缺字段/类型错
    const missing: string[] = [];
    for (const key of ["snapshotId", "revisionId", "costId", "rulesId", "engineId", "interval"] as const) {
      if (body[key] == null || body[key] === "") missing.push(key);
    }
    if (missing.length > 0) {
      throw new HttpError(400, `缺少必填字段：${missing.join(", ")}`);
    }
    if (body.engineId !== ENGINE_ID) {
      throw new HttpError(400, `engineId 必须为 ${ENGINE_ID}（A07 只受理统一撮合引擎）`);
    }
    if (body.interval !== "daily") {
      throw new HttpError(400, `interval 仅支持 daily，收到：${String(body.interval)}`);
    }
    const revisionId = Number(body.revisionId);
    const costId = Number(body.costId);
    const rulesId = Number(body.rulesId);
    const snapshotId = String(body.snapshotId);
    if (!Number.isInteger(revisionId) || revisionId <= 0) throw new HttpError(400, `revisionId 必须为正整数：${String(body.revisionId)}`);
    if (!Number.isInteger(costId) || costId <= 0) throw new HttpError(400, `costId 必须为正整数：${String(body.costId)}`);
    if (!Number.isInteger(rulesId) || rulesId <= 0) throw new HttpError(400, `rulesId 必须为正整数：${String(body.rulesId)}`);
    const code = body.code != null ? String(body.code) : "SH510300";
    const strategy = body.strategy === "breakout" ? ("breakout" as const) : ("ma_cross" as const);
    const initialCapital = body.initialCapital != null ? Number(body.initialCapital) : 10000;
    if (!Number.isFinite(initialCapital) || initialCapital <= 0) throw new HttpError(400, `initialCapital 必须为正数`);

    // 409 VERSION_CHANGED：revisionId 与 registry 当前 paramsVersion 不符（在引擎前置校验前显式判定）
    const rev = db
      .prepare(`SELECT id, name, params_version FROM strategy_revision WHERE id = ?`)
      .get(revisionId) as { id: number; name: string; params_version: number | null } | undefined;
    if (!rev) throw new HttpError(400, `revisionId 不存在：${revisionId}`);
    const st = db.prepare(`SELECT params_version FROM strategies WHERE name = ?`).get(rev.name) as
      | { params_version: number | null }
      | undefined;
    if (st && st.params_version != null && rev.params_version != null && Number(st.params_version) !== Number(rev.params_version)) {
      res.status(409).json({
        ok: false,
        degraded: false,
        reason: `VERSION_CHANGED：revisionId=${revisionId} 的 params_version=${rev.params_version} 与 registry 当前 ${st.params_version} 不符`,
        code: "VERSION_CHANGED",
        data: null,
      });
      return;
    }

    const input: ExecutionInput = {
      db,
      snapshotId,
      revisionId,
      costId,
      rulesId,
      engineId: ENGINE_ID,
      code,
      strategy,
      strategyParams: undefined, // 同版本判定器：读 revisionId 锁定的 params_json 快照
      initialCapital,
      count: 250,
    };
    // 422/400 语义错误（UNAVAILABLE_AT_TIME / RULE_GAP / 引用缺失）由 executeRun 抛出，
    // 统一映射为 v2 信封 { ok:false, degraded:false, reason, code, data:null }（§2.1 错误码契约）
    let result: ReturnType<typeof executeRun>;
    try {
      result = executeRun(input);
    } catch (err) {
      const e = err as Error & { code?: string; status?: number };
      const status = e.status ?? (e.code === "RULE_GAP" || e.code === "UNAVAILABLE_AT_TIME" ? 422 : 400);
      res.status(status).json({ ok: false, degraded: false, reason: e.message ?? String(err), code: e.code ?? "BAD_REQUEST", data: null });
      return;
    }
    // 落库：run 头 + fill_event + equity（append-only 账本）
    const runId = persistRun(db, result, code, strategy, initialCapital, now());
    res.status(201).json({ ok: true, degraded: false, reason: null, data: { jobId: runId, status: "queued" } });
  });

  // GET /api/v2/backtests/:id：run 头 + fills + rejects + equity
  router.get("/api/v2/backtests/:id", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, `非法的 run id：${String(req.params.id)}`);
    const run = db.prepare(`SELECT * FROM run WHERE id = ? AND engine_id = 'execution-v1'`).get(id) as RunDbRow | undefined;
    if (!run) throw new HttpError(404, `回测 run 不存在（或非 execution-v1）：${id}`);
    const fills = (
      db.prepare(`SELECT seq, trade_date, action, shares, price, fee, cash_after, reject_reason, reason FROM fill_event WHERE run_id = ? ORDER BY seq`).all(id) as {
        seq: number;
        trade_date: string;
        action: string;
        shares: number;
        price: number;
        fee: number;
        cash_after: number | null;
        reject_reason: string | null;
        reason: string | null;
      }[]
    ).map((f) => ({
      seq: f.seq,
      tradeDate: f.trade_date,
      action: f.action,
      shares: f.shares,
      price: f.price,
      fee: f.fee,
      cashAfter: f.cash_after,
      rejectReason: f.reject_reason,
      reason: f.reason,
    }));
    const equity = (
      db.prepare(`SELECT day, equity FROM equity WHERE run_id = ? ORDER BY day`).all(id) as { day: string; equity: number }[]
    ).map((e) => ({ day: e.day, equity: e.equity }));
    res.json({
      ok: true,
      degraded: false,
      reason: null,
      data: {
        id: run.id,
        snapshotId: run.snapshot_id,
        revisionId: run.revision_id,
        costId: run.cost_id,
        rulesId: run.rules_id,
        engineId: run.engine_id,
        status: run.status,
        code: run.code,
        strategy: run.strategy,
        initialCapital: run.initial_capital,
        finalEquity: run.final_equity,
        createdAt: run.created_at,
        fills,
        rejects: fills.filter((f) => f.rejectReason != null),
        equity,
      },
    });
  });

  return router;
}

/** 执行结果落库（run 头 + fill_event + equity；事务内原子写入） */
function persistRun(
  db: Database.Database,
  result: ReturnType<typeof executeRun>,
  code: string,
  strategy: string,
  initialCapital: number,
  createdAt: string,
): number {
  const tx = db.transaction(() => {
    const head = db
      .prepare(
        `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, initial_capital, final_equity, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
