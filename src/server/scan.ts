/**
 * 盘后全市场扫描流水线（v2阶段2批2a）
 * ================================
 * 流程：stock_meta 全市场 → 过滤链（ST 剔除 / 次新剔除）→ 逐股对启用策略做信号判定
 * → 写 scan_results（同 date 幂等重跑：先删后插该 date）。
 *
 * 数据来源约定：
 * - stock_meta 本批走 fixture 注入：环境变量 AKSHARE_META_FILE 指向 JSON 文件
 *   （数组，元素 { code, name, list_date, is_st }），批2c 接侧车真实数据后切换；
 * - 行情读本地 kline_day（停牌股无行情自然无信号，不做特殊处理）；
 * - 策略启用清单从 strategies 表读（若表不存在或为空，回退内置默认策略集
 *   ma_cross / breakout，与 backtest.ts 既有策略一致）。
 *
 * 性能约束：全市场单次扫描控制在分钟级 —— 逐股 1 次批量窗口查询（ROW_NUMBER 取
 * 每股最近 N 根），scan_results 在单个事务内先删后插。
 *
 * 容错：单策略对单股执行失败不中断整体扫描，记 error 日志继续。
 */

import fs from "node:fs";
import type Database from "better-sqlite3";
import { getDb } from "./db.js";
import { beijingToday } from "./signals.js";
import { createSignalEvaluator, type RawStrategySignal } from "./backtest.js";
import type { BacktestStrategy } from "./backtest.js";
import { fetchStockMeta, fetchTradeDates } from "./akshare.js";
import { maybeGeneratePostclosePush } from "./postclose.js";
import type { StockMetaRecord, FetchTradeDates } from "./akshare.js";
import { loadEnabledRiskParams, rulesFromParams, evaluateRiskRules, triggeredRuleNames } from "./risk.js";
import type { RiskEvalContext, RiskRuleEvalInput } from "./risk.js";
import { registerSignalsFromScan, maybeBackfillTracker } from "./signal-tracker.js";
import { sharedGateway } from "./gateway/sourceGateway.js";
import {
  ensureJobsForRun,
  claimJob,
  completeJob,
  commitJobEvents,
  markLegacyScanResults,
  appendScanResults,
  type JobRow,
} from "./scanJobs.js";
import {
  freezeSnapshot,
  pointInTimeQuery,
  type SnapshotItemRow,
  type SnapshotGapRow,
  type FreezeSnapshotResult,
} from "./snapshot/store.js";
import { gateAdjustResearch, type GateDecision } from "./snapshot/events.js";
import { HttpError } from "../shared/codes.js";

export type { BacktestStrategy };
import type { KlineRow } from "../shared/types.js";

/** stock_meta 一行 */
export interface StockMeta {
  code: string;
  name: string | null;
  list_date: string | null;
  is_st: number;
}

/** scan_results 一行（signal_json 已解析） */
export interface ScanResultRow {
  id: number;
  date: string;
  strategy: string;
  code: string;
  signal: RawStrategySignal & { close: number | null };
  createdAt: string;
}

/** 次新股判定：上市不足 120 自然日剔除 */
export const NEW_STOCK_MIN_DAYS = 120;

/** strategies 表不存在/为空时的内置默认策略集（与 backtest.ts 一致） */
export const DEFAULT_STRATEGIES: BacktestStrategy[] = ["ma_cross", "breakout"];

/** 逐股信号判定窗口：取每股最近 60 根日K（足够覆盖 MA20/突破20 日窗口） */
const SIGNAL_WINDOW = 60;

// ---------------------------------------------------------------------------
// T01（R01/C01）历史时点截断：先截日再分窗
// ---------------------------------------------------------------------------
// E02 修复定稿：旧实现先取每股最新 N 根再找等于扫描日的行，找不到时回退最后一行
// ——D 缺柱而 D+1 有柱时拿后一天判定并挂到 D；末行早于 D 时用旧信号；长参数预热不足。
// 新约定：
// 1. 查询层先限定 date ≤ D 再取窗口（SQL WHERE date <= D + ROW_NUMBER 分窗），
//    窗口内精确匹配 D；窗口末日 ≠ D → MISSING_D（该标的不产生候选，不回退旧行）；
// 2. 预热检查：策略参数所需窗口（如慢线 120）+ 判定日 → 所需最少根数；
//    窗口不足 → 不判定，计入 warmupInsufficient（degraded 语义，不虚造信号）；
// 3. 缺交易日历 → 拒绝调度（422 CALENDAR_UNKNOWN 语义），不再退周一至五。

/**
 * T01 时点截断：扫描窗口 SQL 截点（date ≤ D）。
 * 独立导出供测试与调用方对齐口径：截点即扫描日本身（含当日）。
 */
export function scanWindowCutoff(scanDate: string): string {
  return scanDate;
}

/**
 * T01 预热需求：策略判定所需最少 K 线根数 = max(慢线, lookback) + 1（判定日本身）。
 * - ma_cross：慢线 slow（默认 20）——MA(slow) 与前一日 MA 都要完整；
 * - breakout：max(lookback, slow)（突破窗口 + 均线离场参照，取较大者）。
 * 预热不足 → 不判定（warmupInsufficient 计数），不虚造信号。
 */
export function slowWindowOf(
  strategy: BacktestStrategy,
  params: StrategyParams | null | undefined,
): number {
  // 判定日本身 1 根；窗口元素计入判定日，故需求 = 窗口参数 + 1 根。
  // breakout：突破窗口 lookback 决定可判定性（i >= lookback 才判定）；
  // slow 仅影响离场信号（跌破 MA 才离场），不作为入场判定门槛，不参与预热需求。
  if (strategy === "breakout") {
    const lookback = Number.isFinite(params?.lookback) ? Number(params?.lookback) : 20;
    return lookback + 1;
  }
  const slow = Number.isFinite(params?.slow) ? Number(params?.slow) : 20;
  return slow + 1;
}

/** 单标的时间点判定结果（T01：区分 MISSING_D / WARMUP / OK） */
export type TimePointVerdict =
  | { status: "ok"; window: KlineRow[] }
  | { status: "missing_d"; reason: string }
  | { status: "warmup_insufficient"; reason: string; have: number; need: number };

/** 单策略生效参数（strategies 表 params_json 解析后，缺字段用默认） */
export interface StrategyParams {
  fast?: number;
  slow?: number;
  lookback?: number;
}

/**
 * strategies 表 params_json 容错解析（scan 用，与 strategies.ts 口径一致）：
 * null/坏 JSON/非对象 → null；仅保留有限数值字段。
 */
