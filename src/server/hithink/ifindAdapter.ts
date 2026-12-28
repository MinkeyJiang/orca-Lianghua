/**
 * 同花顺 iFind 适配器 + 证据链（期1B · item 64 · 影子取数）
 * ================================
 * 范围红线（任务条款）：
 * - 影子取数：只在显式 ifind provider 路径下取 quote/daily-kline；不接默认主源
 *   （klines/quotes 既有链路零改动）、不写 kline_day、不改 kline_day.source；
 * - 不写生产库：证据链只落调用方传入的 db（测试=临时库/内存库；生产启用是后续决策）；
 * - adapter 内不带重试：一次 CLI 调用一次结果（失败即结构化错误信封）；
 * - 业务校验失败走 isolated=1（clean_revision 隔离标记），不参与对账；
 * - 证据链：raw_revision（源原始载荷摘要）→ clean_revision（标准载荷+provenance）
 *   → source_check_log（accessible/parseable/quality 四级健康日志）。
 *
 * 单位换算（与 v19 source_registry 登记一致）：
 * - 价格 元（CLI 返回原始货币 CNY，直通）；
 * - 成交量 股（CLI 返回股，直通）；
 * - 涨跌幅 pct-乘百（CLI price_change_ratio_pct 已乘百，登记为 pct-乘百口径，直通保留）；
 * - 成交额：v19 登记为「万元×10000→元」。实测 0.2.12 CLI market history/snapshot
 *   返回原始货币元（600519 单日 turnover≈2.88e9 元 ≈ 28.8 亿元，与实际相符）——
 *   登记口径与实测不符时以实测为准并在 notes 注明（adapter 按「元」直通，
 *   clean 层用 unitStd=元 + provenance 声明实测口径，不虚做 ×10000）。
 */

import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  IFIND_PROVIDER,
  IFIND_ADAPTER_VERSIONS,
  type IfindDomain,
  type IfindAssetClass,
} from "../../shared/hithinkIfind.js";
import {
  buildHistoryArgv,
  buildSnapshotArgv,
  dateMsToCstOffsetIso,
  parseHistoryEnvelope,
  parseSnapshotEnvelope,
  runCliCommand,
  toThsCode,
  type IfindClientDeps,
} from "./ifindCli.js";

/** 证据链请求（影子取数入口参数） */
export interface IfindShadowFetchInput {
  domain: IfindDomain;
  assetClass: IfindAssetClass;
  /** 平台内码（SH600519）或 thscode（600519.SH） */
  instrumentId: string;
  /** daily-kline 窗口（YYYY-MM-DD，Asia/Shanghai 业务日，含端点） */
  from?: string;
  to?: string;
  /** quote 不需要窗口 */
}

/** 证据链结果（影子取数信封；永不抛出——错误也在信封里） */
export interface IfindShadowFetchResult {
  ok: boolean;
  degraded: boolean;
  /** 结构化错误（ok=false 时必填；与 CLI 错误码一一对应） */
  errorCode?: string;
  reason?: string;
  /** 命中的 source_registry 行 id */
  sourceId?: number;
  /** 追加的修订链行（raw + clean 各一行时为两 id） */
  rawRevisionId?: number;
  cleanRevisionId?: number;
  /** 修订动作：inserted=新内容 / unchanged=同内容只更新检查时间 / superseded=前版被标记 */
  revisionAction?: "inserted" | "unchanged" | "superseded";
  /** 本次健康检查（source_check_log 行 id） */
  checkLogId?: number;
  /** 业务校验被隔离的行数（isolated=1；不参与对账） */
  isolatedCount?: number;
  /** 清洗后的标准行数（isolated 不计） */
  cleanRowCount?: number;
}

/** clean_revision.payload_std 的 provenance 头（任务条款 3：五要素必齐） */
export interface PayloadStdProvenance {
  provider: string;
  adapterVersion: string;
  endpoint: string;
  requestId: string | null;
  ingestedAt: string;
}

/** 依赖注入（全部可替；hermetic 单测） */
export interface IfindAdapterDeps extends IfindClientDeps {
  db: Database.Database;
  /** 时钟（epoch ms） */
  now?: () => number;
  /** ingest 时刻序列化（缺省 offsetIso +08:00；测试可固定） */
  nowIso?: () => string;
}

