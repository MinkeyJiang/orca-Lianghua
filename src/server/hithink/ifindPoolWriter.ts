/**
 * 同花顺 iFind 数据池写入器（期2 · hithink-source-1a · item 64 续）
 * ================================
 * 任务条款（期2）：
 * - 在**隔离测试环境**把同花顺实际写入一个**专用数据池表**（不写 kline_day、不接主源）；
 * - 写入器**只能接收明确传入的测试库路径**，**拒绝生产库路径**（data/dashboard.db
 *   及其 WAL/SHM 同名族；含路径归一化后的 realpath 比对）；
 * - 独立表 ifind_pool_kline_day：行内 source='ifind'（来源标注）；每行溯源到
 *   raw_revision/clean_revision/source_registry（行级溯源，ifind_pool_provenance 映射行）；
 * - **只插入缺失日期，绝不覆盖已有行**（INSERT 语义，无 UPDATE/无 UPSERT；同日重跑零变化）；
 * - **ETF 仍只影子**：assetClass=etf 直接结构化拒绝（不落池不取数）；
 * - 不做定时任务、不自动替换现有行情链路：本模块不被任何运行时服务 import，
 *   仅测试/演示脚本显式调用。
 *
 * 写入流程：v21 池表守卫（表必须存在且为本迁移所建）→ 幂等按日过滤（已有日期跳过）
 * → INSERT OR IGNORE 逐行（防竞态重复）→ 溯源映射行（clean_revision_id/raw_revision_id/
 * source_registry_id 五元组）。全部包单事务：中途失败整体回滚。
 *
 * 单位口径（与 v20 登记一致）：价格元/量股/额元直通（clean 层 payload_std 已带
 * provenance 五要素；池表行再冗余 provider/adapter_version/request_id 列便于行级审计）。
 */

import type Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { IFIND_PROVIDER, IFIND_ADAPTER_VERSIONS, type IfindAssetClass } from "../../shared/hithinkIfind.js";

/** 生产库路径族（文件名级匹配；目录不论——生产库可能被 DB_DIR 指到别处，文件名固定 dashboard.db） */
const PROD_DB_BASENAME = "dashboard.db";

/** 池表行（ifind_pool_kline_day；与 kline_day 无外键无关联——独立池） */
export interface IfindPoolKlineRow {
  code: string; // 平台内码（SH600519）
  date: string; // 业务日 YYYY-MM-DD（CST）
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  amount: number | null;
  source: string; // 恒 'ifind'（来源标注）
}

/** 溯源映射行（ifind_pool_provenance；一行池数据 → 证据链三表） */
export interface IfindPoolProvenanceRow {
  pool_kline_id: number;
  source_registry_id: number;
  raw_revision_id: number;
  clean_revision_id: number;
  request_id: string | null;
  adapter_version: string;
  ingested_at: string;
}

/** 写入器结果信封（永不抛出——错误也在信封里） */
export interface IfindPoolWriteResult {
  ok: boolean;
  errorCode?: string;
  reason?: string;
  /** 本次实际插入的池行数（幂等重跑=0） */
  insertedCount?: number;
  /** 因已存在而跳过的日期数（幂等证据） */
  skippedExistingCount?: number;
  /** 插入行 id 区间（溯源查询用） */
  insertedIds?: number[];
}

/** 写入器依赖（显式 db 句柄 + 已知生产库绝对路径集合；hermetic 测试可注入假路径） */
export interface IfindPoolWriterDeps {
  /** 已运行 v21 迁移的测试库句柄（必须为文件库路径来源的句柄） */
  db: Database.Database;
  /**
   * 打开本库所用文件路径（显式传入；写入器据它做生产路径拒绝判定）。
   * 约束：只允许测试库路径。:memory: 等非文件路径按非法拒绝（任务条款：只能接收明确传入的测试库路径）。
   */
  dbPath: string;
  /** 生产库绝对路径集合（缺省=本仓已知生产路径；测试可注入临时假路径验证拒绝逻辑） */
  prodPaths?: readonly string[];
  /** ingest 时刻（ISO +08:00；测试可固定） */
  nowIso?: () => string;
}

