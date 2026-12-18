/**
 * Q2 增补二/三/五：ETF 候选池 stock_meta 白名单补源（feat/quant-q2-registry）。
 *
 * 背景：W2 回测扩池实测 stock_meta 0/46 ETF 行（侧车 /stock-meta 上游接口全是个股
 * 接口，SH51/56/58、SZ15 段 0 行）→ ETF 的名称/上市日在平台侧不可得，依赖 meta 的
 * 风控判定恒 missingData。本批按首席官候选池优先级清单（docs/quant/
 * candidate-pool-expanded.md @ MinkeyJiang/w2-backtest-baseline a7556c2）补 16 只：
 * 第一批 14 只 + SH510500（因子滞后已定补源）+ SH512500（增补五：因子「恒等 1.0」
 * 存疑；W2.6 实证复测（w2.6-q2-empirical@53d1628）证伪「已证实」——价格序列在指认
 * 拆分日前后连续无台阶，事件待公告原文 PDF 终核，数值按等价不复权读取）。
 * 第二批余量 SH512880/SH512660/SH515030（事件未终核）不落行，只文档记录待核。
 *
 * list_date 口径：侧车 fund_etf_category_sina 为行情快照无上市日——按候选池文档的
 * 「因子序列首日锚定上市首日」口径落文档实测值（不做网络二次确认，文档即依据）。
 * name 语义：本模块不造名称（源侧 /etf-meta 可得时由 prepareStockMeta 常规路径落
 * 真名）；这里只落一行 name='__etf_pending__' 占位保证 data.meta 可命中（notFound
 * 消除），真名由侧车 ETF 段 upsert 覆盖。
 *
 * note 三级标注（增补五定稿；契约 §4）：
 * - verified：拆分口径已实锤（公告 PDF 逐字比对），qfq 首末比 0.22~0.50 为正确口径；
 * - pending_review：待公告终核（159922 疑 1拆3；159928 保守待核——首席官核验清单
 *   未最终裁决，宁可待核不误标）；
 * - event_suspected：漏事件嫌疑最高优先。512500 特标「事件存疑待原文终核」——W2.6 更正：
 *   此前检索指认「华夏 1拆4 基准 2022-12-02」未经原文比对即标「已证实」，属过早定论；
 *   价格序列无台阶佐证不足，检索结论未经原文比对一律不得用「实锤/已证实」表述。
 *
 * ⚠ 张冠李戴教训（核验纪律，写入注释警示后人）：512800=华宝中证银行ETF，512880=国泰
 * 中证全指证券公司ETF——两者仅差一位数字，事件核验必须原文 PDF 逐字比对基金代码 +
 * 基金全称，不得凭简称或记忆推断（增补五首席官教训）。
 *
 * expense_ratio / tracking_error：W2.5 择优规则（费率优先→跟踪误差→ADV）依赖字段，
 * 源实测无该数据（行情快照）——列预留 NULL 显式不虚造，字段接入前 W2.5 继续用
 * volume×100×close 人工兜底口径。
 */

import { getDb } from "../db.js";

/** ETF 因子事件标注三级枚举（契约 §4 note 语义） */
export type EtfNoteLevel = "verified" | "pending_review" | "event_suspected";

export interface EtfWhitelistEntry {
  code: string;
  /** 上市日（候选池文档「因子序列首日锚定」口径实测值） */
  listDate: string | null;
  /** 三级标注 */
  level: EtfNoteLevel;
  /** note 人读文本（落 stock_meta.note 列） */
  note: string;
}

