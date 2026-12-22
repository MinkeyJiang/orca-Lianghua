import type { KlineRow, KlineSyncResult, Kline } from "../shared/types.js";
import { HttpError, normalizeCode } from "../shared/codes.js";
import { getDb } from "./db.js";
import { getKlines as fetchKlines } from "./quotes.js";
import { akshare } from "./akshare.js";
import { sharedGateway } from "./gateway/sourceGateway.js";

interface KlineDayRow {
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
  amount: number | null;
}

function rowToKlineRow(r: KlineDayRow): KlineRow {
  return {
    code: r.code,
    date: r.date,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
    source: r.source,
    updatedAt: r.updated_at,
    adjFactor: r.adj_factor ?? null,
    qfqPrice: r.qfq_price ?? null,
    amount: r.amount ?? null,
  };
}

/**
 * adjust 复权参数（批1a）：
 * - none（默认）：原样返回不复权；
 * - qfq：前复权——以最新交易日为基准向后归一，qfq_price 有值直接用，否则按 adj_factor 现算；
 * - hf：后复权——close × adj_factor，上市首日因子 1，历史价不随未来除权变动。
 */
export type KlineAdjust = "none" | "qfq" | "hf";

/** 解析并校验 adjust 参数；非法值返回 null（调用方转 400）。 */
export function parseAdjust(raw: unknown): KlineAdjust | null {
  if (raw == null || raw === "") return "none";
  const s = String(raw).toLowerCase();
  if (s === "none" || s === "qfq" || s === "hf") return s;
  return null;
}

/**
 * 复权归一化约定（批1a，复验后修订）
 * ========================================
 * 后复权（hf）：以上市首日为基准，adj_factor 上市首日 = 1，之后每次除权除息后因子递增。
 *   hf_price = 原始价 × adj_factor。历史价不随未来除权变化，适合回测（收益率序列稳定）。
 *   因子缺失/为 0 的行视为 1（原样）。
 *
 * 前复权（qfq）：以最新交易日为基准向前归一——最新一根 qfq 价 = 原始价，历史一根
 *   qfq 价 = 原始价 × (该日 adj_factor / 最新一根 adj_factor)。等价于把后复权价整体
 *   除以最新因子，使最新价与盘面一致。
 *   qfq_price 列存的是预计算结果（有值直接用）；无值时按上述公式由 adj_factor 现算。
 *   注意：qfq 价随新除权事件整体平移，不适合长期存储，每次取数时以当时最新因子重算。
 *
 * OHLC 一致性：复权必须对一根蜡烛的 open/high/low/close 用同一 ratio 同步换算，
 *   否则蜡烛自相矛盾（high < open 之类）。hf 用该行因子；qfq 缓存命中时用
 *   qfqPrice/close 作为整体比例（保四者同尺度），按因子现算时用 factor/最新因子。
 *   无有效因子的行原样返回（none 分支同）。
 */
export function applyAdjust(
  rows: KlineRow[],
  adjust: KlineAdjust,
): KlineRow[] {
  if (adjust === "none" || rows.length === 0) return rows;

  const usableFactor = (f: number | null | undefined): f is number =>
    f != null && Number.isFinite(f) && f > 0;

  const last = rows[rows.length - 1]!;
  // 最新一根既无 qfq_price 也无有效 adj_factor：无法确定归一化基准，原样返回
  if (!usableFactor(last.adjFactor)) return rows;
  const latestFactor: number = last.adjFactor!;

  return rows.map((r) => {
    if (adjust === "hf") {
      // 后复权：全字段 × 该行 adj_factor（因子缺失/为 0 时视为 1，即原样）
      const f = usableFactor(r.adjFactor) ? r.adjFactor! : 1;
      return scaleRow(r, f);
    }
    // ---- qfq ----
    // 1) 预计算缓存命中：以 qfqPrice/close 为整体比例同步缩放 OHLC（保同一尺度）
    if (r.qfqPrice != null && Number.isFinite(r.qfqPrice) && r.qfqPrice > 0 && r.close > 0) {
      return scaleRow(r, r.qfqPrice / r.close);
    }
    // 2) 按因子现算：ratio = 该日因子 / 最新因子，全字段同比缩放
    if (!usableFactor(r.adjFactor)) return r;
    return scaleRow(r, r.adjFactor! / latestFactor);
  });
}

/** 同一 ratio 同步缩放一根蜡烛的 OHLC，保持蜡烛自洽 */
function scaleRow(r: KlineRow, ratio: number): KlineRow {
  return {
    ...r,
    open: roundPrice(r.open * ratio),
    high: roundPrice(r.high * ratio),
    low: roundPrice(r.low * ratio),
    close: roundPrice(r.close * ratio),
  };
}

function roundPrice(n: number): number {
  return Math.round(n * 10000) / 10000; // 价格保留 4 位小数，避免浮点噪声
}

