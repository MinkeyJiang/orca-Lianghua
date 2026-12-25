/**
 * 统一撮合引擎（S2-T07，execution-v1）—— 主引擎
 * ================================
 * §2.2 八条撮合语义（逐项有回归锁）：
 *  1. 同版本判定器：信号判定只用 revisionId 锁定的 strategy_revision.params_json 快照；
 *  2. 可售余额 T+1：当日买入份额当日不可卖，次日可售；卖出所得资金当日可再买入；
 *  3. 涨跌停：当日 OHLC 判定（high=low 且触及 ±10%）→ 涨停买拒 LIMIT_UP_BUY_REJECTED /
 *     跌停卖拒 LIMIT_DOWN_SELL_REJECTED；
 *  4. 停牌：当日无 K 线行 → 该标的全部操作拒单 SUSPENDED（离场义务保留重试）；
 *  5. 离场保留：离场信号不参与月频双检与资金约束拒绝（数量约束不是现金约束），
 *     被拒后离场义务保留，逐日重试直至成交；
 *  6. 月频双检（D08）：买入回合 ≤8/月 且 总笔数 ≤16/月（超限信号降级仅观察，MONTHLY_CAP 拒单）；
 *  7. 费用：按 cost_rule 行快照（etf-w3：佣金 0/印花税 0；stock-default：万 2.5 最低 5 元 +
 *     卖出印花税万 5）；滑点=单边按不利侧调整成交价（默认 import SLIPPAGE_RATE=0.002，§5-1）；
 *  8. 首笔：ETF 首笔=etf_first_lot（显式参数路由，§5-2 双向守护）；股票首笔=stock_first_lot。
 *
 * §2.3 版本化引用：执行读被引用 id 的那一行快照（cost_rule 行 + rules_version.canonical_rules_json），
 * 禁止回读当前 risk_rules（§5-3 回读守护）。costId/rulesId/snapshotId/revisionId 在执行前校验存在。
 *
 * 信号来源（确定性优先）：signalScript（黄金账本/回归锁）> strategy_revision.params_json 驱动的
 * createSignalEvaluator（与旧引擎/扫描共用算法，不重写——同一 import）。
 */

import type Database from "better-sqlite3";
import crypto from "node:crypto";
import { createHash } from "node:crypto";
import { createSignalEvaluator, isEtfCode, type BacktestStrategy } from "../backtest.js";
import { pointInTimeQuery } from "../snapshot/store.js";
import { DEFAULT_SLIPPAGE_RATE, EXEC_MAX_MONTHLY_ROUNDS, EXEC_LOT_SIZE, round2 } from "./costs.js";

export const ENGINE_ID = "execution-v1";

/**
 * D08 月频双检固定契约值（加急修复令 B2）：买入回合 ≤8/月 且 总笔数 ≤16/月。
 * W3 执行口径不再消费 rules_version.max_monthly_trades.params.limit（risk_rules 种子 limit=20
 * 不得作为买入回合上限），仅保留「快照 enabled=false → 双口径一并放开」的回读守护同源语义。
 */
export const EXEC_MONTHLY_ROUND_CAP = EXEC_MAX_MONTHLY_ROUNDS;
export const EXEC_MONTHLY_TOTAL_CAP = EXEC_MAX_MONTHLY_ROUNDS * 2;

/** B4 preloaded 行：qfq 口径必填（qfqPrice>0）——缺口径行拒绝进引擎（禁回退原始价） */
export interface PreloadedKlineRow {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  /** qfq 复权价（>0 必填）——前复权口径的唯一依据 */
  qfqPrice: number;
  /** 可选对账字段（不进撮合） */
  adjFactor?: number | null;
}

/** B3 交易日历（可注入、可冻结）：休市日不进主循环、不生成 SUSPENDED 零股拒单 */
export interface TradingCalendar {
  /** 日历来源（如 "clone-db kline_day 全表日期并集"） */
  source: string;
  windowStart: string;
  windowEnd: string;
  /** 交易日全集（升序） */
  dates: string[];
  /** canonical digest（source+window+dates 的 SHA-256）——主跑逐组记录 */
  digest: string;
}

export type RejectReason =
  | "LIMIT_UP_BUY_REJECTED"
  | "LIMIT_DOWN_SELL_REJECTED"
  | "SUSPENDED"
  | "MONTHLY_CAP"
  | "INSUFFICIENT_CASH"
  | "T_PLUS_1";

export interface ExecutionInput {
  db: Database.Database;
  snapshotId: string;
  revisionId: number;
  costId: number;
  rulesId: number;
  engineId: string;
  code: string;
  strategy: BacktestStrategy;
  /** 显式参数（缺省读 revisionId 锁定的 params_json 快照——同版本判定器 §2.2-1） */
  strategyParams?: Record<string, number> | undefined;
  initialCapital: number;
  /** 确定性信号脚本（黄金账本/回归锁用）：date → 当日收盘信号序列 */
  signalScript?: Record<string, ("buy" | "exit")[]> | undefined;
  /** 显式覆盖滑点（T08 敏感性变体 run 用；缺省走 cost_rule 行快照，§5-1 默认 import） */
  slippageRateOverride?: number;
  /** P1 run 复现性：历史 run 行的 canonical 参数快照（重放时为唯一参数源，不回读 registry） */
  paramsJsonLocked?: string;
  /** 窗口根数（缺省 250；读 kline_day 本地行） */
  count?: number;
  /**
   * B4 显式 preloaded 行输入（加急修复令）：唯一非空时优先消费（跳过冻结/活表读数），
   * 行序 date 升序、价格口径=qfq（qfqPrice>0 必填）。W3 主跑必须走此路径把
   * data.klines(qfq) 行直接喂进引擎；缺行/无序/口径缺失 → fail-closed 报错，禁回退原始价。
   */
  preloadedRows?: PreloadedKlineRow[];
  /** B4 preloaded 行的 as_of（行情可见唯一边界；缺省读 snapshot.as_of） */
  asOf?: string;
  /**
   * B3 交易日历（可注入）：休市日不进主循环/不产生任何 fill；交易日但无 K 线行才 SUSPENDED。
   * preloaded 路径必须提供（fail-closed）；缺省（冻结/活表路径）不参与判定（兼容既有语义）。
   */
  tradingCalendar?: TradingCalendar;
}

export interface FillRow {
  seq: number;
  tradeDate: string;
  action: "buy" | "sell";
  shares: number;
  price: number;
  fee: number;
  cashAfter: number;
  rejectReason: RejectReason | null;
  reason: string | null;
}

export interface EquityRow {
  day: string;
  equity: number;
}

