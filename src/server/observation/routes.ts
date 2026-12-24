/**
 * S1-T12 · A12 API —— 独立 router（src/server/observation/routes.ts；本批不挂 index.ts）
 * ================================
 * 07 A12 + 共用规则（v2 JSON 信封 ok/degraded/reason/traceId/data；错误附 code）：
 * - GET   /api/v2/observations?status=&instrument=  → 列表+状态过滤（400 非法状态）
 * - GET   /api/v2/observations/review/due           → 到期复核提示（只读；不触发扫描）
 * - POST  /api/v2/observations                      → 201 创建；重复条件返回原记录（200）
 * - PATCH /api/v2/observations/:id                  → 更新/归档；过期只读（409 EXPIRED_READ_ONLY）
 * - GET   /api/v2/preferences                       → 偏好读回
 * - PATCH /api/v2/preferences                       → 密度等偏好持久化（键值 upsert）
 *
 * C12 红线：观察与自选独立（零 watchlist 表写入）；零 scan_results/scan_jobs/job 写入；
 * 规则写权限独立（本 router 不读写 risk_rules）。
 * 挂载步骤（批2 主管随 T11 执行）：index.ts createApp 内
 *   import { createObservationRouter } from "./observation/routes.js";
 *   app.use(createObservationRouter({ db: getDb() }));
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import type Database from "better-sqlite3";
import { HttpError } from "../../shared/codes.js";
import {
  archiveObservation,
  createObservation,
  getObservation,
  listObservations,
  listReviewDue,
  updateObservation,
  type ListObservationsFilter,
} from "./store.js";

/** router 依赖（注入式；测试传 :memory: 夹具库 + 固定时钟） */
export interface ObservationRouterDeps {
  db: Database.Database;
  now?: () => string;
  /** traceId 生成（缺省时间基） */
  traceId?: () => string;
}

/** 偏好白名单：键 → 值校验（密度等用户偏好；非法键/值 400）。值统一 JSON 序列化落库 */
const PREF_KEYS: Record<string, (v: unknown) => string | null> = {
  density: (v) =>
    typeof v === "string" && ["compact", "cozy", "comfortable"].includes(v) ? JSON.stringify(v) : null,
  defaultExpiryDays: (v) =>
    typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 365 ? JSON.stringify(v) : null,
};

function v2Error(res: Response, status: number, code: string, reason: string, traceId: string, degraded = false): void {
  res.status(status).json({ ok: false, degraded, reason, code, traceId, data: null });
}

function v2Ok(res: Response, traceId: string, data: unknown, degraded = false, reason: string | null = null, status = 200): void {
  res.status(status).json({ ok: true, degraded, reason, traceId, data });
}

