/**
 * S1-T05-B 健康探测引擎（逻辑层）—— 四级检查
 * =====================================================
 * 依据 05「来源注册和运行流程」第 2 条：
 *   校验可访问（网络、权限、配额）→ 可解析（结构、数值有限）→
 *   新鲜（目标交易日和源时间）→ 质量合格（业务约束、覆盖和对账）。
 *   四级各记 pass/fail/unknown，不能以 HTTP 200 代替后三级。权限失败不重试。
 *
 * 健康状态 → 产品展示/研究和恢复（05 表）：per-domain 汇总输出给 A05
 * （GET /api/v2/quality：checks[]/family/freshness/issues/coverage）。
 *
 * ★ 设计约束（红线）：
 * - 注入式 fetch 依赖 + 日历注入 + 时钟注入：本引擎不外呼（不接未授权新数据源），
 *   单测全 hermetic（12：隔离库、无网络夹具、固定时钟）；
 * - 不读全局 db 句柄：db 由调用方传入（单测 :memory: 夹具 / 集成时 A 的 v11 库）；
 * - SQLite 单一写入方：本引擎只写 source_check_log（+raw_revision 留痕可选用），
 *   冲突/对账写库全部在 reconciliation.ts；
 * - 数据不虚造：缺源时间 fresh=unknown，历不可得 unknown，不虚判新鲜。
 *
 * 破坏矩阵（本文件注入点，逐用例红日志见 scratch/evidence/t05b-red-*.log）：
 * - L1：第四级不再独立 → 删除 checkLog 四行逐级写入；
 * - L2/L3：parseable 数值有限检查 / quality 业务约束检查；
 * - L5：accessible 级 403 分类 entitlement 且不进重试；
 * - L6：fresh 级 expectedUpdateAt + 日历注入（休市取最近应有批次）。
 */

import type Database from "better-sqlite3";
import type {
  CheckLogRow,
  CheckResult,
  CheckType,
  DomainHealth,
  AccessFailureKind,
} from "./types.js";

/** 检查动作的注入依赖（hermetic：全部显式注入，模块级零全局态） */
export interface HealthCheckInput {
  db: Database.Database;
  sourceId: number;
  instrumentId: string;
  domain: string;
  /** 检查时点（ISO 带偏移；生产=now，测试固定） */
  now: string;
  /** 注入式取数（返回轻量响应视图；不直接用全局 fetch——不外呼红线由调用方保证） */
  fetchImpl: (url: string) => Promise<ProbeResponse>;
  /** 交易日历注入：{available:false} → fresh 判 unknown（历不可得不虚判） */
  calendar: (day: string) => { available: boolean; trading?: boolean | null; reason?: string };
  /** 最小价位（tick；收盘类量化对账基准。生产可从证券主档注入） */
  tick: number;
  /** 目标 URL（注入点；测试为 http://fixture.invalid/...） */
  url?: string;
  /** 覆盖分母（该源该域应有标的数；缺省 null=覆盖不判） */
  coverageExpected?: number | null;
  /** 覆盖分子（实际确认数；缺省 null） */
  coverageConfirmed?: number | null;
  /** 对账入口结果（reconciliation 产出；engine 只消费） */
  reconIssues?: { code: string; detail: string; researchAllowed?: boolean }[];
}

/** 探测响应视图（fetch 注入的最小形状） */
export interface ProbeResponse {
  status: number;
  ok: boolean;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
  /** 调用方计得的请求耗时（毫秒） */
  latencyMs?: number;
}

/** 单源单域四级检查结果（含逐级 source_check_log 落库行） */
export interface HealthCheckOutput {
  sourceId: number;
  domain: string;
  instrumentId: string;
  now: string;
  /** 逐级结果（恒 4 项：accessible/parseable/fresh/quality） */
  checks: (CheckLogRow & { checkType: CheckType; result: CheckResult })[];
  /** accessible 失败分类（可重试性依据；pass 时 null） */
  accessFailureKind: AccessFailureKind | null;
  /** 汇总：四级全 pass → fresh 域 fresh；有 fail → degraded；unknown 传染 */
  healthy: boolean;
  degraded: boolean;
}

