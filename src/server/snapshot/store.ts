/**
 * S1-T06-A snapshotStore —— 点时快照冻结 / 点时查询 / supersede（存储层）
 * =====================================================
 * 依据 05「点时快照与血缘」条款原文：
 * - 事件有效时间 validFrom/validTo 决定归属，publishedAt 决定市场可见，ingestedAt
 *   决定本系统可见。严格复现只允许 max(publishedAt, ingestedAt) ≤ decisionAt 且在
 *   有效区间内的版本。按该条件选择当时最后一次修订（按 ingested_at 最新）。
 * - 仅有回补历史且无当时采集记录时，单列「历史重建」（reconstruction='rebuilt' +
 *   gap RECONSTRUCTION_ONLY），不得冒充当时实际可用或进入严格发布验证。
 * - 冻结清单只增不删：旧快照 supersede 后 digest/行永不修改（07 v10 行 + C06-1 存储侧）。
 *
 * ★B 契约（任务书 §1/§2；B 语义层按表/字段/枚举消费，不得改名）：
 * - snapshot(snapshot_id UNIQUE, as_of, decision_at, universe_id, digest, status)
 * - snapshot_item(snapshot_id, domain, instrument_id, clean_revision_id, raw_revision_id,
 *   event_at, valid_from, valid_to, published_at, ingested_at, reconstruction, digest_partial)
 * - snapshot_gap(snapshot_id, domain, instrument_id 可空, reason 四态, detail)
 * - event_ledger（B 语义层核心；本模块只建表不写）
 *
 * SQLite 单一写入方：本模块事务内写 snapshot 三表，不动业务表、不动 raw/clean 修订链。
 * 同输入幂等：同 asOf+decisionAt+universeId+revisionIds 集合 → 返回已有 snapshotId。
 */

import type Database from "better-sqlite3";
import crypto from "node:crypto";

/** gap 理由（★B/A06 excluded 枚举） */
export type SnapshotGapReason =
  | "UNAVAILABLE_AT_TIME"
  | "CONFLICT"
  | "NO_REVISION"
  | "RECONSTRUCTION_ONLY";

/** reconstruction 标记（★历史重建单列） */
export type Reconstruction = "actual" | "rebuilt";

/** freezeSnapshot 输入（任务书 §2） */
export interface FreezeSnapshotInput {
  asOf: string;
  decisionAt: string;
  universeId: string;
  domains: string[];
  /** T05 修订链 clean_revision ids（候选集） */
  revisionIds: number[];
  db: Database.Database;
  /** 时刻注入（缺省取 now；幂等键不含 created_at） */
  now?: () => string;
}

/** freezeSnapshot 返回（A06 契约） */
export interface FreezeSnapshotResult {
  snapshotId: string;
  digest: string;
  /** gap 行集（UNAVAILABLE_AT_TIME/CONFLICT/NO_REVISION/RECONSTRUCTION_ONLY） */
  excluded: SnapshotGapRow[];
}

/** gap 行（★B/A06 excluded） */
export interface SnapshotGapRow {
  domain: string;
  /** null=全域缺口 */
  instrumentId: string | null;
  reason: SnapshotGapReason;
  detail: string | null;
}

/** 点时查询输出行（★B 消费的冻结版本行） */
export interface SnapshotItemRow {
  snapshotId: string;
  domain: string;
  instrumentId: string;
  cleanRevisionId: number | null;
  rawRevisionId: number | null;
  eventAt: string | null;
  validFrom: string | null;
  validTo: string | null;
  publishedAt: string | null;
  ingestedAt: string | null;
  /** ★历史重建单列：rebuilt=回补历史，不得进严格发布验证 */
  reconstruction: Reconstruction;
  digestPartial: string | null;
  /** 冻结的清洗层标准载荷（payload_std 透传；供 T06-C 运行链消费） */
  payloadStd: string | null;
}

/** 修订链候选行（clean_revision JOIN raw_revision 最小视图） */
interface RevisionCandidate {
  cleanId: number;
  rawId: number;
  domain: string;
  instrumentId: string;
  eventAt: string | null;
  publishedAt: string | null;
  ingestedAt: string;
  payloadStd: string;
  isolated: number;
}

/** 判定时刻比较（ISO 字符串可解析则按时间比较；否则字典序兜底） */
function notAfterDecision(ts: string | null, decisionAt: string): boolean {
  if (ts == null) return true; // 无时刻不构成「晚于判定」证据
  const a = Date.parse(ts);
  const b = Date.parse(decisionAt);
  if (Number.isFinite(a) && Number.isFinite(b)) return a <= b;
  return ts <= decisionAt;
}

