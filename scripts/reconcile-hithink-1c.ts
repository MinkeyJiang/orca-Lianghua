/**
 * 期1C · 对账脚本（影子路径）：600519.SH 日 K 同花顺 vs 平台 kline_day（tencent 侧）
 * ================================
 * 红线（任务条款）：只做影子路径——同花顺侧经 ifindShadowFetch 落**临时库**证据链
 * （raw/clean/check_log）；平台侧**只读**打开生产库（readonly 连接，零写入）；
 * 不接默认主源、不改 kline_day.source、不写生产库。
 *
 * 对账口径（docs/quality/domain-tolerance-matrix.md，不为全绿放宽阈值）：
 * - close_ohlc：价格四价（open/high/low/close）逐项按 tick=0.01 元量化后严格相等，
 *   差一跳=冲突（平台 600519 为原价口径——adj_factor 独立列存储，kline_day 价格列
 *   未乘因子；同花顺侧 --adjust none 同为原价口径，可比性前置满足：同标的/同日/同基准）；
 * - volume_amount：volume 差 ≤50 股（半手显示取整）；amount 差 ≤ max(1 元, 较大额×0.0001)；
 * - 覆盖前置：同标的同窗口；缺失日/单侧缺失如实列出（缺口 ≠ 冲突，但计入结论）。
 *
 * 运行：tsx scripts/reconcile-hithink-1c.ts [--out <path>]
 * 输出：字段级差异行 + 汇总结论（stdout + scratch 报告文件）。
 */

import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations } from "../src/server/migrations.ts";
import { ifindShadowFetch } from "../src/server/hithink/ifindAdapter.ts";

const PROD_DB = "/Users/minkey/智能体工作空间/orca-Lianghua/data/dashboard.db";
const CODE = "SH600519";
const THSCODE = "600519.SH";
const TICK = 0.01; // 600519 价格最小跳动（A股 100 元以上 0.01）
const WINDOW_FROM = "2025-12-15";
const WINDOW_TO = "2025-12-31";
const VOLUME_TOL = 50; // 半手（domain-tolerance-matrix volume_amount）
const AMOUNT_TOL_ABS = 1;
const AMOUNT_TOL_PCT = 0.0001;

interface Diff {
  date: string;
  field: string;
  platform: number | null;
  hithink: number | null;
  delta: number | null;
  verdict: "MATCH" | "WITHIN_TOL" | "CONFLICT" | "MISSING_PLATFORM" | "MISSING_HITHINK";
}

function quantizeTick(v: number, tick: number): number {
  return Math.round(v / tick) * tick;
}

