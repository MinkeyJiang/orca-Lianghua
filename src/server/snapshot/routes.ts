/**
 * S1-T06-A A06 API —— snapshot router（独立交付；集成时由主管挂载到 index.ts）
 * =====================================================
 * 07 A06 + 共用规则（v2 JSON 信封 ok/degraded/reason/traceId/data；错误附 code、
 * 可重试性和字段路径；400 非法输入，404 无记录，422 规则不满足）：
 * - POST /api/v2/snapshots：{ asOf, decisionAt, universeId, domains, revisionIds }
 *     → 201 { snapshotId, digest, excluded }（新建）
 *     → 200 同输入幂等返回已有（07：同输入可复跑；创建请求幂等语义）
 *     → 400 非法输入（缺字段/非法日历日/revisionIds 非数组）
 *     → 422 UNAVAILABLE_AT_TIME / CONFLICT（缺口超阈值：快照零可用行时拒建，
 *        缺口显式列 excluded 不虚造——07 A06 异常列）
 * - GET  /api/v2/snapshots/:id：快照头 + 清单摘要 + gap 清单；404 未登记
 * - GET  /api/v2/snapshots/:id/items?domain=&instrument=：点时查询行（含 reconstruction）
 *
 * ★ 挂载步骤（T05-B 教训：挂载遗漏导致部署态 404）——集成时主管在 index.ts：
 *   1) import { createSnapshotRouter } from "./snapshot/routes.js";
 *   2) createApp 内 A05 挂载行后加：app.use(createSnapshotRouter({ db: getDb() }));
 * 本文件不改 index.ts（T06-A 红线：不改业务文件）。
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import type Database from "better-sqlite3";
import {
  freezeSnapshot,
  pointInTimeQuery,
  supersedeSnapshot,
  type SnapshotGapRow,
} from "./store.js";

/** router 依赖（注入式；测试传 :memory: 夹具库，hermetic） */
export interface SnapshotRouterDeps {
  db: Database.Database;
  /** 时刻注入（created_at；缺省真实时钟） */
  now?: () => string;
  /** 422 缺口阈值：可用行数 < minAvailableRows 时拒建（缺省 1：至少 1 行） */
  minAvailableRows?: number;
  /** traceId 生成（缺省时间基） */
  traceId?: () => string;
}