/** 稳定 JSON 摘要（键序无关；内容相同判定） */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

function sha256(v: string): string {
  return createHash("sha256").update(v).digest("hex");
}

interface RegistryRow {
  id: number;
  adapter_version: string;
  status: string;
  purpose: string;
  entitlement_status: string;
}

/** 资格门禁：读 v19 登记行（provider=ifind + domain + asset_class 对应 adapter_version）；无登记 fail-closed */
function gateRegistry(db: Database.Database, domain: IfindDomain, assetClass: IfindAssetClass): { reg: RegistryRow } | { closed: IfindShadowFetchResult } {
  const version = domain === "quote"
    ? IFIND_ADAPTER_VERSIONS.quote
    : assetClass === "stock"
      ? IFIND_ADAPTER_VERSIONS.dailyKlineStock
      : IFIND_ADAPTER_VERSIONS.dailyKlineEtf;
  const reg = db
    .prepare(`SELECT id, adapter_version, status, purpose, entitlement_status FROM source_registry WHERE provider = ? AND domain = ? AND adapter_version = ?`)
    .get(IFIND_PROVIDER, domain, version) as RegistryRow | undefined;
  if (!reg) {
    return { closed: failClosed("IFIND_NOT_REGISTERED", `source_registry 无 ${IFIND_PROVIDER}/${domain}/${version} 行（v19 未登记，fail-closed）`) };
  }
  if (reg.status !== "active" || reg.purpose !== "explore") {
    return { closed: failClosed("IFIND_NOT_ELIGIBLE", `登记行 status=${reg.status}/purpose=${reg.purpose} 不满足影子取数前提（active/explore）`) };
  }
  return { reg };
}

function failClosed(code: string, reason: string): IfindShadowFetchResult {
  return { ok: false, degraded: true, errorCode: code, reason, failClosed: true } as IfindShadowFetchResult & { failClosed: boolean };
}

/**
 * 影子取数 + 证据链落库（quote / daily-kline）。
 * 流程：门禁（v19 登记）→ CLI 白名单调用（无重试）→ 解析 → 业务校验
 * （校验失败行 isolated=1）→ 证据链（raw_revision → clean_revision → source_check_log）。
 * 修订链语义与网关一致：内容相同只更新 last_checked_at（不追加）；不同则追加并标记前版。
 */
