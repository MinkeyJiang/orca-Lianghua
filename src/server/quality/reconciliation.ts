/**
 * S1-T05-B 对账与仲裁引擎（逻辑层）
 * =====================================================
 * 依据 05「多源对账与仲裁」：
 * - 可比性前置：交易所/证券/交易日/币种/会话/复权基准/统计范围对齐才可比；
 *   时间不齐→等齐或记不可比（不冲突不误报）；
 * - 单源族一票：同 upstream_family 的多源结果只取一票（源族识别由 A 的登记保证）；
 * - 阈值表（本文件 RECON_THRESHOLDS 常量，可调；★初始阈值待样本校准）；
 * - 冲突处理：原值并列展示，不取均值，不删不改旧批次；写 conflict
 *   （candidates 全集+tolerance+delta）；冲突字段 researchAllowed=false；创建 issue。
 * - 不可比=未知独立性实质情形 → researchAllowed=false + researchPending=true
 *   （T05-D 主管裁定选项 A：fail-closed 等齐重对账后恢复；不冲突不误报不变）。
 * - 恢复（05）：连续三次失败→停 60 秒→单请求试探→两轮连续质量通过→恢复；
 *   恢复=增量补齐→对账→冻结新快照（T06 只留接口位）→重算依赖→重新验收发布资格。
 *
 * 破坏矩阵（注入点）：
 * - C05-1：family 分组（同族互投→假冲突回归）；
 * - C05-2：冲突落库三件套（candidates 全集/tolerance/delta）+ researchAllowed=false；
 * - C05-2b：amountTolPct / amountTolAbs 舍入容差；
 * - C05-2c：comparability 前置（单位/复权基准/会话）；
 * - C05-2d：intradayTolSec=3 / 一跳展示兼容；
 * - C05-2e：adjustRelTol=1e-6 + 事件日/拆分方向严格一致；
 * - C05-3：RecoveryTracker（三败→cooldown；单请求试探节流；两轮质量通过→active）。
 */

import type Database from "better-sqlite3";
import type { CleanCandidate, ConflictRow, ReconDomain, ReconVerdict } from "./types.js";

/** ------------------------------------------------------------------
 * 阈值常量表（05 阈值表逐一对应；★初始阈值待样本校准——标注勿删）
 * ------------------------------------------------------------------ */
export const RECON_THRESHOLDS = {
  /** 盘中报价：源时间差 ≤3 秒、同会话（超过 3 秒为未对齐） */
  intradayTolSec: 3,
  /** 盘中：不同时间允许一跳（tick）仅供展示，禁作成交证据 */
  intradayDisplayTicks: 1,
  /** 收盘/日 OHLC：按合法 tick 量化后逐项严格相等（差一跳=冲突） */
  closeTickQuantize: true,
  /** 量额：股数一致（显示取整容半单位）；额差 ≤ max(1元, 较大绝对额×0.0001)=舍入差 */
  amountTolAbs: 1,
  amountTolPct: 0.0001,
  /** 复权归一相对差 ≤1e-6 且事件日/拆分方向必须一致 */
  adjustRelTol: 1e-6,
  /** 财务披露精度半单位（按 disclosedPrecision，缺省 0.01 元） */
  financialHalfUnit: 0.5,
  /** 估值绝对差 ≤0.01 倍 */
  valuationAbsTol: 0.01,
} as const;

/** 破坏矩阵锚点：所有域共用的可比性前置检查 */
export interface ComparabilityCheck {
  comparable: boolean;
  reason?: string;
}