/** 非空域清单（excluded 汇总口径：excluded 非空且可用行为 0 → 422） */
function availableRowCount(db: Database.Database, snapshotId: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM snapshot_item WHERE snapshot_id = ?`)
    .get(snapshotId) as { n: number };
  return Number(row.n);
}

/** YYYY-MM-DD 真实日历日校验（与 index.ts isValidCalendarDate 同语义，独立实现零依赖） */
function isValidCalendarDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === s;
}

export function createSnapshotRouter(deps: SnapshotRouterDeps): Router {
  const router = Router();
  const now = deps.now ?? (() => new Date().toISOString());
  const minAvailable = deps.minAvailableRows ?? 1;
  const traceId = deps.traceId ?? (() => `snap-${Date.now()}`);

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

  // ---------- POST /api/v2/snapshots（A06 主契约） ----------
  router.post(
    "/api/v2/snapshots",
    wrap((req, res) => {
      const body = (req.body ?? {}) as {
        asOf?: unknown;
        decisionAt?: unknown;
        universeId?: unknown;
        domains?: unknown;
        revisionIds?: unknown;
      };
      // 400 非法输入（错误附 code 与字段路径——07 共用规则）
      const missing: string[] = [];
      if (typeof body.asOf !== "string" || body.asOf === "") missing.push("asOf");
      if (typeof body.decisionAt !== "string" || body.decisionAt === "") missing.push("decisionAt");
      if (typeof body.universeId !== "string" || body.universeId === "") missing.push("universeId");
      if (!Array.isArray(body.domains) || body.domains.length === 0) missing.push("domains");
      if (!Array.isArray(body.revisionIds)) missing.push("revisionIds");
      if (missing.length > 0) {
        res.status(400).json({
          ok: false,
          degraded: false,
          reason: `缺少或非法字段：${missing.join(", ")}`,
          code: "INVALID_SNAPSHOT_INPUT",
          retryable: false,
          field: missing.join(","),
          traceId: traceId(),
          data: null,
        });
        return;
      }
      const asOf = body.asOf as string;
      if (!isValidCalendarDate(asOf)) {
        res.status(400).json({
          ok: false,
          degraded: false,
          reason: `非法的 asOf 市场日：${asOf}（应为真实存在的日期，YYYY-MM-DD）`,
          code: "INVALID_ASOF",
          retryable: false,
          field: "asOf",
          traceId: traceId(),
          data: null,
        });
        return;
      }
      if (Number.isNaN(Date.parse(body.decisionAt as string))) {
        res.status(400).json({
          ok: false,
          degraded: false,
          reason: `非法的 decisionAt 时刻：${String(body.decisionAt)}（应为 ISO 8601 带偏移）`,
          code: "INVALID_DECISION_AT",
          retryable: false,
          field: "decisionAt",
          traceId: traceId(),
          data: null,
        });
        return;
      }
      const domains = (body.domains as unknown[]).map((d) => String(d));
      const revisionIds = (body.revisionIds as unknown[]).map((v) => Number(v));
      if (revisionIds.some((v) => !Number.isInteger(v) || v <= 0)) {
        res.status(400).json({
          ok: false,
          degraded: false,
          reason: "revisionIds 必须为正整数数组（clean_revision ids）",
          code: "INVALID_REVISION_IDS",
          retryable: false,
          field: "revisionIds",
          traceId: traceId(),
          data: null,
        });
        return;
      }

      // 新建/已有判定先于冻结：取当前快照数（同输入幂等时 count 不变）
      const countBefore = (
        deps.db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }
      ).n;

      const result = freezeSnapshot({
        asOf,
        decisionAt: body.decisionAt as string,
        universeId: body.universeId as string,
        domains,
        revisionIds,
        db: deps.db,
        now,
      });

      // 幂等同输入（07：同输入可复跑）：freezeSnapshot 返回已有快照且快照总数未增
      // → 200 而非 201（创建语义只对真正新建的快照成立）。
      const countAfter = (
        deps.db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }
      ).n;
      const isNew = Number(countAfter) === Number(countBefore) + 1;

      // 422 缺口超阈值：清单零可用行（全部 UNAVAILABLE_AT_TIME/CONFLICT/NO_REVISION）→ 拒建
      // 存储侧仍已落快照与 gap（审计可见：缺口显式列 excluded，不虚造），但契约返回 422。
      const available = availableRowCount(deps.db, result.snapshotId);
      if (available < minAvailable) {
        const codes = new Set(result.excluded.map((g) => g.reason));
        const code = codes.has("CONFLICT") ? "CONFLICT" : "UNAVAILABLE_AT_TIME";
        res.status(422).json({
          ok: false,
          degraded: true,
          reason: `点时快照无可用清单行（缺口 ${result.excluded.length} 项显式列入 excluded）`,
          code,
          retryable: true,
          field: "revisionIds",
          traceId: traceId(),
          data: { snapshotId: result.snapshotId, digest: result.digest, excluded: result.excluded },
        });
        return;
      }

      // 新建 201 / 幂等已有 200（同输入可复跑）；部分缺口 degraded=true（缺口显式列 excluded）
      res.status(isNew ? 201 : 200).json({
        ok: true,
        degraded: result.excluded.length > 0,
        reason: result.excluded.length > 0 ? "PARTIAL_GAPS" : null,
        traceId: traceId(),
        data: { snapshotId: result.snapshotId, digest: result.digest, excluded: result.excluded },
      });
    }),
  );

  // ---------- GET /api/v2/snapshots/:id（头+清单摘要+gap；404 未登记） ----------
  router.get(
    "/api/v2/snapshots/:id",
    wrap((req, res) => {
      const id = String(req.params.id ?? "");
      const head = deps.db
        .prepare(`SELECT snapshot_id, as_of, decision_at, universe_id, digest, status, created_at FROM snapshot WHERE snapshot_id = ?`)
        .get(id) as
        | { snapshot_id: string; as_of: string; decision_at: string; universe_id: string; digest: string; status: string; created_at: string }
        | undefined;
      if (!head) {
        res.status(404).json({
          ok: false,
          degraded: false,
          reason: `未登记快照：${id}`,
          code: "SNAPSHOT_NOT_FOUND",
          retryable: false,
          traceId: traceId(),
          data: null,
        });
        return;
      }
      const items = pointInTimeQuery({ snapshotId: id, db: deps.db });
      const gaps = deps.db
        .prepare(`SELECT domain, instrument_id, reason, detail FROM snapshot_gap WHERE snapshot_id = ? ORDER BY id`)
        .all(id) as { domain: string; instrument_id: string | null; reason: string; detail: string | null }[];
      res.json({
        ok: true,
        degraded: gaps.length > 0,
        reason: gaps.length > 0 ? "HAS_GAPS" : null,
        traceId: traceId(),
        data: {
          snapshotId: head.snapshot_id,
          asOf: head.as_of,
          decisionAt: head.decision_at,
          universeId: head.universe_id,
          digest: head.digest,
          status: head.status,
          createdAt: head.created_at,
          itemCount: items.length,
          /** 清单摘要：行级摘要清单（全量行；digest 可由其排序复算） */
          items: items.map((i) => ({
            domain: i.domain,
            instrumentId: i.instrumentId,
            cleanRevisionId: i.cleanRevisionId,
            reconstruction: i.reconstruction,
            digestPartial: i.digestPartial,
          })),
          /** gap 清单（★B/A06 excluded；数据不虚造） */
          gaps: gaps.map((g) => ({
            domain: g.domain,
            instrumentId: g.instrument_id,
            reason: g.reason,
            detail: g.detail,
          })),
        },
      });
    }),
  );

  // ---------- GET /api/v2/snapshots/:id/items（点时查询行；含 reconstruction） ----------
  router.get(
    "/api/v2/snapshots/:id/items",
    wrap((req, res) => {
      const id = String(req.params.id ?? "");
      const head = deps.db
        .prepare(`SELECT 1 AS x FROM snapshot WHERE snapshot_id = ?`)
        .get(id) as { x: number } | undefined;
      if (!head) {
        res.status(404).json({
          ok: false,
          degraded: false,
          reason: `未登记快照：${id}`,
          code: "SNAPSHOT_NOT_FOUND",
          retryable: false,
          traceId: traceId(),
          data: null,
        });
        return;
      }
      const domain = req.query.domain != null ? String(req.query.domain) : undefined;
      const instrument = req.query.instrument != null ? String(req.query.instrument) : undefined;
      const items = pointInTimeQuery({
        snapshotId: id,
        db: deps.db,
        domain,
        instrumentId: instrument,
      });
      res.json({
        ok: true,
        degraded: items.some((i) => i.reconstruction === "rebuilt"),
        reason: items.some((i) => i.reconstruction === "rebuilt") ? "RECONSTRUCTION_PRESENT" : null,
        traceId: traceId(),
        data: { snapshotId: id, count: items.length, items },
      });
    }),
  );

  // ---------- POST /api/v2/snapshots/:id/supersede（新快照就绪后标记旧快照） ----------
  router.post(
    "/api/v2/snapshots/:id/supersede",
    wrap((req, res) => {
      const id = String(req.params.id ?? "");
      const okFlag = supersedeSnapshot({ snapshotId: id, db: deps.db });
      if (!okFlag) {
        res.status(404).json({
          ok: false,
          degraded: false,
          reason: `未登记快照：${id}`,
          code: "SNAPSHOT_NOT_FOUND",
          retryable: false,
          traceId: traceId(),
          data: null,
        });
        return;
      }
      res.json({ ok: true, degraded: false, reason: null, traceId: traceId(), data: { snapshotId: id, status: "superseded" } });
    }),
  );

  return router;
}