export function parseStrategyParams(raw: string | null): StrategyParams | null {
  if (raw == null || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: StrategyParams = {};
    const obj = parsed as Record<string, unknown>;
    for (const key of ["fast", "slow", "lookback"] as const) {
      const v = obj[key];
      if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * 读取策略参数表：name → params（表不存在/行缺失/解析失败 → null，用默认值）。
 */
export function loadStrategyParams(db: Database.Database): Map<string, StrategyParams> {
  const map = new Map<string, StrategyParams>();
  try {
    const rows = db.prepare("SELECT name, params_json FROM strategies").all() as {
      name: string;
      params_json: string | null;
    }[];
    for (const r of rows) {
      const p = parseStrategyParams(r.params_json);
      if (p) map.set(r.name, p);
    }
  } catch {
    // 表不存在：全部用默认参数
  }
  return map;
}

// ---------- stock_meta：本批 fixture 注入（AKSHARE_META_FILE），批2c 接侧车 ----------

/**
 * 读取 stock_meta fixture（AKSHARE_META_FILE 环境变量指向 JSON 文件）。
 * 文件未设置/读取失败/结构不符时抛错（调用方决定降级行为）。
 */
export function loadStockMetaFromFixture(file: string): StockMeta[] {
  const raw = fs.readFileSync(file, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`stock_meta fixture 结构不符（应为数组）：${file}`);
  }
  const metas: StockMeta[] = [];
  for (const item of parsed) {
    const rec = item as Partial<StockMeta>;
    if (typeof rec?.code !== "string" || !rec.code) continue;
    metas.push({
      code: rec.code,
      name: typeof rec.name === "string" ? rec.name : null,
      list_date: typeof rec.list_date === "string" ? rec.list_date : null,
      is_st: Number(rec.is_st) === 1 ? 1 : 0,
    });
  }
  return metas;
}

  /**
   * 拉取全市场 stock_meta（优先级）：
   * 1. AKSHARE_META_FILE fixture（测试与离线）；
   * 2. 侧车 GET /stock-meta 预取结果（prepareStockMeta 已 upsert 进表，此处读到的是最新入库数据）；
   * 3. stock_meta 表（侧车不可用/未预取时：universe 按表内现有数据，不阻塞扫描）。
   */
export function loadStockMeta(): StockMeta[] {
  const file = process.env.AKSHARE_META_FILE?.trim();
  if (file) return loadStockMetaFromFixture(file);
  const db = getDb();
  const rows = db.prepare("SELECT code, name, list_date, is_st FROM stock_meta ORDER BY code").all() as StockMeta[];
  return rows;
}

/*
 * 侧车接入（批2c）：runScan 保持同步签名（旧测试/调用方不变），侧车拉取
 * 通过异步预取入口完成 —— fetchStockMeta 是异步的，不引入 deasync 依赖：
 * - prepareStockMeta()：fixture 优先；否则侧车 GET /stock-meta，成功则 upsert
 *   进 stock_meta 表（单事务），失败返回 null（不阻塞扫描）；
 * - runScanAsync()：await prepareStockMeta() 后走同步 runScan —— HTTP 层与
 *   定时器用它；同步 runScan 直接读 stock_meta 表（预取后的最新数据）。
 */
export async function prepareStockMeta(): Promise<StockMeta[] | null> {
  const file = process.env.AKSHARE_META_FILE?.trim();
  if (file) return loadStockMetaFromFixture(file);
  if (process.env.AKSHARE_SIDECAR_DISABLE?.trim() === "1") return null;
  try {
    const result = await fetchStockMeta();
    if (!result.ok) {
      console.warn(`[scan] 侧车 stock-meta 不可用，降级读表：${result.reason}`);
      return null;
    }
    const metas: StockMeta[] = result.metas.map((m: StockMetaRecord) => ({
      code: m.code,
      name: m.name,
      list_date: m.list_date,
      is_st: m.is_st,
    }));
    if (metas.length > 0) seedStockMeta(metas); // 单事务 upsert（seedStockMeta 内部事务）
    return metas;
  } catch (err) {
    console.warn(`[scan] 侧车 stock-meta 拉取异常，降级读表：${(err as Error).message ?? err}`);
    return null;
  }
}

/**
 * T05-C 接线：扫描所需的两个外部域（meta 日历预取 + trade-dates 日历）经网关判可达性。
 * 返回 { available, degraded }：available=false = 域缺失（门禁拒绝/熔断/降级）→
 * 调用方按 v9 job 状态机把本批扫描标 partial/blocked（缺域不静默当成功）。
 * 网关不可用（未开库单测）→ 视为 available（行为兼容：域缺失判定只在生产接线生效）。
 */
function domainAvailability(provider: string, domain: string): { available: boolean; degraded: boolean; reason?: string } {
  try {
    const gw = sharedGateway();
    const state = gw.state(`${provider}:${domain}`);
    if (state === "cooldown") return { available: false, degraded: true, reason: `熔断冷却期（${provider}/${domain}）` };
    return { available: true, degraded: false };
  } catch {
    return { available: true, degraded: false };
  }
}

/**
 * 缺域终态（T05-C，接 v9 job 状态机，不新增表）：
 * - 域缺失但扫描仍跑（表内数据可用）→ 每策略补 blocked 事件 + failed 计数，
 *   commitJobEvents 自动把终态标 partial（缺域不静默成功）；
 * - 域缺失且无法出候选（universe 空）→ 本函数把各 job 认领后以单条 blocked 事件提交
 *   （v9 状态机终态枚举无 blocked-提交口，partial=「有事件留痕的未完整批次」），
 *   调用方再上抛 DOMAIN_MISSING；
 * - 日历缺失拒绝调度走既有 CALENDAR_UNKNOWN 路径。
 */
function markJobsBlockedIfDomainMissing(
  db: Database.Database,
  jobMap: Map<string, JobRow>,
  workerId: string,
  nowIso: string,
  missingReason: string,
): number {
  let n = 0;
  for (const strategy of jobMap.keys()) {
    const job = jobMap.get(strategy)!;
    try {
      const claimed = claimJob(db, job.id, workerId, nowIso);
      if (!claimed) continue;
      commitJobEvents(
        db,
        claimed,
        workerId,
        [{ code: "*", eventType: "blocked", outcome: "missing", judgement: null, reason: `缺域：${missingReason}`, rawEventJson: null }],
        { planned: 1, excluded: 0, evaluated: 0, missing: 1, failed: 1 },
        { now: nowIso },
      );
      console.warn(`[scan] job ${claimed.id}（${strategy}）缺域 partial：${missingReason}`);
      n += 1;
    } catch (err) {
      console.error(`[scan] 缺域标注失败（job ${job.id}）：`, (err as Error).message ?? err);
    }
  }
  return n;
}

/** runScan 的异步入口：先预取 stock_meta（fixture > 侧车），再走同步扫描核心 */
export async function runScanAsync(options: RunScanAsyncOptions = {}): Promise<RunScanSummary> {
  if (options.prefetch ?? true) {
    await prepareStockMeta();
  }
  const { prefetch: _prefetch, ...rest } = options;
  return runScan(rest);
}

/** 把 fixture 注入 stock_meta 表（测试与开发用；按 code upsert） */
export function seedStockMeta(metas: StockMeta[]): void {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO stock_meta (code, name, list_date, is_st) VALUES (?, ?, ?, ?)
     ON CONFLICT(code) DO UPDATE SET name = excluded.name, list_date = excluded.list_date, is_st = excluded.is_st`,
  );
  const tx = db.transaction(() => {
    for (const m of metas) stmt.run(m.code, m.name, m.list_date, m.is_st);
  });
  tx();
}

// ---------- 过滤链 ----------

/** 自然日差（a - b，按日期字符串），非法输入返回 null */
function calendarDays(a: string, b: string): number | null {
  const da = Date.parse(`${a}T00:00:00Z`);
  const dbb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(da) || !Number.isFinite(dbb)) return null;
  return Math.floor((da - dbb) / 86400000);
}

/**
 * 过滤链（顺序即文档化顺序）：
 * 1. is_st = 1 剔除（ST 股不参与扫描）；
 * 2. list_date 距今 < 120 自然日剔除（次新股）；
 *    停牌股无行情自然无信号，无需在此特判。
 * 返回过滤原因；null 表示通过（可参与扫描）。
 */
export function filterStock(meta: StockMeta, today: string): string | null {
  if (meta.is_st === 1) return "ST剔除";
  if (meta.list_date) {
    const days = calendarDays(today, meta.list_date);
    if (days != null && days < NEW_STOCK_MIN_DAYS) return "次新剔除（上市不足120自然日）";
  }
  return null;
}

// ---------- 策略启用清单 ----------

/**
 * 读取扫描调度策略集（v8 + P0-2 定稿）：
 * - active：全量产出（buy/exit 都落 scan_results）；
 * - paused：仍参与扫描但**只产出 exit/sell 信号**（存量持仓离场义务，buy 丢弃）——
 *   修掉「paused 完全不调度 → 策略型 exit 不落当日 scan_results」与定稿不一致的缺陷；
 * - retired：不参与调度、历史保留；
 * - 旧库（无 status 列）回退 enabled=1 语义；表无行时回退内置默认策略集。
 */
export interface ScanStrategyPlan {
  /** 全量产出的策略（active） */
  full: BacktestStrategy[];
  /** 只产出 exit 信号的策略（paused；buy 丢弃） */
  exitOnly: BacktestStrategy[];
}

export function scanStrategyRoster(db: Database.Database): ScanStrategyPlan {
  const roster = resolveEffectiveRoster(db, undefined);
  return { full: roster.full, exitOnly: roster.exitOnly };
}

// ---------------------------------------------------------------------------
// T02（R02）：统一策略入口 —— 显式点名与定时执行同一 effectiveRoster 解析
// ---------------------------------------------------------------------------

/** strategies 表一行（名册解析视角） */
interface RosterDbRow {
  name: string;
  status: string | null;
  enabled: number;
  params_version: number | null;
}

/**
 * 统一名册解析结果（显式点名与定时执行共用）。
 * - full：本次全量产出（buy/exit）的 active 策略；
 * - exitOnly：只产出离场信号（buy 丢弃、exit 带 pausedExit 标记）的 paused 策略；
 *   任何点名组合下离场义务不丢失（Q2 定稿：暂停只停新入场，离场照走）；
 * - fallbackDefault：strategies 表不存在/无行时回退内置默认集（旧行为延续）；
 *   表有行但全 retired 时为 false（不回填默认策略，零执行即空）。
 */
export interface EffectiveRoster {
  full: BacktestStrategy[];
  exitOnly: BacktestStrategy[];
  fallbackDefault: boolean;
}

/**
 * T02 核心函数：显式点名与定时执行走同一名册解析。
 *
 * 行为（R02 定稿）：
 * - 无点名（定时/默认）：读 strategies 全表 → active 进 full、paused 进 exitOnly、
 *   retired 不参与；表不存在/无行回退内置默认集（全 retired 不回填，R2 P1 定稿）。
 * - 显式点名：请求名与可执行名册求交——
 *   · 名册内 active → full（行为与定时口径一致）；
 *   · 名册内 paused → exitOnly（点名只可缩小范围，不得把 paused 升级为全量——
 *     新增保护「显式选择不扩大权限」）；
 *   · 名册内 retired → HttpError 409（不可复活）；
 *   · 未注册名 → HttpError 422（不静默忽略，不回退全量）；
 *   · 请求名带 expectedVersions 且与 registry 当前 paramsVersion 不符 → 409
 *     VERSION_CHANGED（参数快照已变，调用方须先重读 registry）；
 *   · 点名交集为空 → HttpError 422（显式点名必须至少命中一个可执行名，不得静默
 *     回退全量——旧实现 valid.length===0 → undefined → 全量扫描的缺陷已修）。
 * - 参数不在此函数装配（调用方一律用 loadStrategyParams 读 registry 当前
 *   params_json 快照），调用方自带参数不参与运行（无参数覆盖入口）。
 *
 * 旧库（无 status 列）回退 enabled=1 语义；表不存在回退默认集。
 */
export function resolveEffectiveRoster(
  db: Database.Database,
  requested?: string[],
  expectedVersions?: Record<string, number>,
): EffectiveRoster {
  let rows: RosterDbRow[];
  let tableMissing = false;
  try {
    const hasStatus = db
      .prepare("SELECT COUNT(*) AS n FROM pragma_table_info('strategies') WHERE name = 'status'")
      .get() as { n: number };
    rows =
      hasTargetColumn(db) && hasTargetColumnN(hasStatus)
        ? (db.prepare("SELECT name, status, enabled, params_version FROM strategies").all() as RosterDbRow[])
        : (db.prepare("SELECT name, NULL AS status, enabled, NULL AS params_version FROM strategies").all() as RosterDbRow[]);
  } catch {
    rows = [];
    tableMissing = true; // strategies 表不存在（迁移版本更早的库）：回退默认
  }

  const statusOf = (r: RosterDbRow): string => r.status ?? (r.enabled === 1 ? "active" : "paused");

  // 定时口径（无点名）：名册 = 全表分类；表不存在/无行回退默认集。
  if (requested == null) {
    if (tableMissing || rows.length === 0) {
      return { full: [...DEFAULT_STRATEGIES], exitOnly: [], fallbackDefault: true };
    }
    const full: BacktestStrategy[] = [];
    const exitOnly: BacktestStrategy[] = [];
    for (const r of rows) {
      if (!isKnownRosterName(r.name)) continue; // 表内未知策略名忽略（登记成功≠可执行）
      const status = statusOf(r);
      if (status === "active") full.push(r.name);
      else if (status === "paused") exitOnly.push(r.name);
      // retired：不参与调度（历史保留）
    }
    // R2 P1 定稿：表有行但全 retired（或全非可执行）时不回退默认集
    return { full, exitOnly, fallbackDefault: false };
  }

  // 显式点名：请求名 ∩ 名册（交集），并逐名校验——手动选择只可缩小运行范围，
  // 不得越过暂停/退役/参数版本（新增保护：显式选择不扩大权限）。
  const requestedList = Array.isArray(requested) ? requested.map((n) => String(n).trim()) : [];
  if (requestedList.length === 0) {
    throw new HttpError(422, "显式点名 strategies 必须为非空数组（未知名或空列表拒绝，不回退全量）");
  }
  const byName = new Map(rows.map((r) => [r.name, r]));
  const full: BacktestStrategy[] = [];
  const exitOnly: BacktestStrategy[] = [];
  for (const name of requestedList) {
    const row = byName.get(name);
    if (!row) {
      // 未注册名：422 拒绝（不静默忽略——注册成功不代表可执行，E03）
      throw new HttpError(422, `未知名拒绝：strategies 含未注册/不可执行策略「${row0Name(name)}」（R02：自定义名称登记成功不代表可执行）`);
    }
    if (!isKnownRosterName(name)) {
      // 已注册（strategies 表有行）但不是内置可执行适配器名：422（普通路径只识别两个内置策略）
      throw new HttpError(422, `未知名拒绝：「${name}」已登记但无内置可执行适配器（内置：${DEFAULT_STRATEGIES.join("/")}）`);
    }
    const status = statusOf(row!);
    if (status === "retired") {
      throw new HttpError(409, `RETIRED：策略 ${name} 已退役，不可复活、不可点名执行（历史数据保留）`);
    }
    // paramsVersion 校验（调用方声明 expectedVersions 时才校验；快照 v8 参数以 registry 当前值为准）
    const expected = expectedVersions?.[name];
    if (expected != null && Number(expected) !== (Number(row.params_version) || 1)) {
      throw new HttpError(
        409,
        `VERSION_CHANGED：策略 ${name} 参数版本已变化（请求期望 ${expected}，registry 当前 ${Number(row.params_version) || 1}）——请重新读取 /api/strategies 后重试`,
      );
    }
    if (status === "active") full.push(name);
    else exitOnly.push(name); // paused：只停新入场，离场照走（exit-only）
  }
  return { full, exitOnly, fallbackDefault: false };
}

function row0Name(name: string): string {
  // 未注册名（表无行）的错误信息里不回显 row（rows 为空 Map），直接用请求名
  return name;
}

function isKnownRosterName(n: string): n is BacktestStrategy {
  return n === "ma_cross" || n === "breakout";
}

/**
 * 读取启用策略列表：strategies 表存在且有行时用表内容（enabled=1 行的 name），
 * 否则回退内置默认策略集。表内未知策略名忽略。
 */
export function enabledStrategies(db: Database.Database): BacktestStrategy[] {
  let names: string[];
  try {
    // v8 读侧以 status 为准（任务书定稿）：只有 status='active' 进扫描调度；
    // enabled 布尔仅一个版本兼容保留（enable/pause/retire 双写），不再作调度依据。
    // 旧库（status 列不存在，v8 迁移前）回退 enabled=1 语义。
    const hasStatus = db
      .prepare("SELECT COUNT(*) AS n FROM pragma_table_info('strategies') WHERE name = 'status'")
      .get() as { n: number };
    names =
      hasTargetColumn(db) && hasTargetColumnN(hasStatus)
        ? (db.prepare("SELECT name FROM strategies WHERE status = 'active'").all() as { name: string }[]).map((r) => r.name)
        : (db.prepare("SELECT name FROM strategies WHERE enabled = 1").all() as { name: string }[]).map((r) => r.name);
  } catch {
    // strategies 表不存在（迁移版本更早的库）：回退默认
    names = [];
  }
  const valid = names.filter((n): n is BacktestStrategy => n === "ma_cross" || n === "breakout");
  return valid.length > 0 ? valid : [...DEFAULT_STRATEGIES];
}

/** strategies 表是否有 status 列（v8+）；表不存在返回 false */
function hasTargetColumn(db: Database.Database): boolean {
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='strategies'").get() as { n: number };
    return row.n > 0;
  } catch {
    return false;
  }
}

function hasTargetColumnN(x: { n: number }): boolean {
  return x.n > 0;
}

// ---------- 扫描核心 ----------

/** 每股截至扫描日的最近 N 根日K（批量：一次查询取全市场窗口，避免逐股 N 次查询）。
 * T01（先截日再分窗）：WHERE date <= asOf 先限定时点，再 ROW_NUMBER 取每股最近 N 根；
 * 返回行按 code, date ASC。 */
function loadRecentKlines(db: Database.Database, limitPerCode: number, asOf?: string): Map<string, KlineRow[]> {
  const cutoffClause = asOf ? "WHERE k.date <= ?" : "";
  const params: (number | string)[] = asOf ? [asOf, limitPerCode] : [limitPerCode];
  const rows = db
    .prepare(
      `SELECT code, date, open, high, low, close, volume, source, updated_at, adj_factor, qfq_price
       FROM (
         SELECT k.*, ROW_NUMBER() OVER (PARTITION BY code ORDER BY date DESC) AS rn
         FROM kline_day k
         ${cutoffClause}
       ) WHERE rn <= ?
       ORDER BY code, date ASC`,
    )
    .all(...params) as {
    code: string;
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number | null;
    source: string | null;
    updated_at: string;
    adj_factor: number | null;
    qfq_price: number | null;
  }[];
  const map = new Map<string, KlineRow[]>();
  for (const r of rows) {
    const list = map.get(r.code) ?? [];
    list.push({
      code: r.code,
      date: r.date,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      source: r.source,
      updatedAt: r.updated_at,
      adjFactor: r.adj_factor,
      qfqPrice: r.qfq_price,
    });
    map.set(r.code, list);
  }
  return map;
}

/**
 * T01 联动（T03-B）：实际扫描窗口 = max(调用方 window, 该策略预热需求 slowWindowOf)。
 * 长参数（slow/lookback > 59）不再恒 warmup_insufficient；仍受 T01 时点截断约束。
 */
export function effectiveWindowOf(
  requested: number | undefined,
  strategy: BacktestStrategy,
  params: StrategyParams | null | undefined,
): number {
  return Math.max(requested ?? SIGNAL_WINDOW, slowWindowOf(strategy, params));
}

/**
 * T01 单标的时间点校验（先截日再分窗的窗口内判定）：
 * - 窗口已由查询层限定 date ≤ D（loadKlinesUpToDate），升序；
 * - 窗口末日 ≠ D → MISSING_D（不回退旧行，不拿未来行判定）；
 * - 窗口根数 < 预热需求（slowWindowOf）→ warmup_insufficient（degraded，不判定）；
 * - 通过 → ok，返回精确止于 D 的窗口。
 */
export function timePointVerdict(
  window: KlineRow[],
  scanDate: string,
  strategy: BacktestStrategy,
  params: StrategyParams | null | undefined,
): TimePointVerdict {
  const last = window[window.length - 1];
  if (!last || last.date !== scanDate) {
    // D 缺柱（含末行早于 D / D+1 有柱但被截掉两种情形）：显式 MISSING_D，不回退
    return { status: "missing_d", reason: `判定日 ${scanDate} 缺K线（窗口止于 ${last?.date ?? "无"}）` };
  }
  const need = slowWindowOf(strategy, params);
  if (window.length < need) {
    return {
      status: "warmup_insufficient",
      reason: `预热不足：需 ${need} 根（参数窗口+判定日），实际 ${window.length} 根`,
      have: window.length,
      need,
    };
  }
  return { status: "ok", window };
}

/**
 * 单股单策略：信号判定（复用 backtest.ts 的 createSignalEvaluator，不重写算法）。
 * T01 起必须传入已截日的窗口（date ≤ scanDate，升序），本函数不再自行截断或回退；
 * 时间点不满足（缺 D / 预热不足）由调用方先经 timePointVerdict 判定并跳过。
 */
function evaluateStockSignals(
  rows: KlineRow[],
  strategy: BacktestStrategy,
  _scanDate: string,
  params: StrategyParams = {},
): (RawStrategySignal & { close: number | null })[] {
  // rows 已保证：升序、全部 ≤ scanDate、且末行 date === scanDate（调用方经 verdict 校验）
  const window = rows;
  const evaluate = createSignalEvaluator(window, { strategy, ...params });
  const last = window[window.length - 1];
  const raw = last ? evaluate(window.length - 1) : [];
  return raw.map((s) => ({ ...s, close: last ? last.close : null }));
}

/**
 * 逐股信号判定（批3a：买入信号过风控规则，触发上限的信号降级标注 riskDowngraded）：
 * - 单票仓位上限触发 → 信号降级（type 不变，附加 riskDowngraded + riskFlags）；
 * - 月交易次数/板块暴露：依赖数据缺失，评估 skipped（显式标注在 riskFlags，不拦截）；
 * - 任何风控异常：信号原样保留（降级兑底，不崩扫描主链路）。
 */
export interface RiskFlag {
  rule: string;
  status: "triggered" | "passed" | "skipped" | "error";
  message: string;
  missingData?: string;
}

function applyRiskToSignals(
  signals: (RawStrategySignal & { close: number | null })[],
  code: string,
  riskRules: RiskRuleEvalInput[],
  weights: Map<string, number>,
): (RawStrategySignal & { close: number | null; riskDowngraded?: boolean; riskFlags?: RiskFlag[] })[] {
  if (riskRules.length === 0 || signals.length === 0) return signals;
  return signals.map((sig) => {
    if (sig.type !== "buy") return sig;
    try {
      const ctx: RiskEvalContext = {
        positions: [{ code, sector: null, weightPercent: weights.get(code) ?? null }],
        monthlyTrades: null,
      };
      const results = evaluateRiskRules(riskRules, ctx);
      const flags: RiskFlag[] = results
        .filter((r) => r.type !== "anomaly")
        .map((r) => ({
          rule: r.rule,
          status: r.status,
          message: r.message,
          ...(r.missingData ? { missingData: r.missingData } : {}),
        }));
      const hit = triggeredRuleNames(results);
      if (hit.length === 0) return { ...sig, riskFlags: flags };
      // 降级：保留信号但明确标注（不丢弃 —— 拦截理由可追溯，数据不虚造）
      return {
        ...sig,
        riskDowngraded: true,
        reason: `${sig.reason ?? ""}【风控降级：${hit.join("、")}】`.trim(),
        riskFlags: flags,
      };
    } catch (err) {
      console.warn(`[scan] 风控标注异常（信号原样保留）：${code} ${(err as Error).message ?? err}`);
      return sig;
    }
  });
}

/** risk 规则安全读取（表缺席/异常 → 空数组，扫描主链路不受影响） */
function safeRiskRules(db: Database.Database): RiskRuleEvalInput[] {
  try {
    return rulesFromParams(loadEnabledRiskParams(db));
  } catch (err) {
    console.warn(`[scan] 风控规则读取失败，本次扫描不带风控标注：${(err as Error).message ?? err}`);
    return [];
  }
}

/**
 * 当前持仓占组合权重（code → weightPercent 百分数）：
 * 供单票仓位上限评估。用总成本口径（quantity×costPrice / Σ）近似，不联网拉行情；
 * 无持仓/成本为 0 → 空表（评估时自然走 missingData 分支）。
 */
function currentWeightPercent(db: Database.Database): Map<string, number> {
  const map = new Map<string, number>();
  try {
    const rows = db
      .prepare("SELECT code, quantity, cost_price FROM positions")
      .all() as { code: string; quantity: number; cost_price: number }[];
    const totals = rows.map((r) => ({ code: r.code, mv: Number(r.quantity) * Number(r.cost_price) }));
    const total = totals.reduce((acc, r) => acc + r.mv, 0);
    if (total <= 0) return map;
    for (const r of totals) {
      if (r.mv > 0) map.set(r.code, Math.round((r.mv / total) * 10000) / 100);
    }
  } catch {
    // positions 表不可用：空表，评估走缺失分支
  }
  return map;
}

export interface RunScanOptions {
  /** 扫描日期（默认北京时间今天，由 beijingToday 口径决定） */
  date?: string;
  /** 启用策略覆盖（默认 strategies 表 / 内置默认集） */
  strategies?: BacktestStrategy[];
  /**
   * T02（R02）：调用方声明的参数版本快照（name → paramsVersion）。
   * 与 registry 当前 paramsVersion 不符 → HttpError 409 VERSION_CHANGED；
   * 仅在显式点名时逐名校验。参数本身一律用 registry 当前 params_json 装配，
   * 不接受调用方自带参数覆盖运行。
   */
  expectedVersions?: Record<string, number>;
  /** 逐股K线窗口大小（默认 60，测试可调小） */
  window?: number;
  /** 日志开关（测试静默） */
  log?: boolean;
  /** 风控规则评估开关（默认 true；批3a。false 仅测试隔离用） */
  riskEvaluation?: boolean;
  /** T03-B：追踪 traceId（透传到 job.trace_id） */
  traceId?: string;
  /**
   * T01 交易日历状态注入（缺省读进程内日历缓存）：
   * - { available: true }：日历可用（生产定时路径先 refreshTradeCalendar）；
   * - { available: false, reason }：日历不可用 → 拒绝调度（CALENDAR_UNKNOWN 语义），
   *   不再回退周一至五；
   * - undefined（缺省）：仅手工显式扫描放行（旧 API 兼容；定时调度必须传 available:true）。
   */
  calendar?: { available: boolean; reason?: string };
}

export interface RunScanAsyncOptions extends RunScanOptions {
  /** 预取开关（默认 true）：false 时跳过侧车/fixture 预取，直接读表（纯表内测试用） */
  prefetch?: boolean;
}

export interface RunScanSummary {
  date: string;
  strategies: string[];
  /** T02：exit-only（paused）策略清单 —— 任何点名组合下离场义务可见可审计 */
  exitOnly: string[];
  universe: number;
  filtered: Record<string, number>;
  scanned: number;
  signals: number;
  durationMs: number;
  /** T01：判定日缺柱被跳过的标的数（degraded 语义，不虚造信号） */
  missingD?: number;
  /** T01：预热不足被跳过的（策略×标的）对数（degraded 语义） */
  warmupInsufficient?: number;
  /** T03-B：本次运行的 jobId 清单（一策略一 job） */
  jobIds?: number[];
  /** T03-B：追踪 traceId（透传到 job.trace_id） */
  traceId?: string;
  /** T06-C ②：本次运行冻结（或复用）的真快照 id（job.snapshot_id 同源） */
  snapshotId?: string;
  /**
   * T06-C ④：全 universe 复权研究被疑点事件封锁标记（EVENT_PENDING 透传源）。
   * 仅当存在可交易标的且全部被 gateAdjustResearch 以同码阻断时为 true；
   * 原价扫描照常完成（信号不因疑点清零，C06-2「原价可看」）；v2 受理层据此回 422。
   */
  adjustGateBlockedAll?: boolean;
  /** T06-C ④：阻断时命中的理由码集合（如 ["EVENT_PENDING"]；多码并存时逐个收录） */
  adjustGateCodes?: string[];
}

/** 表存在性（legacy 库安全：异常 = 表不存在） */
function tableExists(db: Database.Database, name: string): boolean {
  try {
    const r = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) as { n: number };
    return r.n > 0;
  } catch {
    return false;
  }
}

/**
 * T06-C ②：判定前冻结点时快照（A06 接入运行链）。
 * - 冻结口径：asOf=扫描日 + decisionAt=本次运行开始时刻 + universeId="scan" +
 *   domains=[daily-kline,meta,factor] + revisionIds=当前 clean_revision 全集（存储层负责
 *   可见性/隔离/冲突过滤——本函数不预筛，不虚造）；
 * - 同 runKey 重试复用同快照（C06 幂等）：运行期内修订集未变 → 直接复用既有快照
 *   （复用判定镜像 store 幂等规则：点时可见子集一致 + 快照头 asOf/universe 一致）。
 *   修订集已变（真数据面变更）→ 冻结新快照（C06-1：D 后修订只进新快照）；
 * - 失败降级不阻断扫描（legacy 库无 v13 表 / 任何冻结异常）：返回 null，job 回退运行时
 *   指纹（T03-B 原语义保持），扫描照常（快照是留痕增强，不是扫描前置条件）。
 */
export function freezeSnapshotForScan(
  db: Database.Database,
  asOf: string,
  decisionAt: string,
  revisionIds: number[],
): FreezeSnapshotResult | null {
  // 复用判定：同 asOf+universe 的既有快照，其清单引用的修订集与本次点时可见子集一致
  // → 同输入（C06 幂等，不重复冻结；不修改任何既有快照行——旧快照不可变）
  const visibleIds = revisionIds
    .filter((id) => revisionVisibleAt(db, id, decisionAt, asOf))
    .sort((a, b) => a - b);
  try {
    const heads = db
      .prepare(`SELECT snapshot_id FROM snapshot WHERE as_of = ? AND universe_id = 'scan' ORDER BY id DESC`)
      .all(asOf) as { snapshot_id: string }[];
    for (const head of heads) {
      const itemIds = (
        db
          .prepare(`SELECT clean_revision_id FROM snapshot_item WHERE snapshot_id = ?`)
          .all(head.snapshot_id) as { clean_revision_id: number | null }[]
      )
        .map((r) => r.clean_revision_id)
        .filter((x): x is number => x != null)
        .sort((a, b) => a - b);
      if (itemIds.length === visibleIds.length && itemIds.every((id, i) => id === visibleIds[i])) {
        const digest = db.prepare(`SELECT digest FROM snapshot WHERE snapshot_id = ?`).get(head.snapshot_id) as
          | { digest: string }
          | undefined;
        const gaps = db
          .prepare(`SELECT domain, instrument_id, reason, detail FROM snapshot_gap WHERE snapshot_id = ?`)
          .all(head.snapshot_id) as { domain: string; instrument_id: string | null; reason: string; detail: string | null }[];
        return {
          snapshotId: head.snapshot_id,
          digest: digest?.digest ?? "",
          excluded: gaps.map((g) => ({
            domain: g.domain,
            instrumentId: g.instrument_id,
            reason: g.reason as SnapshotGapRow["reason"],
            detail: g.detail,
          })),
        };
      }
    }
    return freezeSnapshot({ asOf, decisionAt, universeId: "scan", domains: ["daily-kline", "meta", "factor"], revisionIds, db });
  } catch (err) {
    console.warn(`[scan] 快照冻结失败（降级为无快照扫描，不阻断判定）：`, (err as Error).message ?? err);
    return null;
  }
}

/**
 * T06-C ②～③：冻结清洗层载荷 payload_std → OHLCV（覆盖判定日窗口末根）。
 * 严格口径：open/high/low/close 全为有限数才可用（缺任一 → live 六底，不冒充冻结可用）；
 * payload 带日期时须与窗口末根（判定日）一致（旧载荷不覆盖新窗口）。
 */
function parseFrozenKlinePayload(
  payloadStd: string | null,
  lastDate: string,
): { open: number; high: number; low: number; close: number; volume: number | null } | null {
  if (payloadStd == null) return null;
  try {
    const p = JSON.parse(payloadStd) as Record<string, unknown>;
    if (p.date != null && typeof p.date === "string" && p.date !== lastDate) return null;
    const num = (v: unknown): number | null => {
      const n = typeof v === "string" ? Number(v) : (v as number);
      return typeof n === "number" && Number.isFinite(n) ? n : null;
    };
    const open = num(p.open);
    const high = num(p.high);
    const low = num(p.low);
    const close = num(p.close);
    if (open == null || high == null || low == null || close == null) return null;
    return { open, high, low, close, volume: num(p.volume) };
  } catch {
    return null;
  }
}

/** 修订行在 decisionAt 时点是否可见（镜像 store 可见性规则：max(publishedAt,ingestedAt) ≤ decisionAt 且 eventAt ≤ asOf） */
function revisionVisibleAt(db: Database.Database, cleanId: number, decisionAt: string, asOf: string): boolean {
  const row = db
    .prepare(
      `SELECT r.event_at AS eventAt, r.published_at AS publishedAt, r.ingested_at AS ingestedAt
       FROM clean_revision c JOIN raw_revision r ON r.id = c.raw_id WHERE c.id = ?`,
    )
    .get(cleanId) as { eventAt: string | null; publishedAt: string | null; ingestedAt: string } | undefined;
  if (!row) return false;
  const notAfter = (ts: string | null): boolean => {
    if (ts == null) return true;
    const a = Date.parse(ts);
    const b = Date.parse(decisionAt);
    if (Number.isFinite(a) && Number.isFinite(b)) return a <= b;
    return ts <= decisionAt;
  };
  if (!notAfter(row.ingestedAt)) return false;
  if (!notAfter(row.publishedAt)) return false;
  const day = row.eventAt == null ? null : (/^\d{4}-\d{2}-\d{2}/.exec(row.eventAt)?.[0] ?? null);
  return day != null && day <= asOf;
}

/**
 * 盘后全市场扫描主入口：
 * 1. stock_meta 拉全市场（fixture 注入或表）；
 * 2. 过滤链（ST / 次新）；
 * 3. 对每个启用策略 × 每股做信号判定（复用 backtest.ts 既有逻辑）；
 * 4. scan_results 幂等写库（同 date：先删后插，单事务）。
 *
 * 约束：单策略异常不中断整体（记 error 继续）；全市场单次控制在分钟级。
 */
export function runScan(options: RunScanOptions = {}): RunScanSummary {
  const started = Date.now();
  const date = options.date ?? beijingToday();
  const db = getDb();
  const log = options.log ?? true;
  const say = (msg: string) => {
    if (log) console.log(`[scan] ${msg}`);
  };

  // T01（0）交易日历门禁：定时调度路径必须传 calendar:{available:true}；
  // 显式传入 available:false → 拒绝调度（422 CALENDAR_UNKNOWN 语义，不再退周一至五）；
  // 未传（手工显式扫描）放行 —— 旧 API/手动重扫兼容，定时调度侧经 shouldTriggerScheduledScan 收紧。
  if (options.calendar && !options.calendar.available) {
    const reason = options.calendar.reason ?? "交易日历不可用";
    const err = new Error(`交易日历不可用，停止调度（CALENDAR_UNKNOWN）：${reason}`) as Error & { code?: string; status?: number };
    err.code = "CALENDAR_UNKNOWN";
    err.status = 422;
    throw err;
  }

  // 0) 风控规则（批3a）：读表一次，买入信号触发上限时降级标注；表缺席/异常自动降级不阻塞
  const riskOn = options.riskEvaluation ?? true;
  const riskRules: RiskRuleEvalInput[] = riskOn ? safeRiskRules(db) : [];
  const weights = riskRules.length > 0 ? currentWeightPercent(db) : new Map<string, number>();

  // 1) 全市场 universe
  const universe = loadStockMeta();

  // 2) 过滤链
  const filtered: Record<string, number> = {};
  const tradable: StockMeta[] = [];
  for (const meta of universe) {
    const reason = filterStock(meta, date);
    if (reason) {
      filtered[reason] = (filtered[reason] ?? 0) + 1;
    } else {
      tradable.push(meta);
    }
  }

  // 2b) T06-C ②：判定前冻结点时快照（asOf=扫描日 + decisionAt=本次运行开始时刻 +
  // 当前 clean_revision 全集候选）。同 runKey 重试（修订集未变）复用同快照（J2）；
  // 冻结失败降级为无快照扫描（legacy 库不阻断；job 回退运行时指纹，T03-B 原语义）。
  // 同一运行内 decisionAt 单值：同轮内多策略/多阶段判定取数一致（同快照）。
  const decisionAt = new Date().toISOString();
  const revisionIds = (() => {
    try {
      return (db.prepare(`SELECT id FROM clean_revision ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
    } catch {
      return []; // legacy 库无修订链表：候选空 → 快照清单零行全 gap（显式不虚造）
    }
  })();
  const snap = freezeSnapshotForScan(db, date, decisionAt, revisionIds);
  const snapshotId = snap?.snapshotId ?? null;
  if (snap) say(`快照冻结：${snap.snapshotId}（digest=${snap.digest.slice(0, 12)}…，excluded=${snap.excluded.length}）`);

  // 3) 逐策略 × 逐股信号判定（params 一律来自 strategies 表 registry 当前快照）
  // P0-2 定稿：paused 策略仍参与扫描但只产出 exit/sell 信号（存量持仓离场义务，buy 丢弃、
  // 落库正常留痕）；active 全量产出不变；retired 不参与调度。
  // T02（R02）：显式点名与定时执行走同一 effectiveRoster 解析——点名只可缩小范围，
  // 不得越过暂停/退役/参数版本；retired 409、未知名 422、版本不符 409 VERSION_CHANGED。
  // 参数一律 loadStrategyParams 读 registry 当前 params_json（旧实现显式点名时给空参数表的缺陷已修）。
  const plan = resolveEffectiveRoster(db, options.strategies, options.expectedVersions);
  const strategies = [...plan.full, ...plan.exitOnly];
  // T05-C 缺域观测：meta 域不可用（熔断/门禁拒绝）→ 记忆缺失原因（job 终态标 partial/blocked）
  const metaDomain = domainAvailability("akshare-sidecar", "meta");
  const missingDomainReason = metaDomain.available ? null : (metaDomain.reason ?? "meta 域不可用");
  const paramTable = loadStrategyParams(db);
  // T03-B：调度依据切 job 表 —— 事务内建 job（一策略一 job，裁定①），同 runKey 幂等；
  // E04：不再以 scan_results 行数判未跑。job 建立失败（如修订不可定位）不虚造扫描。
  // legacy 库（strategies 表不存在，回退 DEFAULT 扫描的旧契约）→ job 台账不可归属，
  // 降级为仅扫描写结果（不虚造 job）；其余异常照常上抛。
  let jobMap = new Map<string, JobRow>();
  if (strategies.length > 0) {
    try {
      // T05-C：meta 域完全缺失且表内也无数据 → 无候选可出，job 显式 blocked（不静默空扫）
      // T06-C ②：snapshotId 可用时写真快照 id（runKey 五要素同步切快照 id）；null 回退运行时指纹
      jobMap = ensureJobsForRun(db, date, strategies, { traceId: options.traceId, ...(snapshotId ? { snapshotId } : {}) });
      if (missingDomainReason && universe.length === 0) {
        const nowIso0 = new Date().toISOString();
        const workerId0 = `node-${process.pid}`;
        markJobsBlockedIfDomainMissing(db, jobMap, workerId0, nowIso0, missingDomainReason);
        const err = new Error(`扫描缺域（meta 不可用且表内无 universe）：${missingDomainReason}`) as Error & { code?: string; status?: number };
        err.code = "DOMAIN_MISSING";
        err.status = 503;
        throw err;
      }
    } catch (err) {
      const msg = String((err as Error).message ?? err);
      if (!/no such table: strategies/i.test(msg)) throw err;
      say(`job 台账不可用（strategies 表缺失，legacy 库），降级为仅扫描：${msg}`);
    }
  }
  // T01 联动（T03-B）：窗口 = max(调用方 window, 各策略预热需求)——长参数不再恒 warmup_insufficient；
  // 仍受 T01 时点截断约束（先截日再分窗）。
  const maxWindow = Math.max(
    options.window ?? SIGNAL_WINDOW,
    ...strategies.map((s) => slowWindowOf(s, paramTable.get(s) ?? null)),
  );
  const klines = loadRecentKlines(db, maxWindow, scanWindowCutoff(date));

  // 2c) T06-C ③：点时读取贯通——快照冻结版本优先，live 兑底。
  // 冻结清单行（daily-kline 域）的 payload_std（OHLCV 载荷）覆盖对应标的判定日窗口末根：
  // - 冻结版是真修订链上点时可见的清洗层行，优先于 live（快照后 K 线被篡改不影响判定，P1）；
  // - 快照无该标的该域行（无修订/隔离/冲突/未来行）→ 保留 live 窗口（不虚造，P2 兑底），
  //   判定照常（快照缺席不是扫描阻断理由，只留 reconstruction 语义缺口在快照面）；
  // - payload 不可解析或缺关键字段 → 丢弃覆盖（live 兑底），不冒充冻结可用。
  if (snapshotId) {
    try {
      const frozenRows = pointInTimeQuery({ snapshotId, db, domain: "daily-kline" });
      for (const item of frozenRows) {
        const window = klines.get(item.instrumentId);
        if (!window || window.length === 0) continue; // live 无窗口（停牌）：无事可覆盖
        const payload = parseFrozenKlinePayload(item.payloadStd, window[window.length - 1]!.date);
        if (!payload) continue; // 载荷缺字段/日期不匹配 → live 兑底（不冒充）
        window[window.length - 1] = {
          ...window[window.length - 1]!,
          open: payload.open,
          high: payload.high,
          low: payload.low,
          close: payload.close,
          volume: payload.volume ?? window[window.length - 1]!.volume,
          source: "snapshot",
          updatedAt: decisionAt,
        };
      }
      if (frozenRows.length > 0) say(`点时覆盖：daily-kline 冻结行 ${frozenRows.length} 条（快照 ${snapshotId}）`);
    } catch (err) {
      // 点时读取失败不阻断扫描：live 兑底（快照读取是留痕增强）
      console.warn(`[scan] 点时查询失败（live 兑底）：`, (err as Error).message ?? err);
    }
  }

  /** 待写入行：date + strategy + code + signal_json */
  const pending: { date: string; strategy: string; code: string; signal_json: string }[] = [];
  const now = new Date().toISOString();
  const exitOnlySet = new Set(plan.exitOnly);

  // T01 时点计数：missingD（判定日缺柱，按标的去重）与 warmupInsufficient（策略×标的）
  const missingDCodes = new Set<string>();
  let warmupInsufficient = 0;

  // T03-B：按策略归组事件与 pending 行（一策略一 job 一事务提交，裁定①）
  const eventsByStrategy = new Map<string, {
    events: { code: string; eventType: "evaluation" | "candidate" | "exit" | "blocked"; outcome: "excluded" | "evaluated" | "missing" | "failed"; judgement: string | null; reason: string | null; rawEventJson: string | null }[];
    pending: { date: string; strategy: string; code: string; signal_json: string }[];
    excluded: number; evaluated: number; missing: number; failed: number;
  }>();
  const groupOf = (strategy: string) => {
    let g = eventsByStrategy.get(strategy);
    if (!g) {
      g = { events: [], pending: [], excluded: 0, evaluated: 0, missing: 0, failed: 0 };
      eventsByStrategy.set(strategy, g);
    }
    return g;
  };

  // T06-C ④：不可用理由贯通——gateAdjustResearch（B 语义层）接进 scan 链路。
  // 逐标的判定（每策略×标的共用同一 gate 结果，按 code 记忆），研究区间 = 评估窗口 [窗口首日, D]：
  // - pending/suspected 事件覆盖窗口 → 复权相关判定 422 语义 blocked（EVENT_PENDING 留痕，不静默放行）；
  // - 因子可用性按「扫描时点可得」口径（非隔离、event_at≤D、decisionAt 时可见的 factor 修订存在）：
  //   判定链只做点时可得性，不做逐日覆盖研究口径（那是 B 层复权研究语义，非 scan 范围）——
  //   因子域无可用行（隔离/缺失）→ UNAVAILABLE_AT_TIME blocked；因子齐备 → 放行（G2）；
  // - 原价判定照常（gate.rawPriceAllowed 恒真）：blocked 事件只留痕不计数、不阻断信号产出（C06-2 原价可看，
  //   计数对账 planned=excluded+evaluated+missing+failed 仍按评估口径平衡）；
  // - 无事件账且修订链无 factor 域修订（legacy 库/未接事件账）→ 不误伤：gate 直接放行。
  const adjustGateByCode = new Map<string, GateDecision>();
  const gateCodesSeen = new Set<string>();
  const adjustGateBlockedCodes = new Set<string>();
  const adjustEvaluatedCodes = new Set<string>();
  const factorAvailableMemo = new Map<string, boolean>();
  /** 该标的在扫描时点是否有可用因子链（非隔离 + event_at≤扫描日 + decisionAt 时可见；按 code 记忆） */
  const factorAvailableAt = (code: string): boolean => {
    const memo = factorAvailableMemo.get(code);
    if (memo != null) return memo;
    let ok = false;
    try {
      const r = db
        .prepare(
          `SELECT COUNT(*) AS n FROM clean_revision c JOIN raw_revision r ON r.id = c.raw_id
           WHERE r.domain = 'factor' AND r.instrument_id = ? AND c.isolated = 0 AND r.event_at <= ?`,
        )
        .get(code, date) as { n: number };
      ok = r.n > 0;
    } catch {
      ok = false; // 修订链表缺失/查询异常：无可用因子链（不虚造可用）
    }
    factorAvailableMemo.set(code, ok);
    return ok;
  };
  const adjustGateFor = (code: string, window: KlineRow[]): GateDecision | null => {
    const cached = adjustGateByCode.get(code);
    if (cached) return cached;
    const hasLedger = tableExists(db, "event_ledger");
    const hasFactorDomain = (() => {
      try {
        const r = db.prepare(`SELECT COUNT(*) AS n FROM raw_revision WHERE domain = 'factor'`).get() as { n: number };
        return r.n > 0;
      } catch {
        return false; // legacy 库无修订链表：无 factor 域可查，不误伤
      }
    })();
    if (!hasLedger && !hasFactorDomain) {
      const d: GateDecision = { allowed: true, rawPriceAllowed: true, status: 200, code: null, reason: null, blockingEvents: [] };
      adjustGateByCode.set(code, d);
      return d;
    }
    const winStart = window.length > 0 ? window[0]!.date : date;
    let decision: GateDecision;
    try {
      decision = gateAdjustResearch(db, {
        instrumentId: code,
        from: winStart,
        to: date,
        // 扫描链口径：因子可用性与遍历日无关（点时可得性，见上注）
        hasFactorOn: () => (hasFactorDomain ? factorAvailableAt(code) : true),
      });
    } catch (err) {
      // gate 参数异常（如非法日期）不阻断扫描：原价判定照常，异常仅记日志
      console.warn(`[scan] 复权门禁异常（原价判定照常）：${code}`, (err as Error).message ?? err);
      decision = { allowed: true, rawPriceAllowed: true, status: 200, code: null, reason: null, blockingEvents: [] };
    }
    adjustGateByCode.set(code, decision);
    return decision;
  };

  for (const strategy of strategies) {
    for (const meta of tradable) {
      try {
        const rows = klines.get(meta.code);
        // 停牌股无行情：数据缺失语义（missing）留痕——不判定不虚造信号，且计入对账基数
        if (!rows || rows.length === 0) {
          groupOf(strategy).events.push({ code: meta.code, eventType: "evaluation", outcome: "missing", judgement: null, reason: "无行情数据（停牌或窗口内无 K 线）", rawEventJson: null });
          groupOf(strategy).missing += 1;
          continue;
        }
        // T01：时间点三态判定 —— 缺 D 不判定不回退；预热不足不判定；仅 OK 才评估
        const verdict = timePointVerdict(rows, date, strategy, paramTable.get(strategy) ?? null);
        if (verdict.status === "missing_d") {
          missingDCodes.add(meta.code);
          groupOf(strategy).events.push({ code: meta.code, eventType: "evaluation", outcome: "missing", judgement: null, reason: verdict.reason, rawEventJson: null });
          groupOf(strategy).missing += 1;
          continue; // 该标的不产生候选，不回退用最后一行/旧信号
        }
        if (verdict.status === "warmup_insufficient") {
          warmupInsufficient += 1;
          groupOf(strategy).events.push({ code: meta.code, eventType: "blocked", outcome: "missing", judgement: null, reason: verdict.reason, rawEventJson: null });
          groupOf(strategy).missing += 1; // 预热不足同属数据缺失，计入对账（planned=excluded+evaluated+missing+failed）
          continue; // degraded 语义：不判定，不虚造信号
        }
        groupOf(strategy).events.push({
          code: meta.code,
          eventType: "evaluation",
          outcome: "evaluated",
          judgement: "ok",
          reason: null,
          rawEventJson: null,
        });
        groupOf(strategy).evaluated += 1;
        // T06-C ④：复权门禁（原价判定照常）：blocked 只留痕不计数不阻断信号产出（C06-2 原价可看，对账不膨胀）
        const gate = adjustGateFor(meta.code, verdict.window);
        if (gate && !gate.allowed && gate.code) {
          gateCodesSeen.add(gate.code);
          adjustGateBlockedCodes.add(meta.code);
          groupOf(strategy).events.push({
            code: meta.code,
            eventType: "blocked",
            outcome: "missing",
            judgement: null,
            reason: `${gate.code}：${gate.reason ?? "复权研究不可用"}`,
            rawEventJson: null,
          });
        }
        adjustEvaluatedCodes.add(meta.code);
        const signals = evaluateStockSignals(verdict.window, strategy, date, paramTable.get(strategy) ?? {});
        // P0-2：paused 策略只产出离场信号——buy 丢弃（显式日志，非静默），exit 原样落库留痕
        const visible = exitOnlySet.has(strategy)
          ? signals.filter((s) => {
              if (s.type === "buy") {
                say(`paused 策略 ${strategy} 丢弃 buy 信号（只停新入场不停离场）：${meta.code}`);
                return false;
              }
              return true;
            })
          : signals;
        const guarded = applyRiskToSignals(visible, meta.code, riskRules, weights);
        for (const sig of guarded) {
          const signalJson = exitOnlySet.has(strategy)
            ? JSON.stringify({ ...sig, pausedExit: true })
            : JSON.stringify(sig);
          pending.push({
            date,
            strategy,
            code: meta.code,
            signal_json: signalJson,
          });
          groupOf(strategy).events.push({
            code: meta.code,
            eventType: sig.type === "exit" ? "exit" : "candidate",
            outcome: "evaluated",
            judgement: sig.type,
            reason: sig.reason ?? null,
            rawEventJson: signalJson,
          });
        }
      } catch (err) {
        // 单策略（×单股）执行失败不中断整体扫描：记 error 继续下一个
        console.error(`[scan] 策略 ${strategy} 对 ${meta.code} 信号判定失败：`, (err as Error).message ?? err);
        groupOf(strategy).events.push({ code: meta.code, eventType: "blocked", outcome: "failed", judgement: null, reason: String((err as Error).message ?? err), rawEventJson: null });
        groupOf(strategy).failed += 1;
      }
    }
  }

  // 4) T03-B 写库：scan_results 按 job 追加（E04：日期整批删插退役）+ v8 存量行 legacy 标注
  try {
    markLegacyScanResults(db); // 幂等：旧行（无 signal_event）→ legacy=1「旧批次不可验证」
  } catch (err) {
    console.error("[scan] v8 存量行 legacy 标注失败（不影响扫描）：", (err as Error).message ?? err);
  }
  const nowIso = new Date().toISOString();
  const workerId = `node-${process.pid}`;
  const jobIds: number[] = [];
  for (const strategy of strategies) {
    const job = jobMap.get(strategy);
    if (!job) continue; // ensureJobsForRun 已在事务内建 job；此处防御
    // 认领（queued → running；他方持有效租约则跳过提交——两进程同键只有一份提交）
    const claimed = claimJob(db, job.id, workerId, nowIso);
    if (!claimed) {
      say(`job ${job.id}（${strategy}）已被其他 worker 认领，本次跳过提交`);
      continue;
    }
    const g = groupOf(strategy);
    // 过滤链计数：universe − tradable = excluded（按策略同口径）
    const excludedCount = universe.length - tradable.length;
    const planned = tradable.length; // 证券×策略对的入选评估基数
    // T05-C：缺域降级留痕——meta 域缺失时每策略补一条 blocked 事件（审计可见），
    // 计数 side 加 1 failed → commitJobEvents 自动把终态标 partial（缺域不静默成功）
    if (missingDomainReason) {
      g.events.push({ code: "*", eventType: "blocked", outcome: "missing", judgement: null, reason: `缺域：${missingDomainReason}（universe 走表内存量）`, rawEventJson: null });
      g.failed += 1;
    }
    try {
      const { events: evCount, job: finalJob } = commitJobEvents(
        db,
        claimed,
        workerId,
        g.events,
        { planned: planned + excludedCount, excluded: excludedCount, evaluated: g.evaluated, missing: g.missing, failed: g.failed },
        { now: nowIso },
      );
      jobIds.push(finalJob.id);
      say(`job ${finalJob.id}（${strategy}）attempt=${finalJob.attempt} state=${finalJob.state} events=${evCount}`);
    } catch (err) {
      console.error(`[scan] job ${job.id}（${strategy}）提交失败：`, (err as Error).message ?? err);
    }
  }
  // scan_results 追加写入（不再删插；同批次幂等）
  try {
    appendScanResults(db, pending, nowIso);
  } catch (err) {
    console.error("[scan] scan_results 追加写入失败（不影响事件已提交）：", (err as Error).message ?? err);
  }

  // 4b) 信号跟踪登记（批3b M9）：scan_results 当日买入信号 → signal_tracker（含风控降级信号，
  // risk_downgraded 区分标注）。INSERT OR IGNORE 幂等（同 code+date+strategy 不重复登记）；
  // 同 date 重扫先删后插后登记亦幂等；try/catch 保证跟踪登记故障不崩扫描主链路。
  try {
    const registered = registerSignalsFromScan(date, pending);
    if (registered > 0) say(`信号跟踪登记 ${registered} 条（date=${date}）`);
  } catch (err) {
    console.error("[scan] 信号跟踪登记失败（不影响扫描）：", (err as Error).message ?? err);
  }

  // T06-C ④：全 universe 复权门禁封锁标记（v2 受理层 422 透传源）：
  // 有可交易标的且全部在本次判定中被 gate 以同语义码阻断（原价扫描已完成留痕）。
  const adjustGateBlockedAll = tradable.length > 0 && adjustEvaluatedCodes.size > 0
    && [...adjustEvaluatedCodes].every((c) => adjustGateBlockedCodes.has(c));
  const summary: RunScanSummary = {
    date,
    strategies: [...strategies],
    exitOnly: [...plan.exitOnly],
    universe: universe.length,
    filtered,
    scanned: tradable.length,
    signals: pending.length,
    durationMs: Date.now() - started,
    ...(missingDCodes.size > 0 ? { missingD: missingDCodes.size } : {}),
    ...(warmupInsufficient > 0 ? { warmupInsufficient } : {}),
    ...(jobIds.length > 0 ? { jobIds } : {}),
    ...(snapshotId ? { snapshotId } : {}),
    ...(adjustGateBlockedAll ? { adjustGateBlockedAll: true, adjustGateCodes: [...gateCodesSeen] } : {}),
  };
  say(
    `扫描完成 ${date} 策略=[${summary.strategies.join(",")}] exitOnly=[${summary.exitOnly.join(",")}] ` +
      `universe=${summary.universe} ` +
      `过滤=${JSON.stringify(summary.filtered)} 扫描=${summary.scanned} 信号=${summary.signals} ` +
      `${summary.durationMs}ms` +
      (missingDCodes.size > 0 ? ` 缺判定日=${missingDCodes.size}` : "") +
      (warmupInsufficient > 0 ? ` 预热不足=${warmupInsufficient}` : ""),
  );
  return summary;
}