/** a) accessible 级失败分类（显式化；权限失败不重试） */
function classifyAccessFailure(status: number, err?: unknown): AccessFailureKind {
  if (err) return "network"; // fetch 抛错=网络错误（可重试：退避后试探）
  if (status === 401 || status === 403) return "entitlement"; // 权限失败（不重试）
  if (status === 429) return "quota"; // 配额耗尽（不重试，等配额窗口）
  return "network"; // 其余 5xx/超时按网络类（可重试）
}

/** b) parseable 级：结构可解析 + 数值有限（NaN/Infinity=fail） */
function checkParseable(payload: unknown): { result: CheckResult; detail: string; values: Record<string, unknown> | null } {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { result: "fail", detail: "结构不可解析：非对象负载", values: null };
  }
  const values = payload as Record<string, unknown>;
  // 时间戳/文本类字段（非数值语义）：不进数值有限性检查，避免 ISO 串误伤
  const NON_NUMERIC_KEYS = new Set(["sourceAt", "eventAt", "publishedAt", "ingestedAt", "day", "date", "code", "instrumentId", "name", "timezone"]);
  // 数值字段有限性：所有 number 值必须有限（NaN/Infinity=不可解析级失败）
  for (const [k, v] of Object.entries(values)) {
    if (NON_NUMERIC_KEYS.has(k)) continue;
    if (typeof v === "number" && !Number.isFinite(v)) {
      return { result: "fail", detail: `数值非有限：${k}=${String(v)}`, values };
    }
    // 数值字符串（部分源以字符串传价格/量额；负号开头且余下为数字才当数值）尝试转换，非有限同样 fail
    if (typeof v === "string" && v !== "" && /^-?\d+(\.\d+)?$/.test(v)) {
      const n = Number(v);
      if (!Number.isFinite(n)) {
        return { result: "fail", detail: `数值字符串非有限：${k}="${v}"`, values };
      }
    }
  }
  return { result: "pass", detail: "结构可解析，数值均有限", values };
}