export async function ifindShadowFetch(input: IfindShadowFetchInput, deps: IfindAdapterDeps): Promise<IfindShadowFetchResult> {
  const { db } = deps;
  const now = deps.now ?? (() => Date.now());
  const nowIso: () => string = deps.nowIso ?? (() => {
    const shifted = new Date(now() + 8 * 3600_000);
    return `${shifted.toISOString().slice(0, 19)}+08:00`;
  });

  // 1. 资格门禁（fail-closed：无登记/不符合 explore+active 前提直接返回，不打源）
  const gated = gateRegistry(db, input.domain, input.assetClass);
  if ("closed" in gated) return gated.closed;
  const reg = gated.reg;

  let thsCode: string;
  try {
    thsCode = toThsCode(input.instrumentId);
  } catch (e) {
    return { ok: false, degraded: true, errorCode: (e as { code?: string }).code ?? "IFIND_BAD_INSTRUMENT", reason: (e as Error).message, sourceId: reg.id };
  }

  // 2. 构造白名单 argv + CLI 调用（一次调用一次结果，无重试）
  const ingestedAt = nowIso();
  try {
    if (input.domain === "quote") {
      const argv = buildSnapshotArgv([thsCode]);
      const { envelope, latencyMs } = await runCliCommand(argv, deps);
      const rows = parseSnapshotEnvelope(envelope, latencyMs);
      return commitEvidence(db, {
        domain: input.domain, assetClass: input.assetClass, reg, instrumentId: input.instrumentId,
        endpoint: "market.snapshot", argv, envelope, latencyMs, rows,
        toCleanRows: (r) => [snapshotToClean(r)],
        eventAtOf: (r) => dateMsToCstOffsetIso(r.readyMs ?? now()),
        rawEventAt: ingestedAt,
        ingestedAt, now,
      });
    }
    // daily-kline
    if (!input.from || !input.to) {
      return { ok: false, degraded: true, errorCode: "IFIND_BAD_WINDOW", reason: "daily-kline 需要 from/to 窗口（YYYY-MM-DD）", sourceId: reg.id };
    }
    const fromMs = Date.parse(`${input.from}T00:00:00+08:00`);
    const toMs = Date.parse(`${input.to}T00:00:00+08:00`);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) {
      return { ok: false, degraded: true, errorCode: "IFIND_BAD_WINDOW", reason: `窗口非法：from=${input.from} to=${input.to}`, sourceId: reg.id };
    }
    const argv = buildHistoryArgv(thsCode, fromMs, toMs, "none");
    const { envelope, latencyMs } = await runCliCommand(argv, deps);
    const rows = parseHistoryEnvelope(envelope, latencyMs);
    return commitEvidence(db, {
      domain: input.domain, assetClass: input.assetClass, reg, instrumentId: input.instrumentId,
      endpoint: "market.history", argv, envelope, latencyMs, rows,
      toCleanRows: (r) => [klineToClean(r, input)],
      eventAtOf: (r) => dateMsToCstOffsetIso((r as { dateMs: number }).dateMs),
      rawEventAt: input.to ?? input.from!,
      ingestedAt, now,
    });
  } catch (e) {
    const err = e as { code?: string; message?: string; requestId?: string | null };
    const result: IfindShadowFetchResult = {
      ok: false,
      degraded: true,
      errorCode: err.code ?? "IFIND_CLI_CRASH",
      reason: err.message ?? "CLI 调用失败",
      sourceId: reg.id,
    };
    // accessible 失败也落健康日志（四级健康第一级；带 request_id 与错误码）
    result.checkLogId = writeCheckLog(db, reg.id, "accessible", "fail", `${result.errorCode}: ${result.reason}`, null, nowIso());
    return result;
  }
}

// ---------------------------------------------------------------------------
// 清洗行（raw → std 映射；unit 口径与 v19 登记一致）
// ---------------------------------------------------------------------------

/** clean_revision.payload_std 行（标准单位 + provenance 五要素） */
interface CleanStdRow {
  /** 业务键（quote=时刻；daily-kline=YYYY-MM-DD） */
  eventAt: string;
  instrumentId: string;
  /** 标准载荷（单位：价格元/量股/额元；pct 保留乘百口径） */
  std: Record<string, number | null>;
  unitStd: string;
  /** 业务校验通过=true；失败=false（落 isolated=1） */
  valid: boolean;
  /** 校验失败原因（valid=false 时必填；不虚造不静默丢弃） */
  invalidReason?: string;
}

function snapshotToClean(r: ReturnType<typeof parseSnapshotEnvelope>[number]): CleanStdRow {
  // 业务校验：价格四价齐 + low ≤ open/close/high + 量额非负；失败行隔离不静默
  const problems: string[] = [];
  const { lastPrice, openPrice, highPrice, lowPrice, prevPrice, volume, turnover } = r;
  for (const [k, v] of Object.entries({ lastPrice, openPrice, highPrice, lowPrice, prevPrice })) {
    if (v == null) problems.push(`${k}=null`);
  }
  if (openPrice != null && highPrice != null && lowPrice != null && lastPrice != null) {
    if (!(lowPrice <= openPrice && lowPrice <= lastPrice && lowPrice <= highPrice)) problems.push("low 越界");
    if (highPrice < Math.max(openPrice, lastPrice)) problems.push("high 越界");
  }
  if (volume != null && volume < 0) problems.push("volume<0");
  if (turnover != null && turnover < 0) problems.push("turnover<0");
  return {
    eventAt: "", // 由 eventAtOf 填（readyMs）
    instrumentId: r.thscode,
    std: {
      lastPrice, priceChange: r.priceChange, priceChangeRatioPct: r.priceChangeRatioPct,
      openPrice, highPrice, lowPrice, prevPrice, volume, turnover,
    },
    unitStd: "元/股/pct-乘百（实测成交额口径=元；v19 登记万元与实测不符，以实测为准并在 provenance 注明）",
    valid: problems.length === 0,
    invalidReason: problems.length ? problems.join("; ") : undefined,
  };
}