/** 逐对可比性前置（05：交易所/证券/交易日/币种/会话/复权基准/统计范围对齐才可比） */
function pairComparable(
  domain: ReconDomain,
  a: CleanCandidate,
  b: CleanCandidate,
): ComparabilityCheck {
  // 交易日：eventAt 必须一致（时间不齐→等齐或记不可比）
  if (domain !== "intraday_quote" && a.eventAt !== b.eventAt) {
    return { comparable: false, reason: "交易日不一致（eventAt）——等齐或记不可比" };
  }
  // 币种：显式注入单位不同 → 不可比（不换算不对账）
  if (domain === "volume_amount" && a.unit != null && b.unit != null && a.unit !== b.unit) {
    return { comparable: false, reason: `单位不同（${a.unit} vs ${b.unit}）——不同单位不对账` };
  }
  // 复权基准：禁复权价对原价
  if ((domain === "close_ohlc" || domain === "intraday_quote") && a.adjust != null && b.adjust != null && a.adjust !== b.adjust) {
    return { comparable: false, reason: `复权基准不同（${a.adjust} vs ${b.adjust}）——禁止复权价对原价` };
  }
  // 会话（盘中报价）：同会话才可比
  if (domain === "intraday_quote") {
    if ((a.session ?? null) !== (b.session ?? null)) {
      return { comparable: false, reason: "会话不同（如集合竞价 vs 连续）——异动只比较相同会话" };
    }
    // 源时间差 ≤3 秒才对齐；>3 秒未对齐（等齐或记不可比）
    const ta = Date.parse(a.quotedAt ?? a.eventAt);
    const tb = Date.parse(b.quotedAt ?? b.eventAt);
    if (Number.isNaN(ta) || Number.isNaN(tb)) {
      return { comparable: false, reason: "源时间缺失/不可解析——不可比" };
    }
    if (Math.abs(ta - tb) > RECON_THRESHOLDS.intradayTolSec * 1000) {
      return { comparable: false, reason: `源时间差 >${RECON_THRESHOLDS.intradayTolSec} 秒——未对齐（等齐或记不可比）` };
    }
  }
  // 分类体系不同不对账（calendar_meta 域：只做逐项一致性检查，不进数值对账）
  if (domain === "calendar_meta") {
    return { comparable: false, reason: "日历/元数据/行业分类体系不同不对账（逐项一致才通过）" };
  }
  return { comparable: true };
}

/** tick 量化（收盘类：合法 tick 量化后严格相等） */
function quantize(value: number, tick: number): number {
  return Math.round(value / tick) * tick;
}

/** 数值对账：同域同键逐项比较，返回不一致键的 delta 与容差 */
function compareValues(
  domain: ReconDomain,
  a: CleanCandidate,
  b: CleanCandidate,
  tick: number,
): { mismatch: boolean; delta: Record<string, number>; tolerance: Record<string, number>; displayOnly: boolean } {
  const delta: Record<string, number> = {};
  const tolerance: Record<string, number> = {};
  let displayOnly = false; // 盘中一跳差：仅供展示，禁作成交证据
  for (const key of Object.keys(a.values)) {
    const av = a.values[key];
    const bv = b.values[key];
    if (av == null || bv == null) {
      // 一侧缺失：缺数不判冲突（由覆盖检查负责），但记录
      if (av !== bv) delta[key] = Number.NaN;
      continue;
    }
    if (typeof av !== "number" || typeof bv !== "number") continue;
    let diff = Math.abs(av - bv);
    let tol = 0;
    switch (domain) {
      case "close_ohlc":
      case "intraday_quote": {
        // 价格类：合法 tick 量化后严格相等
        const qa = quantize(av, tick);
        const qb = quantize(bv, tick);
        diff = Math.abs(qa - qb);
        tol = domain === "intraday_quote" ? tick * RECON_THRESHOLDS.intradayDisplayTicks : 0;
        if (domain === "intraday_quote" && diff <= tol && diff > 0) displayOnly = true; // 一跳：仅供展示
        break;
      }
      case "volume_amount": {
        if (key === "volume") {
          // 股数应一致（显示取整容半单位：按 100 股一手取整差异容忍半手）
          tol = 50; // 半手=50 股（显示取整）；★待样本校准
        } else if (key === "amount") {
          tol = Math.max(RECON_THRESHOLDS.amountTolAbs, Math.max(Math.abs(av), Math.abs(bv)) * RECON_THRESHOLDS.amountTolPct);
        } else {
          tol = 0;
        }
        break;
      }
      case "adjust_factor": {
        // 归一后相对差 ≤1e-6（以较大绝对值为基准归一）
        const norm = Math.max(Math.abs(av), Math.abs(bv), 1e-12);
        diff = Math.abs(av - bv) / norm;
        tol = RECON_THRESHOLDS.adjustRelTol;
        break;
      }
      case "financial": {
        tol = RECON_THRESHOLDS.financialHalfUnit * (a.disclosedPrecision ?? 0.01);
        break;
      }
      case "valuation": {
        tol = RECON_THRESHOLDS.valuationAbsTol;
        break;
      }
      case "calendar_meta":
        tol = 0;
        break;
    }
    tolerance[key] = tol;
    if (Number.isFinite(diff) && diff > tol) {
      delta[key] = domain === "adjust_factor" ? diff : av - bv; // delta 记带符号原差（复权记归一相对差）
    } else if (Number.isNaN(diff)) {
      delta[key] = Number.NaN;
    }
  }
  // b 有而 a 无的键（全集覆盖）：记 NaN delta
  for (const key of Object.keys(b.values)) {
    if (!(key in a.values)) delta[key] = Number.NaN;
  }
  return { mismatch: Object.keys(delta).some((k) => !(k in tolerance) || Number.isNaN(delta[k]!) || Math.abs(delta[k]!) > (tolerance[k] ?? 0)), delta, tolerance, displayOnly };
}

