/**
 * S1-T05-C · source-gated 取数网关（预算/重试/熔断/缓存修订链）
 * ================================
 * 05「来源注册和运行流程」条款 4-5 + 「多源对账与仲裁」恢复段 的取数侧接线：
 * - 资格门禁：读 source_registry 判资格（无登记/entitlement denied/expired/paused
 *   → fail-closed 不打源——权限失败不重试不降级放行，任务书红线 4.2）；
 * - 预算统一：以 source_registry.budget_ms 为准（交互 4s/后台 25s 由登记值承载）；
 *   超预算先返回已标注缓存（degraded 标注），不挂起调用方；
 * - 重试纪律：网关层是全链唯一重试负责人——暂时错误（网络/5xx）退避 1s、3s 加抖动
 *   最多再试 2 次；权限（entitlement）与配额（quota）失败不重试（B 引擎分类延续）；
 *   调用方不各自重试（消除客户端重试堆积，E09）；
 * - 熔断与恢复：连续 3 次失败 → 停 60 秒 → 单请求试探 → 两轮连续质量通过 → 恢复
 *   （复用 B 的 createRecoveryTracker 语义；熔断期取数直接走缓存标注降级，不打源）；
 * - 缓存键规范：provider+domain+instrumentId+asOf+adjust+schemaVersion+entitlement
 *   （05 条款 4：缓存键再加 asOf、adjust、schema、授权范围，隔离用户和历史时点）；
 *   并发相同请求合并（single-flight，akshare 因子单飞模式推广）；
 *   内容相同只更新最后检查时间；不同内容追加修订并标记前版（禁覆盖——落 raw_revision）。
 *
 * ★ 注入式设计：db/now/fetchImpl/sleepImpl/jitter/execWithTimeout 全部可注入
 *   （hermetic 单测；生产用默认实现）。对外不抛出（返回降级信封）。
 *
 * 红线：不改 quality/ 引擎语义（本文件只 import RecoveryTracker 语义在网关内重实现，
 * 见下方说明）；SQLite 单一写入方（网关只写 raw_revision.superseded_at 标记与
 * last_checked_at 缓存元数据，健康检查落 source_check_log 仍由 B 引擎负责）。
 */

import type Database from "better-sqlite3";
import { createRecoveryTracker, type RecoveryTracker } from "../quality/reconciliation.js";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 执行器返回的最小响应视图（对齐 B 引擎 ProbeResponse 形状，供健康检查复用） */
export interface GatewayResponse {
  status: number;
  ok: boolean;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
  latencyMs?: number;
}

/** 注入式执行器（取数动作本体；网关负责预算与重试编排） */
export type GatewayExec = () => Promise<GatewayResponse>;

/** accessible 级失败分类（对齐 B 引擎 AccessFailureKind 语义） */
export type GatewayAccessFailureKind = "network" | "entitlement" | "quota";

/** 网关取数结果（对外信封；永不抛出） */
export interface GatewayFetchResult {
  ok: boolean;
  degraded: boolean;
  /** 人读原因（降级/失败时必填；成功时 undefined） */
  reason?: string;
  /** 响应载荷（上游 200 且可解析时） */
  data?: unknown;
  /** 命中的修订行 id（fetchCached 落修订链时） */
  rawId?: number;
  /** 本次对修订链的动作 */
  revisionAction?: "inserted" | "unchanged" | "superseded";
  /** 缓存语义标注：hit-degraded = 超预算/熔断时返回的已标注缓存 */
  cache?: "hit-degraded";
  /** fail-closed：无登记/权限拒绝（与普通降级区分；不重试不降级放行） */
  failClosed?: boolean;
  /** accessible 失败分类（G3 权限失败不重试的依据；成功时 null） */
  accessFailureKind?: GatewayAccessFailureKind | null;
  /** 上游 HTTP 状态码（观测用：非 200 时调用方按既有信封拼 reason） */
  httpStatus?: number;
  /** 修订链最后检查时间（unchanged 时更新） */
  lastCheckedAt?: string;
  /** 实际使用的预算（观测用） */
  budgetMs?: number | null;
}