// ---------- 查询 ----------

/** 读 scan_results：按 date（必填）+ strategy（可选过滤），signal_json 解析后返回 */
export function getScanResults(date: string, strategy?: string): ScanResultRow[] {
  const db = getDb();
  const rows = (
    strategy
      ? db
          .prepare(
            "SELECT id, date, strategy, code, signal_json, created_at FROM scan_results WHERE date = ? AND strategy = ? ORDER BY code, id",
          )
          .all(date, strategy)
      : db
          .prepare(
            "SELECT id, date, strategy, code, signal_json, created_at FROM scan_results WHERE date = ? ORDER BY strategy, code, id",
          )
          .all(date)
  ) as { id: number; date: string; strategy: string; code: string; signal_json: string; created_at: string }[];
  return rows.map((r) => {
    let signal: ScanResultRow["signal"];
    try {
      signal = JSON.parse(r.signal_json) as ScanResultRow["signal"];
    } catch {
      signal = { type: "buy", reason: `signal_json 解析失败：${r.signal_json}`, close: null };
    }
    return {
      id: r.id,
      date: r.date,
      strategy: r.strategy,
      code: r.code,
      signal,
      createdAt: r.created_at,
    };
  });
}

// ---------- 定时触发：交易日历 + 交易日 15:30（北京时间）后未跑过当天则跑一次 ----------

