/**
 * 侧车分接口超时常量（Q2 N3，PM 定稿）
 * ================================
 * 背景（QA 观察 + W2 实测）：themeMap 上游 akshare stock_board_industry_name_em
 * 实测 12~16s，统一 4s 超时导致该接口永远降级（先超时先降，其余接口正常）。
 * PM 裁决：themeMap 放宽到 20s，其余接口维持 4s。
 *
 * 常量化每接口超时（单测锁定），SDK（data.ts sidecarGet）与 klines sync 按接口取值。
 *
 * T05-C 预算对齐说明（E09 核实结果，详见 scratch/s1-t05c-report.md §预算对齐）：
 * - 侧车 app.py:38 AK_TIMEOUT=25.0s（只读核实，侧车零改动）；原 Node 侧 4s/20s
 *   先于侧车超时=Node 截断侧车仍在跑的上游调用（互相截断+客户端重试堆积根因之一）；
 * - 对齐规则：Node 侧单次侧车 HTTP 等待上限 ≥ 侧车单上游预算 25s；
 * - 该源总预算仍由 source_registry.budget_ms 承载（东财 4000=交互面/
 *   腾讯 20000/侧车 25000=后台慢域），网关（sourceGateway）按登记值编排。
 */

/** 默认侧车超时（ms）：limitPool / limitHeight / breakRate / factors / klines sync
 * （T05-C 预算对齐：4000 → 25000 = 侧车 AK_TIMEOUT；Node 侧不再先于侧车截断，
 *   对齐基准 = source_registry.budget_ms（后台慢域 25000），E09 不一致核实修订） */
export const SIDECAR_TIMEOUT_MS = 25000;

/** themeMap 专用放宽：上游实测 12~16s，20s 留余量（PM 定稿）；T05-C 对齐后同样 25000 ≥ 25s，
 *  保留独立键位兼容（历史调用方按名取值不受影响） */
export const THEME_MAP_TIMEOUT_MS = 25000;

/** 按接口超时表（键与 data.* 面板一一对应；未列出的接口用 SIDECAR_TIMEOUT_MS）
 * T05-C 预算对齐：全部 ≥ 侧车预算 25000ms（app.py:38 AK_TIMEOUT=25.0s 只读核实；
 * 原 4s 先于侧车截断是重试堆积根因之一，Node 等待上限 ≥ 上游预算才不互相截断） */
export const SIDECAR_TIMEOUT_BY_API = {
  limitPool: 25000,
  limitHeight: 25000,
  breakRate: 25000,
  themeMap: THEME_MAP_TIMEOUT_MS,
  /** 复权因子（侧车 /api/factors，推导自腾讯源双拉，首次冷缓存可达 10s+，实测 20s+） */
  factors: 25000,
  /** K 线同步（stock-api 腾讯源，非侧车——常量归口在此便于单测；
   *  腾讯登记预算 budget_ms=20000，Node 等待上限 25000 ≥ 登记值不先于上游截断） */
  klinesSync: 25000,
} as const;

/** 取某接口的超时（未知名回退默认 4s） */
export function sidecarTimeoutFor(api: string): number {
  return (SIDECAR_TIMEOUT_BY_API as Record<string, number | undefined>)[api] ?? SIDECAR_TIMEOUT_MS;
}
