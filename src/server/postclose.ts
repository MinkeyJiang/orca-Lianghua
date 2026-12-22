/**
 * M8 盘后推送（v2阶段3批3c）
 * ================================
 * 盘后速递：扫描汇总 → 看板内通知（非外部 IM）。
 *
 * 内容组装（全部显式标注，不虚造）：
 * - 日期头 + 四档建议计数（复用 advice.buildAdvice 的 summary）；
 * - 强买/卖出明细（code + lookupName 名称 + 理由；强买带 riskFlags 标注，
 *   风控降级显式「风控降级」标注）；
 * - 异动摘要（当日 anomaly 计数 + 按类型小计；无事件 → 「无异动」）；
 * - 信号总数（当日 scan_results 计数）+ 跟踪摘要（trackerSummary：
 *   total / 已回填 / T+1 胜率，样本不足显式说明）；
 * - 当日无扫描数据 → 显式「今日无扫描数据」段落。
 *
 * 存储与去重：
 * - push_messages 表（migrations v7），UNIQUE(date) 一日一快照；
 * - 内容物化：body 在发送时生成并落库，随后续数据变化不再更新；
 * - 定时路径 maybeGeneratePostclosePush：同 date 已有快照 → 跳过；内部吞异常，
 *   推送生成失败绝不影响扫描主链路；
 * - 手动路径 generateAndStorePush({force:true})：重建当日快照（upsert + 重置未读）。
 */

import { getDb } from "./db.js";
import { beijingToday } from "./signals.js";
import { buildAdvice, lookupName } from "./advice.js";
import { listAnomalies, type AnomalyKind } from "./anomaly.js";
import { trackerSummary } from "./signal-tracker.js";
import { getScanResults } from "./scan.js";

/** push_messages 一行 */
export interface PushRow {
  id: number;
  date: string;
  title: string;
  body: string;
  sentAt: string;
  read: boolean;
}

/** 生成结果状态：created=新建 / replaced=手动重建 / skipped=当日已有（定时路径跳过） */
export type PushGenerateStatus = "created" | "replaced" | "skipped";

/** 异动四类（小计顺序固定） */
const ANOMALY_KINDS: AnomalyKind[] = ["拉升", "放量", "封板", "开板"];

const fmtPct = (n: number): string => `${Math.round(n * 100) / 100}%`;

// ---------------------------------------------------------------------------
// 内容组装（纯文本 body，发送时快照）
// ---------------------------------------------------------------------------

/**
 * 组装盘后速递内容（title + 纯文本 body）。
 * 各数据节独立 try/catch：某一节失败 → 该节显式「数据不可用」标注，不影响其余节。
 */