export interface ExecutionResult {
  runId: number | null;
  engineId: string;
  snapshotId: string;
  revisionId: number;
  costId: number;
  rulesId: number;
  status: "done" | "failed";
  code: string;
  initialCapital: number;
  finalEquity: number;
  fills: FillRow[];
  rejects: FillRow[];
  equity: EquityRow[];
  /** B5（加急修复令）：实际成交 fills 子集（rejectReason 空 且 shares>0）——兼容审计流 fills 之外的对账口径；
   * 28 组一致性/覆盖矩阵/成交笔数/canonical 对账/buyDates 生成一律改用本字段；rejects 单独比对 */
  executedFills: FillRow[];
  /** P1 run 复现性（PM 复检）：本次执行实际所用 canonical 参数快照（落库 run.params_json） */
  paramsJson: string;
  /** P1 run 复现性：快照 digest=SHA-256(canonical params_json)，run 行可独立复验 */
  paramsDigest: string;
  /**
   * P0 快照时点隔离（PM 二轮复检 msg_26809187f338）：行情数据源标记。
   * "frozen"=消费 snapshot_item → clean_revision.payload_std 冻结载荷（点时语义：
   * ingested/published ≤ decision_at 且 event_at 市场日 ≤ as_of）；
   * "live"=快照无该标的冻结清单 → 显式降级读活表 kline_day（date ≤ as_of，degraded=true）。
   */
  dataSource: "frozen" | "live" | "preloaded";
  /** B4 价格口径（preloaded 路径=qfq；冻结/活表路径=raw） */
  priceBasis: "qfq" | "raw";
  /** B4 preloaded provenance：rows canonical SHA-256（逐组对账依据）；非 preloaded=null */
  inputRowsDigest: string | null;
  /** B4 preloaded 实际消费行数；非 preloaded=null */
  rowCount: number | null;
  /** B4 preloaded 行 as_of；非 preloaded=null */
  asOf: string | null;
  /** B3 交易日历 provenance（preloaded 必填；否则 null） */
  calendarSource: string | null;
  calendarDigest: string | null;
  /** P0 显式降级标记：dataSource="live"（活表兜底）时 true——不静默吞（PM：仅作显式降级兜底） */
  degraded: boolean;
  /** P0 降级审计（PM 三轮复检阻塞 3）：降级原因（落库 run.degraded_reason；冻结路径 null） */
  degradedReason: string | null;
  error?: string;
}

/**
 * 停牌顺延检测（§2.2-4 辅助，B3 二轮重做）：(from, to) 区间内「交易日且无 K 线行」的天数。
 * 传入 tradingDaySet（冻结权威日历）时按交易日判定：休市日（节假日/周末）不计——
 * 只有「交易日但该标的无 K 线行」才是停牌/缺数据；工作日近似已废弃（PM 二轮阻塞 1）。
 * 未传日历（tradingDaySet=null）时保持旧工作日近似（冻结/活表路径兼容历史夹具）。
 */
export function missingTradingDaysBetween(from: string, to: string, klineDateSet: Set<string>, tradingDaySet?: Set<string> | null): number {
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return 0;
  let missed = 0;
  for (let ms = fromMs + 86400000; ms < toMs; ms += 86400000) {
    const d = new Date(ms).toISOString().slice(0, 10);
    if (tradingDaySet != null) {
      // B3 权威口径：只数「交易日但缺 K 线」；休市日不计（不判停牌）
      if (tradingDaySet.has(d) && !klineDateSet.has(d)) missed++;
    } else {
      const dow = new Date(ms).getUTCDay();
      if (dow === 0 || dow === 6) continue; // 周末不算停牌（旧口径）
      if (!klineDateSet.has(d)) missed++;
    }
  }
  return missed;
}

/** 涨跌停判定（§2.2-3）：当日 high=low（一字板）且 close 触及昨收 ±10% */
export function limitUpDownOf(
  prevClose: number,
  row: { open: number; high: number; low: number; close: number },
): { limitUp: boolean; limitDown: boolean } {
  const pct = 0.1; // ETF 与主板同档 ±10%（W3 池全 ETF；股票主板同档，本引擎执行面）
  const oneBar = row.high === row.low;
  const up = oneBar && row.close >= round2(prevClose * (1 + pct)) - 1e-9;
  const down = oneBar && row.close <= round2(prevClose * (1 - pct)) + 1e-9;
  return { limitUp: up, limitDown: down };
}

/** canonical 序列化（键排序稳定 JSON） */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

/**
 * 六规则全量参数 canonical 快照（§5-3）：risk_rules 当前表 → canonical JSON + digest。
 * 供 rules_version 新版本行 INSERT 使用（回读守护测试的制造面；引擎运行时绝不调用）。
 */
export function canonicalRulesSnapshot(
  db: Database.Database,
  overrides: Record<string, unknown> = {},
): { canonicalJson: string; digest: string } {
  const rows = db.prepare(`SELECT name, params_json FROM risk_rules ORDER BY name`).all() as {
    name: string;
    params_json: string | null;
  }[];
  const snapshot: Record<string, unknown> = {};
  for (const r of rows) {
    snapshot[r.name] = { enabled: true, params: r.params_json != null ? JSON.parse(r.params_json) : {} };
  }
  const merged = { ...snapshot, ...overrides };
  const cj = canonicalJson(merged);
  return { canonicalJson: cj, digest: createHash("sha256").update(cj).digest("hex") };
}

interface CostRuleLike {
  id: number;
  provider: string;
  commission_rate: number;
  min_commission: number;
  stamp_tax_rate: number;
  slippage_rate: number;
  etf_first_lot: number;
  stock_first_lot: number;
}

