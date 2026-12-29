import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { openDb, closeDb, dbPath, getDb } from "./db.js";
import * as positions from "./positions.js";
import * as watchlist from "./watchlist.js";
import { buildPositionsView } from "./portfolio.js";
import { buildExposures, isValidCalendarDate as isValidExposureAsOf } from "./exposures.js";
import { getQuotes, getKlines, searchStocks } from "./quotes.js";
import { getStoredKlines, syncKlines, parseAdjust, applyAdjust } from "./klines.js";
import { seedEtfMetaRows } from "./quant/etfMetaWhitelist.js";
import { normalizeCode } from "../shared/codes.js";
import { buildRulesView } from "./signals.js";
import { runBacktest, type BacktestParams } from "./backtest.js";
import { beijingToday } from "./signals.js";
import { buildAdvice, buildRecommend } from "./advice.js";
import { list, enable, pause, updateParams, get as getStrategyRow } from "./quant/strategyRegistry.js";
import { HttpError } from "../shared/codes.js";
import {
  runScan,
  runScanAsync,
  getScanResults,
  startScanScheduler,
  DEFAULT_STRATEGIES,
  type BacktestStrategy,
} from "./scan.js";
import { getJob, jobStateForDate } from "./scanJobs.js";
import { getSpotRank } from "./spot.js";
import { listAnomalies } from "./anomaly.js";
import { listRiskRules, updateRiskRule } from "./risk.js";
import { createQualityRouter } from "./quality/routes.js";
import { createSnapshotRouter } from "./snapshot/routes.js";
import { createObservationRouter } from "./observation/routes.js";
import { createBacktestV2Router } from "./execution/routes.js";
import { createValidationRouter } from "./validation/routes.js";
import { buildWorkspace } from "./workspace.js";
import { backfillIndustry, industryBreakdown } from "./industry.js";
import { listTrackerRows, trackerSummary, trackingBatchQuery } from "./signal-tracker.js";
import { latestPushMessage, listPushMessages, markPushRead, generateAndStorePush } from "./postclose.js";
import { buildStrategyBoard } from "./strategy-board.js";
import { getDecisionRow, listPendingDecisions } from "./decisionGate.js";
import {
  getRtQuotes,
  getSessionInfo,
  getRtHealth,
  RT_QUOTES_MAX_CODES,
} from "./realtime.js";

/**
 * 真实日历日校验（D1 修复，批2e）：YYYY-MM-DD 且经 Date.parse 回写比对一致。
 * Date.parse 会把 2026-02-31 滚动成 3 月，仅靠正则 + parse 拦不住，必须回写比对。
 * 返回 true 表示合法。
 */
export function isValidCalendarDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false; // 2026-13-99 等解析即无效
  const roundTrip = d.toISOString().slice(0, 10);
  return roundTrip === s; // 2026-02-31 会滚动成 3 月，回写比对不一致
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(__dirname, "..", "public");

export interface CreateAppOptions {
  syncKlines?: typeof syncKlines;
  /** 启动盘后扫描定时器（默认 false；生产 main() 开启，测试默认关） */
  scanScheduler?: boolean;
}

