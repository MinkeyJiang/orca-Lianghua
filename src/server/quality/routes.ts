/**
 * S1-T05-B A05 API —— 独立 router（集成时由主管统一挂载到 index.ts；本批不改 index.ts）
 * =====================================================
 * 07 A05 + 共用规则（v2 JSON 信封 ok/degraded/reason/traceId/data）：
 * - GET  /api/v2/quality?domain=&asOf=  → checks[]/family/freshness/issues/coverage
 *     · 200 有数据（有缓存降级 degraded=true——冲突/fail/unknown 域）；
 *     · 503 无可用数据（该域无源/无记录）；
 * - GET  /api/v2/quality/issues/:id     → 冲突/问题下钻（candidates 原值并列）；
 * - POST /api/v2/quality/jobs           → 只读重检，202+jobId（排队不等于成功）。
 *
 * 依赖注入：db 句柄 + now + calendar 全部注入（hermetic；集成时由主管接到生产库）。
 * 只读重检 job：内存排队器（本批交付 API 语义与队列壳；执行器复用 runHealthCheck）。
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import type Database from "better-sqlite3";
import { runHealthCheck, domainHealth, type HealthCheckInput } from "./healthEngine.js";
import { issuesForDomain } from "./reconciliation.js";
import type { DomainHealth } from "./types.js";

/** router 依赖（注入式；测试传 :memory: 夹具库） */
export interface QualityRouterDeps {
  db: Database.Database;
  now?: () => string;
  calendar?: HealthCheckInput["calendar"];
  /** 覆盖注入（可选；A05 data.coverage） */
  coverage?: (domain: string) => { confirmed: number; expected: number } | null;
  /** traceId 生成（缺省时间基） */
  traceId?: () => string;
}

/** 只读重检 job 内存队列（202=排队，不等于成功；执行结果落 source_check_log） */
interface QualityJob {
  jobId: string;
  domain: string;
  sourceId?: number;
  asOf?: string;
  state: "queued" | "running" | "done" | "failed";
  createdAt: string;
}

