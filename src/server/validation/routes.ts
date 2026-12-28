/**
 * S2-T08 · A08 验证 API router（src/server/validation/routes.ts）
 * ================================
 * 挂载步骤（index.ts createApp 内，observation router 之后）：
 *   import { createValidationRouter } from "./validation/routes.js";
 *   app.use(createValidationRouter({ db: getDb() }));
 *
 * 端点（v2 JSON 信封 ok/degraded/reason/traceId/data；错误附 code）：
 * - POST /api/v2/validations      { runIds, protocolId } → 200 {validationId,status,metrics,reasons}
 *   · 422 输入不足：EMPTY_RUN_IDS / NOT_EXECUTION_V1 / RUN_NOT_FOUND / PROTOCOL_NOT_FOUND
 *   · insufficient（C08-2 样本不足）也是 200（状态语义，非输入错误），不产生资格
 * - GET  /api/v2/validations/:id            → 200 详情（runIds/protocolId/digest）；404 VALIDATION_NOT_FOUND
 * - GET  /api/v2/validations/:id/eligibility → 200 {eligible, reason}（C08-3 资格查询）
 * - POST /api/v2/validations/:id/replay      → 200 {digest, matches:true}；
 *   复算不一致 = 500 REPLAY_DIGEST_MISMATCH（C08-1 引擎非确定性 bug 暴露面）
 * 红线：零 business 表写入（只写 validation append-only 行）；universe/protocol 冻结面零改动。
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import type Database from "better-sqlite3";
import {
  computeValidationDigest,
  eligibility,
  getValidation,
  submitValidation,
  ValidationError,
} from "./validation.js";

/** router 依赖（注入式；测试传 :memory: 夹具库） */
export interface ValidationRouterDeps {
  db: Database.Database;
  /** traceId 生成（缺省时间基） */
  traceId?: () => string;
}

function v2Error(res: Response, status: number, code: string, reason: string, traceId: string): void {
  res.status(status).json({ ok: false, degraded: false, reason, code, traceId, data: null });
}

export function createValidationRouter(deps: ValidationRouterDeps): Router {
  const router = Router();
  const traceId = deps.traceId ?? (() => `val-${Date.now()}`);

  const wrap =
    (fn: (req: Request, res: Response) => Promise<unknown> | unknown) =>
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const r = fn(req, res);
        if (r instanceof Promise) r.catch(next);
      } catch (err) {
        next(err);
      }
    };

  // ---------- POST /api/v2/validations ----------
  router.post(
    "/api/v2/validations",
    wrap((req, res) => {
      const body = (req.body ?? {}) as { runIds?: unknown; protocolId?: unknown };
      const runIds = Array.isArray(body.runIds) ? body.runIds.map((x) => Number(x)) : [];
      const protocolId = Number(body.protocolId);
      try {
        const r = submitValidation(deps.db, { runIds, protocolId });
        res.status(200).json({
          ok: true,
          degraded: false,
          reason: null,
          traceId: traceId(),
          data: {
            validationId: r.validationId,
            status: r.status,
            metrics: r.metrics,
            reasons: r.reasons,
          },
        });
      } catch (e) {
        if (e instanceof ValidationError) {
          v2Error(res, e.status, e.code, e.message, traceId());
          return;
        }
        throw e;
      }
    }),
  );

  // ---------- GET /api/v2/validations/:id ----------
  router.get(
    "/api/v2/validations/:id",
    wrap((req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        v2Error(res, 400, "INVALID_VALIDATION_ID", `非法 validation id：${String(req.params.id)}`, traceId());
        return;
      }
      const v = getValidation(deps.db, id);
      if (!v) {
        v2Error(res, 404, "VALIDATION_NOT_FOUND", `未登记验证：${id}`, traceId());
        return;
      }
      res.json({ ok: true, degraded: false, reason: null, traceId: traceId(), data: v });
    }),
  );

  // ---------- GET /api/v2/validations/:id/eligibility（C08-3） ----------
  router.get(
    "/api/v2/validations/:id/eligibility",
    wrap((req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        v2Error(res, 400, "INVALID_VALIDATION_ID", `非法 validation id：${String(req.params.id)}`, traceId());
        return;
      }
      const el = eligibility(deps.db, id);
      res.json({ ok: true, degraded: !el.eligible, reason: el.reason, traceId: traceId(), data: el });
    }),
  );

  // ---------- POST /api/v2/validations/:id/replay（C08-1 回放复算） ----------
  router.post(
    "/api/v2/validations/:id/replay",
    wrap((req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        v2Error(res, 400, "INVALID_VALIDATION_ID", `非法 validation id：${String(req.params.id)}`, traceId());
        return;
      }
      const v = getValidation(deps.db, id);
      if (!v) {
        v2Error(res, 404, "VALIDATION_NOT_FOUND", `未登记验证：${id}`, traceId());
        return;
      }
      const recomputed = computeValidationDigest(deps.db, v.runIds);
      const matches = v.digest != null && recomputed === v.digest;
      if (!matches) {
        // C08-1：回放复算不一致 = 引擎非确定性 bug 暴露（500，不静默通过）
        v2Error(
          res,
          500,
          "REPLAY_DIGEST_MISMATCH",
          `回放 digest 不一致（C08-1）：落库 ${v.digest} ≠ 复算 ${recomputed}——引擎非确定性或数据被篡改`,
          traceId(),
        );
        return;
      }
      res.json({ ok: true, degraded: false, reason: null, traceId: traceId(), data: { digest: recomputed, matches: true } });
    }),
  );

  return router;
}