export async function buildPostcloseContent(date: string): Promise<{ title: string; body: string }> {
  const title = `盘后速递 · ${date}`;
  const lines: string[] = [];

  // ---- 1) 当日扫描数据存在性（显式「今日无扫描数据」，不编造） ----
  const scanCount = getScanResults(date).length;
  if (scanCount === 0) {
    lines.push("今日无扫描数据。");
    lines.push("");
    lines.push("说明：当日未产生盘后扫描结果（非交易日或扫描未运行），建议计数/信号统计均空，不另行编造。");
    return { title, body: lines.join("\n") };
  }

  // ---- 2) 四档建议计数 + 强买/卖出明细（复用 advice.buildAdvice；T04 gate 后强买=被放行条目） ----
  lines.push(`【持仓建议】（信号 ${scanCount} 条）`);
  try {
    const advice = await buildAdvice(date);
    const s = advice.summary;
    lines.push(`强买 ${s.强买} / 持有 ${s.持有} / 减持 ${s.减持} / 卖出 ${s.卖出}`);
    const strong = advice.items.filter((it) => it.advice === "强买");
    const sells = advice.items.filter((it) => it.advice === "卖出");
    if (strong.length > 0) {
      lines.push("");
      lines.push("强买明细：");
      for (const it of strong) {
        const name = it.name && it.name !== it.code ? `${it.name}（${it.code}）` : it.code;
        const flags: string[] = [];
        if (it.riskFlags && it.riskFlags.length > 0) {
          for (const f of it.riskFlags) {
            if (f.status === "triggered") flags.push(`风控触发:${f.rule}`);
            else if (f.status === "skipped" || f.missingData) flags.push(`风控数据缺失:${f.rule}`);
          }
        }
        const flagStr = flags.length > 0 ? ` [${flags.join("; ")}]` : "";
        lines.push(`- ${name} ${it.reasons.join("；")}${flagStr}`);
      }
    }
    if (sells.length > 0) {
      lines.push("");
      lines.push("卖出明细：");
      for (const it of sells) {
        const name = it.name && it.name !== it.code ? `${it.name}（${it.code}）` : it.code;
        lines.push(`- ${name} ${it.reasons.join("；")}`);
      }
    }
  } catch (err) {
    lines.push(`建议数据不可用（${(err as Error).message ?? err}），不编造。`);
  }

  // ---- 3) 异动摘要（当日计数 + 按类型小计；无事件 →「无异动」） ----
  lines.push("");
  lines.push("【异动摘要】");
  try {
    const anom = listAnomalies(date);
    if (anom.count === 0) {
      lines.push("无异动");
    } else {
      const sub = ANOMALY_KINDS.map((k) => {
        const n = anom.events.filter((e) => e.kind === k).length;
        return `${k} ${n}`;
      }).join(" / ");
      lines.push(`共 ${anom.count} 条（${sub}）`);
    }
    // 异动流仅保留当日：非当日日期显式说明，不虚造历史
    const today = beijingToday();
    if (date !== today) lines.push("说明：异动事件仅保留当日，历史日期无法回溯。");
  } catch (err) {
    lines.push(`异动数据不可用（${(err as Error).message ?? err}），不编造。`);
  }

  // ---- 4) 信号跟踪摘要（total/已回填/T+1 胜率；样本不足显式说明） ----
  lines.push("");
  lines.push("【信号跟踪】");
  try {
    const ts = trackerSummary(date);
    const t1Rate = ts.t1WinRate != null ? `${fmtPct(ts.t1WinRate)}` : "样本不足";
    lines.push(`跟踪 ${ts.total} 条（跟踪中 ${ts.tracking} / 已完成 ${ts.done}），T+1 已回填 ${ts.t1Filled} 条，T+1 胜率 ${t1Rate}。`);
    lines.push(ts.note);
  } catch (err) {
    lines.push(`跟踪数据不可用（${(err as Error).message ?? err}），不编造。`);
  }

  return { title, body: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// 生成 + 存储（去重 / 强制重建）
// ---------------------------------------------------------------------------

/** 当日是否已有快照 */
function existingPush(date: string): { id: number } | undefined {
  return getDb().prepare("SELECT id FROM push_messages WHERE date = ?").get(date) as
    | { id: number }
    | undefined;
}

/**
 * 盘后速递按批次+事件认领（T03-B）：不再「同日有通知就跳过」的粗粒度——
 * 同日新批次（新 job）新事件可发；同批次（同 jobId 集合）重复认领不重发。
 * 认领记录用 outbox（topic='scan_signal'，event_id=postclose:<date>:<jobId 集合>）。
 * 返回 claimed=true 表示本次生成新通知；false 表示已认领过（幂等）。
 */
export async function claimPostcloseForJobs(
  date: string,
  jobIds: number[],
): Promise<{ claimed: boolean; eventId: string }> {
  const db = getDb();
  const eventId = `postclose:${date}:${[...jobIds].sort((a, b) => a - b).join(",")}`;
  const existing = db.prepare("SELECT 1 AS x FROM outbox WHERE event_id = ?").get(eventId);
  if (existing) return { claimed: false, eventId };
  const now = new Date().toISOString();
  // 生成并存储推送（同日已有快照则 replaced/created 语义照旧）；outbox 记录认领
  await generateAndStorePush(date, { force: false });
  db.prepare(
    `INSERT INTO outbox (event_id, topic, payload_json, status, created_at, sent_at)
     VALUES (?, 'scan_signal', ?, 'sent', ?, ?)`,
  ).run(eventId, JSON.stringify({ date, jobIds }), now, now);
  return { claimed: true, eventId };
}

/**
 * 生成并存储盘后推送。
 * - force=false（定时路径）：同 date 已有快照 → skipped（内容物化不重算）；
 * - force=true（手动路径）：重建快照（upsert + sent_at + 重置未读）→ replaced/created。
 */
export async function generateAndStorePush(
  date: string,
  { force = false }: { force?: boolean } = {},
): Promise<{ status: PushGenerateStatus; id: number | null }> {
  if (!force && existingPush(date)) return { status: "skipped", id: null };

  const { title, body } = await buildPostcloseContent(date);
  const sentAt = new Date().toISOString();
  const db = getDb();
  const existing = existingPush(date);
  if (existing) {
    // 手动重建：内容物化覆盖（新快照取代旧内容），重置为未读
    db.prepare(
      `UPDATE push_messages SET title = ?, body = ?, sent_at = ?, read = 0 WHERE id = ?`,
    ).run(title, body, sentAt, existing.id);
    return { status: "replaced", id: existing.id };
  }
  const res = db
    .prepare(
      `INSERT INTO push_messages (date, title, body, sent_at, read) VALUES (?, ?, ?, ?, 0)`,
    )
    .run(date, title, body, sentAt);
  return { status: "created", id: Number(res.lastInsertRowid) };
}

/**
 * 定时路径入口（扫描完成后调用）：同日去重；内部吞异常+日志，绝不抛出。
 * 推送生成失败不影响扫描主链路。
 */
export async function maybeGeneratePostclosePush(date: string): Promise<void> {
  try {
    const r = await generateAndStorePush(date);
    if (r.status === "created") console.log(`[postclose] 盘后速递已生成：${date}（id=${r.id}）`);
  } catch (err) {
    console.error(`[postclose] 盘后推送生成失败（不影响扫描主链路）：${date} ${(err as Error).message ?? err}`);
  }
}

// ---------------------------------------------------------------------------
// 查询 / 已读
// ---------------------------------------------------------------------------

function toRow(r: {
  id: number;
  date: string;
  title: string;
  body: string;
  sent_at: string;
  read: number;
}): PushRow {
  return {
    id: r.id,
    date: r.date,
    title: r.title,
    body: r.body,
    sentAt: r.sent_at,
    read: r.read === 1,
  };
}

/** 历史推送列表（新的在前；limit 裁剪 1~100，默认 20） */
export function listPushMessages(limit?: number): PushRow[] {
  const raw = Number(limit);
  const lim = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 100) : 20;
  const rows = getDb()
    .prepare("SELECT id, date, title, body, sent_at, read FROM push_messages ORDER BY date DESC, id DESC LIMIT ?")
    .all(lim) as Parameters<typeof toRow>[0][];
  return rows.map(toRow);
}

/** 最新一条（无推送返回 null；附带 unread 标记便于前端免查列表） */
export function latestPushMessage(): { push: PushRow | null; unread: boolean } {
  const rows = listPushMessages(1);
  return { push: rows[0] ?? null, unread: rows[0] ? !rows[0].read : false };
}

/** 标记已读：id 指定单条；不带 id 全部标记。返回受影响行数。 */
export function markPushRead(id?: number): number {
  if (id != null && Number.isFinite(id)) {
    return getDb().prepare("UPDATE push_messages SET read = 1 WHERE id = ?").run(Number(id)).changes;
  }
  return getDb().prepare("UPDATE push_messages SET read = 1 WHERE read = 0").run().changes;
}

/** 测试钩子：清空推送表 */
export function resetPushForTest(): void {
  getDb().prepare("DELETE FROM push_messages").run();
}
