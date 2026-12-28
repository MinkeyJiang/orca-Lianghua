/**
 * W3 平台主跑：84 次 = 14 只 × 2 策略 × 3 跑（隔离复跑脚本；分支冻结不改不提交）
 * ================================
 * 硬口径（PM msg_49c3d3c4f789）：
 * - 数据冻结：生产库 dashboard.db 的文件副本（scratch/mainrun/dashboard-clone.db，
 *   SHA=a3f24a3b…d61cd 与生产逐字一致）；run/validation 写入全走「副本库」；
 *   生产库零写入（开始前后 SHA 记录取证）。
 * - 读取只走 data.klines 本地契约（adjust:'qfq', count=1600）；每次对 14 只断言窗口内
 *   无 2026-12-17 之后行；禁 /api/klines/:code。
 * - universe 仅从 w3/w3-universe@71a5f6f 只读取得（git show；SHA=47a28d59…118e），
 *   禁硬编码 14/11 清单；protocolId=w3-research-protocol-v1.0、commit=d3550ea。
 * - 84 次 = 14 只 × 2 策略（ma_cross/breakout）× 3 跑；交付 28 组每组三跑的 runIds、
 *   fills/equity/reject/buyDates 与 canonical digest 逐组一致证据。
 * - 证据落 scratch/evidence/，不 commit（分支冻结）。
 *
 * 执行口径：
 * - 主跑数据源=副本库 kline_day（通过 data.klines 契约路径：openDb({file: 副本}) 后
 *   本地 1600 根已满足 → 不触网不触发同步）；run 落库用 executeRun+persistRun 语义
 *   （隔离 run 库 = 副本库自身；validate 面不跑——本轮是主跑，不是 validation 提交）。
 * - 每跑参数三跑全同（W3 主口径：etf-w3 成本 0/0/0.002；主策略默认参数）；
 *   三跑一致性=canonical digest（fills+equity+finalEquity canonical SHA-256）逐字一致。
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { data } from "../../src/server/quant/data.ts";
import { executeRun, canonicalJson, ENGINE_ID, type ExecutionInput, type ExecutionResult, type TradingCalendar, type PreloadedKlineRow } from "../../src/server/execution/engine.ts";
// F1b（PM handoff msg_edbc6bd3f85a）三方同调：主跑落库改调平台正式导出 persistRun，
// 与 production POST（execution/routes.ts）、tests（recheck-f1）同一实现——删除本地重复 INSERT。
import { persistRun } from "../../src/server/execution/persistence.ts";
import { openDb, closeDb, getDb } from "../../src/server/db.ts";
import type { KlineRow } from "../../src/shared/types.js";

const ROOT = process.cwd();
const CLONE_DB = path.join(ROOT, "scratch", "mainrun", "dashboard-clone.db");
const EVIDENCE_DIR = path.join(ROOT, "scratch", "evidence");
const UNIVERSE_SHA = "47a28d591f82eda1953002985e87e6b9c5ac85feca46261b95e72731cbb8118e";
const WINDOW_END = "2026-12-17";
const BARS = 1600;

/** F2-4 已登记缺口 manifest（首席官 W3 判定五个真实缺行日；未来未登记缺行不得静默全绿） */
const REGISTERED_GAPS: Record<string, string[]> = {
  SZ159901: ["2021-03-10"],
  SH512690: ["2021-05-14"],
  SH512480: ["2021-03-26"],
  SH512170: ["2021-02-24"],
  SH512760: ["2020-09-09"],
};

/**
 * F2-4 数据门补强：按冻结交易日历生成「交易日但缺 K 线」缺口 manifest。
 * 门语义：1600 根+止于 windowEnd 不再静默判全绿——窗口内缺口必须全部命中已登记清单
 * （REGISTERED_GAPS），未登记缺口 → fail-closed（停下上报，禁止降级）；
 * 登记缺口逐只记录进 manifest 证据（degraded 留痕，不阻断）。
 */
function assertDataGateGaps(
  code: string,
  rows: { date: string }[],
  calendar: TradingCalendar,
  windowEnd: string,
): { code: string; spanStart: string; spanEnd: string; gapDates: string[]; allRegistered: boolean } {
  const rowSet = new Set(rows.map((r) => r.date));
  const first = rows[0]!.date;
  const last = rows[rows.length - 1]!.date;
  const gaps = calendar.dates.filter((d) => d >= first && d <= last && !rowSet.has(d));
  const registered = new Set(REGISTERED_GAPS[code] ?? []);
  const unknown = gaps.filter((g) => !registered.has(g));
  if (unknown.length > 0) {
    throw new Error(
      `UNREGISTERED_KLINE_GAP：${code} 窗口内交易日缺 K 线且未登记（${unknown.join(",")}）——数据门 fail-closed，停下上报（禁静默判全绿）`,
    );
  }
  return { code, spanStart: first, spanEnd: last, gapDates: gaps, allRegistered: true };
}