export function createQualityRouter(deps: QualityRouterDeps): Router {
  const router = Router();
  const now = deps.now ?? (() => new Date().toISOString());
  const calendar = deps.calendar ?? (() => ({ available: false }));
  const traceId = deps.traceId ?? (() => `q-${Date.now()}`);
  const jobs = new Map<string, QualityJob>();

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

  // ---------- GET /api/v2/quality?domain=&asOf= ----------
  router.get(
    "/api/v2/quality",
    wrap(async (req, res) => {
      const domain = String(req.query.domain ?? "").trim();
      const asOf = req.query.asOf != null ? String(req.query.asOf) : null;
      if (domain === "") {
        res.status(400).json({ ok: false, degraded: false, reason: "缺少 domain 参数", code: "INVALID_DOMAIN", traceId: traceId(), data: null });
        return;
      }
      const health: DomainHealth | null = domainHealth(deps.db, domain, { asOf: asOf ?? undefined, coverage: deps.coverage?.(domain) ?? null });
      if (!health) {
        // 503 无可用数据（该域无登记源——依赖缺失，非请求错误）
        res.status(503).json({ ok: false, degraded: false, reason: `无可用数据：域 ${domain} 无登记源或全部不可用`, code: "NO_DATA", traceId: traceId(), data: null });
        return;
      }
      // 200 有数据：冲突/fail/unknown → degraded=true（缓存降级语义）
      const degraded =
        health.issues.length > 0 ||
        health.checks.some((c) => c.result !== "pass") ||
        health.freshness !== "fresh";
      res.json({
        ok: true,
        degraded,
        reason: degraded ? (health.issues[0]?.code ?? `CHECK_${health.checks.find((c) => c.result !== "pass")?.type.toUpperCase() ?? "UNKNOWN"}`) : null,
        traceId: traceId(),
        data: {
          domain: health.domain,
          asOf: asOf ?? now(),
          family: health.family,
          checks: health.checks,
          freshness: health.freshness,
          issues: health.issues,
          coverage: health.coverage,
          /** 单源如实标注（family.length===1 → 展示层标「单源仅探索」口径依据） */
          singleSource: health.family.length === 1,
        },
      });
    }),
  );

  // ---------- GET /api/v2/quality/issues/:id（下钻：candidates 原值并列） ----------
  router.get(
    "/api/v2/quality/issues/:id",
    wrap((req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ ok: false, degraded: false, reason: `非法 issue id：${String(req.params.id)}`, code: "INVALID_ISSUE_ID", traceId: traceId(), data: null });
        return;
      }
      const row = deps.db.prepare("SELECT * FROM conflict WHERE id = ?").get(id) as
        | { id: number; domain: string; instrument_id: string; event_at: string; candidates: string; tolerance: string; delta: string; status: string; resolution: string | null; created_at: string; resolved_at: string | null }
        | undefined;
      if (!row) {
        res.status(404).json({ ok: false, degraded: false, reason: `未登记 issue：${id}`, code: "ISSUE_NOT_FOUND", traceId: traceId(), data: null });
        return;
      }
      const candidates = JSON.parse(row.candidates) as { sourceId: number; family: string; values: Record<string, number | null> }[];
      res.json({
        ok: true,
        degraded: row.status === "open",
        reason: row.status === "open" ? "CONFLICT_OPEN" : null,
        traceId: traceId(),
        data: {
          issue: { id: row.id, domain: row.domain, instrumentId: row.instrument_id, eventAt: row.event_at, status: row.status, resolution: row.resolution, createdAt: row.created_at, resolvedAt: row.resolved_at },
          conflict: {
            /** 原值并列展示（不取均值不删改） */
            candidates,
            tolerance: JSON.parse(row.tolerance) as Record<string, number>,
            delta: JSON.parse(row.delta) as Record<string, number>,
            /** 冲突字段禁止研究（05 健康状态表） */
            researchAllowed: false,
          },
        },
      });
    }),
  );

  // ---------- POST /api/v2/quality/jobs（只读重检；202+jobId，排队≠成功） ----------
  router.post(
    "/api/v2/quality/jobs",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as { domain?: unknown; sourceId?: unknown; asOf?: unknown };
      const domain = typeof body.domain === "string" ? body.domain.trim() : "";
      const sourceId = typeof body.sourceId === "number" && Number.isInteger(body.sourceId) ? body.sourceId : undefined;
      if (domain === "") {
        res.status(400).json({ ok: false, degraded: false, reason: "缺少 domain 参数", code: "INVALID_DOMAIN", traceId: traceId(), data: null });
        return;
      }
      const jobId = `qj-${Date.now()}-${jobs.size + 1}`;
      const job: QualityJob = { jobId, domain, sourceId, asOf: typeof body.asOf === "string" ? body.asOf : undefined, state: "queued", createdAt: now() };
      jobs.set(jobId, job);
      // 异步执行（只读重检：只写 source_check_log，不写业务表）
      queueMicrotask(async () => {
        job.state = "running";
        try {
          const sources = sourceId != null
            ? [{ id: sourceId }]
            : (deps.db.prepare("SELECT id FROM source_registry WHERE domain = ? AND (status IS NULL OR status = 'active')").all(domain) as { id: number }[]);
          for (const s of sources) {
            await runHealthCheck({
              db: deps.db,
              sourceId: s.id,
              instrumentId: "recheck",
              domain,
              now: now(),
              fetchImpl: async () => ({ status: 503, ok: false, json: async () => ({}), text: async () => "", latencyMs: 0 }),
              calendar,
              tick: 0.01,
            });
          }
          job.state = "done";
        } catch {
          job.state = "failed";
        }
      });
      // 202：排队不等于成功（07 共用规则）
      res.status(202).json({
        ok: true,
        degraded: false,
        reason: null,
        traceId: traceId(),
        data: { jobId: job.jobId, state: job.state, note: "已排队；排队不等于成功，结果经 GET /api/v2/quality 读最新检查记录" },
      });
    }),
  );

  // ---------- GET /api/v2/quality/jobs/:id（重检进度；内存队列视图） ----------
  router.get(
    "/api/v2/quality/jobs/:id",
    wrap((req, res) => {
      const job = jobs.get(String(req.params.id));
      if (!job) {
        res.status(404).json({ ok: false, degraded: false, reason: `未登记 job：${String(req.params.id)}`, code: "JOB_NOT_FOUND", traceId: traceId(), data: null });
        return;
      }
      res.json({ ok: true, degraded: false, reason: null, traceId: traceId(), data: { jobId: job.jobId, state: job.state, domain: job.domain, createdAt: job.createdAt } });
    }),
  );

  // ---------- GET /api/v2/quality/issues（域下问题清单；issuesForDomain） ----------
  router.get(
    "/api/v2/quality/issues",
    wrap((req, res) => {
      const domain = String(req.query.domain ?? "").trim();
      if (domain === "") {
        res.status(400).json({ ok: false, degraded: false, reason: "缺少 domain 参数", code: "INVALID_DOMAIN", traceId: traceId(), data: null });
        return;
      }
      const issues = issuesForDomain(deps.db, domain);
      res.json({ ok: true, degraded: issues.length > 0, reason: issues.length > 0 ? "CONFLICT_OPEN" : null, traceId: traceId(), data: { domain, count: issues.length, issues } });
    }),
  );

  return router;
}
