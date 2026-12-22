/**
 * S0-T04 决策门禁（decisionGate）—— 统一发布裁判
 * =====================================================
 * R04/C04：四类新入场出口（advice 强买/strategy-board 推荐/postclose 站内速递/
 * index.ts 通知+强制刷新）复用同一 gate；拒绝也是可读决策（落 decision 表，200 allowed=false）。
 *
 * fail-closed 硬规则（违反任一 → allowed=false + reasons，只落待办不发布）：
 * 1) 风险规则读取失败/为空（E05 fail-open 修复：不再返回空数组放行）；
 * 2) 行业缺失/风险上下文不完整 → 拒绝（strict 口径，PM 复检裁定）；
 * 3) 北交所标的（黑名单覆盖每条出口路径，不只 scan 过滤）；
 * 4) validationId 缺失/失配（S0 资格口径：无有效验证证明的新入场通知一律拒绝——设计意图；
 *    D02 四门槛完整版留后续阶段）。
 *
 * 离场单列（decideExit）：可判定离场不受 gate 否决、保留发布；数据不足的离场
 * exitPending=1 落待办（独立离场队列可查）；exit 信号路径不强制 validationId。
 *
 * 决策日志：每次决策写 v9 decision 表（signal_id/policy_id/validation_id/risk_flags/
 * allowed/reasons/exit_pending/decided_at/trace_id）+ GET /api/v2/decisions/:id（A04 语义）。
 *
 * SQLite 单一写入方；数据不虚造（缺失 null+原因，degraded 显式）。
 */

import { getDb } from "./db.js";
import { rulesFromParams, loadEnabledRiskParams, evaluateRiskRules, triggeredRuleNames } from "./risk.js";
import type { RiskRuleEvalInput, RiskEvalContext } from "./risk.js";
import { isForbiddenBoard } from "../shared/rules.js";
import { riskRulesDigest } from "./scanJobs.js";

/** 决策输出（07 A04：拒绝也是可读决策） */
export interface Decision {
  decisionId: number;
  allowed: boolean;
  reasons: string[];
  /** 1=数据不足的离场待办（独立离场队列可查）；新入场恒 0 */
  exitPending: 0 | 1;
  policyId: string;
  validationId: string | null;
  riskFlags: { rule: string; status: string; message: string; missingData?: string }[];
}

/** 决策输入的资格上下文 */
export interface EntryContextInput {
  db?: import("better-sqlite3").Database;
  code: string;
  signalType: "buy" | "exit";
  /** 回测/验证证明 ID（S0：缺失/失配即拒绝） */
  validationId?: string | null;
  /** 风险上下文（评估单票仓位用；缺失 → 上下文不完整） */
  weightPercent?: number | null;
  /** 行业（缺失 → 上下文不完整） */
  sector?: string | null;
  /** 每月已交易次数（缺失 → 上下文不完整，按规则 missingData 语义） */
  monthlyTrades?: number | null;
  /** 已有的信号级风控标注（scan 产物 signal_json.riskFlags 透传） */
  riskFlags?: { rule: string; status: string; message: string; missingData?: string }[] | null;
  traceId?: string;
  /** 测试注写时间（生产缺省 now） */
  decidedAt?: string;
  /** 出口维度审计（哪个出口做的决策） */
  source?: string;
}

/** 验证证明登记（S0 简化协议：内存外落 decision 用的同构行；测试注入用） */
const validations = new Map<string, { code: string; strategy: string; version: string; createdAt: string }>();

/**
 * 登记一条有效验证证明，返回 validationId。
 * 双通道：内存 Map（同进程测试直读）+ decision 表持久行（policy_id='validation-registry'，
 * allowed=1, source='validation', validation_id=<id>）——跨进程（verify-playwright 的 seed
 * 子进程 → server 主进程）经 DB 生效。回测引擎（T07/T08）落地时替换为真实验证协议。
 */
export function registerValidation(
  db: import("better-sqlite3").Database,
  code: string,
  strategy: string,
  version: string,
  createdAt: string,
): string {
  const id = `val-${code}-${strategy}-${validations.size + 1}`;
  validations.set(id, { code, strategy, version, createdAt });
  try {
    db.prepare(
      `INSERT INTO decision (signal_id, policy_id, validation_id, risk_flags, allowed, reasons, exit_pending, decided_at, trace_id, source)
       VALUES (NULL, 'validation-registry', ?, '[]', 1, ?, 0, ?, NULL, 'validation')`,
    ).run(id, JSON.stringify([`验证证明登记：${code} / ${strategy} / ${version}`]), createdAt);
  } catch (err) {
    console.error(`[decision-gate] 验证登记持久化失败（内存登记仍生效）：${(err as Error).message ?? err}`);
  }
  return id;
}
/** 测试钩子：清空验证登记 */
export function resetValidationsForTest(): void {
  validations.clear();
}