/** 缓存键要素（05 条款 4：键加 asOf、adjust、schema、授权范围） */
export interface CacheKeyParts {
  provider: string;
  domain: string;
  instrumentId?: string;
  asOf?: string | null;
  adjust?: string | null;
  schemaVersion?: string | null;
  entitlement?: string | null;
}

/** 网关取数输入（exec 必须由调用方提供——网关不自行构造 URL，不外呼红线） */
export interface GatewayFetchInput {
  provider: string;
  domain: string;
  /** 缓存键/修订链要素（fetchCached 必填 instrumentId；fetch 可省） */
  instrumentId?: string;
  asOf?: string | null;
  adjust?: string | null;
  schemaVersion?: string | null;
  /** 探测/恢复试探标记（熔断期 tryProbe 放行的单请求） */
  probe?: boolean;
  /**
   * 重试上限覆盖（T05-C 接线补充：交互面传 0 保首试即降的 UX 契约；
   * 后台域缺省 2 = 首试 + 最多 2 次重试）。钳位 0..2，网关仍是唯一重试负责人。
   */
  retries?: number;
  /** 取数动作本体（注入式） */
  exec: GatewayExec;
}

/** source_registry 行（网关读取的最小视图） */
interface RegistryRow {
  id: number;
  provider: string;
  upstream_family: string;
  domain: string;
  budget_ms: number | null;
  entitlement_status: string | null;
  status: string | null;
  purpose: string | null;
}

// ---------------------------------------------------------------------------
// 缓存键规范（05 条款 4）
// ---------------------------------------------------------------------------

/**
 * 规范化缓存键：provider|domain|instrumentId|asOf|adjust|schema|entitlement。
 * 顺序固定、空值显式 "-"，保证同参同键、异参异键（隔离用户与历史时点）。
 */
export function cacheKeyFor(p: CacheKeyParts): string {
  return [
    p.provider,
    p.domain,
    p.instrumentId ?? "-",
    p.asOf ?? "-",
    p.adjust ?? "-",
    p.schemaVersion ?? "-",
    p.entitlement ?? "-",
  ].join("|");
}

// ---------------------------------------------------------------------------
// 默认实现
// ---------------------------------------------------------------------------

/** 退避基线（05 条款 5：退避 1、3 秒加抖动） */
export const RETRY_BACKOFF_MS = [1000, 3000] as const;

/**
 * T05-D：时刻带显式偏移 ISO（05 条款 3「事件时间带偏移」）。系统时区口径 Asia/Shanghai：
 * toISOString() 给 UTC（Z）不带北京偏移，这里折算 +08:00 后以带偏移形式序列化
 * （解析方 Date.parse 兼容；D-2b 测试锁定 +HH:MM 后缀）。
 */
export function offsetIso(ms: number): string {
  const shifted = new Date(ms + 8 * 3600_000);
  return `${shifted.toISOString().slice(0, 19)}+08:00`;
}
/** 抖动幅度（±20%；jitter=0 关闭——测试固定断言用） */
const JITTER_RATIO = 0.2;

/** 预算超时错误标记（不可重试：预算已用尽，重试=双花预算） */
const BUDGET_EXCEEDED_RE = /BudgetExceeded|预算超时/i;

/**
 * 生产用预算执行器（T05-C 接线缺省注入）：按登记预算给单次取数加等待上限
 * （Promise.race 到点拒绝；底层连接由 exec 自带的 AbortSignal 收口——
 *  Node 侧等待上限 ≥ 侧车 AK_TIMEOUT=25s，E09 对齐后不先于上游截断）。
 */
export function deadlineExecWithTimeout(
  _key: string,
  budgetMs: number | null,
  exec: GatewayExec,
): Promise<GatewayResponse> {
  if (budgetMs == null || budgetMs <= 0) return exec();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`BudgetExceeded：超过登记预算 ${budgetMs}ms`)), budgetMs);
  });
  return Promise.race([exec().finally(() => clearTimeout(timer)), timeout]);
}