export function createApp(
  deps: CreateAppOptions = {},
): express.Express {
  // 依赖注入：测试可传入假的 syncKlines，避免对 ESM 命名导出赋值（不可行）
  const syncKlinesFn = deps.syncKlines ?? syncKlines;
  if (deps.scanScheduler) {
    // 盘后扫描定时器：每小时检查，交易日北京时间 15:30 后未跑过当天则跑一次
    startScanScheduler();
  }
  const app = express();
  app.use(express.json());
  app.use(express.static(PUB));

  // board-fe-3 任务A：持仓页显式别名 —— /positions 直接渲染同一文件（200，不 301/302）。
  // PM 口径：不许重定向糊弄；express.static 只匹配 /positions.html，无扩展名路径需显式 sendFile。
  app.get(
    ["/positions", "/positions.html"],
    (_req, res) => {
      res.sendFile(path.join(PUB, "positions.html"));
    },
  );

  // T05（A05）：数据健康质量端点——B 引擎 router 挂载（集成补齐：任务书遗留主管职责）
  app.use(createQualityRouter({ db: getDb() }));

  // T06-C（A06 PM 硬条件）：B 快照 router 挂载——/api/v2/snapshots 部署态可达（T05-B 教训：不挂载 = 404 路由）
  app.use(createSnapshotRouter({ db: getDb() }));

  // S1-T12（A12 PM 硬条件，T11 批2 挂载）：观察 router 挂载——/api/v2/observations 部署可达
  // （T12 报告 §4 两行步骤；挂载是接线不是改语义——红线：observation 引擎零改动）
  app.use(createObservationRouter({ db: getDb() }));

  // S2-T07（A07）：统一撮合回测 router 挂载——/api/v2/backtests 部署可达（T05-B 教训：不挂载 = 404）
  app.use(createBacktestV2Router({ db: getDb() }));

  // S2-T08（A08）：验证框架 router 挂载——/api/v2/validations 部署可达（同上教训）
  app.use(createValidationRouter({ db: getDb() }));

  const wrap =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) => {
      fn(req, res).catch(next);
    };

  // ---------- S1-T11（A11）：工作台聚合层 ----------
  // GET /api/v2/workspace：一次请求聚合十模块（行情/自选/涨幅榜/异动/K线/批次摘要/
  // A09 估值摘要/A10 跟踪摘要/T05 健康状态/T12 观察入口）；模块独立降级：
  // 每 module 独立 moduleState（ok/degraded/unavailable+lastSuccessAt）+超时 timedOut
  // （504 语义）；一模块失败不影响其他模块；缺数据不画假线（degradedReason 显式）。
  app.get(
    "/api/v2/workspace",
    wrap(async (_req, res) => {
      const result = await buildWorkspace();
      const unavailable = result.moduleState.filter((m) => m.state === "unavailable");
      const degraded = result.moduleState.filter((m) => m.state === "degraded");
      res.json({
        ok: true,
        degraded: unavailable.length > 0 || degraded.length > 0,
        reason: unavailable.length > 0 ? `MODULE_UNAVAILABLE:${unavailable.map((m) => m.name).join(",")}` : null,
        traceId: `ws-${Date.now()}`,
        data: result,
      });
    }),
  );

  // ---------- 持仓 CRUD ----------
  app.get(
    "/api/positions",
    wrap(async (_req, res) => {
      const view = await buildPositionsView();
      res.json(view);
    }),
  );

  app.post(
    "/api/positions",
    wrap(async (req, res) => {
      const created = positions.createPosition(req.body ?? {});
      res.status(201).json(created);
    }),
  );

  app.put(
    "/api/positions/:id",
    wrap(async (req, res) => {
      // S1-T09（07 A09 修改冲突）：带 If-Match 时与当前 updated_at 比对，
      // 过期（≠当前值）→ 409 STATE_CONFLICT（旧调用不带 If-Match 零变化，兼容）。
      const ifMatch = req.headers["if-match"];
      if (ifMatch != null) {
        const existing = positions.getPosition(Number(req.params.id));
        if (String(ifMatch) !== existing.updatedAt) {
          res.status(409).json({
            ok: false,
            degraded: false,
            reason: `修改冲突：持仓 id=${existing.id} 已被其它修改更新（If-Match 过期；期望 ${String(ifMatch)}，当前 ${existing.updatedAt}）`,
            code: "STATE_CONFLICT",
            retryable: false,
            field: "If-Match",
            traceId: `pos-${Date.now()}`,
            data: { id: existing.id, currentUpdatedAt: existing.updatedAt },
          });
          return;
        }
      }
      const updated = positions.updatePosition(Number(req.params.id), req.body ?? {});
      res.json(updated);
    }),
  );

  app.delete(
    "/api/positions/:id",
    wrap(async (req, res) => {
      res.json(positions.deletePosition(Number(req.params.id)));
    }),
  );

  // ---------- S1-T09（A09）：持仓与估值暴露端点 ----------
  // GET /api/v2/exposures?asOf=：byCurrency（按币种聚合）、coverage（行情覆盖率）、
  // availableCash（现金未核=独立状态 UNKNOWN，PM 口径）、riskVersion（风控规则摘要）、
  // gaps（缺价/缺汇率/现金未核显式分列）。部分估值仍 200（总盈亏 null）——不造亏损不造汇率。
  // 修改冲突语义：旧持仓编辑（POST/PUT/DELETE /api/positions）与 PUT /api/risk/rules/:name
  // 全部保留（07 A09 兼容约束）；PUT 带 If-Match 过期 → 409 STATE_CONFLICT。
  app.get(
    "/api/v2/exposures",
    wrap(async (req, res) => {
      const asOfRaw = req.query.asOf != null ? String(req.query.asOf).trim() : "";
      if (asOfRaw && !isValidExposureAsOf(asOfRaw)) {
        res.status(400).json({
          ok: false,
          degraded: false,
          reason: `非法的 asOf 参数：${asOfRaw}（应为真实存在的日期，YYYY-MM-DD）`,
          code: "INVALID_ASOF",
          retryable: false,
          field: "asOf",
          traceId: `exp-${Date.now()}`,
          data: null,
        });
        return;
      }
      const data = await buildExposures({ asOf: asOfRaw || undefined });
      const allQuotesKnown = data.coverage.quoted === data.coverage.expected;
      const hasGaps = data.gaps.length > 0;
      res.json({
        ok: true,
        degraded: !allQuotesKnown || hasGaps,
        reason: !allQuotesKnown ? "PARTIAL_VALUATION" : hasGaps ? "HAS_GAPS" : null,
        traceId: `exp-${Date.now()}`,
        data,
      });
    }),
  );

  // ---------- 自选 ----------
  app.get(
    "/api/watchlist",
    wrap(async (_req, res) => {
      res.json(watchlist.listWatchlist());
    }),
  );

  app.post(
    "/api/watchlist",
    wrap(async (req, res) => {
      const { code, name } = req.body ?? {};
      const item = watchlist.addWatch(String(code ?? ""), typeof name === "string" ? name : "");
      // Best-effort: backfill the display name from a live quote.
      if (!item.name) {
        try {
          const { quotes } = await getQuotes([item.code]);
          const q = quotes.find((x) => x.code.toUpperCase() === item.code.toUpperCase());
          if (q?.name && q.name !== "---") {
            watchlist.updateWatchName(item.code, q.name);
            item.name = q.name;
          }
        } catch {
          // ignore; name stays empty
        }
      }
      res.status(201).json(item);
    }),
  );

  app.delete(
    "/api/watchlist/:key",
    wrap(async (req, res) => {
      res.json(watchlist.removeWatch(req.params.key as string));
    }),
  );

  // ---------- 行情 ----------
  app.get(
    "/api/quotes",
    wrap(async (req, res) => {
      const codesParam = String(req.query.codes ?? "").trim();
      if (!codesParam) {
        res.json({ quotes: [], failed: [] });
        return;
      }
      const codes = codesParam.split(",").map((c) => c.trim()).filter(Boolean);
      res.json(await getQuotes(codes));
    }),
  );

  app.get(
    "/api/search",
    wrap(async (req, res) => {
      const key = String(req.query.key ?? "");
      res.json(await searchStocks(key));
    }),
  );

  // ---------- 日K ----------
  app.get(
    "/api/klines/:code",
    wrap(async (req, res) => {
      const norm = normalizeCode(String(req.params.code ?? ""));
      if (!norm) {
        res.status(400).json({ error: `无效的股票代码：${req.params.code}` });
        return;
      }
      // adjust=qfq|hf|none（默认 none）：非法值 400；none 原样，qfq 前复权，hf 后复权
      const adjust = parseAdjust(req.query.adjust);
      if (!adjust) {
        res.status(400).json({
          error: `非法的 adjust 参数：${String(req.query.adjust)}（可选 none | qfq | hf，默认 none）`,
        });
        return;
      }
      // Incremental refresh from upstream, then serve the merged store.
      let sync;
      try {
        sync = await syncKlinesFn(norm.code, { count: 120 });
      } catch (err) {
        // Serve whatever we have locally; report sync failure.
        const rows = applyAdjust(getStoredKlines(norm.code), adjust);
        res.json({
          code: norm.code,
          name: null,
          adjust,
          rows,
          syncError: String((err as Error).message ?? err),
        });
        return;
      }
      const rows = applyAdjust(getStoredKlines(norm.code), adjust);
      res.json({ code: norm.code, name: null, adjust, rows, sync });
    }),
  );

  // ---------- 风控信号 ----------
  app.get(
    "/api/rules",
    wrap(async (_req, res) => {
      res.json(await buildRulesView());
    }),
  );

  // ---------- 回测 ----------
  app.post(
    "/api/backtest",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as Partial<BacktestParams> & { code?: string; count?: number };
      const norm = normalizeCode(String(body.code ?? ""));
      if (!norm) {
        res.status(400).json({ error: `无效的股票代码：${body.code}` });
        return;
      }
      const strategy = body.strategy === "breakout" ? "breakout" : "ma_cross";
      const initialCapital = Number(body.initialCapital);
      if (!Number.isFinite(initialCapital) || initialCapital <= 0) {
        res.status(400).json({ error: "initialCapital 必须为正数" });
        return;
      }
      // ⑦ count 真正控制回测窗口：同步并读取同一窗口（30~800），不再硬编码 800
      const count = Math.min(Math.max(Number(body.count) || 250, 30), 800);
      try {
        await syncKlinesFn(norm.code, { count });
      } catch (err) {
        // 同步失败时若本地已有足够历史则降级继续（与 /api/klines 行为一致）
        const stored = getStoredKlines(norm.code, count);
        if (stored.length < 5) {
          res.status(502).json({
            error: `日K获取失败且本地数据不足：${norm.code}（${(err as Error).message ?? err}）`,
          });
          return;
        }
      }
      const rows = getStoredKlines(norm.code, count);
      const result = runBacktest(rows, { ...body, code: norm.code, strategy, initialCapital });
      // §2.4 legacy 保留（S2 内不下线）：行为零改动（零滑点、无费用版本化），响应加标签字段；
      // run 表双跑隔离靠 engine 字段硬区分（legacy run 不写 run 表——旧入口无成本版本化引用）。
      res.json({ ...result, code: norm.code, legacy: true, engine: "legacy-zero-slippage" });
    }),
  );

  // ---------- T03-B：v2 扫描作业 API（A01/A03） ----------
  // POST /api/v2/scan-jobs：date、strategies（继承旧 POST）+ scope、expectedVersions → jobId
  app.post(
    "/api/v2/scan-jobs",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as { date?: unknown; strategies?: unknown; expectedVersions?: unknown };
      let date = beijingToday();
      if (body.date != null && body.date !== "") {
        const s = String(body.date);
        if (!isValidCalendarDate(s)) {
          res.status(400).json({ ok: false, degraded: false, reason: `非法的 date 参数：${String(body.date)}`, code: "INVALID_DATE", data: null });
          return;
        }
        date = s;
      }
      // QA 联动 C：expectedVersions 畸形值（非整数/负数/空名/非对象）→ 422 拒绝，不静默丢弃
      let expectedVersions: Record<string, number> | undefined;
      if (body.expectedVersions != null) {
        if (typeof body.expectedVersions !== "object" || Array.isArray(body.expectedVersions)) {
          res.status(422).json({ ok: false, degraded: false, reason: "expectedVersions 必须为对象（name → 正整数版本）", code: "INVALID_EXPECTED_VERSIONS", data: null });
          return;
        }
        const ev: Record<string, number> = {};
        for (const [k, v] of Object.entries(body.expectedVersions as Record<string, unknown>)) {
          if (k.trim() === "") {
            res.status(422).json({ ok: false, degraded: false, reason: "expectedVersions 含空策略名", code: "INVALID_EXPECTED_VERSIONS", data: null });
            return;
          }
          if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
            res.status(422).json({ ok: false, degraded: false, reason: `expectedVersions[${k}] 必须为正整数，收到：${JSON.stringify(v)}`, code: "INVALID_EXPECTED_VERSIONS", data: null });
            return;
          }
          ev[k] = v;
        }
        expectedVersions = Object.keys(ev).length > 0 ? ev : undefined;
      }
      let strategies: BacktestStrategy[] | undefined;
      if (Array.isArray(body.strategies) && body.strategies.length > 0) {
        strategies = body.strategies.map((s) => String(s)) as BacktestStrategy[];
      }
      try {
        // T02 语义沿器：未知名 422 / retired 409 / VERSION_CHANGED 409 由 resolveEffectiveRoster 报；
        // T01 语义：日历未知 → 422 CALENDAR_UNKNOWN（calendar 注入口径与旧端点一致）。
        const summary = await runScanAsync({ date, strategies, expectedVersions, traceId: `v2-${Date.now()}` });
        // T06-C ④：全 universe 复权研究被疑点事件封锁（EVENT_PENDING）→ v2 信封 422 透传
        //（C06-2 语义贯通：原价扫描已照常完成并留痕；422 是 v2 受理层的透传语义，G3 锁定）
        if (summary.adjustGateBlockedAll && (summary.adjustGateCodes ?? []).includes("EVENT_PENDING")) {
          res.status(422).json({
            ok: false,
            degraded: false,
            reason: `全 universe 复权相关判定被疑点事件封锁（EVENT_PENDING）：原价扫描已完成留痕，复权判定暂停`,
            code: "EVENT_PENDING",
            data: null,
          });
          return;
        }
        res.json({
          ok: true,
          degraded: (summary.missingD ?? 0) > 0 || (summary.warmupInsufficient ?? 0) > 0,
          reason: null,
          traceId: `v2-${summary.date}`,
          data: { date: summary.date, jobIds: summary.jobIds ?? [], state: "succeeded" as const, counts: { signals: summary.signals, universe: summary.universe } },
        });
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.status).json({ ok: false, degraded: false, reason: err.message, code: err.status === 409 ? "STATE_CONFLICT" : "ROSTER_REJECTED", data: null });
          return;
        }
        const code = (err as { code?: string }).code;
        if (code === "CALENDAR_UNKNOWN") {
          res.status(422).json({ ok: false, degraded: false, reason: (err as Error).message, code: "CALENDAR_UNKNOWN", data: null });
          return;
        }
        // T06-C：snapshotStore 4xx 透传（与 POST /api/v2/snapshots 一致语义：UNAVAILABLE_AT_TIME/CONFLICT → 422）
        if (code === "UNAVAILABLE_AT_TIME" || code === "CONFLICT") {
          res.status((err as { status?: number }).status ?? 422).json({ ok: false, degraded: false, reason: (err as Error).message, code, data: null });
          return;
        }
        res.status(502).json({ ok: false, degraded: true, reason: `扫描失败：${(err as Error).message ?? err}`, code: "SCAN_FAILED", data: null });
      }
    }),
  );

  // GET /api/v2/jobs/:id：state、attempt、parentId、counts、reasons、startedAt、endedAt；404 未登记
  app.get(
    "/api/v2/jobs/:id",
    wrap(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ ok: false, degraded: false, reason: `非法 job id：${req.params.id}`, code: "INVALID_JOB_ID", data: null });
        return;
      }
      const job = getJob(getDb(), id);
      if (!job) {
        res.status(404).json({ ok: false, degraded: false, reason: `未登记 job：${id}`, code: "JOB_NOT_FOUND", data: null });
        return;
      }
      res.json({
        ok: true,
        degraded: false,
        reason: null,
        traceId: job.trace_id,
        data: {
          id: job.id,
          state: job.state,
          attempt: job.attempt,
          parentId: job.parent_job_id,
          marketDate: job.market_date,
          scope: job.scope,
          strategyRevisionId: job.strategy_revision_id,
          counts: {
            planned: job.count_planned,
            excluded: job.count_excluded,
            evaluated: job.count_evaluated,
            missing: job.count_missing,
            failed: job.count_failed,
            signals: job.count_signals,
            exits: job.count_exits,
            uniqueSecurities: job.count_unique_securities,
          },
          reasons: job.error_class ? [job.error_class] : [],
          startedAt: job.started_at,
          endedAt: job.ended_at,
        },
      });
    }),
  );

  // GET /api/v2/jobs/by-date/:date?strategy=：按日期查；无 job → not_run 视图（裁定⑧）
  app.get(
    "/api/v2/jobs/by-date/:date",
    wrap(async (req, res) => {
      const date = String(req.params.date ?? "").trim();
      if (!isValidCalendarDate(date)) {
        res.status(400).json({ ok: false, degraded: false, reason: "非法的 date 参数（应为真实存在的日期，YYYY-MM-DD）", code: "INVALID_DATE", data: null });
        return;
      }
      const strategyRaw = String(req.query.strategy ?? "").trim() || undefined;
      const view = jobStateForDate(getDb(), date, strategyRaw);
      res.json({
        ok: true,
        degraded: false,
        reason: null,
        traceId: null,
        data: {
          date,
          state: view.state,
          jobs: view.jobs.map((j) => ({
            id: j.id,
            state: j.state,
            attempt: j.attempt,
            parentId: j.parent_job_id,
            strategyRevisionId: j.strategy_revision_id,
            counts: {
              planned: j.count_planned,
              signals: j.count_signals,
              exits: j.count_exits,
            },
            startedAt: j.started_at,
            endedAt: j.ended_at,
          })),
        },
      });
    }),
  );

  // ---------- 盘后全市场扫描（v2阶段2批2a） ----------
  // POST /api/scan/run：手动触发（body 可传 date，默认北京时间今天）
  app.post(
    "/api/scan/run",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as { date?: unknown; strategies?: unknown; expectedVersions?: unknown };
      let date = beijingToday();
      if (body.date != null && body.date !== "") {
        const s = String(body.date);
        // D1（批2e）：追加真实日历日检查（拦 2026-13-99 / 2026-02-31 等滚动日期）
        if (!isValidCalendarDate(s)) {
          res.status(400).json({ error: `非法的 date 参数：${String(body.date)}（应为真实存在的日期，YYYY-MM-DD）` });
          return;
        }
        date = s;
      }
      // T02（R02）：显式点名与定时执行走同一 effectiveRoster 解析——不在路由层本地过滤；
      // 未知名 422、retired 409、版本不符 409 VERSION_CHANGED 由 resolveEffectiveRoster 分类拒绝。
      // 新增可选 expectedVersions（name → paramsVersion）供调用方声明参数快照；
      // 不接受调用方自带参数（无参数覆盖入口），参数一律 registry 当前快照装配。
      let strategies: BacktestStrategy[] | undefined;
      let expectedVersions: Record<string, number> | undefined;
      if (Array.isArray(body.strategies) && body.strategies.length > 0) {
        strategies = body.strategies.map((s) => String(s)) as BacktestStrategy[];
      }
      if (body.expectedVersions != null && typeof body.expectedVersions === "object" && !Array.isArray(body.expectedVersions)) {
        const ev: Record<string, number> = {};
        for (const [k, v] of Object.entries(body.expectedVersions as Record<string, unknown>)) {
          const n = Number(v);
          if (Number.isFinite(n) && Number.isInteger(n) && n > 0) ev[k] = n;
        }
        if (Object.keys(ev).length > 0) expectedVersions = ev;
      }
      try {
        res.json(await runScanAsync({ date, strategies, expectedVersions }));
      } catch (err) {
        // T02（R02）：名册分类拒绝（retired 409 / 未知名 422 / VERSION_CHANGED 409）
        // 原样透传状态码与语义；其余（stock_meta fixture 缺失/损坏等）仍 502。
        if (err instanceof HttpError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        // stock_meta fixture 缺失/损坏等：扫描无法进行，返回 502
        res.status(502).json({ error: `扫描失败：${(err as Error).message ?? err}` });
      }
    }),
  );

  // GET /api/scan/results?date=&strategy=：读 scan_results
  app.get(
    "/api/scan/results",
    wrap(async (req, res) => {
      const date = String(req.query.date ?? "").trim();
      // D1（批2e）：追加真实日历日检查
      if (!isValidCalendarDate(date)) {
        res.status(400).json({ error: "缺少或非法的 date 参数（应为真实存在的日期，YYYY-MM-DD）" });
        return;
      }
      const strategyRaw = String(req.query.strategy ?? "").trim();
      const results = getScanResults(date, strategyRaw || undefined);
      res.json({ date, strategy: strategyRaw || null, count: results.length, results });
    }),
  );

  // GET /api/scan/summary?date=：当日买入信号聚合统计（N2推荐页统计条）
  app.get(
    "/api/scan/summary",
    wrap(async (req, res) => {
      const date = String(req.query.date ?? "").trim();
      if (!isValidCalendarDate(date)) {
        res.status(400).json({ error: "缺少或非法的 date 参数（应为真实存在的日期，YYYY-MM-DD）" });
        return;
      }
      res.json(await buildRecommend(date));
    }),
  );

  // ---------- N1 持仓建议（v2阶段2批2d） ----------
  // GET /api/advice?date=：四档建议（默认北京时间今天）
  app.get(
    "/api/advice",
    wrap(async (req, res) => {
      const dateRaw = String(req.query.date ?? "").trim();
      if (dateRaw && !isValidCalendarDate(dateRaw)) {
        res.status(400).json({ error: `非法的 date 参数：${dateRaw}（应为真实存在的日期，YYYY-MM-DD）` });
        return;
      }
      res.json(await buildAdvice(dateRaw || beijingToday()));
    }),
  );

  // ---------- N3 实时涨幅排行（批2e） ----------
  // GET /api/spot/rank?limit=20：全市场涨幅榜 TopN（来自侧车 spot，Node 30s 控频）
  app.get(
    "/api/spot/rank",
    wrap(async (req, res) => {
      const r = await getSpotRank(req.query.limit);
      if (!r.ok) {
        res.status(503).json(r);
        return;
      }
      res.json(r);
    }),
  );

  // ---------- N4 异动监测（批2e） ----------
  // GET /api/anomaly?date=：当日异动事件流（内存保留，最多 500 条）
  app.get(
    "/api/anomaly",
    wrap(async (req, res) => {
      const dateRaw = String(req.query.date ?? "").trim();
      if (dateRaw && !isValidCalendarDate(dateRaw)) {
        res.status(400).json({ error: `非法的 date 参数：${dateRaw}（应为 YYYY-MM-DD）` });
        return;
      }
      res.json(listAnomalies(dateRaw || undefined));
    }),
  );

  // ---------- M9 信号跟踪（批3b） ----------
  // GET /api/signals/track?date=&limit=：跟踪清单（T+1/T+5 回填态 + 状态标注，数据不虚造）
  app.get(
    "/api/signals/track",
    wrap(async (req, res) => {
      const dateRaw = String(req.query.date ?? "").trim();
      if (dateRaw && !isValidCalendarDate(dateRaw)) {
        res.status(400).json({ error: `非法的 date 参数：${dateRaw}（应为真实存在的日期，YYYY-MM-DD）` });
        return;
      }
      const limitRaw = Number(req.query.limit);
      const limit = Number.isFinite(limitRaw) && req.query.limit != null && String(req.query.limit).trim() !== ""
        ? limitRaw
        : undefined;
      const results = listTrackerRows(dateRaw || undefined, limit);
      res.json({ date: dateRaw || null, count: results.length, results });
    }),
  );

  // GET /api/signals/track/summary?date=：跟踪汇总（总数/tracking/done/T+1、T+5 胜率，
  // 胜率分母=已回填数，样本不足显式 note 说明，不虚造）
  app.get(
    "/api/signals/track/summary",
    wrap(async (req, res) => {
      const dateRaw = String(req.query.date ?? "").trim();
      if (dateRaw && !isValidCalendarDate(dateRaw)) {
        res.status(400).json({ error: `非法的 date 参数：${dateRaw}（应为真实存在的日期，YYYY-MM-DD）` });
        return;
      }
      res.json(trackerSummary(dateRaw || undefined));
    }),
  );

  // ---------- T10 A10：跟踪与复盘（分母口径 C10） ----------
  // GET /api/v2/tracking?jobId=&revisionId=&cursor=&type=&limit=：跟踪分母与记录（v2 信封）。
  // 分母口径（C10）：eligibleN=登记在册 buy 候选（应回填数）；filledN=各期限已回填数
  // （独立分母，仅已回填进入各自分母）；胜率分母=已回填数；缺价/停牌保留 null+missingReason
  // 不推移日期；jobId/revisionId 过滤 → 旧批次分母不因新批次变化（不重计）。
  app.get(
    "/api/v2/tracking",
    wrap(async (req, res) => {
      const jobIdRaw = req.query.jobId != null ? String(req.query.jobId).trim() : "";
      let jobId: number | undefined;
      if (jobIdRaw !== "") {
        const n = Number(jobIdRaw);
        if (!Number.isInteger(n) || n <= 0) {
          res.status(400).json({ ok: false, degraded: false, reason: `非法的 jobId：${jobIdRaw}（应为正整数）`, code: "INVALID_JOB_ID", data: null });
          return;
        }
        jobId = n;
      }
      const revRaw = req.query.revisionId != null ? String(req.query.revisionId).trim() : "";
      let revisionId: number | undefined;
      if (revRaw !== "") {
        const n = Number(revRaw);
        if (!Number.isInteger(n) || n <= 0) {
          res.status(400).json({ ok: false, degraded: false, reason: `非法的 revisionId：${revRaw}（应为正整数）`, code: "INVALID_REVISION_ID", data: null });
          return;
        }
        revisionId = n;
      }
      const typeRaw = req.query.type != null ? String(req.query.type).trim() : "";
      if (typeRaw !== "" && !/^[a-z_]{1,32}$/i.test(typeRaw)) {
        res.status(400).json({ ok: false, degraded: false, reason: `非法的 type：${typeRaw}`, code: "INVALID_TYPE", data: null });
        return;
      }
      const cursorRaw = req.query.cursor != null ? String(req.query.cursor).trim() : "";
      if (cursorRaw !== "" && !/^\d+$/.test(cursorRaw)) {
        res.status(400).json({ ok: false, degraded: false, reason: `非法的 cursor：${cursorRaw}（应为正整数 id）`, code: "INVALID_CURSOR", data: null });
        return;
      }
      const limitRaw = Number(req.query.limit);
      const limit = Number.isFinite(limitRaw) && req.query.limit != null && String(req.query.limit).trim() !== "" ? limitRaw : undefined;
      const result = trackingBatchQuery({
        ...(jobId != null ? { jobId } : {}),
        ...(revisionId != null ? { revisionId } : {}),
        ...(cursorRaw !== "" ? { cursor: cursorRaw } : {}),
        ...(typeRaw !== "" ? { type: typeRaw } : {}),
        ...(limit != null ? { limit } : {}),
      });
      // 有缺因行（停牌/缺价留空）→ degraded 显式（数据不虚造，差异可见）
      const hasGaps = result.records.some((r) => r.t1MissingReason != null || r.t5MissingReason != null);
      res.json({
        ok: true,
        degraded: hasGaps,
        reason: hasGaps ? "HAS_MISSING_REASONS" : null,
        traceId: null,
        data: result,
      });
    }),
  );

  // ---------- 风控规则引擎（批3a M7） ----------
  // GET /api/risk/rules：全量风控规则（含 enabled 与 params，默认阈值）
  app.get(
    "/api/risk/rules",
    wrap(async (_req, res) => {
      res.json({ rules: listRiskRules() });
    }),
  );

  // PUT /api/risk/rules/:name：更新单条规则（body {params?, enabled?}）；未知规则 404，非法 400
  // 规则变更后评估即时生效：anomaly 阈值每次 detectAnomalies 实时读表，
  // 扫描/建议每次执行时读表构造评估输入，无进程内缓存。
  app.put(
    "/api/risk/rules/:name",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as { params?: unknown; enabled?: unknown };
      const paramsBody =
        body.params != null && typeof body.params === "object" && !Array.isArray(body.params)
          ? (body.params as Record<string, unknown>)
          : undefined;
      const row = updateRiskRule(String(req.params.name ?? ""), {
        params: paramsBody,
        enabled: body.enabled,
      });
      res.json(row);
    }),
  );

  // ---------- M8 盘后推送（批3c） ----------
  // GET /api/push/latest：最新一条推送 + 未读标记（无推送 {push:null,unread:false}）
  app.get(
    "/api/push/latest",
    wrap(async (_req, res) => {
      res.json(latestPushMessage());
    }),
  );

  // GET /api/push/list?limit=：历史推送（新的在前；limit 裁剪 1~100，默认 20）
  app.get(
    "/api/push/list",
    wrap(async (req, res) => {
      const limitRaw = req.query.limit;
      const limit =
        limitRaw != null && String(limitRaw).trim() !== "" ? Number(limitRaw) : undefined;
      const pushes = listPushMessages(limit);
      res.json({ count: pushes.length, pushes });
    }),
  );

  // POST /api/push/mark-read：标记已读（body {id?}；不带 id 全部标记）
  app.post(
    "/api/push/mark-read",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as { id?: unknown };
      let id: number | undefined;
      if (body.id != null) {
        const n = Number(body.id);
        if (!Number.isInteger(n) || n <= 0) {
          res.status(400).json({ error: `非法的 id：${String(body.id)}（应为正整数）` });
          return;
        }
        id = n;
      }
      const changed = markPushRead(id);
      res.json({ ok: true, changed });
    }),
  );

  // POST /api/push/refresh：手动触发盘后速递（兜底；body {date?, force?}，默认北京时间今天）
  // 定时路径当日已生成 → skipped；force=true 重建快照（内容物化覆盖 + 重置未读）。
  app.post(
    "/api/push/refresh",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as { date?: unknown; force?: unknown };
      const dateRaw = body.date == null ? "" : String(body.date).trim();
      if (dateRaw && !isValidCalendarDate(dateRaw)) {
        res.status(400).json({ error: `非法的 date 参数：${dateRaw}（应为真实存在的日期，YYYY-MM-DD）` });
        return;
      }
      const date = dateRaw || beijingToday();
      const result = await generateAndStorePush(date, { force: body.force === true });
      res.json({ date, ...result });
    }),
  );

  // ---------- board-fe-2 §1-②：行业数据源接入（stock_meta.industry 回填） ----------
  // POST /api/v2/industry/backfill：拉侧车 /industry-map（同花顺行业源）→ UPSERT
  // stock_meta.industry。降级信封：侧车不可用/空映射 → ok:false + reason，绝不虚构。
  // 覆盖范围：仅 A 股（SH/SZ/BJ）；港股/美股无可用免费源保持 NULL（coverageNote 披露）。
  app.post(
    "/api/v2/industry/backfill",
    wrap(async (_req, res) => {
      const r = await backfillIndustry();
      if (!r.ok) {
        res.status(503).json(r);
        return;
      }
      res.json(r);
    }),
  );

  // GET /api/v2/industry/breakdown：持仓行业分布（workspace「持仓板块」数据源；
  // weightPercent 缺失行不参与聚合但计数保留；行业缺失显式 null 桶垫底，不虚构归属）。
  app.get(
    "/api/v2/industry/breakdown",
    wrap(async (_req, res) => {
      const view = await buildPositionsView();
      const positions = (view.positions ?? []).map((p: { code: string; weightPercent: number | null }) => ({
        code: p.code,
        weightPercent: p.weightPercent,
      }));
      res.json(industryBreakdown(positions));
    }),
  );

  // ---------- N5 量化策略板块页（批3d M14） ----------
  // GET /api/strategy-board：每策略一行（名称/描述/启停 + 最新交易日推荐列表 +
  // trackerSeriesByStrategy 收益跟踪：T+1/T+5 胜率与均值，分母=已回填数，样本不足显式说明）
  app.get(
    "/api/strategy-board",
    wrap(async (_req, res) => {
      res.json(await buildStrategyBoard());
    }),
  );

  // GET /api/v2/decisions/pending：被拒待办队列（哪条信号、什么原因被拒；独立离场待办可查）
  // B1 修复（QA 终验）：pending 字面路由必须注册在 :id 之前——Express 按注册顺序匹配，
  // 首版 :id 先注册，"pending" 命中 :id 段被 Number() 判非法实返 400（队列端点不可达死代码）。
  app.get(
    "/api/v2/decisions/pending",
    wrap(async (req, res) => {
      const limitRaw = Number(req.query.limit);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 200) : 50;
      const rows = listPendingDecisions(getDb(), limit);
      res.json({ ok: true, degraded: false, reason: null, traceId: null, data: { count: rows.length, decisions: rows } });
    }),
  );

  // GET /api/v2/decisions/:id：决策日志（A04 语义：拒绝也是可读决策，200 allowed=false）；404 未登记
  // B1 同修：:id 保留原字符串匹配 + 显式 400 INVALID_DECISION_ID——方案选择理由：
  // (a) Express 5（path-to-regexp 8）不支持 :id(\\d+) 内联约束，收窄需换 RegExp 路由，
  //     会改变 params 形态且非数字 id 从 400 变 404（两处行为变化）；
  // (b) 仅调注册顺序（QA 建议一）：字面路由先注册即达唯一目的，对既有行为零破坏。
  // 故选「调整注册顺序」为主修，不额外收窄；防回归由本批新增的 pending 200 HTTP 断言
  // + 非数字 id 400 断言锁定（tests/t04-decision-gate.test.ts API 用例）。
  app.get(
    "/api/v2/decisions/:id",
    wrap(async (req, res) => {
      const raw = String(req.params.id ?? "");
      // B1 同修：pending 已先注册（字面路由），走到这里的一定是 :id 段——非数字 id 显式
      // 400 INVALID_DECISION_ID（保留首版对非法 id 的显式语义，QA 断言同步覆盖）。
      const id = Number(raw);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ ok: false, degraded: false, reason: `非法 decision id：${raw}`, code: "INVALID_DECISION_ID", data: null });
        return;
      }
      const row = getDecisionRow(getDb(), id);
      if (!row) {
        res.status(404).json({ ok: false, degraded: false, reason: `未登记决策：${id}`, code: "DECISION_NOT_FOUND", data: null });
        return;
      }
      res.json({ ok: true, degraded: false, reason: null, traceId: row.traceId, data: row });
    }),
  );

  // ---------- 策略管理（v2阶段2批2c；Q2 修复批 P0-1/P1：写路径切 registry 唯一写入点） ----------
  // GET /api/strategies：全量策略列表（v8 全字段：version/displayName/owner/requiredData/
  // paramsSchema/status/paramsVersion；enabled 由 status 派生保一个版本兼容）
  app.get(
    "/api/strategies",
    wrap(async (_req, res) => {
      res.json({ strategies: list() });
    }),
  );

  // POST /api/strategies/:name/enabled：启停（body {enabled:boolean}）；未知名 404，非法 body 400。
  // P0-1：写路径切 registry——enable 走白名单+二次校验+params_version 递增；pause 走 registry.pause
  //（retired：enable 409 不可复活；pause retired 也 409——语义见 registry）。
  app.post(
    "/api/strategies/:name/enabled",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as { enabled?: unknown };
      if (typeof body.enabled !== "boolean") {
        throw new HttpError(400, "enabled 必须为 boolean");
      }
      const name = String(req.params.name ?? "");
      // 先探活（未知名 404 语义与旧行为一致）
      getStrategyRow(name);
      const row = body.enabled
        ? await enable(name, {}, { skipProbe: false }) // enable 走完整 registry 语义（白名单+二次校验+version 递增）
        : pause(name); // pause 走 registry（只停新入场不停离场）
      res.json(row);
    }),
  );

  // PUT /api/strategies/:name/params：参数更新（body {fast?,slow?,lookback?}）；未知名 404，非法 400。
  // P0-1：切 registry.enable（params_schema 白名单校验 + params_version 递增；fast<slow 约束由
  // 原有 fast<slow 语义保留在路由层前置校验）。
  app.put(
    "/api/strategies/:name/params",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as { fast?: unknown; slow?: unknown; lookback?: unknown };
      const keys = Object.keys(body ?? {});
      if (keys.length === 0) {
        throw new HttpError(400, "至少提供一个参数：fast / slow / lookback");
      }
      for (const key of keys) {
        if (key !== "fast" && key !== "slow" && key !== "lookback") {
          throw new HttpError(400, `未知参数：${key}（允许 fast / slow / lookback）`);
        }
      }
      // fast<slow 约束（registry schema 无跨参校验，保留原语义前置检查）
      const fast = (body as { fast?: unknown }).fast;
      const slow = (body as { slow?: unknown }).slow;
      if (fast != null && slow != null && Number(slow) <= Number(fast)) {
        throw new HttpError(400, `slow 必须大于 fast（fast=${fast}, slow=${slow}）`);
      }
      const name = String(req.params.name ?? "");
      getStrategyRow(name); // 未知名 404
      const params: Record<string, number> = {};
      for (const key of ["fast", "slow", "lookback"] as const) {
        if ((body as Record<string, unknown>)[key] === undefined) continue;
        const v = (body as Record<string, unknown>)[key];
        if (typeof v !== "number" || !Number.isInteger(v) || v <= 0 || v > 250) {
          throw new HttpError(400, `${key} 必须为 1..250 的正整数，收到：${JSON.stringify(v)}`);
        }
        params[key] = v;
      }
      // R2 P0 定稿：参数更新只改 params+params_version，不改变 active/paused 生命周期
      //（不再借道 enable；retired 409 定义已冻结）；无 required_data 探测（那是激活语义）
      const row = updateParams(name, params);
      res.json(row);
    }),
  );

  app.get(
    "/api/health",
    wrap(async (_req, res) => {
      res.json({ ok: true, db: dbPath(), time: new Date().toISOString() });
    }),
  );

  // ---------- rt-dashboard-v1 实时取数与看板自动刷新（后端 §2） ----------
  // GET /api/realtime/quotes?codes=SH512480,SZ159915：逐标的带 source 标注 + ageMs；
  // 进程 30s TTL 缓存 + single-flight（复用 spot.ts 模式）；降级不虚构（§0.5）。
  app.get(
    "/api/realtime/quotes",
    wrap(async (req, res) => {
      const codesParam = String(req.query.codes ?? "").trim();
      if (!codesParam) {
        res.status(400).json({ ok: false, degraded: false, reason: "缺少 codes 参数（逗号分隔，如 SH512480,SZ159915）" });
        return;
      }
      const codes = codesParam.split(",").map((c) => c.trim()).filter(Boolean);
      if (codes.length > RT_QUOTES_MAX_CODES) {
        res.status(400).json({ ok: false, degraded: false, reason: `codes 超过单批上限 ${RT_QUOTES_MAX_CODES}（收到 ${codes.length}）` });
        return;
      }
      try {
        res.json(await getRtQuotes(codes));
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.status).json({ ok: false, degraded: false, reason: err.message });
          return;
        }
        throw err;
      }
    }),
  );

  // GET /api/realtime/session：交易时段（纯判定，不触网不写库）；isTradingDay 现阶段
  // 周一~五启发式（库内无交易日历表，节假日误判 open 由前端冻结兜底——realtime.ts 披露）。
  app.get(
    "/api/realtime/session",
    wrap(async (_req, res) => {
      res.json(getSessionInfo());
    }),
  );

  // GET /api/realtime/health：源健康读侧（source_registry / source_check_log /
  // 网关熔断状态），不新写健康数据。
  app.get(
    "/api/realtime/health",
    wrap(async (_req, res) => {
      res.json(getRtHealth());
    }),
  );

  // JSON error handler
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) console.error("[api:error]", err);
    res.status(status).json({ error: err.message || "服务器内部错误" });
  });

  return app;
}

export function main(): void {
  const port = Number(process.env.PORT || 3000);
  openDb();
  // Q2 增补二/五：ETF 候选池白名单行落 stock_meta（幂等；离线知识不依赖侧车）。
  seedEtfMetaRows();
  const app = createApp({ scanScheduler: true });
  app.listen(port, () => {
    console.log(`[stock-dashboard] listening on http://localhost:${port}`);
    console.log(`[stock-dashboard] sqlite: ${dbPath()}`);
  });
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main();
}