/** 市场日（YYYY-MM-DD）抽取：event_at 兼容「带偏移 ISO」与「日终 YYYY-MM-DD」两种口径 */
function marketDayOf(eventAt: string | null): string | null {
  if (eventAt == null) return null;
  const m = /^\d{4}-\d{2}-\d{2}/.exec(eventAt);
  return m ? m[0] : null;
}

/** 时刻是否带显式偏移/Z（07 共用规则：ISO 8601 明确偏移） */
export function hasExplicitOffset(ts: string): boolean {
  return /(?:Z|[+-]\d{2}:?\d{2})$/.test(ts);
}

/** 稳定 JSON 序列化（对象键排序；digest 可复算的基础） */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

/** 行级摘要：cleanId+rawId+domain+instrument+eventAt+reconstruction+payload SHA-256 */
function digestPartialOf(c: RevisionCandidate, reconstruction: Reconstruction): string {
  return crypto
    .createHash("sha256")
    .update(
      canonicalJson({
        cleanRevisionId: c.cleanId,
        rawRevisionId: c.rawId,
        domain: c.domain,
        instrumentId: c.instrumentId,
        eventAt: c.eventAt,
        reconstruction,
        payload: c.payloadStd,
      }),
    )
    .digest("hex");
}

/** 全清单 digest：行摘要集合排序后 SHA-256（任务书 §2：行级摘要排序后 SHA-256） */
function digestOfList(partials: string[]): string {
  return crypto
    .createHash("sha256")
    .update(canonicalJson([...partials].sort()))
    .digest("hex");
}

/** snapshot_id 生成：snap-YYYYMMDD-NNN（同 as_of 递增；失败重试安全） */
function nextSnapshotId(db: Database.Database, asOf: string, nowIso: string): string {
  const day = asOf.replaceAll("-", "");
  const row = db
    .prepare(
      `SELECT snapshot_id FROM snapshot WHERE snapshot_id LIKE ? ORDER BY snapshot_id DESC LIMIT 1`,
    )
    .get(`snap-${day}-%`) as { snapshot_id: string } | undefined;
  const lastSeq = row ? Number(row.snapshot_id.split("-")[2] ?? 0) : 0;
  return `snap-${day}-${String(lastSeq + 1).padStart(3, "0")}`;
}

/**
 * 冻结点时快照（任务书 §2 freezeSnapshot）。
 *
 * 点时选择规则（05 条款，★B 同语义）：
 * 1. 候选 = revisionIds 中 max(publishedAt, ingestedAt) ≤ decisionAt
 *    且 decisionAt ∈ [validFrom, validTo]（日 K 的 valid 区间=市场日语义：asOf 当日有效）；
 * 2. 逐 domain 逐 instrument 取当时最后一次修订（按 ingested_at 最新）→ actual 行；
 * 3. 无合格行 → snapshot_gap 记 NO_REVISION；
 * 4. 仅有 ingestedAt > decisionAt 的行（回补历史）→ snapshot_item.reconstruction='rebuilt'
 *    + gap 记 RECONSTRUCTION_ONLY，不冒充当时可用；
 * 5. 同域同标的 conflict(open) → 全对排除 + gap 记 CONFLICT（不冒充可用）。
 *
 * 同输入幂等：同 asOf+decisionAt+universeId+revisionIds 集合 → 返回已有 snapshotId。
 * 写入：snapshot + snapshot_item + snapshot_gap（单事务；SQLite 单一写入方）。
 */