/**
 * 交易日历（批2c 收尾：侧车 trade_dates 接入）：
 * - 优先用侧车 GET /trade-dates（ak.tool_trade_date_hist_sina）的真实日历：
 *   当日（北京时间）在 trade_dates 集合中才算交易日，法定节假日/调休不再误触发定时扫描；
 * - 侧车不可用/未返回有效日历时回退周一~五简化口径（降级不抛，不阻塞扫描调度）；
 * - 拉取结果按进程缓存（module-level）：成功后 TTL 内、失败后重试间隔内不再发起，
 *   定时 tick 只读缓存，不会每次 tick 都打侧车。
 */

/** 交易日历缓存状态 */
export interface TradeCalendarState {
  /** 交易日集合（YYYY-MM-DD）；null = 侧车不可用/未返回（走周一~五回退口径） */
  dates: Set<string> | null;
  /** 最近一次拉取完成时刻（epoch ms） */
  fetchedAt: number;
  /** true = 最近一次拉取失败/无效（降级），此时 dates 必为 null */
  degraded: boolean;
  /** 降级原因（degraded 时有值） */
  reason?: string;
}

/** 日历成功后缓存有效期：日历每日至多变一次，24h 内不重拉 */
export const TRADE_CALENDAR_TTL_MS = 24 * 3600_000;
/** 日历失败重试间隔：降级后 10 分钟内不重复尝试 */
export const TRADE_CALENDAR_RETRY_MS = 10 * 60_000;