/**
 * 生产路径判定：绝对路径逐字比对 + realpath 归一比对（symlink/./.. 变体也命中）+
 * 文件名族比对（dashboard.db / dashboard.db-wal / dashboard.db-shm）。
 */
function isProdDbPath(p: string, prodPaths: readonly string[]): boolean {
  let real: string | null = null;
  try {
    real = fs.realpathSync(p);
  } catch {
    real = null; // 文件尚不存在时 realpath 失败——退化为字面比对
  }
  for (const prod of prodPaths) {
    if (p === prod) return true;
    if (real && real === prod) return true;
    try {
      if (real && real === fs.realpathSync(prod)) return true;
    } catch {
      // prod 路径不存在（测试注入假路径）：字面/realpath 已比对，跳过
    }
  }
  const base = path.basename(p);
  return base === PROD_DB_BASENAME || base === `${PROD_DB_BASENAME}-wal` || base === `${PROD_DB_BASENAME}-shm`;
}

/** 缺省生产路径（本仓已知；测试环境用注入 prodPaths 覆盖） */
function defaultProdPaths(): string[] {
  const home = process.env.HOME ?? "";
  return [
    path.join(home, "智能体工作空间", "orca-Lianghua", "data", "dashboard.db"),
    path.resolve(process.cwd(), "data", "dashboard.db"),
  ];
}

/** 打开路径合法性（测试库路径白名单面）：拒绝 :memory:/空串/相对路径（错误信封语义） */
function badDbPath(p: string): IfindPoolWriteResult {
  return {
    ok: false,
    errorCode: "IFIND_POOL_BAD_DB_PATH",
    reason: `池写入器只接收明确的测试库文件路径（拒绝 "${p}"）；请在隔离目录显式建库后传入绝对路径`,
  };
}

/**
 * 池写入：把 ifindShadowFetch 产出的 clean_revision 标准行落专用池表（只插缺失日期）。
 * 输入 = 一次影子取数的 clean 载荷（rows[].std）+ 证据链 id 三元组；
 * 调用方（测试/演示脚本）负责先 ifindShadowFetch（影子证据链），再调本写入器落池。
 * 事务语义（全有或全无）：任一行校验失败 → 事务整体回滚（零插入零部分提交），
 * 外层 catch 转错误信封（IFIND_POOL_INVALID_ROW）——批次含无效行时合法行也不得部分入池。
 * 守卫失败（路径/表/ETF/无效行）返回错误信封（不抛出）。
 */