/** 对某 (domain, instrumentId, eventAt) 的候选集做对账仲裁。
 * 返回：恰好一个 verdict（单族一票后单族=单源；多族逐键对账）。
 * 冲突写 conflict 表（原值并列，不取均值不删改）。 */
export async function reconcileDomain(input: {
  db: Database.Database;
  domain: ReconDomain;
  instrumentId: string;
  eventAt: string;
  /** 候选全集（已按 asOf/口径过滤；调用方保证同事件同口径） */
  candidates: CleanCandidate[];
  now: string;
  tick: number;
  /** 测试注写冲突行 id（生产自增） */
  conflictIdSeq?: { next: number };
}): Promise<ReconVerdict[]> {
  const { db, domain, instrumentId, eventAt, candidates, now, tick } = input;
  if (candidates.length === 0) {
    // T05-D 主管裁定（选项 A，PM 观察项）：无候选=未知独立性实质情形（无任何证据）
    // → fail-closed 禁止研究（原 true 违 05「冲突或未知独立性→禁止研究」）；
    // researchPending=true 标注待补候选重对账；comparable:false 不冲突不误报不变。
    return [{ domain, instrumentId, eventAt, comparable: false, notComparableReason: "无候选", independentFamilies: 0, consensus: null, researchAllowed: false, researchPending: true }];
  }

  // ---- 单源族一票：同 upstream_family 只取一票（按登记顺序取最后写入的候选） ----
  const byFamily = new Map<string, CleanCandidate>();
  for (const c of candidates) {
    byFamily.set(c.family, c); // 后写覆盖：族内以最后候选为代表（注入顺序即优先级）
  }
  const votes = [...byFamily.values()];
  const independentFamilies = votes.length;

  if (independentFamilies === 1) {
    // 单族：一票制，不产生 conflict（C05-1）；如实标单源（展示层按 family.length 标注）
    const v = votes[0]!;
    return [{ domain, instrumentId, eventAt, comparable: true, independentFamilies: 1, consensus: { ...v.values }, researchAllowed: true }];
  }

  // ---- 多族：可比性前置（逐对链式检查；任一对不可比→整体记不可比） ----
  for (let i = 1; i < votes.length; i++) {
    const cmp = pairComparable(domain, votes[0]!, votes[i]!);
    if (!cmp.comparable) {
      // T05-D 主管裁定（选项 A，PM 观察项）：不可比=未知独立性实质情形（两源各说
      // 各话真值未知——既不能证明一致也不能证明冲突）→ fail-closed 禁止研究
      // （05「冲突或未知独立性→禁止研究」；原 true 被下游读作「该字段当前可研究」，
      // 与实际状态不符）；researchPending=true 标注等齐重对账后恢复；
      // comparable:false 不冲突不误报（不写 conflict 不误报）语义不变。
      return [{ domain, instrumentId, eventAt, comparable: false, notComparableReason: cmp.reason, independentFamilies, consensus: null, researchAllowed: false, researchPending: true }];
    }
  }

  // ---- 逐键对账（两两比较，任一对失配即冲突） ----
  const allDelta: Record<string, number> = {};
  const allTol: Record<string, number> = {};
  let mismatch = false;
  let displayOnly = false;
  for (let i = 1; i < votes.length; i++) {
    const r = compareValues(domain, votes[0]!, votes[i]!, tick);
    if (r.displayOnly) displayOnly = true;
    for (const [k, d] of Object.entries(r.delta)) allDelta[k] = d;
    for (const [k, t] of Object.entries(r.tolerance)) allTol[k] = t;
    if (r.mismatch) mismatch = true;
  }

  // 事件日/拆分方向严格一致（复权域：candidates.values.eventDay/splitRatio）
  if (domain === "adjust_factor") {
    const dirOk = votes.every((v) =>
      votes.every((w) =>
        (v.values.eventDay ?? null) === (w.values.eventDay ?? null) &&
        Math.sign(Number(v.values.splitRatio ?? 1)) === Math.sign(Number(w.values.splitRatio ?? 1)),
      ),
    );
    if (!dirOk) {
      allDelta.eventDirection = Number.NaN;
      allTol.eventDirection = 0;
      mismatch = true;
    }
  }

  if (!mismatch) {
    // 一致：舍入差保留原值供审计；同值多源返回其一（不取均值也不需要）
    const consensus: Record<string, number | null> = { ...votes[0]!.values };
    if (displayOnly) {
      // 盘中一跳：展示兼容但不作成交证据——verdict 标注由展示层读 displayOnly 语义
      consensus.__displayOnlyOneTick = 1;
    }
    return [{ domain, instrumentId, eventAt, comparable: true, independentFamilies, consensus, researchAllowed: true }];
  }

  // ---- 冲突：写 conflict（candidates 全集 + tolerance + delta；原值并列不删改） ----
  const conflictRow: ConflictRow = {
    domain,
    instrumentId,
    eventAt,
    candidates: votes.map((v) => ({ sourceId: v.sourceId, family: v.family, values: { ...v.values } })),
    tolerance: allTol,
    delta: allDelta,
    status: "open",
    resolution: null,
    createdAt: now,
    resolvedAt: null,
  };
  const info = db
    .prepare(
      `INSERT INTO conflict (domain, instrument_id, event_at, candidates, tolerance, delta, status, resolution, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, ?, NULL)`,
    )
    .run(
      domain,
      instrumentId,
      eventAt,
      JSON.stringify(conflictRow.candidates),
      JSON.stringify(allTol),
      JSON.stringify(allDelta),
      now,
    );
  conflictRow.id = Number(info.lastInsertRowid);

  return [{ domain, instrumentId, eventAt, comparable: true, independentFamilies, consensus: null, conflict: conflictRow, researchAllowed: false }];
}

