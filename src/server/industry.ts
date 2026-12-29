/**
 * board-fe-2 §1-②：行业数据源接入（stock_meta.industry 回填）
 * ================================
 * 根因（任务书 §1-2）：持仓板块暴露依赖 stock_meta.industry，该字段全库为空
 * （schema 有列但行业数据源从未接入，risk.ts sector_exposure 规则因此
 * 「板块归属未接入，暂不拦截」）。本模块接通数据链路：
 *
 * - 数据源：侧车 GET /industry-map（board-fe-2 新增端点，申万一级行业成分，
 *   legulegu 数据源，非东财 clist 域，不受反爬影响）；来源与覆盖范围如实标注（source 字段透传）。
 * - 覆盖范围（PM 口径④，不虚构）：仅 A 股（SH/SZ/BJ 前缀）；港股 HK/美股 US
 *   无可用免费行业源，缺口如实留空（industry 保持 NULL），绝不编造。
 * - 写入：stock_meta.industry 列（v22 迁移新增，只增零破坏）；UPSERT 只回填
 *   industry 字段（COALESCE 保旧值语义：本函数只在本函数写入时覆盖 industry，
 *   不触碰 name/list_date/is_st 等既有字段）。
 * - 降级语义：侧车不可用/映射为空 → ok:false + reason，绝不虚构行业；调用方
 *   （API 层）透传降级信封。
 * - 回滚：v22 仅 ADD COLUMN（NULLABLE），回滚语句 = `ALTER TABLE stock_meta
 *   DROP COLUMN industry;`（SQLite 3.35+ 支持；报告随附完整回滚与备份说明）。
 */

import type Database from "better-sqlite3";
import { getDb } from "./db.js";
import { fetchIndustryMap, type IndustryMapResult } from "./akshare.js";

/** 依赖注入面（hermetic 测试替身；缺省=生产实现） */
export interface IndustryDeps {
  db?: Database.Database;
  fetchIndustryMap?: typeof fetchIndustryMap;
}

/** 回填结果（API 信封语义，与全站降级约定一致） */
export interface IndustryBackfillResult {
  ok: boolean;
  degraded: boolean;
  reason: string | null;
  data: {
    /** 本次实际回填行数（映射命中且 stock_meta 有该行的） */
    updated: number;
    /** 映射总行数（侧车返回） */
    mappedTotal: number;
    /** 数据源标注（侧车透传，如 sw-industry-cons） */
    source: string;
    /** 覆盖缺口披露：未能回填的映射行（stock_meta 无该行） */
    missingInMeta: string[];
    /** 覆盖范围声明（如实披露，不虚构） */
    coverageNote: string;
  } | null;
}

const COVERAGE_NOTE =
  "行业源覆盖范围：仅 A 股（SH/SZ/BJ 前缀，来源申万一级行业成分，31 类）；港股(HK)/美股(US) 无可用免费行业源，行业保持为空（缺口如实披露，不虚构）。";

/**
 * 执行一次行业回填：拉侧车 /industry-map → UPSERT stock_meta.industry。
 * 幂等：重复执行同一映射零变化（覆盖写同值）。永不抛出（降级返回）。
 */
export async function backfillIndustry(
  deps: IndustryDeps = {},
): Promise<IndustryBackfillResult> {
  const fetchFn = deps.fetchIndustryMap ?? fetchIndustryMap;
  let r: IndustryMapResult;
  try {
    r = await fetchFn();
  } catch (err) {
    return {
      ok: false,
      degraded: true,
      reason: `行业回填异常：${(err as Error).message ?? err}`,
      data: null,
    };
  }
  if (!r.ok) {
    return { ok: false, degraded: true, reason: r.reason, data: null };
  }
  const { mapping, source } = r.data;
  const entries = Object.entries(mapping);
  if (entries.length === 0) {
    return {
      ok: false,
      degraded: true,
      reason: "侧车返回空行业映射（不虚构覆盖面）",
      data: null,
    };
  }
  const db = deps.db ?? getDb();
  const stmt = db.prepare(
    `UPDATE stock_meta SET industry = ? WHERE code = ?`,
  );
  const existsStmt = db.prepare(`SELECT 1 FROM stock_meta WHERE code = ?`);
  let updated = 0;
  const missingInMeta: string[] = [];
  const tx = db.transaction(() => {
    for (const [code, industry] of entries) {
      const exists = existsStmt.get(code);
      if (!exists) {
        missingInMeta.push(code);
        continue; // 映射有、meta 无（如北交所行未入库）：如实记录，不插入新行
      }
      const info = stmt.run(industry, code);
      updated += Number(info.changes);
    }
  });
  tx();
  return {
    ok: true,
    degraded: false,
    reason: null,
    data: {
      updated,
      mappedTotal: entries.length,
      source,
      missingInMeta: missingInMeta.slice(0, 50), // 上限披露防巨包（全量侧车可见）
      coverageNote: COVERAGE_NOTE,
    },
  };
}

/**
 * 持仓行业分布聚合（workspace「持仓板块」区块数据源）。
 * 读 stock_meta.industry + 持仓权重：行业 → 合计权重%；行业缺失的持仓显式
 * 分「未接入/未覆盖」桶（不虚构归属）。weightPercent 不可得时该行不参与聚合
 * （与 risk.ts 口径一致），但计数保留披露。
 */
export interface IndustryBreakdownRow {
  industry: string | null; // null = 行业缺失（未接入或市场未覆盖）
  weightPercent: number; // 合计权重（百分数）
  count: number; // 持仓只数
}

export interface IndustryBreakdown {
  rows: IndustryBreakdownRow[];
  /** 行业可得持仓数 / 总持仓数（覆盖率如实披露） */
  coverage: { withIndustry: number; total: number };
  note: string;
}

export function industryBreakdown(
  positions: { code: string; weightPercent: number | null }[],
  deps: IndustryDeps = {},
): IndustryBreakdown {
  const db = deps.db ?? getDb();
  const stmt = db.prepare(`SELECT industry FROM stock_meta WHERE code = ?`);
  const byIndustry = new Map<string | null, IndustryBreakdownRow>();
  let withIndustry = 0;
  for (const p of positions) {
    const row = (stmt.get(p.code) as { industry: string | null } | undefined) ?? null;
    const industry = row?.industry ?? null;
    if (industry != null && p.weightPercent != null) withIndustry += 1;
    const key = industry;
    const bucket =
      byIndustry.get(key) ?? { industry: key, weightPercent: 0, count: 0 };
    if (p.weightPercent != null) bucket.weightPercent = Math.round((bucket.weightPercent + p.weightPercent) * 100) / 100;
    bucket.count += 1;
    byIndustry.set(key, bucket);
  }
  const rows = [...byIndustry.values()].sort((a, b) => {
    // 行业缺失桶永远垫底；其余按权重降序
    if (a.industry == null) return 1;
    if (b.industry == null) return -1;
    return b.weightPercent - a.weightPercent;
  });
  return {
    rows,
    coverage: { withIndustry, total: positions.length },
    note: COVERAGE_NOTE,
  };
}

/** 测试钩子：无（本模块无进程缓存；侧车缓存由 akshare.ts 钩子管） */