/** 候选池第一批 14 只 + SH510500/SH512500（增补五）= 16 只 */
export const ETF_META_WHITELIST: EtfWhitelistEntry[] = [
  // ---- 第一批 14 只（硬条件全过 + 因子实际调整 qfq 生效）----
  { code: "SH510300", listDate: "2012-05-28", level: "verified", note: "verified" },
  { code: "SH510050", listDate: "2005-02-23", level: "verified", note: "verified" },
  { code: "SH510310", listDate: "2013-03-25", level: "verified", note: "verified" },
  { code: "SZ159901", listDate: "2006-04-24", level: "verified", note: "verified" },
  { code: "SZ159919", listDate: "2012-05-28", level: "verified", note: "verified" },
  // 159922：增补五改判 pending_review（首末比 0.329 疑 1拆3，待公告终核）
  { code: "SZ159922", listDate: "2013-03-15", level: "pending_review", note: "pending_review" },
  { code: "SH512690", listDate: "2019-05-06", level: "verified", note: "verified（1拆2 疑多次）" },
  { code: "SH512800", listDate: "2017-08-03", level: "verified", note: "verified（1拆3）" },
  { code: "SH512480", listDate: "2019-06-12", level: "verified", note: "verified（1拆4）" },
  { code: "SH512170", listDate: "2019-06-17", level: "verified", note: "verified（1拆3）" },
  { code: "SH512760", listDate: "2019-06-12", level: "verified", note: "verified（1拆2）" },
  { code: "SH512000", listDate: "2016-09-14", level: "verified", note: "verified（1拆3）" },
  { code: "SZ159928", listDate: "2013-09-16", level: "pending_review", note: "pending_review（保守待核）" },
  { code: "SZ159995", listDate: "2020-02-10", level: "verified", note: "verified（疑多次 1拆2）" },
  // ---- 增补定稿升入本批的 2 只 ----
  { code: "SH510500", listDate: "2013-03-15", level: "verified", note: "verified（因子滞后根已定补源）" },
  {
    code: "SH512500",
    listDate: "2015-05-29",
    level: "event_suspected",
    note: "event_suspected（事件存疑：价格序列无台阶佐证不足，检索指认华夏 1拆4 基准 2022-12-02 未获原文佐证，待公告原文 PDF 终核；数值按等价不复权读取）",
  },
  // 不落行只文档记录（第二批余量，事件未终核）：
  // SH512880（国泰证券ETF）/ SH512660（军工ETF国泰）/ SH515030（新能源车ETF华夏）
  // —— 张冠李戴教训见文件头注释：核验必须原文 PDF 逐字比对。
];

/** 白名单代码集合（快速查重） */
export const ETF_META_WHITELIST_CODES = new Set(ETF_META_WHITELIST.map((e) => e.code));

/** 占位名：真名由侧车 /etf-meta 常规路径 upsert 覆盖（本模块不造名称） */
export const ETF_META_PLACEHOLDER_NAME = "__etf_pending__";

/**
 * 把白名单 16 只落进 stock_meta（幂等，单事务）：
 * - 不存在 → INSERT（name=占位、list_date=文档锚定值、is_st=0、note=三级标注）；
 * - 已存在且 name 仍为占位 → UPDATE list_date/note（保持占位名待侧车真名覆盖）；
 * - 已存在且已有真名（侧车已覆盖/人工维护）→ 只 UPDATE note（标注随最新核验结论刷新，
 *   不动 name/list_date）。
 * 侧车不可达时同样落（白名单是离线知识，不依赖网络）；失败只打日志不抛（不阻塞扫描）。
 */
export function seedEtfMetaRows(): void {
  try {
    const db = getDb();
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_meta'")
      .get();
    if (!exists) return; // 极旧库：不建表不阻塞
    const getRow = db.prepare("SELECT name FROM stock_meta WHERE code = ?");
    const insert = db.prepare(
      `INSERT INTO stock_meta (code, name, list_date, is_st, note) VALUES (?, ?, ?, 0, ?)`,
    );
    const updateFull = db.prepare(
      `UPDATE stock_meta SET list_date = ?, note = ? WHERE code = ?`,
    );
    const updateNote = db.prepare(`UPDATE stock_meta SET note = ? WHERE code = ?`);
    const tx = db.transaction(() => {
      for (const e of ETF_META_WHITELIST) {
        const row = getRow.get(e.code) as { name: string | null } | undefined;
        if (!row) {
          insert.run(e.code, ETF_META_PLACEHOLDER_NAME, e.listDate, e.note);
        } else if (row.name === ETF_META_PLACEHOLDER_NAME) {
          updateFull.run(e.listDate, e.note, e.code);
        } else {
          updateNote.run(e.note, e.code);
        }
      }
    });
    tx();
  } catch (err) {
    console.warn(`[etf-meta] 白名单落库失败（不阻塞）：${(err as Error).message ?? err}`);
  }
}