/** 执行前置校验（§2.3：costId/rulesId/snapshotId/revisionId 存在性 + §5-1 滑点非零断言） */
function assertReferences(db: Database.Database, input: ExecutionInput): { cost: CostRuleLike; asOf: string } {
  if (input.engineId !== ENGINE_ID) {
    const e = new Error(`engineId 必须为 ${ENGINE_ID}`) as Error & { code: string; status: number };
    e.code = "INVALID_ENGINE";
    e.status = 400;
    throw e;
  }
  const snap = db
    .prepare(`SELECT snapshot_id, as_of, decision_at FROM snapshot WHERE snapshot_id = ?`)
    .get(input.snapshotId) as { snapshot_id: string; as_of: string; decision_at: string } | undefined;
  if (!snap) {
    const e = new Error(`snapshotId 不存在：${input.snapshotId}`) as Error & { code: string; status: number };
    e.code = "UNAVAILABLE_AT_TIME";
    e.status = 422;
    throw e;
  }
  const rev = db.prepare(`SELECT id FROM strategy_revision WHERE id = ?`).get(input.revisionId);
  if (!rev) {
    const e = new Error(`revisionId 不存在：${input.revisionId}`) as Error & { code: string; status: number };
    e.code = "REVISION_NOT_FOUND";
    e.status = 400;
    throw e;
  }
  const cost = db.prepare(`SELECT * FROM cost_rule WHERE id = ?`).get(input.costId) as CostRuleLike | undefined;
  if (!cost) {
    const e = new Error(`costId 不存在（cost_rule 无此版本行）：${input.costId}`) as Error & { code: string; status: number };
    e.code = "COST_RULE_NOT_FOUND";
    e.status = 400;
    throw e;
  }
  const rv = db.prepare(`SELECT id FROM rules_version WHERE id = ?`).get(input.rulesId);
  if (!rv) {
    const e = new Error(`rulesId 不存在（rules_version 无此版本行）：${input.rulesId}`) as Error & { code: string; status: number };
    e.code = "RULES_VERSION_NOT_FOUND";
    e.status = 400;
    throw e;
  }
  // §5-1 接线防漏：ETF 池断言滑点非零（默认 import SLIPPAGE_RATE 兜底）
  const effectiveSlip = input.slippageRateOverride ?? cost.slippage_rate ?? DEFAULT_SLIPPAGE_RATE;
  if (isEtfCode(input.code) && !(effectiveSlip > 0)) {
    const e = new Error(`ETF 池滑点为零（cost_rule.slippage_rate=${effectiveSlip}）——拒绝执行（§5-1 断言滑点非零）`) as Error & {
      code: string;
      status: number;
    };
    e.code = "ZERO_SLIPPAGE";
    e.status = 400;
    throw e;
  }
  // RULE_GAP：模型未覆盖品种（非 ETF/非 A 股股票池标的）
  if (!/^(SH|SZ|BJ)/.test(input.code.toUpperCase())) {
    const e = new Error(`RULE_GAP：模型未覆盖品种（非 ETF/非 A 股）：${input.code}`) as Error & { code: string; status: number };
    e.code = "RULE_GAP";
    e.status = 422;
    throw e;
  }
  return { cost, asOf: snap.as_of };
}

/** 月键（YYYY-MM） */
function monthKey(date: string): string {
  return date.slice(0, 7);
}

/**
 * 统一撮合主循环（execution-v1）：
 * - 信号 T 日收盘判定 → T+1 开盘执行（未来函数 0 容忍，与旧引擎同语义）；
 * - 逐日：开盘执行昨日信号（离场优先）→ 收盘产生新信号；
 * - 拒单全部留痕（fill_event.reject_reason），不静默吞。
 */