let tradeCalendar: TradeCalendarState | null = null;
let tradeCalendarInflight: Promise<TradeCalendarState> | null = null;

/** 当前日历缓存（诊断/测试用；null = 进程内尚未拉取过） */
export function tradeCalendarState(): TradeCalendarState | null {
  return tradeCalendar;
}

/** 清空日历缓存与在途请求（测试隔离用） */
export function resetTradeCalendarForTest(): void {
  tradeCalendar = null;
  tradeCalendarInflight = null;
}

/**
 * 拉取并更新交易日历缓存（侧车不可用/超时/空日历均降级，永不抛出）：
 * - 在途去重：并发调用复用同一 Promise（同一时刻只打一次侧车）；
 * - 缓存节流：成功后 TTL 内、失败后重试间隔内直接返回缓存，不重拉；
 * - options.fetcher 可注入替身（测试），默认走 akshare 客户端单例；
 * - options.force 忽略 TTL/重试间隔强制重拉（仍在途去重仍生效）；
 * - options.now 注入当前时刻（测试缓存节流用）。
 */
export async function refreshTradeCalendar(
  options: { fetcher?: FetchTradeDates; force?: boolean; now?: number } = {},
): Promise<TradeCalendarState> {
  const nowMs = options.now ?? Date.now();
  if (!options.force && tradeCalendar && !tradeCalendarInflight) {
    const minInterval = tradeCalendar.degraded ? TRADE_CALENDAR_RETRY_MS : TRADE_CALENDAR_TTL_MS;
    if (nowMs - tradeCalendar.fetchedAt < minInterval) return tradeCalendar;
  }
  if (tradeCalendarInflight) return tradeCalendarInflight;
  const fetcher = options.fetcher ?? fetchTradeDates;
  tradeCalendarInflight = (async (): Promise<TradeCalendarState> => {
    try {
      const result = await fetcher();
      if (result.ok && result.tradeDates.length > 0) {
        tradeCalendar = { dates: new Set(result.tradeDates), fetchedAt: nowMs, degraded: false };
      } else if (result.ok) {
        // 侧车 200 但空日历：视为未返回有效日历，走回退口径（避免把所有日子判成非交易日）
        tradeCalendar = { dates: null, fetchedAt: nowMs, degraded: true, reason: "侧车返回空交易日历" };
      } else {
        tradeCalendar = { dates: null, fetchedAt: nowMs, degraded: true, reason: result.reason };
      }
    } catch (err) {
      tradeCalendar = {
        dates: null,
        fetchedAt: nowMs,
        degraded: true,
        reason: `拉取异常：${(err as Error).message ?? err}`,
      };
    } finally {
      tradeCalendarInflight = null;
    }
    return tradeCalendar;
  })();
  return tradeCalendarInflight;
}