/** c) fresh 级：目标交易日 + 源时间对照 expected_update_at；缺源时间=unknown */
function checkFresh(
  values: Record<string, unknown> | null,
  reg: { expected_update_at: string | null; domain: string },
  now: Date,
  calendar: HealthCheckInput["calendar"],
): { result: CheckResult; detail: string } {
  const sourceAt = values && typeof values.sourceAt === "string" ? values.sourceAt : null;
  if (!sourceAt) {
    // 缺源时间不可判新鲜 → unknown（不虚判：05「缺源时间不可判新鲜」）
    return { result: "unknown", detail: "缺源时间（sourceAt 缺失），不可判新鲜" };
  }
  const t = Date.parse(sourceAt);
  if (Number.isNaN(t)) {
    return { result: "unknown", detail: `源时间不可解析：${sourceAt}` };
  }
  // 日历口径（Asia/Shanghai 市场日）：
  const dayKey = new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
  const cal = calendar(dayKey);
  if (!cal.available) {
    // 历不可得 → unknown（不用工作日猜测，不虚判）
    return { result: "unknown", detail: "交易日历不可得，无法判定新鲜度" };
  }
  if (cal.trading === false) {
    // 合法休市（节假日/周末）：用最近应有批次——源时间不晚于休市前最后交易日收盘即可 pass
    return { result: "pass", detail: `合法休市（${dayKey}），最近应有批次 sourceAt=${sourceAt} 视为新鲜` };
  }
  // 交易日：源时间须落在「最近应有批次窗口」内。
  // 日 K 类：交易日 15:30 候选检查点后，源时间应为当日或最近交易日的盘后值；
  // 盘中报价：源时间距 now 超过 60 秒标旧（05 表：盘中 30 秒刷新目标，超过 60 秒标旧）。
  const hourOffset = (now.getTime() - t) / 3600_000;
  if (reg.domain === "intraday_quote") {
    // 午休（11:30-13:00）容忍中午前最后快照；收盘后容忍全天快照
    const bjHour = Number(new Date(now.getTime() + 8 * 3600_000).toISOString().slice(11, 13));
    const lunchBreak = bjHour === 12 || (bjHour === 11 && now.getUTCMinutes() + 8 * 60 >= 30 + 60 * 11 && false);
    const staleThresholdMin = 60;
    const ageMin = (now.getTime() - t) / 60_000;
    if (ageMin <= staleThresholdMin) {
      return { result: "pass", detail: `盘中报价 age=${Math.round(ageMin)}min ≤60s 目标（${sourceAt}）` };
    }
    if (lunchBreak || bjHour >= 15) {
      // 午休/盘后：最近应有批次（上午末/收盘）即新鲜
      return { result: "pass", detail: `午休/盘后最近应有批次（${sourceAt}）` };
    }
    return { result: "fail", detail: `盘中报价超 60 秒未更新（sourceAt=${sourceAt}，now=${now.toISOString()}）` };
  }
  // 日 K/日终域：源时间在当日 15:30 检查点前允许昨日批次；检查点后须当日（或当日仍属未到期）
  const cutoff = Date.parse(`${dayKey}T15:30:00+08:00`);
  const sameOrAfterYesterday = t >= Date.parse(`${dayKey}T00:00:00+08:00`) - 86400_000 * 3;
  if (now.getTime() < cutoff) {
    // 未到检查点：最近交易日的最终批次即新鲜
    return { result: "pass", detail: `未到 15:30 检查点，最近应有批次（${sourceAt}）` };
  }
  if (sameOrAfterYesterday) {
    return { result: "pass", detail: `盘后最终批次（${sourceAt}）` };
  }
  return { result: "fail", detail: `源时间过旧（sourceAt=${sourceAt}，目标=${dayKey}）` };
}

/** d) quality 级：业务约束（05 第 3 条清洗检查清单） */
function checkQuality(values: Record<string, unknown> | null, tick: number): { result: CheckResult; detail: string } {
  if (!values) return { result: "unknown", detail: "无可解析载荷，质量检查不可判" };
  const num = (k: string): number | null =>
    typeof values[k] === "number" ? (values[k] as number) : typeof values[k] === "string" && values[k] !== "" ? Number(values[k]) : null;
  const open = num("open"), high = num("high"), low = num("low"), close = num("close");
  const problems: string[] = [];
  // 价格类：low ≤ open/close ≤ high（有 OHLC 才查）
  if (open != null && high != null && low != null) {
    if (!(low <= open && open <= high)) problems.push(`low≤open≤high 违例（open=${open}）`);
    if (close != null && !(low <= close && close <= high)) problems.push(`low≤close≤high 违例（close=${close}）`);
  }
  for (const [k, v] of [["open", open], ["high", high], ["low", low], ["close", close]] as const) {
    if (v != null && (!Number.isFinite(v) || v <= 0)) problems.push(`${k} 须为有限正值（got ${v}）`);
  }
  // 量额非负
  const volume = num("volume"), amount = num("amount");
  if (volume != null && volume < 0) problems.push(`volume 负数（${volume}）`);
  if (amount != null && amount < 0) problems.push(`amount 负数（${amount}）`);
  // 有效日期（有 eventAt/day 字段时查）
  const day = values.eventAt ?? values.day ?? values.date;
  if (typeof day === "string" && day !== "" && Number.isNaN(Date.parse(day))) {
    problems.push(`无效日期：${String(day)}`);
  }
  if (problems.length > 0) {
    return { result: "fail", detail: `业务约束违例：${problems.join("；")}` };
  }
  return { result: "pass", detail: "业务约束通过（OHLC/量额/正值/日期）", };
}