/** 按标的（+可选策略）查最新有效验证证明 ID（无 → null）。
 * 出口（advice/board/postclose）用它把扫描信号关联回测/验证证明——内存优先，
 * 回落 decision 表持久登记（跨进程 seed→server）。生产路径无登记时返回 null
 * （gate 拒绝，fail-closed）。 */
export function lookupValidationFor(code: string, strategy?: string): string | null {
  for (const [id, v] of validations) {
    if (v.code !== code) continue;
    if (strategy && v.strategy !== strategy) continue;
    return id;
  }
  try {
    const row = getDb()
      .prepare(
        "SELECT validation_id FROM decision WHERE policy_id = 'validation-registry' AND allowed = 1 ORDER BY id DESC",
      )
      .all() as { validation_id: string }[];
    for (const r of row) {
      if (!idMatchesCode(r.validation_id, code)) continue;
      return r.validation_id;
    }
  } catch {
    // decision 表不可用 → 内存结果（可能 null）
  }
  return null;
}

/** 校验 validationId 是否有效且与标的匹配：内存优先，回落 decision 表持久登记（跨进程） */
function validationValid(
  db: import("better-sqlite3").Database,
  validationId: string | null | undefined,
  code: string,
): boolean {
  if (!validationId) return false;
  const v = validations.get(validationId);
  if (v && v.code === code) return true;
  try {
    const row = db
      .prepare(
        "SELECT validation_id FROM decision WHERE policy_id = 'validation-registry' AND allowed = 1 AND validation_id = ?",
      )
      .get(validationId) as { validation_id: string } | undefined;
    if (row) {
      // 持久登记的 id 形如 val-<code>-<strategy>-<n>：code 内嵌可校验归属
      return idMatchesCode(row.validation_id, code);
    }
  } catch {
    // decision 表不可用：视作未登记（fail-closed）
  }
  return false;
}

/**
 * 行业可得性（S0）：stock_meta 若已接入 sector 列（真实数据源落地后的列）则读取，
 * 否则返回 null（无行业源）。不虚造：列缺失/值为空都是「缺失」，由调用方 strict 处理
 * （PM 复检裁定：行业缺失 → 拒绝发布，保守安全）。列接入前的迁移不纳入本批（v10 冻结）。
 */
