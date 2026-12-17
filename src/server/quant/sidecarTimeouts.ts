/**
 * 侧车分接口超时常量（Q2 N3，PM 定稿）
 * ================================
 * 背景（QA 观察 + W2 实测）：themeMap 上游 akshare stock_board_industry_name_em
 * 实测 12~16s，统一 4s 超时导致该接口永远降级（先超时先降，其余接口正常）。
 * PM 裁决：themeMap 放宽到 20s，其余接口维持 4s。
 *
 * 常量化每接口超时（单测锁定），SDK（data.ts sidecarGet）与 klines sync 按接口取值。
 */

/** 默认侧车超时（ms）：limitPool / limitHeight / breakRate / factors / klines sync */
export const SIDECAR_TIMEOUT_MS = 4000;

/** themeMap 专用放宽：上游实测 12~16s，20s 留余量（PM 定稿） */
export const THEME_MAP_TIMEOUT_MS = 20000;

/** 按接口超时表（键与 data.* 面板一一对应；未列出的接口用 SIDECAR_TIMEOUT_MS） */
export const SIDECAR_TIMEOUT_BY_API = {
  limitPool: 4000,
  limitHeight: 4000,
  breakRate: 4000,
  themeMap: THEME_MAP_TIMEOUT_MS,
  /** 复权因子（侧车 /api/factors，推导自腾讯源双拉，首次冷缓存可达 10s+，实测 20s+） */
  factors: 4000,
  /** K 线同步（stock-api 腾讯源，非侧车——常量归口在此便于单测） */
  klinesSync: 4000,
} as const;

/** 取某接口的超时（未知名回退默认 4s） */
export function sidecarTimeoutFor(api: string): number {
  return (SIDECAR_TIMEOUT_BY_API as Record<string, number | undefined>)[api] ?? SIDECAR_TIMEOUT_MS;
}