export function getStoredKlines(code: string, limit = 500): KlineRow[] {
  const norm = normalizeCode(code);
  if (!norm) throw new HttpError(400, `无效的股票代码：${code}`);
  // 先取最近 N 根（date 降序 LIMIT ?），再反转为升序返回，保证契约（升序）不变
  const rows = getDb()
    .prepare("SELECT * FROM kline_day WHERE code = ? ORDER BY date DESC LIMIT ?")
    .all(norm.code, limit) as KlineDayRow[];
  return rows.reverse().map(rowToKlineRow);
}

/**
 * Pull day-K from stock-api and upsert into SQLite (incremental by (code, date)).
 * Rows with the same date are overwritten only when any OHLCV value changed.
 */
/**
 * 批1a收尾（M1）：K线同步成功后拉取同期复权因子并 upsert 到 adj_factor 列。
 * - 因子获取/写入失败不炸K线同步：调用方 try/catch + 日志，因子列保持 NULL（原行为，数据不虚造）；
 * - 因子序列与K线按日期对齐：只有库内已有该 (code, date) 行才写因子（不凭因子造K线行）；
 * - qfq_price 预计算列本批不回填（保持 NULL，取数时按因子现算，理由见 applyAdjust 注释：
 *   qfq 价随新除权事件整体平移，预计算值会随未来除权整体失效，存储无增量价值）；
 * - 拉取窗口：以库内该股最早日期为 start（不带 end，让侧车锚定到最新因子）；
 *   无本地行时跳过（不拉）。
 */
export async function syncAdjustFactors(
  code: string,
): Promise<{ updated: number } | { skipped: string }> {
  const db = getDb();
  const range = db
    .prepare("SELECT MIN(date) AS start, MAX(date) AS end FROM kline_day WHERE code = ?")
    .get(code) as { start: string | null; end: string | null };
  if (!range.start) return { skipped: "no-local-klines" };

  const r = await akshare.fetchFactor(code, { start: range.start });
  if (!r.ok) return { skipped: r.reason };
  if (r.records.length === 0) return { skipped: "no-factor-rows" };

  const byDate = new Map<string, number>();
  for (const rec of r.records) {
    if (rec && typeof rec.date === "string" && Number.isFinite(rec.adjFactor) && rec.adjFactor > 0) {
      byDate.set(rec.date, rec.adjFactor);
    }
  }
  if (byDate.size === 0) return { skipped: "no-valid-factor-rows" };

  const now = new Date().toISOString();
  const updateStmt = db.prepare(
    "UPDATE kline_day SET adj_factor = ?, updated_at = ? WHERE code = ? AND date = ?",
  );
  let updated = 0;
  const tx = db.transaction(() => {
    for (const [date, factor] of byDate) {
      const res = updateStmt.run(factor, now, code, date);
      updated += res.changes;
    }
  });
  tx();
  return { updated };
}

/**
 * K 线 count 上限（Q1 批调整）：
 * - 契约上限 KLINE_MAX_COUNT=1600（src/server/quant/assetType.ts）：腾讯源单次实测硬上限 2001
 *   （count=2000 返 2001 行，2001 起 param error），契约留余量定 1600；
 * - 原值 800（v2 收官口径），同批提升以支撑策略团队 ≥1600 根回测窗口需求。
 */
export const SYNC_KLINES_MAX_COUNT = 1600;

/**
 * T05-C 接线：K 线同步取数包一层 source-gated gateway（tencent-tx/daily-kline 登记行）：
 * - 资格门禁：无登记/权限拒绝/停用 → fail-closed 不打源（同步直接 502 降级，不虚造）；
 * - 预算：登记值 budget_ms=20000 传给网关执行器（deadlineExecWithTimeout）；
 * - 网关=唯一重试负责人（klinesSync 等待上限 25000 ≥ 登记值，E09 对齐）；
 * - 熬断期不打源走降级；成功后补记 quality pass（source_check_log，B 引擎表）。
 * - 网关不可用（未开库/无登记行的单测）→ 回退直连 stock-api（行为兼容）。
 */
async function gwKlineFetch(code: string, count: number): Promise<Kline[] | null> {
  try {
    const gw = sharedGateway();
    const started = Date.now();
    const r = await gw.fetch({
      provider: "tencent-tx",
      domain: "daily-kline",
      instrumentId: code,
      schemaVersion: "kline-sync-v1",
      retries: 0,
      exec: async () => {
        const rows = await fetchKlines(code, { period: "day", count });
        return {
          status: 200,
          ok: true,
          json: async () => rows,
          text: async () => JSON.stringify(rows),
        };
      },
    });
    if (!r.ok) {
      // 失败补记 quality fail（source_check_log；与 B 引擎日志同表，单一写入方不变）
      try {
        const reg = getDb().prepare("SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'").get() as { id: number } | undefined;
        if (reg) {
          getDb().prepare("INSERT INTO source_check_log (source_id, checked_at, check_type, result, detail, latency_ms) VALUES (?, ?, 'quality', 'fail', ?, ?)")
            .run(reg.id, new Date().toISOString(), (r.reason ?? "kline 同步失败").slice(0, 200), Date.now() - started);
        }
      } catch { /* 日志失败不影响同步降级主链路 */ }
      return null;
    }
    // 成功补记 quality pass（klines.ts「有额才写」语义保留；此处只记日志不写行情表）
    try {
      const reg = getDb().prepare("SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'").get() as { id: number } | undefined;
      if (reg) {
        getDb().prepare("INSERT INTO source_check_log (source_id, checked_at, check_type, result, detail, latency_ms) VALUES (?, ?, 'quality', 'pass', ?, ?)")
          .run(reg.id, new Date().toISOString(), `kline 同步成功（${code} count=${count}）`, Date.now() - started);
      }
    } catch { /* 日志失败不影响同步主链路 */ }
    const rows = r.data;
    return Array.isArray(rows) ? (rows as Kline[]) : null;
  } catch {
    return null; // 网关不可用：走原直连路径（fetchKlines 自带降级）
  }
}