function lookupSectorForGate(db: import("better-sqlite3").Database, code: string): string | null {
  try {
    const cols = db.prepare("PRAGMA table_info(stock_meta)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "sector")) return null;
    const row = db.prepare("SELECT sector FROM stock_meta WHERE code = ?").get(code) as
      | { sector: string | null }
      | undefined;
    return row?.sector ?? null;
  } catch {
    return null;
  }
}

/** 持久登记 id 归属校验：val-<code>-<strategy>-<n> 中 code 段与标的一致 */
function idMatchesCode(id: string, code: string): boolean {
  const m = /^val-(.+)-([a-z_]+)-\d+$/i.exec(id);
  return !!m && m[1] === code;
}

/** risk_rules 读取结果（fail-closed 语义：异常/为空都显式区分）。
 * E05 fail-open 修复：listRiskRules 对表缺失回退默认集（旧契约），gate 不得继承该回退——
 * 直接查 sqlite_master，表不存在/读取异常/空集都属「规则集不可用」→ 拒绝发布。 */
export function readRiskRulesForGate(db: import("better-sqlite3").Database): {
  ok: boolean;
  rules: RiskRuleEvalInput[];
  reason: string | null;
} {
  let tableExists: number;
  try {
    tableExists = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='risk_rules'").get() as { n: number }).n;
  } catch (err) {
    return { ok: false, rules: [], reason: `风险规则存储不可访问：${String((err as Error).message ?? err)}（fail-closed 拒绝发布）` };
  }
  if (!tableExists) {
    return { ok: false, rules: [], reason: "风险规则表不存在：规则集不可用（fail-closed 拒绝发布，不回退默认集放行）" };
  }
  try {
    const rules = rulesFromParams(loadEnabledRiskParams(db));
    if (rules.length === 0) {
      return { ok: false, rules: [], reason: "风险规则为空：规则集不可用（fail-closed 拒绝发布）" };
    }
    return { ok: true, rules, reason: null };
  } catch (err) {
    return { ok: false, rules: [], reason: `风险规则读取失败：${String((err as Error).message ?? err)}（fail-closed 拒绝发布）` };
  }
}

/**
 * 决策落库（decision 表）：拒绝也是可读决策，allowed=0 也写行。
 * 返回 decisionId（>0）。写库失败不抛（决策日志是记录不是闸门）——但语义上
 * gate 已在内存中给出 allowed，发布方以此为准。
 */
function persistDecision(input: {
  db: import("better-sqlite3").Database;
  signalId: number | null;
  policyId: string;
  validationId: string | null;
  riskFlags: { rule: string; status: string; message: string; missingData?: string }[];
  allowed: boolean;
  reasons: string[];
  exitPending: 0 | 1;
  decidedAt: string;
  traceId?: string;
  /** 出口维度审计（主管约束 3）：advice/strategy-board/postclose/index-notification/exit */
  source: string;
}): number {
  try {
    // v10：signal_id 可空——出口级决策不挂 signal_event 也可落库（source 标明哪个出口拒的）
    const res = input.db
      .prepare(
        `INSERT INTO decision
           (signal_id, policy_id, validation_id, risk_flags, allowed, reasons, exit_pending, decided_at, trace_id, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.signalId,
        input.policyId,
        input.validationId,
        JSON.stringify(input.riskFlags),
        input.allowed ? 1 : 0,
        JSON.stringify(input.reasons),
        input.exitPending,
        input.decidedAt,
        input.traceId ?? null,
        input.source,
      );
    return Number(res.lastInsertRowid);
  } catch (err) {
    console.error(`[decision-gate] 决策日志落库失败（决策已在内存生效）：${(err as Error).message ?? err}`);
    return -1;
  }
}

/** 单条决策（内存判定 + 落库）：新入场（buy）统一入口 */
export function decideEntry(input: EntryContextInput): Decision {
  const db = input.db ?? getDb();
  const decidedAt = input.decidedAt ?? new Date().toISOString();
  const reasons: string[] = [];
  const flags: Decision["riskFlags"] = [...(input.riskFlags ?? [])];

  // ---- 硬规则 1：风险规则读取失败/为空（E05 fail-open 修复） ----
  const rr = readRiskRulesForGate(db);
  if (!rr.ok) {
    reasons.push(rr.reason!);
  }

  // ---- 硬规则 4：validationId 缺失/失配（S0 资格口径） ----
  if (!validationValid(db, input.validationId, input.code)) {
    reasons.push(
      input.validationId == null
        ? "validationId 缺失：无有效回测/验证证明的新入场通知一律拒绝（S0 资格口径）"
        : `validationId 失配：${input.validationId} 与标的 ${input.code} 不匹配（S0 资格口径）`,
    );
  }

  // ---- 硬规则 3：北交所黑名单（覆盖每条出口路径） ----
  if (isForbiddenBoard(input.code) && /BJ/i.test(input.code)) {
    reasons.push(`${input.code} 属于北交所标的，按纪律黑名单拒绝新入场通知（出口层覆盖，不只 scan 过滤）`);
  }

  // ---- 硬规则 2：行业缺失 → 拒绝（strict 口径，PM 复检裁定） ----
  // 12 号文档 C04：行业缺失与缺风险表/北交所/失配证明列为一致否决；没有行业源时
  // 更应拒绝而不是放行（保守安全）。sector 解析顺序：调用方显式传入 > stock_meta.sector
  // 列（数据源接入后）→ 都无即缺失，拒绝。weightPercent 对非持仓候选不可得（不虚造），
  // 仅由单票/板块规则评估时 skip 标注（missingData），不构成拒绝——若拒绝则强买链路
  // 永不可发布，与 PM「夹具补行业数据即可放行」的指令一致。
  const sector = input.sector ?? lookupSectorForGate(db, input.code);
  if (sector == null) {
    reasons.push("行业缺失：行业(sector)不可得，风险上下文不完整（fail-closed 拒绝发布，不虚造）");
    flags.push({ rule: "risk-context", status: "skipped", message: "风险上下文不完整：缺 行业(sector)", missingData: "行业(sector)" });
  } else if (input.weightPercent == null) {
    flags.push({ rule: "risk-context", status: "skipped", message: "仓位权重不可得（非持仓候选，不虚造）：单票/板块规则 skip 标注", missingData: "仓位权重(weightPercent)" });
  }

  // ---- 规则评估（规则可用时；触发即加 flags 与 reasons） ----
  let policyId = "risk-rules:unavailable";
  if (rr.ok) {
    policyId = `risk-rules:${riskRulesDigest(db)}`;
    try {
      const rctx: RiskEvalContext = {
        positions: [{ code: input.code, sector: sector ?? null, weightPercent: input.weightPercent ?? null }],
        monthlyTrades: input.monthlyTrades ?? null,
      };
      const results = evaluateRiskRules(rr.rules, rctx);
      for (const r of results) {
        if (r.type === "anomaly") continue;
        flags.push({
          rule: r.rule,
          status: r.status,
          message: r.message,
          ...(r.missingData ? { missingData: r.missingData } : {}),
        });
      }
      const hit = triggeredRuleNames(results);
      if (hit.length > 0) reasons.push(...hit.map((r) => `风控触发：${r}`));
    } catch (err) {
      reasons.push(`风控规则评估失败：${String((err as Error).message ?? err)}（fail-closed，不发布）`);
    }
  }

  const allowed = reasons.length === 0;
  const decisionId = persistDecision({
    db,
    signalId: null,
    policyId,
    validationId: input.validationId ?? null,
    riskFlags: flags,
    allowed,
    reasons,
    exitPending: 0,
    decidedAt,
    traceId: input.traceId,
    source: input.source ?? "entry",
  });
  return { decisionId, allowed, reasons, exitPending: 0, policyId, validationId: input.validationId ?? null, riskFlags: flags };
}

/** 离场决策（单列）：可判定离场不受否决；数据不足 → exitPending=1 落待办 */
export function decideExit(input: {
  db?: import("better-sqlite3").Database;
  code: string;
  reason: string | null;
  /** 离场判定数据是否充分（价格/持仓上下文齐备） */
  hasData: boolean;
  traceId?: string;
  decidedAt?: string;
}): Decision {
  const db = input.db ?? getDb();
  const decidedAt = input.decidedAt ?? new Date().toISOString();
  const allowed = input.hasData;
  const reasons = allowed ? [] : ["离场判定数据不足：落待办（exitPending），不发布"];
  const decisionId = persistDecision({
    db,
    signalId: null,
    policyId: "exit-obligation",
    validationId: null,
    riskFlags: [],
    allowed,
    reasons,
    exitPending: allowed ? 0 : 1,
    decidedAt,
    traceId: input.traceId,
    source: "exit",
  });
  return { decisionId, allowed, reasons, exitPending: allowed ? 0 : 1, policyId: "exit-obligation", validationId: null, riskFlags: [] };
}

// ---------------------------------------------------------------------------
// 待办队列查询（被拒候选可查：哪条信号、什么原因被拒）
// ---------------------------------------------------------------------------

/** 决策行（API 输出形态） */
export interface DecisionRow {
  id: number;
  signalId: number | null;
  policyId: string;
  validationId: string | null;
  riskFlags: { rule: string; status: string; message: string; missingData?: string }[];
  allowed: boolean;
  reasons: string[];
  exitPending: boolean;
  decidedAt: string;
  traceId: string | null;
}

/** 单条决策查询（无 → null，404 由调用方处理） */
export function getDecisionRow(db: import("better-sqlite3").Database, id: number): DecisionRow | null {
  const row = db.prepare("SELECT * FROM decision WHERE id = ?").get(id) as
    | { id: number; signal_id: number; policy_id: string; validation_id: string | null; risk_flags: string; allowed: number; reasons: string; exit_pending: number; decided_at: string; trace_id: string | null }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    signalId: row.signal_id,
    policyId: row.policy_id,
    validationId: row.validation_id,
    riskFlags: JSON.parse(row.risk_flags || "[]"),
    allowed: row.allowed === 1,
    reasons: JSON.parse(row.reasons || "[]"),
    exitPending: row.exit_pending === 1,
    decidedAt: row.decided_at,
    traceId: row.trace_id,
  };
}

/** 被拒待办队列（可查：哪条信号、什么原因被拒；独立离场待办 exit_pending=1 也在内） */
export function listPendingDecisions(db: import("better-sqlite3").Database, limit = 50): DecisionRow[] {
  const rows = db
    .prepare("SELECT * FROM decision WHERE allowed = 0 ORDER BY id DESC LIMIT ?")
    .all(Math.min(Math.max(1, Math.floor(limit)), 200)) as {
    id: number; signal_id: number; policy_id: string; validation_id: string | null; risk_flags: string; allowed: number; reasons: string; exit_pending: number; decided_at: string; trace_id: string | null;
  }[];
  return rows.map((row) => ({
    id: row.id,
    signalId: row.signal_id,
    policyId: row.policy_id,
    validationId: row.validation_id,
    riskFlags: JSON.parse(row.risk_flags || "[]"),
    allowed: row.allowed === 1,
    reasons: JSON.parse(row.reasons || "[]"),
    exitPending: row.exit_pending === 1,
    decidedAt: row.decided_at,
    traceId: row.trace_id,
  }));
}