function klineToClean(r: ReturnType<typeof parseHistoryEnvelope>[number], input: IfindShadowFetchInput): CleanStdRow {
  const problems: string[] = [];
  const { open, high, low, close, volume, turnover } = r;
  for (const [k, v] of Object.entries({ open, high, low, close })) {
    if (v == null) problems.push(`${k}=null`);
  }
  if (open != null && high != null && low != null && close != null) {
    if (!(low <= open && low <= close && low <= high)) problems.push("low 越界");
    if (high < Math.max(open, close)) problems.push("high 越界");
  }
  if (volume != null && volume < 0) problems.push("volume<0");
  if (turnover != null && turnover < 0) problems.push("turnover<0");
  // 窗口越界（date 不在 [from,to] 内）也隔离（上游多回数据不可信）
  if (input.from && r.date < input.from) problems.push(`date=${r.date} 早于 from=${input.from}`);
  if (input.to && r.date > input.to) problems.push(`date=${r.date} 晚于 to=${input.to}`);
  return {
    eventAt: r.date, // daily-kline eventAt=业务日（05 条款 3 日终口径）
    instrumentId: input.instrumentId,
    std: { open, high, low, close, volume, turnover },
    unitStd: "元/股（成交额实测口径=元，直通；v19 登记万元×10000 与实测不符，provenance 注明）",
    valid: problems.length === 0,
    invalidReason: problems.length ? problems.join("; ") : undefined,
  };
}

// ---------------------------------------------------------------------------
// 证据链落库（raw_revision → clean_revision → source_check_log）
// ---------------------------------------------------------------------------

interface CommitRowsSpec<R> {
  domain: IfindDomain;
  assetClass: IfindAssetClass;
  reg: RegistryRow;
  instrumentId: string;
  endpoint: string;
  argv: readonly string[];
  envelope: import("./ifindCli.js").CliEnvelope;
  latencyMs: number;
  rows: R[];
  toCleanRows: (r: R) => CleanStdRow[];
  eventAtOf: (r: R) => string;
  /** raw_revision.event_at（域级：quote=就绪时刻；daily-kline=窗口末业务日） */
  rawEventAt: string;
  ingestedAt: string;
  now: () => number;
}