export async function syncKlines(
  code: string,
  options: { count?: number; /** 测试注入：日K数据源替身（默认真实 stock-api） */ fetchKlines?: typeof fetchKlines } = {},
): Promise<KlineSyncResult> {
  const norm = normalizeCode(code);
  if (!norm) throw new HttpError(400, `无效的股票代码：${code}`);
  const count = Math.min(Math.max(options.count ?? 120, 1), SYNC_KLINES_MAX_COUNT);

  // T05-C：显式注入替身（单测）优先；否则经网关取数（资格门禁/预算/熬断），网关不可用回退直连
  const fetchedRows: Kline[] = options.fetchKlines
    ? await options.fetchKlines(norm.code, { period: "day", count })
    : ((await gwKlineFetch(norm.code, count)) ?? (await fetchKlines(norm.code, { period: "day", count })));
  if (!Array.isArray(fetchedRows) || fetchedRows.length === 0) {
    throw new HttpError(502, `日K获取失败：${norm.code}（数据源未返回数据）`);
  }

  const db = getDb();
  const now = new Date().toISOString();
  const selectStmt = db.prepare(
    "SELECT open, high, low, close, volume, amount FROM kline_day WHERE code = ? AND date = ?",
  );
  const insertStmt = db.prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, amount, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code, date) DO UPDATE SET
       open = excluded.open,
       high = excluded.high,
       low = excluded.low,
       close = excluded.close,
       volume = excluded.volume,
       amount = excluded.amount,
       source = excluded.source,
       updated_at = excluded.updated_at`,
  );

  let inserted = 0;
  let updated = 0;
  const tx = db.transaction(() => {
    for (const k of fetchedRows) {
      if (!k || !k.date || !Number.isFinite(k.close)) continue;
      const open = Number(k.open);
      const high = Number(k.high);
      const low = Number(k.low);
      const close = Number(k.close);
      if (![open, high, low, close].every(Number.isFinite)) continue;
      const volume = k.volume != null && Number.isFinite(Number(k.volume)) ? Number(k.volume) : null;
      // W2 增补：成交额（元）——源带 amount 才落，不带保持 NULL 不虚造
      const amount = (k as { amount?: unknown }).amount != null && Number.isFinite(Number((k as { amount?: unknown }).amount))
        ? Number((k as { amount?: unknown }).amount)
        : null;
      const existing = selectStmt.get(norm.code, k.date) as
        | { open: number; high: number; low: number; close: number; volume: number | null; amount: number | null }
        | undefined;
      if (!existing) {
        insertStmt.run(norm.code, k.date, open, high, low, close, volume, amount, k.source ?? null, now);
        inserted += 1;
      } else {
        const same =
          existing.open === open &&
          existing.high === high &&
          existing.low === low &&
          existing.close === close &&
          (existing.volume ?? null) === volume &&
          (existing.amount ?? null) === amount;
        if (!same) {
          insertStmt.run(norm.code, k.date, open, high, low, close, volume, amount, k.source ?? null, now);
          updated += 1;
        }
      }
    }
  });
  tx();

  // 批1a收尾（M1）：同步成功后拉取同期复权因子回填 adj_factor（缓存写入语义与K线解耦）。
  // 因子获取/写入失败只记日志，绝不炸K线同步主链路（因子列保持 NULL 原行为）。
  let factorNote: string | null = null;
  try {
    const fr = await syncAdjustFactors(norm.code);
    factorNote = "updated" in fr ? `updated:${fr.updated}` : `skipped:${fr.skipped.slice(0, 120)}`;
  } catch (err) {
    factorNote = `error:${String((err as Error).message ?? err).slice(0, 120)}`;
    console.error(`[klines] 复权因子回填失败（不影响K线同步）：${norm.code} ${factorNote}`);
  }

  const range = db
    .prepare("SELECT MIN(date) AS start, MAX(date) AS end FROM kline_day WHERE code = ?")
    .get(norm.code) as { start: string | null; end: string | null };

  return {
    code: norm.code,
    fetched: fetchedRows.length,
    inserted,
    updated,
    latestDate: range.end ?? null,
    rangeStart: range.start ?? null,
    rangeEnd: range.end ?? null,
    factorNote,
  };
}