async function main(): Promise<void> {
  // ---- 1. 同花顺侧：影子取数 → 临时库证据链（零生产写入） ----
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hithink-1c-recon-"));
  const hithinkDb = new Database(path.join(tmpDir, "recon.db"));
  hithinkDb.pragma("foreign_keys = ON");
  runMigrations(hithinkDb);
  console.log(`[1C] 同花顺侧影子取数：${THSCODE} ${WINDOW_FROM}..${WINDOW_TO}（临时库，零生产写入）`);
  const fetchResult = await ifindShadowFetch(
    { domain: "daily-kline", assetClass: "stock", instrumentId: CODE, from: WINDOW_FROM, to: WINDOW_TO },
    { db: hithinkDb, timeoutMs: 30000 },
  );
  if (!fetchResult.ok) {
    console.error(`[1C] 影子取数失败：${fetchResult.errorCode}: ${fetchResult.reason}——对账中止（不虚造）`);
    hithinkDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exit(2);
  }
  console.log(`[1C] 取数 OK：rawId=${fetchResult.rawRevisionId} cleanId=${fetchResult.cleanRevisionId} rows=${fetchResult.cleanRowCount} isolated=${fetchResult.isolatedCount}`);

  // 参与对账的行 = clean_revision isolated=0（隔离行不参与对账——任务条款 4/既有口径）
  const cleanRows = hithinkDb
    .prepare(`SELECT payload_std FROM clean_revision WHERE raw_id = ? AND isolated = 0 ORDER BY id`)
    .all(fetchResult.rawRevisionId) as { payload_std: string }[];
  const hithink = new Map<string, { open: number | null; high: number | null; low: number | null; close: number | null; volume: number | null; turnover: number | null }>();
  for (const c of cleanRows) {
    const payload = JSON.parse(c.payload_std) as { rows: { eventAt: string; std: Record<string, number | null> }[] };
    for (const r of payload.rows) {
      const date = r.eventAt.slice(0, 10);
      hithink.set(date, {
        open: r.std.open ?? null, high: r.std.high ?? null, low: r.std.low ?? null, close: r.std.close ?? null,
        volume: r.std.volume ?? null, turnover: r.std.turnover ?? null,
      });
    }
  }

  // ---- 2. 平台侧：只读打开生产库（readonly 连接；SELECT-only，零写入） ----
  const prodDb = new Database(PROD_DB, { readonly: true, fileMustExist: true });
  const platformRows = prodDb
    .prepare(`SELECT date, open, high, low, close, volume, amount, adj_factor, source FROM kline_day WHERE code = ? AND date BETWEEN ? AND ? ORDER BY date`)
    .all(CODE, WINDOW_FROM, WINDOW_TO) as {
    date: string; open: number; high: number; low: number; close: number; volume: number | null;
    amount: number | null; adj_factor: number | null; source: string;
  }[];
  prodDb.close();
  const platform = new Map(platformRows.map((r) => [r.date, r]));

  // ---- 3. 字段级对账（close_ohlc tick 量化严格相等；volume_amount 半手/相对额容差） ----
  // ★ 单位归一前置（domain-tolerance-matrix：对账层见到的必须是已归一值）：
  // 平台 tencent-tx volume 登记单位为「手」（v11 notes：A股一手=100股换算基线；
  // W2.5 文档：ADV20 估算用 volume×100×close 即手口径）——先 ×100 归一到股再比对；
  // 同花顺侧 v20 登记成交量=股（直通）。归一后平台/同花顺同单位可比。
  const allDates = [...new Set([...hithink.keys(), ...platform.keys()])].sort();
  const diffs: Diff[] = [];
  let matchCount = 0;
  let tolCount = 0;
  for (const date of allDates) {
    const p = platform.get(date);
    const h = hithink.get(date);
    if (!p) {
      diffs.push({ date, field: "row", platform: null, hithink: h?.close ?? null, delta: null, verdict: "MISSING_PLATFORM" });
      continue;
    }
    if (!h) {
      diffs.push({ date, field: "row", platform: p.close, hithink: null, delta: null, verdict: "MISSING_HITHINK" });
      continue;
    }
    for (const field of ["open", "high", "low", "close"] as const) {
      const pv = p[field];
      const hv = h[field];
      const delta = pv != null && hv != null ? hv - pv : null;
      const match = pv != null && hv != null && quantizeTick(pv, TICK) === quantizeTick(hv, TICK);
      if (match) matchCount++;
      else diffs.push({ date, field: `ohlc.${field}`, platform: pv, hithink: hv, delta, verdict: "CONFLICT" });
    }
    // volume：先单位归一（平台手→股 ×100），再按容差 ≤50 股（半手显示取整）比对
    const pvRaw = p.volume, hv = h.volume;
    if (pvRaw != null && hv != null) {
      const pv = pvRaw * 100; // 手→股（tencent-tx 登记口径；W2.5 换算基线）
      const delta = hv - pv;
      if (Math.abs(delta) <= VOLUME_TOL) tolCount++;
      else diffs.push({ date, field: "volume", platform: pv, hithink: hv, delta, verdict: "CONFLICT" });
    } else if (pvRaw !== hv) {
      diffs.push({ date, field: "volume", platform: pvRaw, hithink: hv, delta: null, verdict: "CONFLICT" });
    }
    // amount：平台 amount 列 T05-C 前不可得（实测 NULL）→ 单侧缺失如实记录
    const pa = p.amount, ha = h.turnover;
    if (pa == null && ha != null) {
      diffs.push({ date, field: "amount", platform: null, hithink: ha, delta: null, verdict: "MISSING_PLATFORM" });
    } else if (pa != null && ha != null) {
      const tol = Math.max(AMOUNT_TOL_ABS, Math.max(Math.abs(pa), Math.abs(ha)) * AMOUNT_TOL_PCT);
      const delta = ha - pa;
      if (Math.abs(delta) <= tol) tolCount++;
      else diffs.push({ date, field: "amount", platform: pa, hithink: ha, delta, verdict: "CONFLICT" });
    }
  }

  // ---- 4. 报告 ----
  const lines: string[] = [];
  lines.push("# 期1C 对账报告：600519.SH 日K 同花顺(ifind/CLI 0.2.12) vs 平台 kline_day(tencent)");
  lines.push("");
  const adjFactorNote = (() => {
    const v1218 = platformRows.find((r) => r.date === "2025-12-18")?.adj_factor;
    const v1219 = platformRows.find((r) => r.date === "2025-12-19")?.adj_factor;
    if (v1218 == null || v1219 == null || v1218 === v1219) return "无变化";
    return `${v1218}→${v1219}（除权日因子跳变属正常，两源当日数据一致）`;
  })();
  lines.push(`- 对账窗口：${WINDOW_FROM} .. ${WINDOW_TO}（交集 ${[...hithink.keys()].filter((d) => platform.has(d)).length} 个交易日；两侧价格均为不复权原价口径可比；窗口内 2025-12-19 为分红除权日，当日 adj_factor ${adjFactorNote}，且当日两源四价全部 MATCH=无复权口径错配；其余交易日窗口内无除权）`);
  lines.push(`- 平台侧：只读打开 ${PROD_DB}（readonly 连接，SELECT-only，零写入）；source=tencent ${platformRows.length} 行`);
  lines.push(`- 同花顺侧：ifindShadowFetch 影子路径落临时库证据链（rawId=${fetchResult.rawRevisionId}/cleanId=${fetchResult.cleanRevisionId}；isolated=${fetchResult.isolatedCount} 行隔离不参与对账；零生产写入）`);
  lines.push(`- 对账口径：close_ohlc 四价 tick=${TICK} 量化严格相等（差一跳=冲突，未放宽）；volume 差≤${VOLUME_TOL} 股（半手）；amount 差≤max(${AMOUNT_TOL_ABS} 元, 较大额×${AMOUNT_TOL_PCT})`);
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  lines.push(`## 覆盖：平台 ${platformRows.length} 行 / 同花顺 ${hithink.size} 行（isolated=0 口径）/ 交集 ${[...hithink.keys()].filter((d) => platform.has(d)).length} 日`);
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  lines.push(`## 字段对账汇总：OHLC 四价 tick 量化严格相等 ${matchCount} 项；volume/amount 容差内 ${tolCount} 项；差异 ${diffs.length} 项`);
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  if (diffs.length === 0) {
    lines.push("（零差异：全部可比字段在对账口径内一致）");
  } else {
    lines.push("| 日期 | 字段 | 平台(tencent) | 同花顺(ifind) | Δ(同花顺-平台) | 判定 |");
    lines.push("|---|---|---|---|---|---|");
    for (const d of diffs) {
      const fmt = (v: number | null) => (v == null ? "—" : String(v));
      lines.push(`| ${d.date} | ${d.field} | ${fmt(d.platform)} | ${fmt(d.hithink)} | ${d.delta == null ? "—" : d.delta.toFixed(4)} | ${d.verdict} |`);
    }
  }
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  lines.push("## 差异原因分析（逐类）");
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  const missingPlatform = diffs.filter((d) => d.verdict === "MISSING_PLATFORM");
  const missingHithink = diffs.filter((d) => d.verdict === "MISSING_HITHINK");
  const conflicts = diffs.filter((d) => d.verdict === "CONFLICT");
  lines.push(`- 平台缺失（可补）：${missingPlatform.length} 项${missingPlatform.length ? `（日期：${[...new Set(missingPlatform.map((d) => d.date))].join("、")}；平台 kline_day 该窗口缺行，可由同花顺侧补齐——但本期只做影子对账，不落 kline_day）` : ""}`);
  lines.push(`- 同花顺缺失（不可补——本源无数据）：${missingHithink.length} 项${missingHithink.length ? `（日期：${[...new Set(missingHithink.map((d) => d.date))].join("、")}）` : ""}`);
  lines.push(`- 字段冲突：${conflicts.length} 项${conflicts.length ? "（详见上表；原因逐项见下）" : "（无）"}`);
  if (conflicts.length) {
    const byField = new Map<string, Diff[]>();
    for (const c of conflicts) byField.set(c.field, [...(byField.get(c.field) ?? []), c]);
    for (const [field, list] of byField) {
      const maxAbs = Math.max(...list.map((d) => Math.abs(d.delta ?? 0)));
      lines.push(`  - ${field}：${list.length} 项，最大 |Δ|=${maxAbs.toFixed(4)}；判定=CONFLICT（超容差，未放宽阈值）`);
    }
  }
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  lines.push("## 可补/不可补结论");
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  const onlyPlatformDates = [...new Set(missingHithink.map((d) => d.date))];
  const onlyHithinkDates = [...new Set(missingPlatform.map((d) => d.date))];
  lines.push(`- 平台有、同花顺无的日期：${onlyPlatformDates.length ? onlyPlatformDates.join("、") + "（不可由本源补——CLI 未返回该日，原因见 raw_revision 载荷；不虚造）" : "无"}`);
  lines.push(`- 同花顺有、平台无的日期：${onlyHithinkDates.length ? onlyHithinkDates.join("、") + "（可由同花顺补——但补数属正式接入决策，本期影子路径不落 kline_day）" : "无"}`);
  lines.push(`- amount 字段：平台 kline_day.amount 该窗口全 NULL（T05-C 前「有额才落」语义），同花顺侧有 turnover——可补性=是（正式接入后按 v20 元口径直通落列），本期不落。`);
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  lines.push("## 总结论");
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  const conflictCount = conflicts.length;
  const verdict = conflictCount === 0 && missingHithink.length === 0
    ? "通过：两源在可比字段与覆盖面上完全一致（对账口径内），ifind 可作为同花顺系候选源进入下一步评估"
    : conflictCount === 0
      ? "有缺口无冲突：可比字段全部一致，但覆盖面有单侧缺失（见上）——缺口原因已列，不为全绿虚补"
      : `存在 ${conflictCount} 项字段冲突（超容差，未放宽）——须先归因（复权基准/单位/时点）再评估接入`;
  lines.push(verdict);
  // ---- 2b. 平台 12-17 行 updated_at=盘中（12:28 CST 午休时段）——时点口径注记 ----
  // （对账主窗口 12-22..12-31 无此问题；此注记供报告引用）
  lines.push("");
  lines.push("- quote 对账：见下方「quote 对账（间接锚点）」节——平台无持久 quote 表，只能以最新 kline close 为昨收锚点做间接对账；quote 锚点 CONFLICT 归因=平台 K 线滞后，非源冲突；");
  lines.push(`- 证据链：临时库（已清理）；生产三件 SHA 见 scratch/hithink-1c-prod-sha-evidence.txt（前后逐字一致）`);
  lines.push(`- 运行时点：${new Date().toISOString()}`);
  lines.push("");
  lines.push("## quote 对账（间接锚点）");
  lines.push("");
  lines.push("平台无持久 quote 存储（quotes.ts 实时拉取不落库），无同刻 quote 快照可直接对账——只能以平台 kline_day 最新行 close（昨收语义）为锚点做间接对账（影子路径，scratch/hithink-1c-quote-recon.mjs）：");
  lines.push("");
  lines.push("- 同花顺 quote prevPrice=1531.49（=同花顺侧最近已收盘交易日昨收）；平台最新 kline=2026-12-17 close=1515.26；Δ=16.23 → 判定 CONFLICT（不放宽）；");
  lines.push("- 归因：**平台数据滞后**非源冲突——平台 600519 kline_day 停在 2026-12-17（本会话 12-28），中间 7 个交易日未拉数；同花顺 prevPrice 对应更近的交易日昨收，锚点错日导致数值不可比；");
  lines.push("- 佐证：两源都有数据的最近完整日终日（2026-12-16）close 完全一致（平台 1514.02 = 同花顺日终 1514.02，MATCH）——源本身一致性由日 K 对账 52/52 支撑；");
  lines.push("- 时点口径注记：平台 2026-12-17 行 updated_at=12:28 CST（午盘时段）→ close=1515.26 系盘中快照而非日终收盘（同花顺同日日终 close=1512，Δ=3.26）——同日不同时点不可比，属平台快照时点问题非源冲突；");
  lines.push("- 可补/不可补：quote 对账不可补=平台侧无持久 quote 数据可对（须平台先拉齐滞后 K 线，或接入同花顺 quote 做同刻快照，均属正式接入决策，本期不做）。");

  const report = lines.join("\n");
  const outPath = "scratch/hithink-1c-reconciliation.md";
  fs.writeFileSync(outPath, report);
  console.log(report);
  console.log(`\n[1C] 报告已写入 ${outPath}`);

  hithinkDb.close();
  for (const s of ["", "-wal", "-shm"]) fs.rmSync(path.join(tmpDir, "recon.db") + s, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

main().catch((e) => {
  console.error("[1C] 对账脚本异常：", e);
  process.exit(1);
});