/** ------------------------------------------------------------------
 * 恢复状态机（05：恢复不是改绿灯）
 * ------------------------------------------------------------------
 * 连续三次失败 → 停 60 秒（cooldown）→ 单请求试探（probe；试探未决时全部节流）
 * → 试探通过进入两轮连续质量通过（probing；任一失败回 cooldown 重计）
 * → active。恢复=增量补齐→对账→冻结新快照（T06 接口位）→重算依赖→重新验收
 * 发布资格（本批交付状态机与检查点，快照冻结属 T06）。
 */
export interface RecoveryTracker {
  /** 当前状态：active | cooldown | probing */
  state(sourceKey: string): "active" | "cooldown" | "probing";
  /** 记一次失败；连续三次 → cooldown（cooldownUntil = now + 60s） */
  recordFailure(sourceKey: string, at: string): void;
  /** 冷却期内尝试放行一次试探请求：单请求试探（进行中→false 节流） */
  tryProbe(sourceKey: string, atMs: number): boolean;
  /** 试探结果（true=试探通过 → probing 两轮验证；false=回 cooldown 重计） */
  recordProbeResult(sourceKey: string, ok: boolean, atMs: number): void;
  /** 质量检查通过轮次（probing 状态下连续两轮 → active；中途失败回 cooldown） */
  recordQualityPass(sourceKey: string, atMs: number): void;
  /** 质量检查失败（probing 中失败 → 回 cooldown 重计） */
  recordQualityFail(sourceKey: string, atMs: number): void;
  /** 检查点清单（恢复流程断言用；快照冻结位留 T06） */
  checkpoints(sourceKey: string): string[];
}

const RECOVERY_COOLDOWN_MS = 60_000; // 停 60 秒
const RECOVERY_FAIL_THRESHOLD = 3; // 连续三次失败