function backoffDelay(attempt: number, jitter: number): number {
  const base = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)] ?? 1000;
  if (jitter <= 0) return base;
  const delta = base * JITTER_RATIO * jitter;
  return Math.round(base - delta + Math.random() * 2 * delta);
}

/** accessible 失败分类（对齐 B 引擎 classifyAccessFailure：权限失败不重试） */
function classifyFailure(status: number, err?: unknown): GatewayAccessFailureKind {
  if (err) return "network";
  if (status === 401 || status === 403) return "entitlement";
  if (status === 429) return "quota";
  return "network";
}

/** 稳定 JSON 摘要（键序无关；内容相同判定用） */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

/** 修订链行（raw_revision 最小视图） */
interface RawRevisionRow {
  id: number;
  response_digest: string | null;
  superseded_at: string | null;
  last_checked_at: string | null;
}

// ---------------------------------------------------------------------------
// 网关
// ---------------------------------------------------------------------------

export interface SourceGatewayDeps {
  db: Database.Database;
  /** 时钟（epoch ms；测试固定） */
  now?: () => number;
  /** 注入式 fetch（记录/健康检查复用；生产可传探测实现） */
  fetchImpl?: (url: string) => Promise<GatewayResponse>;
  /** 睡眠注入（退避；测试记录不真睡） */
  sleepImpl?: (ms: number) => Promise<void>;
  /** 抖动系数（0=关闭；默认 1=±20%） */
  jitter?: number;
  /**
   * 预算执行器：把「取数动作 + 登记预算」交给执行层（生产=AbortSignal.timeout 包装；
   * 测试可注入记录/模拟超预算）。缺省直接执行（不做真实超时——由调用方信封语义兜底）。
   */
  execWithTimeout?: (key: string, budgetMs: number | null, exec: GatewayExec) => Promise<GatewayResponse>;
  /** 恢复跟踪器（缺省按 B 语义内置——三败 cooldown 60s→单请求试探→两轮质量通过） */
  recovery?: RecoveryTracker;
  /** 日历注入（fresh 语义；网关只透传给修订链检查，不自行判定） */
  calendar?: (day: string) => { available: boolean; trading?: boolean | null; reason?: string };
}

export interface SourceGateway {
  /**
   * 单次取数（资格门禁→预算→重试→熔断）。永不抛出；
   * 熔断期非试探请求直接降级（ok:false + 熔断原因），不打源。
   */
  fetch(input: GatewayFetchInput): Promise<GatewayFetchResult>;
  /**
   * 取数 + 缓存修订链（G5/G6）：键含 asOf/adjust/schema/entitlement；
   * single-flight 合并并发同键请求；内容相同 unchanged，不同 superseded（前版保留）；
   * 超预算/熔断 → 返回最近缓存（cache:hit-degraded）；无缓存降级 ok:false。
   */
  fetchCached(input: GatewayFetchInput & { instrumentId: string }): Promise<GatewayFetchResult>;
  /** 恢复状态机透传（B RecoveryTracker 语义） */
  state(sourceKey: string): "active" | "cooldown" | "probing";
  tryProbe(sourceKey: string): boolean;
  recordProbeResult(sourceKey: string, ok: boolean): void;
  recordQualityPass(sourceKey: string): void;
  recordQualityFail(sourceKey: string): void;
  /** 测试钩子：清空 single-flight 与进程缓存（不影响 DB 修订链） */
  _reset(): void;
}