function commitEvidence<R>(db: Database.Database, spec: CommitRowsSpec<R>): IfindShadowFetchResult {
  const nowIso = () => {
    const shifted = new Date(spec.now() + 8 * 3600_000);
    return `${shifted.toISOString().slice(0, 19)}+08:00`;
  };
  const ingestedAt = spec.ingestedAt;
  // raw 载荷：CLI 信封原样（含 meta.request_id；不含任何凭据——本链路从不经手 Key）
  const rawPayload = JSON.stringify(spec.envelope);
  const rawDigest = sha256(stableJson(spec.envelope));

  const tx = db.transaction((): IfindShadowFetchResult => {
    // ---- raw_revision：内容相同只更新 last_checked_at；不同则追加并标记前版（禁覆盖） ----
    const latest = db
      .prepare(`SELECT id, response_digest FROM raw_revision WHERE source_id = ? AND instrument_id = ? AND domain = ? AND superseded_at IS NULL ORDER BY id DESC LIMIT 1`)
      .get(spec.reg.id, spec.instrumentId, spec.domain) as { id: number; response_digest: string | null } | undefined;
    let rawId: number;
    let action: "inserted" | "unchanged" | "superseded";
    if (latest && latest.response_digest === rawDigest) {
      db.prepare(`UPDATE raw_revision SET last_checked_at = ? WHERE id = ?`).run(nowIso(), latest.id);
      rawId = latest.id;
      action = "unchanged";
    } else {
      if (latest) {
        db.prepare(`UPDATE raw_revision SET superseded_at = ? WHERE id = ?`).run(ingestedAt, latest.id);
      }
      rawId = Number(
        db.prepare(
          `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, ingested_at, response_digest, payload, request_ms, license_version, unit_raw, last_checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          spec.reg.id, spec.instrumentId, spec.domain,
          // event_at：quote=就绪时刻（带偏移 ISO）；daily-kline=窗口末业务日（日终口径，05 条款 3）
          spec.rawEventAt,
          ingestedAt, rawDigest, rawPayload, spec.latencyMs,
          null, // license_version：entitlement unknown，不虚造
          JSON.stringify(spec.domain === "quote" ? { price: "元", pct: "pct-乘百", volume: "股", amount: "元" } : { price: "元", volume: "股", amount: "元" }),
          nowIso(),
        ).lastInsertRowid,
      );
      action = latest ? "superseded" : "inserted";
    }

    // ---- clean_revision：std 载荷 + provenance 五要素 + 业务校验隔离 ----
    let isolatedCount = 0;
    let cleanRowCount = 0;
    let lastCleanId: number | undefined;
    for (const r of spec.rows) {
      for (const clean of spec.toCleanRows(r)) {
        const eventAt = spec.eventAtOf(r);
        const provenance: PayloadStdProvenance = {
          provider: IFIND_PROVIDER,
          adapterVersion: spec.reg.adapter_version,
          endpoint: spec.endpoint,
          requestId: spec.envelope.meta?.request_id ?? null,
          ingestedAt,
        };
        const payloadStd = JSON.stringify({
          provenance,
          rows: [{
            eventAt,
            instrumentId: clean.instrumentId,
            std: clean.std,
            unitStd: clean.unitStd,
            valid: clean.valid,
            invalidReason: clean.invalidReason ?? null,
          }],
        });
        const isolated = clean.valid ? 0 : 1;
        if (isolated) isolatedCount++;
        else cleanRowCount++;
        lastCleanId = Number(
          db.prepare(
            `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks, isolated, isolation_reason)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            rawId,
            "hithink-1b-v1", // transform_version：本期清洗实现版本
            clean.unitStd,
            payloadStd,
            JSON.stringify({ businessValidation: clean.valid ? "pass" : "fail", checkedAt: ingestedAt }),
            isolated,
            clean.invalidReason ?? null,
          ).lastInsertRowid,
        );
      }
    }

    // ---- source_check_log：parseable（信封可解析）+ quality（校验全过）两行 ----
    const parseableOk = spec.envelope.ok === true;
    db.prepare(
      `INSERT INTO source_check_log (source_id, checked_at, check_type, result, detail, latency_ms) VALUES (?, ?, 'parseable', ?, ?, ?)`,
    ).run(spec.reg.id, ingestedAt, parseableOk ? "pass" : "fail", `endpoint=${spec.endpoint} rows=${spec.rows.length}`, spec.latencyMs);
    const qualityOk = isolatedCount === 0;
    db.prepare(
      `INSERT INTO source_check_log (source_id, checked_at, check_type, result, detail, latency_ms) VALUES (?, ?, 'quality', ?, ?, ?)`,
    ).run(spec.reg.id, ingestedAt, qualityOk ? "pass" : "fail", `isolated=${isolatedCount}/${spec.rows.length}`, spec.latencyMs);
    // accessible 行由调用成功路径补（本函数只负责成功面；失败面在 catch 落 accessible fail）

    return {
      ok: true,
      degraded: false,
      sourceId: spec.reg.id,
      rawRevisionId: rawId,
      cleanRevisionId: lastCleanId,
      revisionAction: action,
      isolatedCount,
      cleanRowCount,
    };
  });

  const result = tx();
  // 成功路径补 accessible pass（与失败面 catch 的 accessible fail 同表同语义）
  result.checkLogId = writeCheckLog(db, spec.reg.id, "accessible", "pass", `endpoint=${spec.endpoint} argv=${spec.argv.join(" ")}`, spec.latencyMs, nowIso());
  return result;
}

function writeCheckLog(
  db: Database.Database,
  sourceId: number,
  checkType: "accessible" | "parseable" | "fresh" | "quality",
  result: "pass" | "fail" | "unknown",
  detail: string,
  latencyMs: number | null,
  checkedAt: string,
): number {
  return Number(
    db.prepare(
      `INSERT INTO source_check_log (source_id, checked_at, check_type, result, detail, latency_ms) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sourceId, checkedAt, checkType, result, detail.slice(0, 500), latencyMs).lastInsertRowid,
  );
}

export { stableJson };