export function createObservationRouter(deps: ObservationRouterDeps): Router {
  const router = Router();
  const now = deps.now ?? (() => new Date().toISOString());
  const traceId = deps.traceId ?? (() => `obs-${Date.now()}`);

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

  // ---------- GET /api/v2/observations?status=&instrument= ----------
  router.get(
    "/api/v2/observations",
    wrap((req, res) => {
      const status = req.query.status != null ? String(req.query.status) : undefined;
      const instrument = req.query.instrument != null ? String(req.query.instrument) : undefined;
      let rows;
      try {
        rows = listObservations(deps.db, {
          status: status as ListObservationsFilter["status"],
          instrumentId: instrument,
        });
      } catch (e) {
        if (e instanceof HttpError && e.status === 400) {
          v2Error(res, 400, "INVALID_STATUS", e.message, traceId());
          return;
        }
        throw e;
      }
      res.json({ ok: true, degraded: false, reason: null, traceId: traceId(), data: { count: rows.length, observations: rows } });
    }),
  );

  // ---------- GET /api/v2/observations/review/due（到期复核提示；只读不触发扫描） ----------
  router.get(
    "/api/v2/observations/review/due",
    wrap((_req, res) => {
      const due = listReviewDue(deps.db, { now });
      res.json({
        ok: true,
        degraded: due.length > 0,
        reason: due.length > 0 ? "OBSERVATION_REVIEW_DUE" : null,
        traceId: traceId(),
        data: { count: due.length, observations: due, note: "到期条件仅提示复核；不改变状态、不触发扫描" },
      });
    }),
  );

  // ---------- POST /api/v2/observations（201 创建；重复条件 200 返回原记录） ----------
  router.post(
    "/api/v2/observations",
    wrap((req, res) => {
      const body = (req.body ?? {}) as {
        instrumentId?: unknown;
        condition?: unknown;
        sourceRef?: unknown;
        expiresAt?: unknown;
        note?: unknown;
      };
      try {
        const result = createObservation(
          deps.db,
          {
            instrumentId: String(body.instrumentId ?? ""),
            condition: body.condition,
            sourceRef: typeof body.sourceRef === "string" ? body.sourceRef : null,
            expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : null,
            note: typeof body.note === "string" ? body.note : null,
          },
          { now },
        );
        // 重复条件返回原记录（07 A12）：created=false → 200 + EXISTING 原因
        if (result.created === false) {
          res.status(200).json({ ok: true, degraded: false, reason: "OBSERVATION_EXISTS", traceId: traceId(), data: result });
          return;
        }
        res.status(201).json({ ok: true, degraded: false, reason: null, traceId: traceId(), data: result });
      } catch (e) {
        if (e instanceof HttpError && e.status === 400) {
          v2Error(res, 400, "INVALID_CONDITION", e.message, traceId());
          return;
        }
        throw e;
      }
    }),
  );

  // ---------- PATCH /api/v2/observations/:id（更新/归档；过期只读） ----------
  router.patch(
    "/api/v2/observations/:id",
    wrap((req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        v2Error(res, 400, "INVALID_OBSERVATION_ID", `非法观察 id：${String(req.params.id)}`, traceId());
        return;
      }
      const body = (req.body ?? {}) as { note?: unknown; action?: unknown };
      const patch: { note?: string; action?: "archive" } = {};
      if (body.note !== undefined) {
        if (typeof body.note !== "string") {
          v2Error(res, 400, "INVALID_PATCH", "note 必须是字符串", traceId());
          return;
        }
        patch.note = body.note;
      }
      if (body.action !== undefined) {
        if (body.action !== "archive") {
          v2Error(res, 400, "INVALID_PATCH", `不支持的 action：${String(body.action)}（仅 archive）`, traceId());
          return;
        }
        patch.action = "archive";
      }
      if (Object.keys(patch).length === 0) {
        v2Error(res, 400, "INVALID_PATCH", "空更新：需要 note / action=archive 至少一项", traceId());
        return;
      }
      try {
        // 归档与更新走同一条 PATCH（action 缺省=仅更新 note）
        const updated =
          patch.action === "archive"
            ? updateObservation(deps.db, id, { action: "archive" }, { now })
            : updateObservation(deps.db, id, patch, { now });
        if (!updated) {
          v2Error(res, 404, "OBSERVATION_NOT_FOUND", `未登记观察：${id}`, traceId());
          return;
        }
        res.json({ ok: true, degraded: false, reason: null, traceId: traceId(), data: updated });
      } catch (e) {
        if (e instanceof HttpError && e.status === 409) {
          v2Error(res, 409, "EXPIRED_READ_ONLY", e.message, traceId(), true);
          return;
        }
        throw e;
      }
    }),
  );

  // ---------- GET /api/v2/preferences（偏好读回） ----------
  router.get(
    "/api/v2/preferences",
    wrap((_req, res) => {
      const rows = deps.db
        .prepare(`SELECT pref_key, pref_value FROM preferences WHERE user_key = 'local' ORDER BY pref_key`)
        .all() as { pref_key: string; pref_value: string }[];
      const preferences: Record<string, unknown> = {};
      for (const r of rows) {
        try {
          preferences[r.pref_key] = JSON.parse(r.pref_value);
        } catch {
          preferences[r.pref_key] = r.pref_value;
        }
      }
      res.json({ ok: true, degraded: false, reason: null, traceId: traceId(), data: { userKey: "local", preferences } });
    }),
  );

  // ---------- PATCH /api/v2/preferences（密度等偏好持久化；同键 upsert 不重复建行） ----------
  router.patch(
    "/api/v2/preferences",
    wrap((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const keys = Object.keys(body);
      if (keys.length === 0) {
        v2Error(res, 400, "INVALID_PREFERENCE_KEY", "空更新：至少一个偏好键", traceId());
        return;
      }
      for (const k of keys) {
        if (!(k in PREF_KEYS)) {
          v2Error(res, 400, "INVALID_PREFERENCE_KEY", `未知偏好键：${k}（可用：${Object.keys(PREF_KEYS).join("、")}）`, traceId());
          return;
        }
        const stored = PREF_KEYS[k]!(body[k]);
        if (stored == null) {
          v2Error(res, 400, "INVALID_PREFERENCE_VALUE", `偏好键 ${k} 的值非法`, traceId());
          return;
        }
      }
      const nowStr = now();
      const upsert = deps.db.prepare(
        `INSERT INTO preferences (user_key, pref_key, pref_value, created_at, updated_at)
         VALUES ('local', ?, ?, ?, ?)
         ON CONFLICT (user_key, pref_key)
         DO UPDATE SET pref_value = excluded.pref_value, updated_at = excluded.updated_at`,
      );
      const tx = deps.db.transaction(() => {
        for (const k of keys) {
          upsert.run(k, PREF_KEYS[k]!(body[k]), now(), now());
        }
      });
      tx();

      // 返回全部偏好（含本次未传的既有键——局部更新语义）
      const rows = deps.db
        .prepare(`SELECT pref_key, pref_value FROM preferences WHERE user_key = 'local' ORDER BY pref_key`)
        .all() as { pref_key: string; pref_value: string }[];
      const preferences: Record<string, unknown> = {};
      for (const r of rows) {
        try {
          preferences[r.pref_key] = JSON.parse(r.pref_value);
        } catch {
          preferences[r.pref_key] = r.pref_value;
        }
      }
      res.json({ ok: true, degraded: false, reason: null, traceId: traceId(), data: { userKey: "local", preferences } });
    }),
  );

  return router;
}