/**
 * 交易日判定（遵守 beijingToday 的北京时间约定）：
 * - 日历缓存就绪（侧车返回有效日历）→ 当日（北京时间）在 trade_dates 集合中才算交易日；
 * - 侧车不可用/未返回有效日历/进程内尚未拉取 → 回退周一~五简化口径（降级不抛）。
 */
export function isTradingDay(now: Date = new Date()): boolean {
  const bj = new Date(now.getTime() + 8 * 3600 * 1000);
  if (tradeCalendar?.dates) {
    return tradeCalendar.dates.has(bj.toISOString().slice(0, 10));
  }
  const day = bj.getUTCDay(); // 0=周日 6=周六（UTC 折算后即北京时间星期）
  return day >= 1 && day <= 5;
}

/** 北京时间当日 15:30 对应的 UTC 时刻（ISO 字符串比较用） */
function beijingCutoffUtcIso(now: Date): string {
  // 北京 15:30 = UTC 07:30（同日）
  const bj = new Date(now.getTime() + 8 * 3600 * 1000);
  const day = bj.toISOString().slice(0, 10);
  return `${day}T07:30:00.000Z`;
}

/**
 * 定时触发判定（mock 时钟可测）：现在（北京时间）已过 15:30、今天是交易日、
 * 且 scan_results 里还没有当天（任一策略）的结果 → 应触发。
 */