function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** universe 从冻结坐标只读取得（git show），SHA 必须逐字一致 */
function loadUniverseFromGit(): { codes: string[]; protocolId: string; windowEnd: string; bars: number; raw: string } {
  const raw = execFileSync("git", ["show", "w3/w3-universe:docs/quant/w3-universe.json"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const sha = createHash("sha256").update(raw).digest("hex");
  if (sha !== UNIVERSE_SHA) {
    throw new Error(`universe SHA 不符：${sha} ≠ ${UNIVERSE_SHA}——停下上报`);
  }
  const u = JSON.parse(raw) as {
    protocolId: string;
    datasetWindow: { windowEnd: string; bars: number };
    universe: { code: string }[];
  };
  if (u.protocolId !== "w3-research-protocol-v1.0") {
    throw new Error(`protocolId 字面值不符：${u.protocolId}`);
  }
  if (u.datasetWindow.windowEnd !== WINDOW_END || u.datasetWindow.bars !== BARS) {
    throw new Error(`datasetWindow 不符：${JSON.stringify(u.datasetWindow)}`);
  }
  return { codes: u.universe.map((c) => c.code), protocolId: u.protocolId, windowEnd: u.datasetWindow.windowEnd, bars: u.datasetWindow.bars, raw };
}

/** canonical digest（单跑，B5 口径）：executedFills+rejects+equity+finalEquity+params canonical SHA-256 */
function runDigest(r: ExecutionResult): string {
  const payload = {
    finalEquity: r.finalEquity,
    executedFills: r.executedFills,
    rejects: r.rejects,
    equity: r.equity,
    paramsJson: r.paramsJson,
    paramsDigest: r.paramsDigest,
  };
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

/** B3 权威交易日历（二轮重做）：data.tradeDates()（akshare tool_trade_date_hist）一次取得后冻结；
 *  禁 kline_day 并集（PM 阻塞 2：单码污染）；日历不可得/降级即 fail-closed */
async function buildAuthorityCalendar(): Promise<TradingCalendar> {
  const r = await data.tradeDates();
  if (!r.ok) throw new Error(`权威交易日历不可得：${r.reason}——fail-closed 禁工作日/K线并集近似`);
  const dates = r.tradeDates.filter((d) => d >= "2020-05-15" && d <= WINDOW_END);
  if (dates.length === 0) throw new Error("权威交易日历窗口为空——fail-closed");
  // PM 指定验证点：国庆 2026-10-02/05/06/07 不得在日历；端午 2021-06-14 不得在日历
  for (const holiday of ["2021-06-14", "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07"]) {
    if (dates.includes(holiday)) throw new Error(`权威日历含休市日 ${holiday}——数据源异常，停下上报`);
  }
  for (const tradingDay of ["2021-06-15", "2021-09-22", "2022-02-07", "2023-06-26", "2024-04-08", "2026-06-22", "2026-10-08"]) {
    if (!dates.includes(tradingDay)) throw new Error(`权威日历缺交易日 ${tradingDay}——数据源异常，停下上报`);
  }
  const base = {
    source: "data.tradeDates()（akshare tool_trade_date_hist_sina 侧车 /trade-dates；一次取得后冻结；窗口 2020-05-15..2026-12-17）",
    windowStart: dates[0]!,
    windowEnd: dates[dates.length - 1]!,
    dates,
  };
  return { ...base, digest: createHash("sha256").update(canonicalJson(base)).digest("hex") };
}

async function main(): Promise<void> {
  const lines: string[] = [];
  const log = (s: string) => {
    lines.push(s);
    console.log(s);
  };

  log(`[mainrun] start ${new Date().toISOString()}`);
  log(`[mainrun] clone db: ${CLONE_DB} sha256=${sha256File(CLONE_DB)}`);

  // ---- universe（只读 git show；SHA 先验）----
  const uni = loadUniverseFromGit();
  log(`[mainrun] universe@71a5f6f: ${uni.codes.length} codes (buckets 11, excluded 4), protocolId=${uni.protocolId}, windowEnd=${WINDOW_END}, bars=${BARS}`);
  const uniRaw = uni.raw;
  const uniSha = createHash("sha256").update(uniRaw).digest("hex");
  fs.writeFileSync(path.join(EVIDENCE_DIR, "w3-mainrun-universe-source.txt"), `git show w3/w3-universe:docs/quant/w3-universe.json\nsha256=${uniSha}\n`, "utf8");
  fs.writeFileSync(
    path.join(EVIDENCE_DIR, "w3-mainrun-universe-codes.txt"),
    uni.codes.join("\n") + "\n",
    "utf8",
  );

  // ---- 打开副本库（本进程唯一 DB；data.klines 走 getDb 契约路径）----
  closeDb();
  openDb({ file: CLONE_DB });
  const db = getDb();

  // ---- 成本/规则/snapshot/revision 引用行准备（隔离写入走副本库）----
  // cost_rule: etf-w3 已在迁移种子（provider='etf-w3'）；rules_version 取现有行 id=1；
  // snapshot：造一个主跑专用 snapshot 头行（snapshot_id='w3-mainrun'，as_of=2026-12-17）——
  // executeRun 无该标的冻结清单时走 live 降级（读活表 kline_day date<=as_of），
  // degraded=true 显式留痕，符合「窗口内 1600 根」口径（as_of=windowEnd 保证不越过冻结窗）。
  const snapshotId = "w3-mainrun";
  {
    const exists = db.prepare(`SELECT 1 AS x FROM snapshot WHERE snapshot_id = ?`).get(snapshotId);
    if (!exists) {
      db.prepare(
        `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, created_at)
         VALUES (?, '2026-12-17', '2026-12-17T15:00:00+08:00', 'w3-mainrun', 'w3-mainrun-frozen-window', ?)`,
      ).run(snapshotId, new Date(0).toISOString());
    }
  }
  const cost = db.prepare(`SELECT id FROM cost_rule WHERE provider = 'etf-w3' ORDER BY id LIMIT 1`).get() as { id: number };
  const rv = db.prepare(`SELECT id FROM rules_version ORDER BY id LIMIT 1`).get() as { id: number };
  const rev = db.prepare(`SELECT id FROM strategy_revision WHERE name = 'ma_cross' AND status = 'active' ORDER BY id LIMIT 1`).get() as { id: number };
  log(`[mainrun] refs: costId=${cost.id} rulesId=${rv.id} revisionId=${rev.id} snapshotId=${snapshotId}`);

  // ---- B3 权威交易日历（二轮重做）：data.tradeDates() 一次取得后冻结；84 次只消费此列表 ----
  const calendar = await buildAuthorityCalendar();
  log(`[mainrun] authority calendar: ${calendar.dates.length} trading days [${calendar.windowStart}..${calendar.windowEnd}] digest=${calendar.digest.slice(0, 12)}…（已冻结）`);
  fs.writeFileSync(
    path.join(EVIDENCE_DIR, "w3-mainrun5-calendar.json"),
    JSON.stringify({ source: calendar.source, windowStart: calendar.windowStart, windowEnd: calendar.windowEnd, dayCount: calendar.dates.length, digest: calendar.digest, dates: calendar.dates }, null, 2) + "\n",
    "utf8",
  );

  const strategies: ("ma_cross" | "breakout")[] = ["ma_cross", "breakout"];
  const runsMatrix: {
    code: string;
    strategy: string;
    runs: { runId: number | null; digest: string; finalEquity: number; buyDates: string[]; executedFills: number; rejects: number; equityDays: number }[];
    consistent: boolean;
    windowAssert: "ok" | string;
    inputRowsDigest: string;
    gapDates: string[];
  }[] = [];

  for (const code of uni.codes) {
    for (const strategy of strategies) {
      // ---- data.klines 契约读取（本地 1600 根 → 不触网不同步；qfq 口径）----
      const kr = await data.klines(code, { count: BARS, adjust: "qfq" });
      if (!kr.ok) throw new Error(`data.klines 不可得：${code}（${"reason" in kr ? kr.reason : "?"}）`);
      if (kr.degraded) throw new Error(`data.klines degraded：${code}（${kr.reason}）——冻结前提失败，停下上报`);
      const afterWindow = kr.rows.filter((r) => r.date > WINDOW_END);
      const windowAssert = afterWindow.length === 0 ? "ok" : `窗口内出现 ${WINDOW_END} 之后行 ${afterWindow.length} 根（max=${afterWindow[0]?.date}）`;
      if (windowAssert !== "ok") throw new Error(`冻结窗断言失败：${code} ${windowAssert}——停下上报`);
      if (kr.rows.length < BARS) throw new Error(`${code} 行数不足：${kr.rows.length} < ${BARS}`);

      // ---- F2-4 数据门补强：窗口内「交易日但缺 K 线」缺口必须全部命中已登记清单 ----
      // （≥1600根+止于 windowEnd 不再静默判全绿；未登记缺口 fail-closed 停下上报；
      //   登记缺口进 manifest 证据，degraded 留痕不阻断）
      const gapRecord = assertDataGateGaps(code, kr.rows, calendar, WINDOW_END);
      if (gapRecord.gapDates.length > 0) {
        log(`[mainrun] F2-4 gap manifest: ${code} 窗口内缺口 ${gapRecord.gapDates.join(",")}（已登记，equity 标记=最后已知 close）`);
      }

      // ---- B4：同一批 data.klines(qfq) 行 preloaded 注入引擎（引擎实际消费 qfq 价）----
      // data.klines(qfq) 的 KlineRow 已整体同比缩放 OHLC（applyAdjust→scaleRow），
      // qfqPrice=缩放后 close。preloaded 行直接透传缩放后 OHLC（raw close 字段丢弃，
      // 引擎消费 ratio=qfqPrice/close=1 → OHLC 原样保留 qfq 口径）。
      const preloaded: PreloadedKlineRow[] = kr.rows.map((r: KlineRow) => ({
        date: r.date,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        qfqPrice: r.close,
      }));
      const inputRowsDigest = createHash("sha256").update(canonicalJson(preloaded)).digest("hex");

      // ---- 同一输入跑 3 次（executeRun 确定性；run 落库走副本库）----
      const runRecs: { runId: number | null; digest: string; finalEquity: number; buyDates: string[]; executedFills: number; rejects: number; equityDays: number }[] = [];
      for (let r = 0; r < 3; r++) {
        const input: ExecutionInput = {
          db,
          snapshotId,
          revisionId: rev.id,
          costId: cost.id,
          rulesId: rv.id,
          engineId: ENGINE_ID,
          code,
          strategy,
          initialCapital: 10000,
          count: BARS,
          preloadedRows: preloaded,
          asOf: WINDOW_END,
          tradingCalendar: calendar,
        };
        const result: ExecutionResult = executeRun(input);
        if (result.status !== "done") throw new Error(`run failed：${code}×${strategy}#${r + 1}: ${result.error ?? "?"}`);
        if (result.dataSource !== "preloaded") throw new Error(`非 preloaded 数据源：${result.dataSource}（B4 口径=引擎消费 data.klines(qfq) 行）`);
        if (result.priceBasis !== "qfq") throw new Error(`非 qfq 价格口径：${result.priceBasis}——停下上报`);
        if (result.rowCount !== BARS) throw new Error(`rowCount=${result.rowCount} ≠ ${BARS}——停下上报`);
        if (result.inputRowsDigest !== inputRowsDigest) throw new Error(`inputRowsDigest 不一致——停下上报`);
        if (result.asOf !== WINDOW_END) throw new Error(`asOf=${result.asOf} ≠ ${WINDOW_END}`);
        if (result.calendarDigest !== calendar.digest) throw new Error(`calendar digest 不一致——停下上报`);
        // run/fill_event/equity 落库（隔离 run 库=副本库；persistRun 同语义，append-only）
        const runId = persistRun(db, result, code, strategy, 10000, new Date(0).toISOString());
        // B5 口径：buyDates 只从 executedFills（实际买入成交）生成
        const buyDates = result.executedFills.filter((f) => f.action === "buy").map((f) => f.tradeDate);
        runRecs.push({
          runId,
          digest: runDigest(result),
          finalEquity: result.finalEquity,
          buyDates,
          executedFills: result.executedFills.length,
          rejects: result.rejects.length,
          equityDays: result.equity.length,
        });
      }
      const digests = new Set(runRecs.map((r) => r.digest));
      const consistent = digests.size === 1;
      runsMatrix.push({ code, strategy, runs: runRecs, consistent, windowAssert, inputRowsDigest, gapDates: gapRecord.gapDates });
      log(`[mainrun] ${code}×${strategy}: 3 runs digests=${digests.size === 1 ? "IDENTICAL" : "MISMATCH"} finalEquity=${runRecs[0]!.finalEquity} buyDates=${runRecs[0]!.buyDates.length} executedFills=${runRecs[0]!.executedFills} rejects=${runRecs[0]!.rejects} rowsDigest=${inputRowsDigest.slice(0, 12)}… runIds=${runRecs.map((r) => r.runId).join(",")}`);
    }
  }

  const consistentGroups = runsMatrix.filter((g) => g.consistent).length;
  log(`[mainrun] total groups=${runsMatrix.length} consistent=${consistentGroups} runs=${runsMatrix.length * 3}`);
  log(`[mainrun] end ${new Date().toISOString()}`);

  const evidence = {
    task: "W3 平台主跑 84 次隔离复跑（14 只×2 策略×3 跑）—— F2 窄修后重跑（停牌日 equity 标记=最后已知 close；item 63）",
    generatedAt: new Date().toISOString(),
    cloneDbSha256: sha256File(CLONE_DB),
    universeSource: "git show w3/w3-universe:docs/quant/w3-universe.json（@71a5f6f，只读）",
    universeSha256: UNIVERSE_SHA,
    protocolId: uni.protocolId,
    protocolDocCommit: "d3550eaeae94e536d03a321cb1526895d416ad68",
    windowEnd: WINDOW_END,
    bars: BARS,
    dataPath: "data.klines(code,{count:1600,adjust:'qfq'}) 本地契约（副本库；不触网；禁 /api/klines/:code）",
    runEngine: "executeRun（execution-v1）preloaded 注入 data.klines(qfq) 行（B4：引擎实际消费 qfq 价）+ persistRun 语义（隔离 run 库=副本库）",
    priceBasis: "qfq（preloaded 全字段同比缩放；raw 与 qfq 分离）",
    tradingCalendar: {
      source: calendar.source,
      dayCount: calendar.dates.length,
      windowStart: calendar.windowStart,
      windowEnd: calendar.windowEnd,
      digest: calendar.digest,
    },
    monthlyCaps: "B2 固定 8/16（rules_version.limit=20 不参与买入回合上限）",
    reconciliation: "B5：对账口径=executedFills（rejectReason 空且 shares>0）；rejects 单独比对；buyDates 只从 executedFills 买入成交生成",
    firstLot: "B6：首笔至少 200 股（25% 权益整手取整受现金约束）",
    groups: runsMatrix,
    summary: {
      totalGroups: runsMatrix.length,
      consistentGroups,
      totalRuns: runsMatrix.length * 3,
      allConsistent: consistentGroups === runsMatrix.length,
    },
    notes: "窗口断言：每次 data.klines 后断言 14 只窗口内无 2026-12-17 之后行（非冻结池存量行不在此断言域）。F2-4 数据门补强：窗口内「交易日但缺 K 线」缺口必须全部命中已登记清单（五缺行日 manifest）；未登记缺口 fail-closed 停下上报（≥1600根+止于windowEnd 不再静默判全绿）。F2 修复语义：缺行日 equity=cash+shares×该标的最后已知 close（修复前=前日总权益虚增）；成交/buyDates/finalEquity 不受修复影响（逐位不变对账见 w3-mainrun5-*.txt）。",
    dataGate: "F2-4：assertDataGateGaps——冻结日历×窗口内逐日比对，未登记缺行 fail-closed（UNREGISTERED_KLINE_GAP）；已登记缺口进 gapDates manifest（degraded 留痕）",
    markingFix: "F2 item 63：停牌/缺行日持仓按该标的最后已知 close 标记；无已知价 fail-closed NO_MARK_PRICE（禁虚造）",
  };
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE_DIR, "w3-mainrun5-84-runs.json"), JSON.stringify(evidence, null, 2), "utf8");
  fs.writeFileSync(path.join(EVIDENCE_DIR, "w3-mainrun5-84-runs.log"), lines.join("\n") + "\n", "utf8");
  const groupsTxt = runsMatrix
    .map((g) => `${g.code}\t${g.strategy}\tconsistent=${g.consistent}\tfinalEquity=${g.runs[0]!.finalEquity}\texecutedFills=${g.runs[0]!.executedFills}\trejects=${g.runs[0]!.rejects}\tbuyDates=${g.runs[0]!.buyDates.length}\trunIds=${g.runs.map((r) => r.runId).join(",")}\trowsDigest=${g.inputRowsDigest}`)
    .join("\n") + "\n";
  fs.writeFileSync(path.join(EVIDENCE_DIR, "w3-mainrun5-28-groups.txt"), groupsTxt, "utf8");
  log(`[mainrun] evidence written: w3-mainrun5-84-runs.json / w3-mainrun5-84-runs.log / w3-mainrun5-28-groups.txt / w3-mainrun5-calendar.json`);
}

try {
  await main();
  closeDb();
  process.exitCode = 0;
} catch (err) {
  console.error(`[mainrun] ERROR: ${(err as Error).stack ?? err}`);
  closeDb();
  process.exitCode = 1;
}
