/**
 * 鉴权骨架（Q1 占位，Q6 实装）——契约 §8 B 形态预留
 * ================================
 * A 形态（本批）：策略模块进程内 import data.*，无网络面，无鉴权需求。
 * 本文件仅提供 **token 中间件占位**，供 Q6 在 B 形态（HTTP 面）实装时挂载：
 *
 *   const app = createApp();
 *   app.use("/api/quant", createTokenAuthMiddleware({ tokenFromEnv: "QUANT_API_TOKEN" }));
 *
 * 本批**不挂载到任何路由**（不改变现有 server 行为，Playwright 回归不受影响）。
 * Q6 实装清单（占位约定，届时按实装文档定稿）：
 * - token 来源：环境变量 QUANT_API_TOKEN（B 形态启用时必配，缺失启动即失败）；
 * - 比对方式：恒定时间比较（timingSafeEqual），防时序侧信道；
 * - 头约定：`Authorization: Bearer <token>`；
 * - 失败语义：401 { error }（对齐契约 §7 错误码表，缺 token 同 401；
 *   参数畸形 401 而非 400，避免泄露校验细节）；
 * - 范围：仅量化策略面（/api/quant/*），不影响看板既有路由。
 */

import type { NextFunction, Request, Response } from "express";

/** Q6 实装标记：外部可据此判断鉴权是否已实装（本批恒为 false） */
export const TOKEN_AUTH_IMPLEMENTED = false;

/** Q6 实装提醒常量（占位实现内部引用；Q6 移除） */
export const Q6_NOT_IMPLEMENTED =
  "token 鉴权 Q6 实装：本批仅占位（契约 §8 B 形态预留），未挂载任何路由";

export interface TokenAuthOptions {
  /** 直接注入 token（测试用）；与 tokenFromEnv 二选一，均缺省时构造即抛 400 语义错误说明 */
  token?: string;
  /** 从该环境变量读取 token（生产推荐，默认 QUANT_API_TOKEN） */
  tokenFromEnv?: string;
  /** 保护路径前缀（默认全部挂载路由） */
  scopePrefix?: string;
}

/**
 * token 中间件占位（本批不实装）：
 * 返回一个标准 express 中间件，**当前行为恒为放行**（next()）并在首次调用时
 * 打一次警告日志——确保 Q6 前误挂载也不会静默生效，也不会破坏任何现有行为。
 * Q6 实装时替换函数体为真实 token 校验（约定见头注释），签名不变。
 */
export function createTokenAuthMiddleware(_options: TokenAuthOptions = {}) {
  let warned = false;
  return function tokenAuthPlaceholder(
    _req: unknown,
    _res: unknown,
    next: (err?: unknown) => void,
  ): void {
    if (!warned) {
      warned = true;
      console.warn(
        "[quant/auth] token 中间件为 Q6 占位实现（恒放行）；B 形态实装前不得暴露于公网。",
      );
    }
    void TOKEN_AUTH_IMPLEMENTED; // 引用占位常量，防未用告警并提示语义
    next();
  };
}

/** A 形态边界声明（契约 §8）：策略模块只可 import data.*，本导出仅供契约测试断言 */
export const AUTH_BOUNDARY = {
  /** 策略模块允许的 import 面：仅 src/server/quant/data.ts 的 data 导出 */
  allowedImports: ["data"] as const,
  /** 禁止策略模块直连的内部面 */
  forbiddenImports: ["src/server/db.ts（sqlite）", "src/server/akshare.ts（侧车 HTTP）"] as const,
} as const;

// 占位类型引用（保持 express 类型依赖显式，Q6 实装时直接可用）
export type TokenAuthRequest = Request & { quantAuth?: { token: string } };