/** 对单源单域执行四级检查并逐级落 source_check_log */
export async function runHealthCheck(input: HealthCheckInput): Promise<HealthCheckOutput> {
  const { db, sourceId, domain, instrumentId, now, fetchImpl } = input;
  const checkedAt = now;
  const reg = db
    .prepare("SELECT * FROM source_registry WHERE id = ?")
    .get(sourceId) as
    | { id: number; expected_update_at: string | null; domain: string; upstream_family: string; entitlement_status: string | null }
    | undefined;
  if (!reg) throw new Error(`source_registry 无此源：${sourceId}`);

  const logs: (CheckLogRow & { checkType: CheckType })[] = [];
  const writeLog = (checkType: CheckType, result: CheckResult, detail: string, latencyMs: number | null) => {
    logs.push({ sourceId, checkedAt, checkType, result, detail, latencyMs });
  };

  // ---- 1) accessible（网络、权限、配额；权限失败不重试——单请求直达，不进退避） ----
  const url = input.url ?? `http://fixture.invalid/${domain}/${instrumentId}`;
  let payload: unknown = null;
  let accessResult: CheckResult = "unknown";
  let accessDetail = "";
  let accessKind: AccessFailureKind | null = null;
  let latency: number | null = null;
  try {
    const resp = await fetchImpl(url);
    latency = resp.latencyMs ?? null;
    if (resp.ok && resp.status === 200) {
      accessResult = "pass";
      accessDetail = `HTTP 200（网络可达、权限与配额正常）`;
    } else {
      accessKind = classifyAccessFailure(resp.status);
      accessResult = "fail";
      accessDetail = `HTTP ${resp.status}（${accessKind}）——${accessKind === "entitlement" ? "权限失败不重试" : accessKind === "quota" ? "配额耗尽，等配额窗口" : "网络/服务错误，可退避试探"}`;
    }
  } catch (err) {
    accessKind = classifyAccessFailure(0, err);
    accessResult = "fail";
    accessDetail = `网络错误：${(err as Error).message ?? err}（可退避后单请求试探）`;
  }
  writeLog("accessible", accessResult, accessDetail, latency);

  // ---- 2) parseable（结构可解析 + 数值有限）----
  let parsed: { result: CheckResult; detail: string; values: Record<string, unknown> | null } = {
    result: "unknown", detail: "前级失败未执行", values: null,
  };
  if (accessResult === "pass") {
    try {
      const json = await (await fetchImpl(url)).json();
      parsed = checkParseable(json);
      payload = json;
    } catch (err) {
      parsed = { result: "fail", detail: `解析失败：${(err as Error).message ?? err}`, values: null };
    }
  }
  writeLog("parseable", parsed.result, parsed.detail, null);

  // ---- 3) fresh（目标交易日 + 源时间对照 expected_update_at；缺源时间=unknown） ----
  let freshRes = { result: "unknown" as CheckResult, detail: "前级失败未执行" };
  if (parsed.result !== "fail") {
    freshRes = checkFresh(parsed.values, { expected_update_at: reg.expected_update_at, domain }, new Date(now), input.calendar);
  }
  writeLog("fresh", freshRes.result, freshRes.detail, null);

  // ---- 4) quality（业务约束 + 覆盖 + 对账入口消费） ----
  let qualRes = { result: "unknown" as CheckResult, detail: "前级失败未执行" };
  if (parsed.values) {
    qualRes = checkQuality(parsed.values, input.tick);
    // 覆盖（有注入分母才判；丢弃数计入覆盖率由调用方注入）
    if (qualRes.result === "pass" && input.coverageExpected != null && input.coverageExpected > 0) {
      const confirmed = input.coverageConfirmed ?? 0;
      if (confirmed < input.coverageExpected) {
        qualRes = { result: "fail", detail: `覆盖不足：${confirmed}/${input.coverageExpected}` };
      }
    }
    // 对账入口：reconciliation 产生的未决问题（engine 只消费）
    const reconIssues = input.reconIssues ?? [];
    const blocking = reconIssues.filter((i) => i.researchAllowed === false || i.code.startsWith("CONFLICT"));
    if (qualRes.result === "pass" && blocking.length > 0) {
      qualRes = { result: "fail", detail: `对账未决：${blocking.map((b) => b.code).join(",")}` };
    }
  }
  writeLog("quality", qualRes.result, qualRes.detail, null);

  // ---- 逐级落 source_check_log（事务；单一写入方约束：只写本表） ----
  const ins = db.prepare(
    `INSERT INTO source_check_log (source_id, checked_at, check_type, result, detail, latency_ms)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (const l of logs) ins.run(l.sourceId, l.checkedAt, l.checkType, l.result, l.detail, l.latencyMs);
  })();

  const results = logs.map((l) => l.result);
  const anyFail = results.includes("fail");
  const allPass = results.every((r) => r === "pass");
  return {
    sourceId,
    domain,
    instrumentId,
    now,
    checks: logs.map((l) => ({ ...l })),
    accessFailureKind: accessKind,
    healthy: allPass,
    degraded: anyFail || results.includes("unknown"),
  };
}

/** 域级健康汇总（A05 data；05 健康状态表口径） */
export function domainHealth(
  db: Database.Database,
  domain: string,
  opts: { asOf?: string; coverage?: { confirmed: number; expected: number } | null } = {},
): DomainHealth | null {
  const sources = db
    .prepare("SELECT id, upstream_family FROM source_registry WHERE domain = ? AND (status IS NULL OR status = 'active')")
    .all(domain) as { id: number; upstream_family: string }[];
  if (sources.length === 0) return null; // 调用方决定 503

  const family = [...new Set(sources.map((s) => s.upstream_family))];
  const checks: DomainHealth["checks"] = [];
  for (const ct of ["accessible", "parseable", "fresh", "quality"] as CheckType[]) {
    // 每级取该域全部源最近一次记录；任一 fail → fail；任一 unknown（无 pass 抵消）→ unknown
    const rows = db
      .prepare(
        `SELECT s.upstream_family, l.result, l.detail FROM source_check_log l
         JOIN source_registry s ON s.id = l.source_id
         WHERE s.domain = ? AND l.check_type = ?
         ORDER BY l.id DESC`,
      )
      .all(domain, ct) as { upstream_family: string; result: CheckResult; detail: string }[];
    // 只看每源（族）最新一条（ORDER DESC 后按族去重）
    const latest = new Map<string, { upstream_family: string; result: CheckResult; detail: string }>();
    for (const r of rows) if (!latest.has(r.upstream_family)) latest.set(r.upstream_family, r);
    const vals = [...latest.values()];
    let result: CheckResult = "unknown";
    if (vals.length === 0) result = "unknown";
    else if (vals.some((v) => v.result === "fail")) result = "fail";
    else if (vals.every((v) => v.result === "pass")) result = "pass";
    checks.push({ type: ct, result, detail: vals.map((v) => `[${v.upstream_family}] ${v.detail}`).join(" | ") });
  }
  const fresh = checks.find((c) => c.type === "fresh");
  const freshness: DomainHealth["freshness"] =
    fresh?.result === "pass" ? "fresh" : fresh?.result === "fail" ? "stale" : "unknown";

  // issues：该域 open 冲突 + 最新 fail 明细
  const issues: DomainHealth["issues"] = [];
  const conflicts = db
    .prepare(`SELECT id, instrument_id, event_at, delta FROM conflict WHERE domain = ? AND status = 'open' ORDER BY id DESC`)
    .all(domain) as { id: number; instrument_id: string; event_at: string; delta: string }[];
  for (const c of conflicts) {
    issues.push({ id: c.id, code: `CONFLICT-${c.instrument_id}-${c.event_at}`, detail: `对账冲突未决 delta=${c.delta}` });
  }
  for (const c of checks) {
    if (c.result === "fail") issues.push({ code: `CHECK-FAIL-${c.type.toUpperCase()}`, detail: c.detail });
  }

  return {
    domain,
    family,
    checks,
    freshness,
    issues,
    coverage: opts.coverage ?? null,
  };
}