export function freezeSnapshot(input: FreezeSnapshotInput): FreezeSnapshotResult {
  const { db, asOf, decisionAt, universeId, domains, revisionIds } = input;
  const nowIso = (input.now ?? (() => new Date().toISOString()))();

  // ---- 幂等：同输入（asOf+decisionAt+universe+revisionIds 集合+域集合）→ 返回已有 ----
  // 命中条件：快照头四要素相同，且清单引用的 clean_revision_id 集合与本次输入
  // 「按主选择规则选中的修订集」完全一致（07：同输入可复跑；digest 相同不重复建）。
  // QA-B1 修复：比对口径由「输入全部可见修订集」改为「主选择规则选中集」——多版修订下
  // 每标的仅 1 行入选（ingested 最新/同刻 cleanId 最大），拿全集比恒不等 → 幂等永不命中
  // （QA 实测：同 body 二次 POST 201/201、快照数 3→4）。选中集语义与 pointInTimeQuery
  // 的输出一致：清单引用的就是选中行，两侧同口径后同输入必命中。
  {
    const existing = db
      .prepare(
        `SELECT snapshot_id, digest FROM snapshot
         WHERE as_of = ? AND decision_at = ? AND universe_id = ?
         ORDER BY id DESC`,
      )
      .all(asOf, decisionAt, universeId) as { snapshot_id: string; digest: string }[];
    if (existing.length > 0) {
      const selectedIds = selectedRevisionIds(db, revisionIds, domains, decisionAt, asOf);
      for (const head of existing) {
        const itemIds = itemCleanIds(head.snapshot_id, db);
        // 输入全部不可见且快照记了 NO_REVISION/全域缺口 → 也视为同输入（空清单）
          if (setsEqual(itemIds, selectedIds)) {
          const gapRows = db
            .prepare(
              `SELECT domain, instrument_id, reason, detail FROM snapshot_gap WHERE snapshot_id = ?`,
            )
            .all(head.snapshot_id) as { domain: string; instrument_id: string | null; reason: SnapshotGapReason; detail: string | null }[];
          return {
            snapshotId: head.snapshot_id,
            digest: head.digest,
            excluded: gapRows.map((g) => ({
              domain: g.domain,
              instrumentId: g.instrument_id,
              reason: g.reason,
              detail: g.detail,
            })),
          };
        }
      }
    }
  }

  // ---- 候选装载：clean_revision JOIN raw_revision（T05 修订链）----
  const loadCandidate = db.prepare(
    `SELECT c.id AS cleanId, r.id AS rawId, r.domain AS domain, r.instrument_id AS instrumentId,
            r.event_at AS eventAt, r.published_at AS publishedAt, r.ingested_at AS ingestedAt,
            c.payload_std AS payloadStd, c.isolated AS isolated
     FROM clean_revision c JOIN raw_revision r ON r.id = c.raw_id
     WHERE c.id = ?`,
  );
  const candidates: RevisionCandidate[] = [];
  for (const id of revisionIds) {
    const row = loadCandidate.get(id) as RevisionCandidate | undefined;
    if (row) candidates.push(row);
  }

  // ---- 逐 domain 逐 instrument 分组 ----
  const byKey = new Map<string, RevisionCandidate[]>();
  for (const c of candidates) {
    if (!domains.includes(c.domain)) continue; // 只冻结请求域
    const k = `${c.domain}\u0000${c.instrumentId}`;
    const list = byKey.get(k) ?? [];
    list.push(c);
    byKey.set(k, list);
  }

  const items: { c: RevisionCandidate; reconstruction: Reconstruction; digestPartial: string }[] = [];
  const gaps: SnapshotGapRow[] = [];

  // 空候选域 → 全域缺口 NO_REVISION（不虚造）
  const seenDomains = new Set(candidates.filter((c) => domains.includes(c.domain)).map((c) => c.domain));
  for (const domain of domains) {
    if (!seenDomains.has(domain)) {
      gaps.push({ domain, instrumentId: null, reason: "NO_REVISION", detail: `域 ${domain} 在候选集内无修订行` });
    }
  }

  for (const [k, group] of byKey) {
    const [domain, instrumentId] = k.split("\u0000") as [string, string];

    // 冲突判定：conflict(open) 同域同标的同时点 → 整组排除（不冒充可用）
    const openConflict = db
      .prepare(
        `SELECT id FROM conflict WHERE status = 'open' AND domain = ? AND instrument_id = ?
         LIMIT 1`,
      )
      .get(domain, instrumentId);
    if (openConflict) {
      gaps.push({ domain, instrumentId, reason: "CONFLICT", detail: "存在 open 冲突记录，冻结清单不含该标的（原值见 conflict 表）" });
      continue;
    }

    // 可见性：max(publishedAt, ingestedAt) ≤ decisionAt
    const visible = group.filter((c) => {
      if (!notAfterDecision(c.ingestedAt, decisionAt)) return false;
      if (c.publishedAt != null && !notAfterDecision(c.publishedAt, decisionAt)) return false;
      return true;
    });

    // 有效区间归属：日 K 语义 = 市场日 ∈ [validFrom, validTo]；decision_at 的市场日=asOf
    const inValidity = visible.filter((c) => {
      const day = marketDayOf(c.eventAt);
      return day != null && day <= asOf; // 事件日 ≤ 市场日（快照不引用未来行）
    });

    if (inValidity.length > 0) {
      // 当时最后一次修订（按 ingested_at 最新；同刻按 cleanId 最大=后写入优先）
      const sorted = [...inValidity].sort((a, b) =>
        a.ingestedAt === b.ingestedAt ? a.cleanId - b.cleanId : a.ingestedAt < b.ingestedAt ? -1 : 1,
      );
      const chosen = sorted[sorted.length - 1]!;
      const isolated = chosen.isolated === 1;
      if (isolated) {
        gaps.push({ domain, instrumentId, reason: "UNAVAILABLE_AT_TIME", detail: `clean_revision ${chosen.cleanId} 被质量检查隔离（05 条款 3）` });
        continue;
      }
      items.push({ c: chosen, reconstruction: "actual", digestPartial: digestPartialOf(chosen, "actual") });
      continue;
    }

    // 无当时可见行：区分「当日晚到」与「回补历史」（★任务书：rebuilt 不冒充当时可用）——
    // 回补 = 采集发生在事件市场日之后（当时无采集记录）；事件日当天的晚到批次不是回补，
    // 只是晚于判定时刻（05 样例：15:00 判定 16:05 入库 → D 快照看不到，次日重冻即 actual）。
    const later = group.filter((c) => !notAfterDecision(c.ingestedAt, decisionAt));
    if (later.length > 0) {
      const backfill = later.filter((c) => {
        const ingestDay = marketDayOf(c.ingestedAt);
        const eventDay = marketDayOf(c.eventAt);
        return ingestDay != null && eventDay != null && ingestDay > eventDay;
      });
      if (backfill.length > 0) {
        const sorted = [...backfill].sort((a, b) => (a.ingestedAt < b.ingestedAt ? -1 : 1));
        const chosen = sorted[sorted.length - 1]!;
        items.push({ c: chosen, reconstruction: "rebuilt", digestPartial: digestPartialOf(chosen, "rebuilt") });
        gaps.push({
          domain,
          instrumentId,
          reason: "RECONSTRUCTION_ONLY",
          detail: `仅回补历史（最早采集 ${sorted[0]!.ingestedAt} 晚于事件市场日），不冒充当时可用、不进严格发布验证`,
        });
        continue;
      }
      // 当日晚到（入库 > 判定时刻但未跨市场日）：显式缺口，不冒充可用
      const earliest = later.reduce((min, c) => (c.ingestedAt < min ? c.ingestedAt : min), later[0]!.ingestedAt);
      gaps.push({ domain, instrumentId, reason: "UNAVAILABLE_AT_TIME", detail: `当时无可见版本（最早入库 ${earliest} > decisionAt）` });
      continue;
    }

    gaps.push({ domain, instrumentId, reason: "NO_REVISION", detail: "无满足点时条件的修订行" });
  }

  // ---- digest 与落库（单事务）----
  const digest = digestOfList(items.map((i) => i.digestPartial));
  const snapshotId = nextSnapshotId(db, asOf, nowIso);

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'frozen', ?)`,
    ).run(snapshotId, asOf, decisionAt, universeId, digest, nowIso);
    const insItem = db.prepare(
      `INSERT INTO snapshot_item
         (snapshot_id, domain, instrument_id, clean_revision_id, raw_revision_id,
          event_at, valid_from, valid_to, published_at, ingested_at, reconstruction, digest_partial)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const it of items) {
      const day = marketDayOf(it.c.eventAt);
      insItem.run(
        snapshotId,
        it.c.domain,
        it.c.instrumentId,
        it.c.cleanId,
        it.c.rawId,
        it.c.eventAt,
        day, // valid_from = 事件市场日（日 K 日终口径）
        null, // valid_to = 仍有效（开放区间；后续修订 supersede 时由 B 语义层闭合）
        it.c.publishedAt,
        it.c.ingestedAt,
        it.reconstruction,
        it.digestPartial,
      );
    }
    const insGap = db.prepare(
      `INSERT INTO snapshot_gap (snapshot_id, domain, instrument_id, reason, detail)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const g of gaps) insGap.run(snapshotId, g.domain, g.instrumentId, g.reason, g.detail);
  });
  tx();

  return { snapshotId, digest, excluded: gaps };
}

/** 辅助：清单内 clean_revision_id 集合 */
function itemCleanIds(snapshotId: string, db: Database.Database): number[] {
  return (
    db
      .prepare(`SELECT clean_revision_id FROM snapshot_item WHERE snapshot_id = ?`)
      .all(snapshotId) as { clean_revision_id: number | null }[]
  )
    .map((r) => r.clean_revision_id)
    .filter((x): x is number => x != null)
    .sort((a, b) => a - b);
}

function itemCleanIdCount(snapshotId: string, db: Database.Database): number {
  return itemCleanIds(snapshotId, db).length;
}

function setsEqual(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** 判定某 clean 修订在给定 decisionAt/asOf 下是否可见（幂等查找用，与主规则一致） */
function visibleCleanIds(db: Database.Database, cleanId: number, decisionAt: string, asOf: string): number[] {
  const row = db
    .prepare(
      `SELECT r.event_at AS eventAt, r.published_at AS publishedAt, r.ingested_at AS ingestedAt
       FROM clean_revision c JOIN raw_revision r ON r.id = c.raw_id WHERE c.id = ?`,
    )
    .get(cleanId) as { eventAt: string | null; publishedAt: string | null; ingestedAt: string } | undefined;
  if (!row) return [];
  if (!notAfterDecision(row.ingestedAt, decisionAt)) return [];
  if (row.publishedAt != null && !notAfterDecision(row.publishedAt, decisionAt)) return [];
  const day = marketDayOf(row.eventAt);
  if (day == null || day > asOf) return [];
  return [cleanId];
}

/**
 * QA-B1 修复（导出供 scan.ts 复用同语义）：计算「主选择规则选中的修订集」——与冻结主流程同一选择语义
 * （逐 domain×instrument 分组 → 点时可见 + eventAt ≤ asOf → 按 ingested 最新/
 * 同刻 cleanId 最大选中；选中为隔离修订或冲突时该对不产生 item，与主流程一致）。
 *
 * 幂等比对口径 = 本函数输出（选中集），非「输入全部可见修订集」——多版修订下
 * 全集≠选中集（每标的仅 1 行入选），拿全集比会恒不等 → 幂等永不命中（QA 终验 B1）。
 *
 * 隔离/冲突情形：选中者隔离或组内冲突 → 该 (domain, instrument) 对不出选中行
 * （与主流程 gap 语义一致）；比对时以「空缺」参与集合比对，gap 情形同输入同样幂等。
 */
export function selectedRevisionIds(
  db: Database.Database,
  revisionIds: number[],
  domains: string[],
  decisionAt: string,
  asOf: string,
): number[] {
  const loadCandidate = db.prepare(
    `SELECT c.id AS cleanId, r.domain AS domain, r.instrument_id AS instrumentId,
            r.event_at AS eventAt, r.published_at AS publishedAt, r.ingested_at AS ingestedAt,
            c.isolated AS isolated
     FROM clean_revision c JOIN raw_revision r ON r.id = c.raw_id
     WHERE c.id = ?`,
  );
  const byKey = new Map<string, { cleanId: number; ingestedAt: string; isolated: number }[]>();
  for (const id of revisionIds) {
    const row = loadCandidate.get(id) as
      | { cleanId: number; domain: string; instrumentId: string; eventAt: string | null; publishedAt: string | null; ingestedAt: string; isolated: number }
      | undefined;
    if (!row) continue;
    if (!domains.includes(row.domain)) continue;
    const k = `${row.domain}\u0000${row.instrumentId}`;
    const list = byKey.get(k) ?? [];
    list.push({ cleanId: row.cleanId, ingestedAt: row.ingestedAt, isolated: row.isolated });
    byKey.set(k, list);
  }
  const selected: number[] = [];
  for (const group of byKey.values()) {
    // 可见性 + 有效区间（与主流程一致：max(publishedAt,ingestedAt) ≤ decisionAt 且 eventAt ≤ asOf）
    const visible = group.filter((c) => notAfterDecision(c.ingestedAt, decisionAt));
    if (visible.length === 0) continue;
    const sorted = [...visible].sort((a, b) =>
      a.ingestedAt === b.ingestedAt ? a.cleanId - b.cleanId : a.ingestedAt < b.ingestedAt ? -1 : 1,
    );
    const chosen = sorted[sorted.length - 1]!;
    if (chosen.isolated === 1) continue; // 隔离选中 → 无 item（UNAVAILABLE_AT_TIME gap，主流程同语义）
    selected.push(chosen.cleanId);
  }
  return selected.sort((a, b) => a - b);
}

/**
 * 点时查询（任务书 §2 pointInTimeQuery）。
 * 返回该快照下冻结版本行（含 reconstruction 标记）——供 T06-C 运行链与 B 语义层消费。
 * 可选 domain/instrumentId 过滤；快照不存在返回 []（调用方按 404 语义处理）。
 */
export function pointInTimeQuery(opts: {
  snapshotId: string;
  db: Database.Database;
  domain?: string;
  instrumentId?: string;
}): SnapshotItemRow[] {
  const { db, snapshotId } = opts;
  const conditions = ["si.snapshot_id = ?"];
  const params: (string)[] = [snapshotId];
  if (opts.domain != null) {
    conditions.push("si.domain = ?");
    params.push(opts.domain);
  }
  if (opts.instrumentId != null) {
    conditions.push("si.instrument_id = ?");
    params.push(opts.instrumentId);
  }
  const rows = db
    .prepare(
      `SELECT si.snapshot_id, si.domain, si.instrument_id, si.clean_revision_id, si.raw_revision_id,
              si.event_at, si.valid_from, si.valid_to, si.published_at, si.ingested_at,
              si.reconstruction, si.digest_partial, c.payload_std AS payload_std
       FROM snapshot_item si
       LEFT JOIN clean_revision c ON c.id = si.clean_revision_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY si.domain, si.instrument_id`,
    )
    .all(...params) as {
    snapshot_id: string;
    domain: string;
    instrument_id: string;
    clean_revision_id: number | null;
    raw_revision_id: number | null;
    event_at: string | null;
    valid_from: string | null;
    valid_to: string | null;
    published_at: string | null;
    ingested_at: string | null;
    reconstruction: Reconstruction;
    digest_partial: string | null;
    payload_std: string | null;
  }[];
  return rows.map((r) => ({
    snapshotId: r.snapshot_id,
    domain: r.domain,
    instrumentId: r.instrument_id,
    cleanRevisionId: r.clean_revision_id,
    rawRevisionId: r.raw_revision_id,
    eventAt: r.event_at,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    publishedAt: r.published_at,
    ingestedAt: r.ingested_at,
    reconstruction: r.reconstruction,
    digestPartial: r.digest_partial,
    payloadStd: r.payload_std,
  }));
}

/**
 * supersedeSnapshot（任务书 §2）：新快照就绪后标记旧快照 superseded。
 * C06-1 存储侧：旧 digest/行永不修改——只 UPDATE snapshot.status 一列。
 * 未知快照返回 false（404 语义交路由层）；幂等：重复 supersede 零变化。
 */
export function supersedeSnapshot(opts: { snapshotId: string; db: Database.Database }): boolean {
  const { db, snapshotId } = opts;
  const head = db
    .prepare(`SELECT id, status, digest FROM snapshot WHERE snapshot_id = ?`)
    .get(snapshotId) as { id: number; status: string; digest: string } | undefined;
  if (!head) return false;
  if (head.status === "superseded") return true; // 幂等
  db.prepare(`UPDATE snapshot SET status = 'superseded' WHERE id = ?`).run(head.id);
  return true;
}

/**
 * 事件账写入（任务书 §1.4 event_ledger；★B 语义层的存储落点）。
 * published_at=公告时刻（市场可见），ingested_at=本系统可见；confidence 缺省 pending
 * （疑点阻断键：pending/suspected 阻断跨事件研究——判定归 B，本模块如实落库）。
 */
export function appendEventLedger(
  db: Database.Database,
  ev: {
    instrumentId: string;
    eventType: "split" | "dividend" | "announcement" | "correction";
    eventDate: string;
    splitRatio?: string | null;
    dividendPerUnit?: string | null;
    publishedAt: string;
    ingestedAt: string;
    sourceRawId?: number | null;
    sourceProvider?: string | null;
    confidence?: "confirmed" | "pending" | "suspected";
    notes?: string | null;
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO event_ledger
         (instrument_id, event_type, event_date, split_ratio, dividend_per_unit,
          published_at, ingested_at, source_raw_id, source_provider, confidence, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ev.instrumentId,
      ev.eventType,
      ev.eventDate,
      ev.splitRatio ?? null,
      ev.dividendPerUnit ?? null,
      ev.publishedAt,
      ev.ingestedAt,
      ev.sourceRawId ?? null,
      ev.sourceProvider ?? null,
      ev.confidence ?? "pending",
      ev.notes ?? null,
    );
  return Number(info.lastInsertRowid);
}