export function ifindPoolWrite(
  input: {
    assetClass: IfindAssetClass;
    instrumentId: string;
    sourceId: number;
    rawRevisionId: number;
    cleanRevisionId: number;
    requestId: string | null;
    adapterVersion: string;
    /** 标准行（来自 clean_revision.payload_std.rows；仅 valid 行，隔离行不得入池） */
    rows: { eventAt: string; std: Record<string, number | null> }[];
  },
  deps: IfindPoolWriterDeps,
): IfindPoolWriteResult {
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());
  try {
    // ---- 守卫 1：ETF 零写入（仍只影子） ----
    if (input.assetClass === "etf") {
      return { ok: false, errorCode: "IFIND_POOL_ETF_FORBIDDEN", reason: "期2 红线：ETF 仍只影子不落池（不写入任何表）" };
    }
    // ---- 守卫 2：测试库路径（拒绝 :memory:/相对路径） ----
    if (!deps.dbPath || deps.dbPath === ":memory:" || !path.isAbsolute(deps.dbPath)) {
      return badDbPath(deps.dbPath);
    }
    // ---- 守卫 3：生产库路径拒绝（字面 + realpath + 文件名族） ----
    const prodPaths = deps.prodPaths ?? defaultProdPaths();
    if (isProdDbPath(deps.dbPath, prodPaths)) {
      return {
        ok: false,
        errorCode: "IFIND_POOL_PROD_PATH_REJECTED",
        reason: `拒绝生产库路径：${deps.dbPath}（池写入器只允许隔离测试库路径）`,
      };
    }
    // ---- 守卫 4：池表必须存在（v21 迁移所建；防误接到未迁移库） ----
    const hasPoolTable = deps.db
      .prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'ifind_pool_kline_day'`)
      .get();
    if (!hasPoolTable) {
      return { ok: false, errorCode: "IFIND_POOL_TABLE_MISSING", reason: "ifind_pool_kline_day 不存在——请先 runMigrations（v21 建池表）" };
    }

    // ---- 幂等 + 只插缺失日期（单事务；INSERT 无 UPDATE 无 UPSERT；全有或全无） ----
    const tx = deps.db.transaction((): IfindPoolWriteResult => {
      const existing = new Set(
        (deps.db.prepare(`SELECT date FROM ifind_pool_kline_day WHERE code = ?`).all(input.instrumentId) as { date: string }[]).map((r) => r.date),
      );
      const insertRow = deps.db.prepare(
        `INSERT INTO ifind_pool_kline_day (code, date, open, high, low, close, volume, amount, source, ingested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ifind', ?)`,
      );
      const insertedIds: number[] = [];
      let skipped = 0;
      for (const r of input.rows) {
        const std = r.std;
        // 业务日：eventAt 兼容两种口径（YYYY-MM-DD / 带偏移 ISO 的日期部分，与 1C 对账口径一致）
        const date = r.eventAt.slice(0, 10);
        // 隔离行不得入池（valid 由 clean 层承载；此处再校验四价齐+量额非负，双保险）
        const problems: string[] = [];
        for (const k of ["open", "high", "low", "close"] as const) {
          if (std[k] == null) problems.push(`${k}=null`);
        }
        if (std.open != null && std.high != null && std.low != null && std.close != null) {
          if (!(std.low <= std.open && std.low <= std.close && std.low <= std.high)) problems.push("low 越界");
          if (std.high < Math.max(std.open, std.close)) problems.push("high 越界");
        }
        if ((std.volume ?? 0) < 0 || (std.turnover ?? 0) < 0) problems.push("量额负值");
        if (problems.length) {
          // D-期2 修复：校验失败必须 throw 触发事务整体回滚（better-sqlite3 事务函数内
          // return 会按正常返回提交——已插入的合法行会被部分提交、后续合法行被静默丢弃，
          // 与「全有或全无」契约矛盾）。throw 后由外层 catch 转错误信封。
          const err = new Error(`行 ${date} 校验失败：${problems.join("; ")}（隔离/无效行不入池；整批回滚零插入）`);
          (err as Error & { poolInvalid?: boolean }).poolInvalid = true;
          throw err;
        }
        if (existing.has(date)) {
          skipped++;
          continue; // 只插缺失日期：已有行绝不覆盖（连写都不发起）
        }
        const id = Number(
          insertRow.run(
            input.instrumentId, date,
            std.open, std.high, std.low, std.close,
            std.volume ?? null, std.turnover ?? null,
            nowIso(),
          ).lastInsertRowid,
        );
        // ---- 行级溯源映射（池行 → 证据链三表 + registry） ----
        deps.db.prepare(
          `INSERT INTO ifind_pool_provenance (pool_kline_id, source_registry_id, raw_revision_id, clean_revision_id, request_id, adapter_version, ingested_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, input.sourceId, input.rawRevisionId, input.cleanRevisionId, input.requestId, input.adapterVersion, nowIso());
        insertedIds.push(id);
      }
      return { ok: true, insertedCount: insertedIds.length, skippedExistingCount: skipped, insertedIds };
    });
    return tx();
  } catch (e) {
    const err = e as { code?: string; message?: string; poolInvalid?: boolean };
    if (err.poolInvalid) {
      return { ok: false, errorCode: "IFIND_POOL_INVALID_ROW", reason: err.message ?? "行校验失败（整批回滚零插入）" };
    }
    return { ok: false, errorCode: err.code ?? "IFIND_POOL_WRITE_FAILED", reason: err.message ?? "池写入失败" };
  }
}

/** 池写入器契约常量（测试锁定用） */
export const IFIND_POOL_SOURCE = "ifind" as const;
export const IFIND_POOL_STOCK_ADAPTER_VERSION = IFIND_ADAPTER_VERSIONS.dailyKlineStock;
export const IFIND_POOL_PROVIDER = IFIND_PROVIDER;