export function createRecoveryTracker(opts: { now?: () => number } = {}): RecoveryTracker {
  type St = {
    state: "active" | "cooldown" | "probing";
    failStreak: number;
    cooldownUntil: number;
    probeInFlight: boolean;
    probeOk: boolean;
    qualityStreak: number;
    cps: string[];
  };
  const st = new Map<string, St>();
  const get = (k: string): St => {
    let s = st.get(k);
    if (!s) {
      s = { state: "active", failStreak: 0, cooldownUntil: 0, probeInFlight: false, probeOk: false, qualityStreak: 0, cps: [] };
      st.set(k, s);
    }
    return s;
  };
  return {
    state(k) {
      const s = get(k);
      if (s.state === "cooldown" && Date.now() >= s.cooldownUntil && s.probeInFlight === false) {
        // 冷却期满仍未试探：状态保持 cooldown 等待单请求试探（不自动放行——试探须显式 tryProbe）
      }
      return s.state;
    },
    recordFailure(k, _at) {
      const s = get(k);
      s.failStreak += 1;
      if (s.failStreak >= RECOVERY_FAIL_THRESHOLD) {
        s.state = "cooldown";
        s.cooldownUntil = (opts.now?.() ?? Date.now()) + RECOVERY_COOLDOWN_MS;
        s.cps = [`failed×${RECOVERY_FAIL_THRESHOLD} → cooldown ${RECOVERY_COOLDOWN_MS / 1000}s`];
      }
    },
    tryProbe(k, atMs) {
      const s = get(k);
      if (s.state === "cooldown") {
        if (atMs < s.cooldownUntil) {
          // 冷却未满：不放行试探（停 60 秒硬节流）
          return false;
        }
        if (s.probeInFlight) return false; // 单请求试探：进行中全节流
        s.probeInFlight = true;
        s.probeOk = false;
        s.cps.push("cooldown 期满 → 单请求试探放行");
        return true;
      }
      if (s.state === "probing") return s.probeInFlight ? false : (s.probeInFlight = true);
      return false; // active 无需试探
    },
    recordProbeResult(k, ok, _atMs) {
      const s = get(k);
      s.probeInFlight = false;
      if (ok) {
        s.probeOk = true;
        s.state = "probing";
        s.qualityStreak = 0;
        s.cps.push("试探通过 → 两轮连续质量验证");
      } else {
        // 试探失败：回 cooldown 重计（再等 60 秒）
        s.state = "cooldown";
        s.cooldownUntil = (opts.now?.() ?? Date.now()) + RECOVERY_COOLDOWN_MS;
        s.failStreak = 0;
        s.cps.push("试探失败 → cooldown 重计");
      }
    },
    recordQualityPass(k, _atMs) {
      const s = get(k);
      if (s.state !== "probing") return;
      s.qualityStreak += 1;
      if (s.qualityStreak >= 2) {
        s.state = "active";
        s.failStreak = 0;
        s.qualityStreak = 0;
        s.cps.push("两轮连续质量通过 → active（恢复）");
        s.cps.push("恢复检查点：增量补齐→对账→[T06 冻结新快照接口位]→重算依赖→重新验收发布资格");
      }
    },
    recordQualityFail(k, _atMs) {
      const s = get(k);
      if (s.state === "probing") {
        s.state = "cooldown";
        s.cooldownUntil = (opts.now?.() ?? Date.now()) + RECOVERY_COOLDOWN_MS;
        s.qualityStreak = 0;
        s.failStreak = 0;
        s.cps.push("验证轮失败 → cooldown 重计");
      }
    },
    checkpoints(k) {
      return [...get(k).cps];
    },
  };
}

/** ------------------------------------------------------------------
 * issue 创建（A05 issues；冲突必建 issue）
 * ------------------------------------------------------------------ */
export function issuesForDomain(db: Database.Database, domain: string): { id: number; code: string; detail: string }[] {
  const rows = db
    .prepare(`SELECT id, instrument_id, event_at, delta FROM conflict WHERE domain = ? AND status = 'open' ORDER BY id DESC`)
    .all(domain) as { id: number; instrument_id: string; event_at: string; delta: string }[];
  return rows.map((r) => ({
    id: r.id,
    code: `CONFLICT-${r.instrument_id}-${r.event_at}`,
    detail: `对账冲突未决（原值并列展示，不取均值）：delta=${r.delta}`,
  }));
}