export function executeRun(input: ExecutionInput): ExecutionResult {
  const { db } = input;
  const { cost, asOf } = assertReferences(db, input);
  // P0 快照时点隔离：as_of 是行情可见唯一边界（PM 复检 msg_1e9a63801427）——
  // 快照之后新增的 K 线（未来数据）不得进入回测。
  const slippage = input.slippageRateOverride ?? cost.slippage_rate ?? DEFAULT_SLIPPAGE_RATE;
  const etf = isEtfCode(input.code);

  // ---- 同版本判定器（§2.2-1）：params 只读 revisionId 锁定的快照 ----
  const rev = db
    .prepare(`SELECT id, name, params_json, params_version FROM strategy_revision WHERE id = ?`)
    .get(input.revisionId) as { id: number; name: string; params_json: string | null; params_version: number | null };
  // VERSION_CHANGED：revisionId 与 registry 当前 paramsVersion 不符（A07 受理层语义，执行面前置）。
  // P1 重放语义豁免（PM 二轮复检 msg_26809187f338）：携带 paramsJsonLocked（历史 run 行内
  // canonical 参数快照）的重放 = 历史复现，不受当前 registry 影响——不触发 409、不回读当前值。
  const replaying = input.paramsJsonLocked != null;
  const st = db.prepare(`SELECT params_version FROM strategies WHERE name = ?`).get(rev.name) as
    | { params_version: number | null }
    | undefined;
  if (!replaying && st && st.params_version != null && rev.params_version != null && Number(st.params_version) !== Number(rev.params_version)) {
    const e = new Error(
      `VERSION_CHANGED：revisionId=${input.revisionId} 的 params_version=${rev.params_version} 与 registry 当前 ${st.params_version} 不符`,
    ) as Error & { code: string; status: number };
    e.code = "VERSION_CHANGED";
    e.status = 409;
    throw e;
  }
  const params: Record<string, number> =
    input.strategyParams ??
    (input.paramsJsonLocked != null
      ? (JSON.parse(input.paramsJsonLocked) as Record<string, number>)
      : rev.params_json != null
        ? (JSON.parse(rev.params_json) as Record<string, number>)
        : {});
  void replaying;

  // ---- 规则参数（§5-3）：只读被引用 rules_version.canonical_rules_json 快照 ----
  const rulesRow = db.prepare(`SELECT canonical_rules_json FROM rules_version WHERE id = ?`).get(input.rulesId) as {
    canonical_rules_json: string;
  };
  const rules = JSON.parse(rulesRow.canonical_rules_json) as Record<string, { enabled?: boolean; params?: Record<string, number> }>;
  // B2（加急修复令）：月频双检固定契约 8/16——rules_version.max_monthly_trades.params.limit
  // （risk_rules 种子 limit=20）不再作为买入回合上限/不覆盖 W3 双检；仅保留快照
  // enabled=false → 双口径一并放开的回读守护同源语义（既有回归锁）。
  const monthlyRulesDisabled = rules.max_monthly_trades?.enabled === false;
  const monthlyRoundCap = monthlyRulesDisabled ? Number.POSITIVE_INFINITY : EXEC_MONTHLY_ROUND_CAP;
  // D08 双检第二口径：总笔数 ≤16/月（固定契约值，不随快照 limit 缩放）
  const monthlyTotalCap = monthlyRulesDisabled ? Number.POSITIVE_INFINITY : EXEC_MONTHLY_TOTAL_CAP;

  // ---- K 线（P0 快照时点隔离，PM 二轮复检深化+三轮复检阻塞 1/2）：严格冻结消费 ----
  // 1) 严格主路径：pointInTimeQuery 读 snapshot_item（domain=daily-kline，instrument=code）→
  //    clean_revision.payload_std。仅 reconstruction='actual' 可进主回测（PM 阻塞 1：
  //    rebuilt=回补历史不冒充当时可用——rebuilt 清单拒绝执行，RECONSTRUCTION_ONLY 422，
  //    不得静默降级活表（防回补数据经活表后门泄漏进「严格冻结」语义）。
  //    payload_std 约定：JSON 数组逐行 {date, open, high, low, close, volume?}（整段日 K 序列）。
  // 2) 完整性校验（PM 阻塞 2）：逐行复算 digest_partial（store.ts digestPartialOf 同口径：
  //    cleanId+rawId+domain+instrument+eventAt+reconstruction+payload 的 canonical SHA-256）
  //    + 快照头 digest 复算；被 SQL 篡改 → 409 SNAPSHOT_DIGEST_MISMATCH 拒绝（不返回旧结果）。
  // 3) 降级路径：快照无该标的冻结清单（历史夹具/未冻结域）→ 显式降级读活表 kline_day
  //    （date ≤ as_of），dataSource="live" + degraded=true（不静默）。
  let allRows: KlineDayRow[] = [];
  let dataSource: "frozen" | "live" | "preloaded" = "live";
  let degradedReason: string | null = null;
  // B4 价格口径/provenance（preloaded 路径专属；冻结/活表路径为 raw/null）
  let priceBasis: "qfq" | "raw" = "raw";
  let inputRowsDigest: string | null = null;
  let rowCount: number | null = null;
  let asOfUsed: string | null = null;
  let calendarSource: string | null = null;
  let calendarDigest: string | null = null;
  // B4（加急修复令）：preloaded 显式行输入优先——W3 主跑唯一合法路径。fail-closed：
  // 行数不足/无序/缺 qfq 口径 → 报错拒跑，绝不回退冻结/活表读原始价。
  if (input.preloadedRows != null) {
    const rowsIn = input.preloadedRows;
    if (rowsIn.length === 0) {
      const e = new Error("PRELOADED_ROWS_EMPTY：preloadedRows 为空——fail-closed 拒绝执行（W3 不回退原始价）") as Error & {
        code: string;
        status: number;
      };
      e.code = "PRELOADED_ROWS_EMPTY";
      e.status = 422;
      throw e;
    }
    for (let i = 0; i < rowsIn.length; i++) {
      const r = rowsIn[i]!;
      if (!(r.qfqPrice > 0) || !Number.isFinite(r.qfqPrice)) {
        const e = new Error(
          `PRELOADED_PRICE_BASIS_MISSING：preloaded 行 ${i}（${r.date}）缺有效 qfqPrice——口径不明 fail-closed（禁回退原始价）`,
        ) as Error & { code: string; status: number };
        e.code = "PRELOADED_PRICE_BASIS_MISSING";
        e.status = 422;
        throw e;
      }
      if (i > 0 && !(rowsIn[i - 1]!.date < r.date)) {
        const e = new Error(
          `PRELOADED_ROWS_UNORDERED：preloaded 行序非严格升序（${rowsIn[i - 1]!.date} → ${r.date}）——fail-closed`,
        ) as Error & { code: string; status: number };
        e.code = "PRELOADED_ROWS_UNORDERED";
        e.status = 422;
        throw e;
      }
      if (!Number.isFinite(r.open) || !Number.isFinite(r.high) || !Number.isFinite(r.low) || !Number.isFinite(r.close)) {
        const e = new Error(
          `PRELOADED_ROW_INVALID：preloaded 行 ${i}（${r.date}）OHLC 非有限数——fail-closed`,
        ) as Error & { code: string; status: number };
        e.code = "PRELOADED_ROW_INVALID";
        e.status = 422;
        throw e;
      }
    }
    const need = input.count ?? 250;
    if (rowsIn.length < need) {
      const e = new Error(
        `PRELOADED_ROWS_SHORT：preloaded 行数 ${rowsIn.length} < count ${need}——fail-closed 拒绝执行（W3 窗口不足不降级）`,
      ) as Error & { code: string; status: number };
      e.code = "PRELOADED_ROWS_SHORT";
      e.status = 422;
      throw e;
    }
    asOfUsed = input.asOf ?? asOf;
    if (asOfUsed != null) {
      const beyond = rowsIn.filter((r) => r.date > asOfUsed!);
      if (beyond.length > 0) {
        const e = new Error(
          `PRELOADED_ROWS_BEYOND_AS_OF：preloaded 含 as_of=${asOfUsed} 之后行（首行 ${beyond[0]!.date}）——未来数据 fail-closed`,
        ) as Error & { code: string; status: number };
        e.code = "PRELOADED_ROWS_BEYOND_AS_OF";
        e.status = 422;
        throw e;
      }
    }
    allRows = rowsIn.slice(-need).map((r) => {
      // qfq 全字段消费（B4）：data.klines(qfq) 的 KlineRow 已整体同比缩放 OHLC（scaleRow），
      // 引擎按 qfqPrice=close 对齐整行口径；开高低收分别取传入值（同尺度），不回退原始价。
      const ratio = r.close > 0 ? r.qfqPrice / r.close : 1;
      const scale = (v: number): number => Math.round(v * ratio * 10000) / 10000;
      return {
        code: input.code,
        date: r.date,
        open: scale(r.open),
        high: scale(r.high),
        low: scale(r.low),
        close: Math.round(r.qfqPrice * 10000) / 10000,
      };
    });
    dataSource = "preloaded";
    priceBasis = "qfq";
    inputRowsDigest = createHash("sha256").update(canonicalJson(rowsIn)).digest("hex");
    rowCount = allRows.length;
    // B3：preloaded 路径必须注入交易日历（fail-closed）
    if (input.tradingCalendar == null) {
      const e = new Error(
        "CALENDAR_REQUIRED：preloaded 路径必须注入 tradingCalendar（B3 fail-closed，禁工作日近似）",
      ) as Error & { code: string; status: number };
      e.code = "CALENDAR_REQUIRED";
      e.status = 422;
      throw e;
    }
    const cal = input.tradingCalendar;
    if (!Array.isArray(cal.dates) || cal.dates.length === 0) {
      const e = new Error("CALENDAR_EMPTY：tradingCalendar.dates 为空——fail-closed") as Error & {
        code: string;
        status: number;
      };
      e.code = "CALENDAR_EMPTY";
      e.status = 422;
      throw e;
    }
    const recomputedCal = createHash("sha256")
      .update(
        canonicalJson({
          source: cal.source,
          windowStart: cal.windowStart,
          windowEnd: cal.windowEnd,
          dates: cal.dates,
        }),
      )
      .digest("hex");
    if (recomputedCal !== cal.digest) {
      const e = new Error(
        `CALENDAR_DIGEST_MISMATCH：tradingCalendar.digest 与复算不符——不可冻结日历拒绝执行`,
      ) as Error & { code: string; status: number };
      e.code = "CALENDAR_DIGEST_MISMATCH";
      e.status = 422;
      throw e;
    }
    calendarSource = cal.source;
    calendarDigest = cal.digest;
  } else {
  const frozenItems = pointInTimeQuery({ snapshotId: input.snapshotId, db, domain: "daily-kline", instrumentId: input.code });
  // PM 阻塞 1：rebuilt 清单拒绝执行（严格主路径只认 actual）
  const rebuiltItem = frozenItems.find((it) => it.reconstruction === "rebuilt");
  if (rebuiltItem) {
    const e = new Error(
      `RECONSTRUCTION_ONLY：snapshotId=${input.snapshotId} 下 ${input.code} 为回补历史（reconstruction=rebuilt，最早采集晚于判定时点）——不冒充当时可用，不进严格主回测`,
    ) as Error & { code: string; status: number };
    e.code = "RECONSTRUCTION_ONLY";
    e.status = 422;
    throw e;
  }
  // PM 阻塞 2（round-4）：逐行完整性校验（复算 digest_partial；含 payload 本体）
  if (frozenItems.length > 0) {
    for (const it of frozenItems) {
      if (it.digestPartial == null) {
        const e = new Error(
          `SNAPSHOT_DIGEST_MISMATCH：snapshotId=${input.snapshotId} 下 ${input.code} 冻结行缺 digest_partial——完整性不可验，拒绝执行`,
        ) as Error & { code: string; status: number };
        e.code = "SNAPSHOT_DIGEST_MISMATCH";
        e.status = 409;
        throw e;
      }
    }
    // 头 digest 校验（PM 四轮复检阻塞 1 修正）：store.ts 的 snapshot.digest=整张清单（全 domain×
    // instrument）行摘要排序 SHA-256（store.ts digestOfList(items...)）——round-4 误拿「当前 code」
    // 过滤后的行摘要与整清单头 digest 比对，同快照多标的/多域时必然失配（误判篡改，阻断 W3 快照）。
    // 修正口径：pointInTimeQuery 全清单（不过滤 domain/instrument）复算头 digest；执行行情仍按
    // 目标标的过滤（上方查询已带 instrumentId）。任一行被篡改 → 整清单复算失配 → 仍拒绝（强度不放松）。
    const allItems = pointInTimeQuery({ snapshotId: input.snapshotId, db });
    const headDigest = db.prepare(`SELECT digest FROM snapshot WHERE snapshot_id = ?`).get(input.snapshotId) as
      | { digest: string }
      | undefined;
    if (headDigest) {
      const allPartials: string[] = [];
      for (const it of allItems) {
        if (it.digestPartial == null) {
          const e = new Error(
            `SNAPSHOT_DIGEST_MISMATCH：snapshotId=${input.snapshotId} 冻结清单行（${it.domain}/${it.instrumentId}）缺 digest_partial——完整性不可验，拒绝执行`,
          ) as Error & { code: string; status: number };
          e.code = "SNAPSHOT_DIGEST_MISMATCH";
          e.status = 409;
          throw e;
        }
        // PM 四轮复检阻塞 1（强度补齐）：整清单逐行复算 digest_partial（含 payload 本体）——
        // 非「当前执行标的」的行被篡改（clean_revision.payload_std 改动）也必须在头 digest
        // 校验前逐行暴露，而不是只对执行标的做 payload 级复算；缺 payload 的行沿用存储摘要。
        if (it.payloadStd != null) {
          const recomputedRowPartial = createHash("sha256")
            .update(
              canonicalJson({
                cleanRevisionId: it.cleanRevisionId,
                rawRevisionId: it.rawRevisionId,
                domain: it.domain,
                instrumentId: it.instrumentId,
                eventAt: it.eventAt,
                reconstruction: it.reconstruction,
                payload: it.payloadStd,
              }),
            )
            .digest("hex");
          if (recomputedRowPartial !== it.digestPartial) {
            const e = new Error(
              `SNAPSHOT_DIGEST_MISMATCH：snapshotId=${input.snapshotId} 冻结清单行（${it.domain}/${it.instrumentId}）载荷被篡改（digest_partial ${it.digestPartial} ≠ 复算 ${recomputedRowPartial}）——拒绝执行`,
            ) as Error & { code: string; status: number };
            e.code = "SNAPSHOT_DIGEST_MISMATCH";
            e.status = 409;
            throw e;
          }
        }
        allPartials.push(it.digestPartial);
      }
      const recomputed = createHash("sha256").update(canonicalJson([...allPartials].sort())).digest("hex");
      if (headDigest.digest !== recomputed) {
        const e = new Error(
          `SNAPSHOT_DIGEST_MISMATCH：snapshotId=${input.snapshotId} 冻结清单被篡改（头 digest ${headDigest.digest} ≠ 整清单行摘要复算 ${recomputed}）——拒绝执行`,
        ) as Error & { code: string; status: number };
        e.code = "SNAPSHOT_DIGEST_MISMATCH";
        e.status = 409;
        throw e;
      }
    }
  }
  for (const item of frozenItems) {
    if (item.payloadStd == null) continue;
    // PM 阻塞 2：逐行 payload 级校验——digest_partial 复算必须与存储一致（篡改 payload_std 即失配）
    const recomputedPartial = crypto
      .createHash("sha256")
      .update(
        canonicalJson({
          cleanRevisionId: item.cleanRevisionId,
          rawRevisionId: item.rawRevisionId,
          domain: item.domain,
          instrumentId: item.instrumentId,
          eventAt: item.eventAt,
          reconstruction: item.reconstruction,
          payload: item.payloadStd,
        }),
      )
      .digest("hex");
    if (item.digestPartial != null && recomputedPartial !== item.digestPartial) {
      const e = new Error(
        `SNAPSHOT_DIGEST_MISMATCH：snapshotId=${input.snapshotId} 下 ${input.code} 冻结载荷被篡改（digest_partial ${item.digestPartial} ≠ 复算 ${recomputedPartial}）——拒绝执行`,
      ) as Error & { code: string; status: number };
      e.code = "SNAPSHOT_DIGEST_MISMATCH";
      e.status = 409;
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(item.payloadStd);
    } catch {
      continue; // 载荷不可解析：留待降级路径（不虚造）
    }
    const rows: { date?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown }[] = Array.isArray(parsed)
      ? (parsed as { date?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown }[])
      : [parsed as { date?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown }];
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const dayRows: KlineDayRow[] = [];
    for (const r of rows) {
      const d = typeof r.date === "string" ? r.date : typeof item.eventAt === "string" ? item.eventAt.slice(0, 10) : null;
      const o = num(r.open);
      const h = num(r.high);
      const l = num(r.low);
      const c = num(r.close);
      if (d == null || o == null || h == null || l == null || c == null) continue;
      if (d > asOf) continue; // 冻结载荷内仍守 as_of 边界（防御性，双保险）
      dayRows.push({ code: input.code, date: d, open: o, high: h, low: l, close: c });
    }
    if (dayRows.length > 0) allRows = allRows.concat(dayRows);
  }
  if (allRows.length > 0) {
    dataSource = "frozen";
  } else if (frozenItems.length > 0) {
    // PM 四轮复检阻塞 2：冻结清单存在（该标的 actual 行在案）但载荷解析为零可用行
    // （payload_std=[]/不可解析/全非法行）→ fail-closed（UNAVAILABLE_AT_TIME），绝不静默
    // 活表兜底（round-4 缺陷：此时 live 且谎称「快照无该标的冻结清单」——审计不实+回补后门）。
    const e = new Error(
      `UNAVAILABLE_AT_TIME：snapshotId=${input.snapshotId} 下 ${input.code} 冻结清单存在（${frozenItems.length} 行）但载荷不可用（payload 空/不可解析/无合法行）——fail-closed 不降级活表`,
    ) as Error & { code: string; status: number };
    e.code = "UNAVAILABLE_AT_TIME";
    e.status = 422;
    throw e;
  } else {
    // 降级：快照确无该标的冻结清单（历史夹具/未冻结域）→ 活表 kline_day（date ≤ as_of）——
    // 显式标记 degraded，不冒充冻结口径
    allRows = db
      .prepare(`SELECT code, date, open, high, low, close FROM kline_day WHERE code = ? AND date <= ? ORDER BY date ASC LIMIT ?`)
      .all(input.code, asOf, input.count ?? 250) as unknown as KlineDayRow[];
    dataSource = "live";
    degradedReason = `行情来自活表降级（快照无该标的冻结清单）：${input.code}`;
  }
  }
  // 冻结/preloaded 行按 date 排序去重（多段拼接时同日以先见为准；date ASC 引擎主循环依赖）
  if (dataSource === "frozen") {
    const seen = new Set<string>();
    allRows = allRows.filter((r) => {
      if (seen.has(r.date)) return false;
      seen.add(r.date);
      return true;
    });
    allRows.sort((a, b) => a.date.localeCompare(b.date));
    if (input.count != null && allRows.length > input.count) allRows = allRows.slice(-input.count);
  }
  if (allRows.length === 0) {
    const e = new Error(`UNAVAILABLE_AT_TIME：snapshotId=${input.snapshotId} 下 ${input.code} 无 K 线行`) as Error & {
      code: string;
      status: number;
    };
    e.code = "UNAVAILABLE_AT_TIME";
    e.status = 422;
    throw e;
  }
  const byDate = new Map(allRows.map((r) => [r.date, r]));
  let dates: string[] = allRows.map((r) => r.date);
  const klineDateSet = new Set(dates); // 停牌顺延检测：有行日期全集
  void degradedReason; // 结果面引用（函数尾 return）

  // ---- 信号源（确定性脚本 > 算法判定器） ----
  const evaluator = input.signalScript
    ? null
    : createSignalEvaluator(
        allRows.map((r) => ({ ...r, volume: 10000, source: "execution", updatedAt: r.date })) as never,
        { strategy: input.strategy, ...params },
      );

  // ---- 账本状态 ----
  let cash = input.initialCapital;
  let shares = 0;
  let avgCost = 0;
  let lastBuyDate: string | null = null; // T+1：当日买入不可卖
  let seq = 0;
  const fills: FillRow[] = [];
  const equity: EquityRow[] = [];
  /** B5：实际成交 fills（rejectReason 空且 shares>0）；buyDates 只从这里生成 */
  const executedFills: FillRow[] = [];
  const monthlyRounds = new Map<string, number>(); // 月 → 买入回合数（D08 第一口径）
  const monthlyFills = new Map<string, number>(); // 月 → 总笔数（D08 第二口径）
  /** 待执行动作（T 收盘 → T+1 开盘）：离场义务被拒后保留重试（离场保留 §2.2-5） */
  let pendingBuy: string | null = null;
  let pendingExit: string | null = null;
  let pendingExitSince: string | null = null; // 离场义务基准日（创建日/最近处理日；停牌顺延判定基准）
  /** F2：该标的最后已知标记价（缺行日持仓按它标记）；只由真实 K 线行刷新 */
  let lastMarkClose: number | null = null;

  const firstLot = etf ? cost.etf_first_lot : cost.stock_first_lot; // §5-2 显式路由

  const pushFill = (f: Omit<FillRow, "seq">): FillRow => {
    const row = { ...f, seq: seq++ };
    fills.push(row);
    if (row.rejectReason == null && row.shares > 0) executedFills.push(row); // B5 分栏
    return row;
  };

  const tryBuy = (date: string, reason: string): void => {
    const row = byDate.get(date);
    if (!row) {
      // 停牌（§2.2-4）：当日无 K 线 → 拒单 SUSPENDED（买入信号不保留，次日重评）
      pushFill({ tradeDate: date, action: "buy", shares: 0, price: 0, fee: 0, cashAfter: round2(cash), rejectReason: "SUSPENDED", reason });
      return;
    }
    // 涨停买拒（§2.2-3）：判定用当日 OHLC + 昨收
    const idx = dates.indexOf(date);
    const prevClose = idx > 0 ? allRows[idx - 1]!.close : row.open;
    const { limitUp } = limitUpDownOf(prevClose, row);
    if (limitUp) {
      pushFill({ tradeDate: date, action: "buy", shares: 0, price: 0, fee: 0, cashAfter: round2(cash), rejectReason: "LIMIT_UP_BUY_REJECTED", reason });
      return;
    }
    // 月频双检（§2.2-6）：买入回合 ≤8/月 且 总笔数 ≤16/月；超限降级仅观察（MONTHLY_CAP 拒单）
    const mk = monthKey(date);
    if ((monthlyRounds.get(mk) ?? 0) >= monthlyRoundCap || (monthlyFills.get(mk) ?? 0) >= monthlyTotalCap) {
      pushFill({ tradeDate: date, action: "buy", shares: 0, price: 0, fee: 0, cashAfter: round2(cash), rejectReason: "MONTHLY_CAP", reason });
      return;
    }
    // 首笔（§2.2-8）：ETF=etfFirstLot；股票=stockFirstLot；现金不足最小成仓 → INSUFFICIENT_CASH
    const price = round2(row.open * (1 + slippage)); // 买入不利侧（§2.2-7）
    if (price <= 0 || !Number.isFinite(price)) return;
    const probeAmount = firstLot * price;
    const probeFee = round2(Math.max(probeAmount * cost.commission_rate, cost.min_commission));
    if (probeAmount + probeFee > cash) {
      pushFill({ tradeDate: date, action: "buy", shares: 0, price, fee: 0, cashAfter: round2(cash), rejectReason: "INSUFFICIENT_CASH", reason });
      return;
    }
    // 仓位口径（B6 加急修复令）：目标 25% 权益（契约 SINGLE_POSITION_PCT）按首手步进取整、
    // 受现金约束；首笔锁定「至少 firstLot（200）股」——25% 预算不足首手但现金可承受时仍买
    // 首手，不再要求恰好 200 股（firstLot 为下限而非等值）。
    const totalEquity = cash + shares * price;
    const budget = totalEquity * 0.25;
    let buyShares = Math.max(firstLot, Math.floor(budget / price / EXEC_LOT_SIZE) * EXEC_LOT_SIZE);
    while (buyShares > firstLot) {
      const amt = buyShares * price;
      const fee = round2(Math.max(amt * cost.commission_rate, cost.min_commission));
      if (amt + fee <= cash) break;
      buyShares -= EXEC_LOT_SIZE;
    }
    const amount = buyShares * price;
    const fee = round2(Math.max(amount * cost.commission_rate, cost.min_commission));
    if (amount + fee > cash) {
      pushFill({ tradeDate: date, action: "buy", shares: 0, price, fee: 0, cashAfter: round2(cash), rejectReason: "INSUFFICIENT_CASH", reason });
      return;
    }
    cash -= amount + fee;
    avgCost = shares > 0 ? (avgCost * shares + amount) / (shares + buyShares) : amount / buyShares;
    const newRound = shares === 0;
    shares += buyShares;
    lastBuyDate = date; // T+1 锁定基准
    if (newRound) {
      monthlyRounds.set(mk, (monthlyRounds.get(mk) ?? 0) + 1);
    }
    monthlyFills.set(mk, (monthlyFills.get(mk) ?? 0) + 1);
    pushFill({ tradeDate: date, action: "buy", shares: buyShares, price, fee, cashAfter: round2(cash), rejectReason: null, reason });
  };

  const trySell = (date: string, reason: string): void => {
    // 离场保留（§2.2-5）：无持仓则不留义务；有持仓则逐日重试直至成交
    if (shares <= 0) {
      pendingExit = null;
      return;
    }
    const row = byDate.get(date);
    if (!row) {
      // 停牌（§2.2-4）：无 K 线日 → 拒单 SUSPENDED 留痕 + 离场义务保留（复牌首日重试）。
      // 引擎逐日推进按有行的 K 线日，停牌日本身不在 dates；拒单落在复牌首日（dates 下一日）。
      const idx = dates.indexOf(date);
      const nextDate = idx >= 0 && idx + 1 < dates.length ? dates[idx + 1]! : date;
      pushFill({ tradeDate: nextDate, action: "sell", shares: 0, price: 0, fee: 0, cashAfter: round2(cash), rejectReason: "SUSPENDED", reason: `${reason}（停牌顺延）` });
      pendingExit = reason;
      return;
    }
    // T+1（§2.2-2）：当日买入份额当日不可卖
    if (lastBuyDate === date) {
      pushFill({ tradeDate: date, action: "sell", shares: 0, price: 0, fee: 0, cashAfter: round2(cash), rejectReason: "T_PLUS_1", reason });
      pendingExit = reason; // 离场义务保留（次日开盘重试）
      return;
    }
    const idx = dates.indexOf(date);
    const prevClose = idx > 0 ? allRows[idx - 1]!.close : row.open;
    const { limitDown } = limitUpDownOf(prevClose, row);
    if (limitDown) {
      pushFill({ tradeDate: date, action: "sell", shares: 0, price: 0, fee: 0, cashAfter: round2(cash), rejectReason: "LIMIT_DOWN_SELL_REJECTED", reason });
      pendingExit = reason; // 离场义务保留（跌停次日重试）
      return;
    }
    const price = round2(row.open * (1 - slippage)); // 卖出不利侧
    const amount = shares * price;
    const fee = round2(Math.max(amount * cost.commission_rate, cost.min_commission) + amount * cost.stamp_tax_rate);
    cash += amount - fee;
    pushFill({ tradeDate: date, action: "sell", shares, price, fee, cashAfter: round2(cash), rejectReason: null, reason });
    // D08 双检第二口径：总笔数=买+卖成交笔数（离场不拒单但计入笔数；被拒单不计）
    monthlyFills.set(monthKey(date), (monthlyFills.get(monthKey(date)) ?? 0) + 1);
    shares = 0;
    avgCost = 0;
    lastBuyDate = null;
    pendingExit = null;
  };

  // B3 交易日历（可注入）：休市日不进主循环/不产生任何 fill（不判停牌、不生成 SUSPENDED）；
  // 交易日但无 K 线行才走停牌语义（现行为保留）。仅 preloaded 路径强制（fail-closed）；
  // 冻结/活表路径不注入日历时保持既有语义（兼容历史夹具与回归锁）。
  const cal = input.tradingCalendar;
  const tradingDaySet = cal != null ? new Set(cal.dates) : null;
  // B3+B5：停牌日（交易日历在案但无 K 线行）必须进主循环（SUSPENDED 留痕义务）——
  // 把日历窗口内、窗口内的缺失交易日插回主循环日期轴（零 K 线行=tryBuy/trySell 拒单路径）。
  // 日历未注入时保持旧行为（仅按有行日期推进；停牌日不出现在 dates 中，不留痕——既有语义）。
  if (tradingDaySet != null) {
    const firstDate = dates[0];
    const lastDate = dates[dates.length - 1];
    if (firstDate != null && lastDate != null) {
      const missing: string[] = [];
      for (const d of tradingDaySet) {
        if (d > firstDate && d < lastDate && !klineDateSet.has(d)) missing.push(d);
      }
      if (missing.length > 0) {
        dates = [...dates, ...missing].sort((a, b) => a.localeCompare(b));
        // 评估器索引与 dates 对齐（evaluator 闭包吃 allRows——停牌日无行不产生信号，不破坏 idx 语义）
      }
    }
  }

  for (let i = 0; i < dates.length; i++) {
    const date = dates[i]!;
    // B3：休市日（日历上非交易日）跳过主循环体前，先消费该日脚本信号（休市日收盘不产生信号——
    // 信号评估只发生在交易日收盘；脚本信号在休市日出现属夹具错误，跳过即不挂义务）。
    // 交易日但无 K 线行才走停牌语义（现行为保留）。
    if (tradingDaySet != null && !tradingDaySet.has(date)) continue;
    // ---- 开盘：执行昨日产生的待执行动作（离场优先于买入） ----
    if (pendingExit) {
      const reason = pendingExit;
      // 先执行买入义务（若有），再判卖出——T+1 拒单语义成立的前提是当日确有买入
      if (pendingBuy && shares <= 0) {
        const buyReason = pendingBuy;
        pendingBuy = null;
        tryBuy(date, buyReason);
      }
      // 停牌顺延检测（B3 二轮重做）：义务基准日与今日之间的「交易日但缺 K 线行」→
      // 显式拒单 SUSPENDED 留痕后继续重试；休市日（节假日/周末）不计——跨端午顺延到
      // 下个交易日是正常顺延，不是停牌（PM 二轮阻塞 1：工作日近似已废弃）。
      // 双留痕防护：主循环已把缺行日插入日期轴（缺行日 tryBuy/trySell 已各自 SUSPENDED
      // 留痕）——此处只在「基准日与今日之间无任何已留痕缺行日」时才补拒单，避免同一缺口
      // 既在缺行日留痕又在复牌首日重复留痕（如 06-15 既成交又 SUSPENDED）。
      if (pendingExitSince && date > pendingExitSince) {
        const missed = missingTradingDaysBetween(pendingExitSince, date, klineDateSet, tradingDaySet);
        // B3 双留痕防护：缺行日已由主循环插入的日期轴留过痕（本义务持有期间已产生过
        // SUSPENDED）→ 不再在复牌首日补留（否则 06-15 既成交又 SUSPENDED）。日历注入时，
        // missed>0 意味着中间存在「交易日但缺 K 线」——该日必然在日期轴上（已插回），
        // 义务跨过它时 trySell 已在缺行日拒过单；因此日历路径直接不补留。无日历（旧夹具）
        // 保持补留（旧行为：缺行日不在日期轴，留痕只能落在复牌首日）。
        if (missed > 0 && tradingDaySet == null) {
          pushFill({ tradeDate: date, action: "sell", shares: 0, price: 0, fee: 0, cashAfter: round2(cash), rejectReason: "SUSPENDED", reason: `${reason}（原应执行日 ${pendingExitSince} 停牌顺延）` });
        }
      }
      trySell(date, reason);
      if (shares <= 0) {
        pendingExit = null;
        pendingExitSince = null;
      } else {
        pendingExitSince = date; // 未成交：基准推进至今日（已留痕/已拒，不重复计数）
      }
    } else if (pendingBuy && shares <= 0) {
      const reason = pendingBuy;
      pendingBuy = null;
      tryBuy(date, reason);
    }
    // ---- 收盘：产生新信号（确定性脚本 > 算法判定器；评估器信号带判定原因） ----
    const rawSigs: { type: "buy" | "exit"; reason?: string }[] =
      input.signalScript?.[date]?.map((s) => ({ type: s })) ??
      (evaluator ? evaluator(i).map((s) => ({ type: (s.type === "buy" ? "buy" : "exit") as "buy" | "exit", reason: s.reason })) : []);
    for (const sig of rawSigs) {
      const buyReason = sig.reason ?? "脚本信号买入";
      const exitReason = sig.reason ?? "脚本信号离场";
      if (sig.type === "buy" && shares <= 0 && !pendingExit && !pendingBuy) pendingBuy = buyReason;
      if (sig.type === "exit" && shares > 0) {
        pendingExit = exitReason;
        pendingExitSince = date; // 基准日=义务创建日（信号日收盘）
      }
      // 同日 buy+exit（黄金账本场景二）：先挂买入义务，若同日随后有 exit 且买入义务未成交，
      // 下一开盘买入成交后同日的卖出义务已在持仓上——但 T+1 规则当日买入当日不可卖：
      // 把 exit 也挂上，次开盘卖出将命中 T_PLUS_1 拒单（语义锁：当日可售不增加）。
      if (sig.type === "exit" && shares <= 0 && pendingBuy) {
        pendingExit = exitReason;
        pendingExitSince = date; // 基准日=义务创建日（信号日收盘）
      }
    }
    // 买入信号重评（涨停/停牌拒单次日重试）：买入义务被拒后当日收盘若信号源仍看多则重挂——
    // 简化口径：拒单日收盘不自动重挂（信号只消费一次），重试义务由任务书 §2.2-5 界定为
    // 离场专用；买入重试依赖新信号（与信号判定器 T+1 开盘执行的既有语义一致）。
    // ---- 逐日净值（停牌日按该标的最后已知 close 标记，不虚造；F2 窄修 item 63） ----
    // 缺陷（首席官 W3 判定）：旧实现缺行日用 equity[last].equity 当持仓标记价——
    // 带仓跨缺行日 equity = cash + shares × 前日总权益 ≈ 3300 倍虚增（次日自愈），
    // 污染 equity/maxDD（如 512690@2021-05-14、512170@2021-02-24）。修复：标记价只取
    // 「该标的缺行日之前最近一根 K 线的 close」（与当日 equity 同口径；allRows 按日期
    // 升序且主循环日期轴只插窗口内洞，markBase 恒有值——无已知价 fail-closed NO_MARK_PRICE）。
    const row = byDate.get(date);
    if (!row && lastMarkClose == null) {
      // 防御性 fail-closed：无任何已知价（缺行日早于该标的首根 K 线）禁静默编造净值
      const e = new Error(
        `NO_MARK_PRICE：${date} 交易日无 K 线行且无该标的在先 K 线——无最后已知标记价，fail-closed（禁虚造净值）`,
      ) as Error & { code: string; status: number };
      e.code = "NO_MARK_PRICE";
      e.status = 422;
      throw e;
    }
    const mark = row ? row.close : lastMarkClose!;
    if (row) lastMarkClose = row.close; // 只有真实 K 线行刷新最后已知标记价
    equity.push({ day: date, equity: round2(cash + shares * mark) });
  }

  void avgCost; // 保留字段：已实现盈亏归 T08 验证框架消费
  const finalEquity = equity[equity.length - 1]?.equity ?? input.initialCapital;
  // P1 run 复现性闭环（PM 复检）：canonical 参数快照 + digest 随结果返回，
  // 由 persistRun 落库 run.params_json——后续读取/重放只认 run 内快照，不回读 registry。
  const paramsJson = canonicalJson(params);
  const paramsDigest = createHash("sha256").update(paramsJson).digest("hex");
  return {
    runId: null,
    engineId: ENGINE_ID,
    snapshotId: input.snapshotId,
    revisionId: input.revisionId,
    costId: input.costId,
    rulesId: input.rulesId,
    status: "done",
    code: input.code,
    initialCapital: input.initialCapital,
    finalEquity,
    fills,
    executedFills,
    rejects: fills.filter((f) => f.rejectReason != null),
    equity,
    paramsJson,
    paramsDigest,
    dataSource,
    priceBasis,
    inputRowsDigest,
    rowCount,
    asOf: asOfUsed,
    calendarSource,
    calendarDigest,
    degraded: dataSource === "live",
    degradedReason,
  };
}

interface KlineDayRow {
  code: string;
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export { round2, EXEC_LOT_SIZE, EXEC_MAX_MONTHLY_ROUNDS, DEFAULT_SLIPPAGE_RATE };