export function shouldTriggerScheduledScan(
  now: Date,
  db: Database.Database,
  today: string = beijingToday(now),
): boolean {
  if (!isTradingDay(now)) return false;
  const cutoff = beijingCutoffUtcIso(now);
  if (now.toISOString() < cutoff) return false;
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM scan_results WHERE date = ?")
    .get(today) as { n: number };
  return row.n === 0;
}

/** 启动每小时定时检查（setInterval；返回句柄便于测试清理） */
export function startScanScheduler(intervalMs = 3600_000): NodeJS.Timeout {
  const tick = () => {
    try {
      const now = new Date();
      const today = beijingToday(now);
      if (shouldTriggerScheduledScan(now, getDb(), today)) {
        console.log(`[scan] 定时触发：${today} 盘后扫描（北京时间 15:30 后首次）`);
        runScanAsync({ date: today })
          .then(() => {
            // 批3b M9：扫描完成后的盘后信号跟踪回填（T+1/T+5），失败不影响扫描主链路；
            // maybeBackfillTracker 内部按北京时间日期去重（每交易日最多一次）且吞异常。
            maybeBackfillTracker(today);
            // 批3c M8：扫描完成后的盘后速递生成（看板内通知），同日去重；
            // 内部吞异常，推送失败绝不影响扫描主链路。
            void maybeGeneratePostclosePush(today);
          })
          .catch((err) => console.error("[scan] 定时扫描失败：", (err as Error).message ?? err));
      }
    } catch (err) {
      // 定时任务异常不杀死进程
      console.error("[scan] 定时扫描失败：", (err as Error).message ?? err);
    }
  };
  const handle = setInterval(tick, intervalMs);
  // 首次检查放在日历刷新落定之后（成功用真实日历判定；失败自动回退周一~五口径），
  // 避免进程刚启动、日历未就绪时用简化口径在节假日误触发扫描。
  void refreshTradeCalendar().then(tick, tick);
  return handle;
}
