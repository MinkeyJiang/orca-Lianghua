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
import { createHash } from "node:crypto";
import { executeRun, canonicalJson, ENGINE_ID, type ExecutionInput } from "./engine.js";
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
  params_digest: string | null;
  data_source: string | null;
  degraded_reason: string | null;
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
    const degraded = result.dataSource === "live";
    res.status(201).json({
      ok: true,
      degraded,
      reason: degraded ? `行情来自活表降级（快照无该标的冻结清单）：${code}` : null,
      data: { jobId: runId, status: "queued" },
    });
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
    // P0 provenance（PM 三轮复检阻塞 3）：GET degraded/reason 读 run 行持久化值（不再硬编码）——
    // POST 201 degraded=true 的 run，GET 200 同样 degraded=true（审计信息不丢）。
    const degraded = run.data_source === "live";
    res.json({
      ok: true,
      degraded,
      reason: degraded ? (run.degraded_reason ?? `行情来自活表降级：${run.code ?? ""}`) : null,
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
        // P1 run 复现性（PM 二轮复检）：GET 必须返回参数快照 + digest——run 行可独立复验/重放
        paramsJson: run.params_json,
        paramsDigest: run.params_digest,
        // P0 provenance（PM 三轮复检阻塞 3）：GET 与 POST/replay 同源——降级状态读 run 行持久化值
        dataSource: run.data_source,
        degradedReason: run.degraded_reason,
        fills,
        rejects: fills.filter((f) => f.rejectReason != null),
        equity,
      },
    });
  });

  /**
   * P1 run 复现性闭环（PM 二轮复检 msg_26809187f338）：DB 重放——读 run 行内 canonical 参数快照
   * （params_json/params_digest）与四引用，重放语义=历史复现：
   * - 参数只认 run 行内快照（paramsJsonLocked），不回读 registry 当前值、不触发 VERSION_CHANGED 409；
   * - digest 校验：params_digest 存在时必须与 SHA-256(params_json) 一致（快照被篡改 → 409 DIGEST_MISMATCH）；
   * - 重放结果与原 run（fill_event/equity 落库行）逐位比对，matches=true/false 如实返回（不虚报）。
   */
  router.post("/api/v2/backtests/:id/replay", (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, `非法的 run id：${String(req.params.id)}`);
  const run = db.prepare(`SELECT * FROM run WHERE id = ? AND engine_id = 'execution-v1'`).get(id) as RunDbRow | undefined;
  if (!run) throw new HttpError(404, `回测 run 不存在（或非 execution-v1）：${id}`);
  if (run.params_json == null) {
    throw new HttpError(409, `run ${id} 无参数快照（params_json 为 NULL，历史遗留行）——无法复现`);
  }
  if (run.params_digest != null) {
    const actual = createHash("sha256").update(run.params_json).digest("hex");
    if (actual !== run.params_digest) {
      res.status(409).json({
        ok: false,
        degraded: false,
        reason: `run ${id} 参数快照 digest 不符（存储 ${run.params_digest} ≠ 现算 ${actual}）——快照疑被篡改，拒绝重放`,
        code: "DIGEST_MISMATCH",
        data: null,
      });
      return;
    }
  }
  const code = run.code ?? "SH510300";
  const strategy = run.strategy === "breakout" ? ("breakout" as const) : ("ma_cross" as const);
  const input: ExecutionInput = {
    db,
    snapshotId: run.snapshot_id,
    revisionId: run.revision_id,
    costId: run.cost_id,
    rulesId: run.rules_id,
    engineId: run.engine_id,
    code,
    strategy,
    strategyParams: undefined,
    // 重放语义=历史复现：参数唯一来源=run 行内 canonical 快照（引擎侧由此绕过 VERSION_CHANGED）
    paramsJsonLocked: run.params_json,
    initialCapital: run.initial_capital,
    count: 250,
  };
  let result: ReturnType<typeof executeRun>;
  try {
    result = executeRun(input);
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    const status = e.status ?? (e.code === "RULE_GAP" || e.code === "UNAVAILABLE_AT_TIME" ? 422 : 400);
    res.status(status).json({ ok: false, degraded: false, reason: e.message ?? String(err), code: e.code ?? "BAD_REQUEST", data: null });
    return;
  }
  // 逐位比对原 run 落库行（fill_event/equity）：matches 如实返回
  const origFills = (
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
  const origEquity = (
    db.prepare(`SELECT day, equity FROM equity WHERE run_id = ? ORDER BY day`).all(id) as { day: string; equity: number }[]
  ).map((e) => ({ day: e.day, equity: e.equity }));
  const matches =
    canonicalJson(result.fills) === canonicalJson(origFills) && canonicalJson(result.equity) === canonicalJson(origEquity);
  // P0 provenance（PM 三轮复检阻塞 3）：replay 信封与 GET 同源——降级状态读 run 行持久化值，
  // 不再由重放现场 dataSource 推导（历史 run 的 provenance 不会随当前快照状态漂移）。
  const degraded = run.data_source === "live";
  res.status(200).json({
    ok: true,
    degraded,
    reason: degraded ? (run.degraded_reason ?? `行情来自活表降级：${code}`) : null,
    data: {
      runId: id,
      matches,
      paramsJson: run.params_json,
      paramsDigest: run.params_digest,
      finalEquity: result.finalEquity,
      fills: result.fills,
      rejects: result.fills.filter((f) => f.rejectReason != null),
      equity: result.equity,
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
        // P0 provenance（PM 三轮复检阻塞 3）：数据源/降级原因持久化——GET/replay 与 POST 一致的依据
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