export function createSourceGateway(deps: SourceGatewayDeps): SourceGateway {
  const db = deps.db;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleepImpl ?? (async (ms: number) => { await new Promise((r) => setTimeout(r, ms)); });
  const jitter = deps.jitter ?? 1;
  const recovery = deps.recovery ?? createRecoveryTracker({ now });

  // single-flight：key → 在途 Promise（akshare 因子单飞模式推广）
  const inflight = new Map<string, Promise<GatewayFetchResult>>();
  // 进程缓存：key → { at, result }（G6 超预算先返回已标注缓存的数据源）
  const memCache = new Map<string, { at: number; result: GatewayFetchResult }>();

  /** 资格门禁：返回登记行或 fail-closed 结果 */
  function gate(provider: string, domain: string): { reg: RegistryRow } | { closed: GatewayFetchResult } {
    const reg = db
      .prepare("SELECT id, provider, upstream_family, domain, budget_ms, entitlement_status, status, purpose FROM source_registry WHERE provider = ? AND domain = ?")
      .get(provider, domain) as RegistryRow | undefined;
    if (!reg) {
      return { closed: { ok: false, degraded: true, reason: `源未登记（source_registry 无 ${provider}/${domain} 行）`, failClosed: true, accessFailureKind: null } };
    }
    if (reg.status !== "active") {
      return { closed: { ok: false, degraded: true, reason: `源状态 ${reg.status}（非 active）——fail-closed 不打源`, failClosed: true, accessFailureKind: null } };
    }
    if (reg.entitlement_status === "denied" || reg.entitlement_status === "expired") {
      return { closed: { ok: false, degraded: true, reason: `entitlement=${reg.entitlement_status}——权限失败不重试不降级放行`, failClosed: true, accessFailureKind: "entitlement" } };
    }
    return { reg };
  }

  /** 单次打源（含重试编排；返回结果并按结果喂恢复状态机） */
  async function execWithRetries(sourceKey: string, reg: RegistryRow, input: GatewayFetchInput): Promise<GatewayFetchResult> {
    const budgetMs = reg.budget_ms;
    // 重试上限：调用方可覆盖（0=交互面首试即降）；权限/配额/预算失败永不重试
    const maxRetry = Math.max(0, Math.min(2, input.retries ?? 2));
    let attempt = 0;
    let lastKind: GatewayAccessFailureKind | null = null;
    let lastDetail = "";
    let lastStatus: number | undefined;
    // 网关=唯一重试负责人：首试 + 最多 maxRetry 次重试（权限/配额/预算失败不重试）
    while (attempt <= maxRetry) {
      try {
        const resp = deps.execWithTimeout
          ? await deps.execWithTimeout(`${sourceKey}#${attempt}`, budgetMs, input.exec)
          : await input.exec();
        if (resp.ok && resp.status === 200) {
          // 成功：试探结果回填
          return { ok: true, degraded: false, data: await resp.json(), budgetMs, accessFailureKind: null };
        }
        lastKind = classifyFailure(resp.status);
        lastStatus = resp.status;
        // 侧车信封约定：非 200 也带 {reason}——透传上游人读原因（503+reason 契约保持）
        let upstreamReason = "";
        try {
          const body = (await resp.json()) as { reason?: unknown } | null;
          if (body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string") {
            upstreamReason = String((body as { reason: string }).reason);
          }
        } catch {
          // 无 JSON 体：用 HTTP 状态码当原因
        }
        lastDetail = upstreamReason || `HTTP ${resp.status}`;
        // 权限/配额失败不重试（05 条款 2；B 引擎语义延续）
        if (lastKind !== "network") break;
      } catch (err) {
        lastStatus = undefined;
        // 预算超时：预算已用尽，重试=双花预算 → 直接放弃（不喂重试）
        if (BUDGET_EXCEEDED_RE.test(String((err as Error).message ?? err))) {
          lastKind = "network";
          lastDetail = `取数异常/超预算：${(err as Error).message ?? err}`;
          break;
        }
        lastKind = "network";
        lastDetail = `网络/预算异常：${(err as Error).message ?? err}`;
      }
      attempt += 1;
      if (attempt <= maxRetry) {
        await sleep(backoffDelay(attempt - 1, jitter));
      }
    }
    // 失败：喂恢复状态机（三连败 → cooldown）
    recovery.recordFailure(sourceKey, new Date(now()).toISOString());
    return {
      ok: false, degraded: true, reason: lastDetail || "取数失败",
      accessFailureKind: lastKind, budgetMs,
      ...(lastStatus != null ? { httpStatus: lastStatus } : {}),
    };
  }

  /** 修订链：查最近未替换修订行 */
  function latestRevision(key: CacheKeyParts): RawRevisionRow | null {
    const reg = db
      .prepare("SELECT id FROM source_registry WHERE provider = ? AND domain = ?")
      .get(key.provider, key.domain) as { id: number } | undefined;
    if (!reg || !key.instrumentId) return null;
    // T05-D：asOf（历史时点）参与修订链行选取（05 条款 4 缓存键隔离历史时点）。
    // digest 含全键，但行选取原先只按 source+instrument+domain——跨 asOf 的行会被
    // 误标 superseded / 误作缓存回退（e2e 发现：今日请求回退昨日载荷）。
    // event_at=asOf（日K=交易日）约束行选取；asOf 缺省（时刻类域，event_at=入库时刻）保持原语义。
    const row = (key.asOf != null
      ? db
          .prepare(
            `SELECT id, response_digest, superseded_at, last_checked_at FROM raw_revision
             WHERE source_id = ? AND instrument_id = ? AND domain = ? AND event_at = ? AND superseded_at IS NULL
             ORDER BY id DESC LIMIT 1`,
          )
          .get(reg.id, key.instrumentId, key.domain, key.asOf)
      : db
          .prepare(
            `SELECT id, response_digest, superseded_at, last_checked_at FROM raw_revision
             WHERE source_id = ? AND instrument_id = ? AND domain = ? AND superseded_at IS NULL
             ORDER BY id DESC LIMIT 1`,
          )
          .get(reg.id, key.instrumentId, key.domain)) as RawRevisionRow | undefined;
    return row ?? null;
  }

  function digestOf(key: CacheKeyParts, data: unknown): string {
    return stableJson({ key: cacheKeyFor(key), data });
  }

  /** 尝试取数（重试编排 + 恢复质量回填 + 熔断期缓存降级）；withCooldown 短路与否由调用方定 */
  async function attemptWithRecovery(input: GatewayFetchInput, withCooldown: boolean): Promise<GatewayFetchResult> {
    const gateResult = gate(input.provider, input.domain);
    if ("closed" in gateResult) return gateResult.closed;
    const { reg } = gateResult;
    const sourceKey = `${input.provider}:${input.domain}`;

    // 熔断期：非试探请求不打源——直接缓存标注降级（恢复语义：停 60 秒硬节流；
    // fetch 与 fetchCached 同口径，缓存走 finishWithCacheOrDegraded 两级回退）
    if (withCooldown && recovery.state(sourceKey) === "cooldown" && !input.probe) {
      const cooldownFail: GatewayFetchResult = {
        ok: false, degraded: true,
        reason: `熔断冷却期（连续失败停 60 秒）——缓存降级不打源`,
        accessFailureKind: "network", budgetMs: reg.budget_ms,
      };
      return finishWithCacheOrDegraded(cooldownFail, "", input.instrumentId ? input : undefined);
    }

    const r = await execWithRetries(sourceKey, reg, input);
    if (r.ok) {
      // 成功即质量一轮（恢复验证链路：试探成功后两轮质量通过 → active）
      if (recovery.state(sourceKey) === "probing") recovery.recordQualityPass(sourceKey, now());
      return r;
    }
    if (recovery.state(sourceKey) === "probing") recovery.recordQualityFail(sourceKey, now());
    return r;
  }

  const gateway: SourceGateway = {
    async fetch(input: GatewayFetchInput): Promise<GatewayFetchResult> {
      return attemptWithRecovery(input, true);
    },

    async fetchCached(input: GatewayFetchInput & { instrumentId: string }): Promise<GatewayFetchResult> {
      const key: CacheKeyParts = {
        provider: input.provider,
        domain: input.domain,
        instrumentId: input.instrumentId,
        asOf: input.asOf ?? null,
        adjust: input.adjust ?? null,
        schemaVersion: input.schemaVersion ?? null,
        entitlement: null, // 落键时以登记行 entitlement_status 补齐（gate 后）
      };
      const ck = cacheKeyFor(key);

      // single-flight：同键并发合并
      const existing = inflight.get(ck);
      if (existing) return existing;

      const run = (async (): Promise<GatewayFetchResult> => {
        const gateResult = gate(input.provider, input.domain);
        if ("closed" in gateResult) return gateResult.closed;
        const { reg } = gateResult;
        key.entitlement = reg.entitlement_status;
        const sourceKey = `${input.provider}:${input.domain}`;

        // T05-D 熔断期：非试探请求不打源——直接缓存标注降级（与 fetch 同口径；
        // finishWithCacheOrDegraded 两级回退：memCache → DB 修订链 → 原降级信封）
        if (recovery.state(sourceKey) === "cooldown" && !input.probe) {
          const cooldownFail: GatewayFetchResult = {
            ok: false, degraded: true,
            reason: `熔断冷却期（连续失败停 60 秒）——缓存降级不打源`,
            accessFailureKind: "network", budgetMs: reg.budget_ms,
          };
          return await finishWithCacheOrDegraded(cooldownFail, ck, key);
        }

        const attemptFetch = async (): Promise<GatewayFetchResult> => {
          // 预算执行（G2/G6）：超预算抛错 → 走已标注缓存；带重试编排（同 fetch：网关唯一负责人）
          const inner = input.retries != null ? { ...input, probe: true } : { ...input, probe: true };
          let result: GatewayFetchResult;
          try {
            result = await execWithRetries(sourceKey, reg, inner);
          } catch (err) {
            result = { ok: false, degraded: true, reason: `取数异常/超预算：${(err as Error).message ?? err}`, accessFailureKind: "network", budgetMs: reg.budget_ms };
          }
          if (!result.ok) {
            // T05-D 失败也喂恢复质量轮（probing 中失败 → 回 cooldown 重计，与 fetch 同口径）
            if (recovery.state(sourceKey) === "probing") recovery.recordQualityFail(sourceKey, now());
            return await finishWithCacheOrDegraded(result, ck, key);
          }
          // T05-D 成功即质量一轮（恢复验证链路：试探成功后两轮连续质量通过 → active）
          if (recovery.state(sourceKey) === "probing") recovery.recordQualityPass(sourceKey, now());
          return await commitRevision(key, result);
        };

        return attemptFetch();
      })();

      inflight.set(ck, run);
      try {
        return await run;
      } finally {
        inflight.delete(ck);
      }
    },

    state: (k) => recovery.state(k),
    tryProbe: (k) => recovery.tryProbe(k, now()),
    recordProbeResult: (k, ok) => recovery.recordProbeResult(k, ok, now()),
    recordQualityPass: (k) => recovery.recordQualityPass(k, now()),
    recordQualityFail: (k) => recovery.recordQualityFail(k, now()),
    _reset() {
      inflight.clear();
      memCache.clear();
    },
  };

  /** 失败/超预算后：有缓存 → 已标注缓存（G6）；无缓存 → 原降级（不虚造）。
   * 缓存来源两级：进程内存（memCache）→ DB 修订链最近未替换行（进程重启后仍可标注降级返回）。 */
  async function finishWithCacheOrDegraded(failed: GatewayFetchResult, ck: string, key?: CacheKeyParts): Promise<GatewayFetchResult> {
    const cached = memCache.get(ck);
    if (cached) {
      return { ...cached.result, cache: "hit-degraded", reason: failed.reason ?? "取数失败——返回已标注缓存（显式降级）", degraded: true, ok: true, accessFailureKind: failed.accessFailureKind, httpStatus: failed.httpStatus };
    }
    // DB 修订链回退：最近未替换修订行（上次成功内容的持久化缓存）
    if (key) {
      const latest = latestRevision(key);
      if (latest && latest.response_digest) {
        try {
          const payload = db.prepare("SELECT payload FROM raw_revision WHERE id = ?").get(latest.id) as { payload: string } | undefined;
          if (payload) {
            return { ok: true, degraded: true, cache: "hit-degraded", reason: failed.reason ?? "取数失败——返回已标注缓存（显式降级）", data: JSON.parse(payload.payload), rawId: latest.id, lastCheckedAt: latest.last_checked_at ?? undefined, accessFailureKind: failed.accessFailureKind, httpStatus: failed.httpStatus };
          }
        } catch {
          // 载荷损坏：不虚造，回原降级
        }
      }
    }
    return { ...failed };
  }

  /**
   * T05-D：时刻带显式偏移 ISO（05 条款 3「事件时间带偏移」）。系统时区口径 Asia/Shanghai：
   * toISOString() 给 UTC（Z）不带北京偏移，这里折算 +08:00 后以带偏移形式序列化
   * （解析方 Date.parse 兼容；D-2b 测试锁定 +HH:MM 后缀）。
   */
  async function commitRevision(key: CacheKeyParts, result: GatewayFetchResult): Promise<GatewayFetchResult> {
    const reg = db
      .prepare("SELECT id FROM source_registry WHERE provider = ? AND domain = ?")
      .get(key.provider, key.domain) as { id: number } | undefined;
    if (!reg) return result;
    const digest = digestOf(key, result.data);
    const nowIso = offsetIso(now());
    const latest = latestRevision(key);
    if (latest && latest.response_digest === digest) {
      // 内容相同：只更新最后检查时间（05 条款 4），不追加修订
      db.prepare("UPDATE raw_revision SET last_checked_at = ? WHERE id = ?").run(nowIso, latest.id);
      return { ...result, revisionAction: "unchanged", rawId: latest.id, lastCheckedAt: nowIso };
    }
    // 追加修订并标记前版（禁覆盖：前版行保留 + superseded_at 标记）
    const tx = db.transaction(() => {
      if (latest) {
        db.prepare("UPDATE raw_revision SET superseded_at = ? WHERE id = ?").run(nowIso, latest.id);
      }
      const info = db
        .prepare(
          `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, ingested_at, response_digest, payload, last_checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          reg.id, key.instrumentId ?? "-", key.domain,
          // T05-D：event_at=业务事件时间（日K=交易日，YYYY-MM-DD 即日终口径，05 条款 3 允许；
          // 时刻类域=带偏移 ISO）。无 asOf 时以带偏移 nowIso 兜底。
          (key.asOf ?? nowIso), nowIso, digest, JSON.stringify(result.data ?? {}), nowIso,
        );
      return Number(info.lastInsertRowid);
    });
    let rawId: number;
    try {
      rawId = tx();
    } catch {
      // 修订链落库失败不炸取数主链路（K 线同步容错同风格）：返回结果但无修订语义
      return result;
    }
    memCache.set(cacheKeyFor(key), { at: now(), result });
    return { ...result, revisionAction: latest ? "superseded" : "inserted", rawId };
  }

  return gateway;
}

// ---------------------------------------------------------------------------
// T05-C 接线：进程级共享网关工厂（单一写入方 + 熔断/缓存状态进程内共享）
// ---------------------------------------------------------------------------

import { getDb, closeDb } from "../db.js";

let shared: SourceGateway | null = null;
/** 测试钩子：丢弃共享网关实例（下次取数重建；隔离 db/熔断状态） */
export function resetSharedGatewayForTest(): void {
  shared = null;
}

/**
 * 共享网关单例：与进程 SQLite 连接（getDb）同生命周期；连接重建（closeDb→openDb）
 * 后自动换绑新连接。db 不可用时抛出（取数路径调用方自行降级，网关不虚造）。
 */
export function sharedGateway(): SourceGateway {
  const db = getDb();
  if (!shared || sharedDb !== db) {
    shared = createSourceGateway({ db, execWithTimeout: deadlineExecWithTimeout });
    sharedDb = db;
  }
  return shared;
}
let sharedDb: Database.Database | null = null;

/** closeDb 时丢弃共享实例（防旧连接悬挂句柄；幂等） */
export function gatewayOnDbClose(): void {
  shared = null;
  sharedDb = null;
}
