/**
 * 同花顺 iFind · hithink-finance CLI 客户端封装（期1B · item 64 影子取数）
 * ================================
 * 职责：spawn `hithink-finance` CLI 子进程完成 quote / daily-kline 取数，解析
 * JSON 信封。安全红线（任务条款 1）：
 * - 白名单命令：只允许 market snapshot / market history 两个只读子命令
 *   （CLI_COMMAND_WHITELIST 锁定；其他一律拒绝，不透传任意参数拼装）；
 * - Node 进程不读 API Key：不读 HITHINK_FINANCE_API_KEY、不读凭据文件、
 *   不给子进程传任何 Key 参数（CLI 自用本地凭据库；本模块零凭据面）；
 * - 无重试：adapter 内一次调用一次结果（重试归网关/调用方，本层不做）；
 * - 超时杀进程：子进程超过 budgetMs 直接 SIGKILL（防悬挂）。
 *
 * 时间语义（实测 0.2.12 版本）：CLI 的 date_ms / timestamp 为毫秒 epoch，
 * K 线 date_ms 落在 Asia/Shanghai 当日 00:00:00+08:00（如 1766332800000 =
 * 2025-12-22T00:00:00+08:00）。本模块按 Asia/Shanghai 解释，绝不按 UTC 取日期。
 */

import { spawn } from "node:child_process";

/** CLI 可执行名（PATH 解析；测试可注入假 CLI 路径） */
export const IFIND_CLI_BIN = "hithink-finance";
/** CLI 白名单命令（唯一允许的取数面；其余一律拒绝） */
export const CLI_COMMAND_WHITELIST = ["market snapshot", "market history"] as const;
export type WhitelistedCommand = (typeof CLI_COMMAND_WHITELIST)[number];

/** CLI 信封（ok=true 时 data 有值；ok=false 时 error 有值） */
export interface CliEnvelope<T = unknown> {
  ok: boolean;
  command?: string;
  data?: T;
  error?: {
    code: string;
    category?: string;
    message?: string;
    hint?: string;
    retryable?: boolean;
  };
  meta?: {
    request_id?: string;
    source?: string;
    count?: number;
    truncated?: boolean;
    cli_version?: string;
    schema_version?: string;
  };
}

/** 客户端依赖（全部注入；hermetic 单测用假 spawn） */
export interface IfindClientDeps {
  /** CLI 可执行（缺省 hithink-finance；测试注入假脚本路径） */
  bin?: string;
  /** 时钟（epoch ms；测试固定） */
  now?: () => number;
  /**
   * spawn 注入点（缺省 node:child_process.spawn）。签名对齐 Node：
   * 返回带 stdout/stderr 流与 pid 的子进程视图。测试注入假进程回放信封。
   */
  spawnImpl?: typeof spawn;
  /** 进程退出等待上限（ms；超时 SIGKILL。缺省 30000；测试可调小） */
  timeoutMs?: number;
}

/** CLI 调用失败（结构化；永不携带凭据） */
export class IfindCliError extends Error {
  code: string;
  category: string | null;
  requestId: string | null;
  retryable: boolean;
  exitCode: number | null;
  constructor(o: {
    code: string;
    message: string;
    category?: string | null;
    requestId?: string | null;
    retryable?: boolean;
    exitCode?: number | null;
  }) {
    super(o.message);
    this.name = "IfindCliError";
    this.code = o.code;
    this.category = o.category ?? null;
    this.requestId = o.requestId ?? null;
    this.retryable = o.retryable ?? false;
    this.exitCode = o.exitCode ?? null;
  }
}

/** 白名单校验：命令必须整体命中白名单（防任意子命令/参数注入） */
export function assertWhitelisted(argv: readonly string[]): void {
  const cmd = argv.join(" ");
  if (!CLI_COMMAND_WHITELIST.some((w) => cmd === w || cmd.startsWith(`${w} `))) {
    throw new IfindCliError({
      code: "IFIND_CMD_NOT_WHITELISTED",
      message: `命令不在白名单：${cmd}（允许：${CLI_COMMAND_WHITELIST.join(" / ")}）`,
    });
  }
}

/**
 * 执行一条白名单 CLI 命令并解析 JSON 信封。
 * - spawn(bin, argv, { shell: false })：参数数组直传，不经 shell 拼接（防注入）；
 * - 环境只透传 PATH/HOME 等必需变量，显式剔除 HITHINK_FINANCE_API_KEY
 *   （Node 进程不读 API Key——即便外部环境带了，也不下传子进程）；
 * - 超时 SIGKILL；非 0 退出且无信封 → IFIND_CLI_CRASH；ok=false → 信封错误码上抛。
 */
export async function runCliCommand<T = unknown>(
  argv: readonly string[],
  deps: IfindClientDeps = {},
): Promise<{ envelope: CliEnvelope<T>; latencyMs: number }> {
  assertWhitelisted(argv);
  const bin = deps.bin ?? IFIND_CLI_BIN;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const timeoutMs = deps.timeoutMs ?? 30000;
  const started = (deps.now ?? (() => Date.now()))();

  return new Promise((resolve, reject) => {
    // 凭据最小化：只透传运行必需变量，从 process.env 白名单拷贝（唯一 env 读取点，
    // 键固定为 PATH/HOME/TMPDIR/LANG/LC_ALL——绝不读 HITHINK_FINANCE_API_KEY，
    // 且下方显式把 Key 变量置空双保险）；静态测试锁死本文件是唯一 env 读取点。
    const env: Record<string, string> = {};
    for (const k of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    const child = spawnImpl(bin, [...argv], {
      shell: false,
      env: { ...env, HITHINK_FINANCE_API_KEY: "" } as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
        reject(new IfindCliError({
          code: "IFIND_CLI_TIMEOUT",
          message: `CLI 子进程超 ${timeoutMs}ms 未退出，已 SIGKILL（无重试）`,
        }));
      }
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new IfindCliError({
        code: "IFIND_CLI_SPAWN_FAILED",
        message: `CLI 无法启动：${err.message}`,
      }));
    });
    child.on("close", (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const latencyMs = (deps.now ?? (() => Date.now()))() - started;
      // 解析 stdout JSON 信封（Key 不可能出现在 stdout：本模块从不传 Key）
      let envelope: CliEnvelope<T> | null = null;
      try {
        envelope = JSON.parse(stdout) as CliEnvelope<T>;
      } catch {
        envelope = null;
      }
      if (!envelope) {
        reject(new IfindCliError({
          code: "IFIND_CLI_CRASH",
          message: `CLI 退出码 ${exitCode} 且无 JSON 信封（stderr 前 200 字：${stderr.slice(0, 200)}）`,
          exitCode,
        }));
        return;
      }
      if (envelope.ok === false) {
        reject(new IfindCliError({
          code: envelope.error?.code ?? "IFIND_CLI_UNKNOWN_ERROR",
          message: envelope.error?.message ?? `CLI 业务错误（exit=${exitCode}）`,
          category: envelope.error?.category ?? null,
          requestId: envelope.meta?.request_id ?? null,
          retryable: envelope.error?.retryable ?? false,
          exitCode,
        }));
        return;
      }
      resolve({ envelope, latencyMs });
    });
  });
}

// ---------------------------------------------------------------------------
// 时间语义：date_ms 按 Asia/Shanghai 解释（实测 K 线 date_ms=CST 零点）
// ---------------------------------------------------------------------------

/** Asia/Shanghai 固定 +08:00（中国大陆无夏令时；CLI 契约口径） */
export const IFIND_TZ_OFFSET_MINUTES = 480;

/** date_ms → 业务日 YYYY-MM-DD（按 Asia/Shanghai；不是按 UTC） */
export function dateMsToCstDate(ms: number): string {
  const shifted = new Date(ms + IFIND_TZ_OFFSET_MINUTES * 60_000);
  return shifted.toISOString().slice(0, 10);
}

/** date_ms → 带偏移 ISO（Asia/Shanghai 口径；修订链 event_at 用） */
export function dateMsToCstOffsetIso(ms: number): string {
  const shifted = new Date(ms + IFIND_TZ_OFFSET_MINUTES * 60_000);
  return `${shifted.toISOString().slice(0, 19)}+08:00`;
}

/** 业务日 YYYY-MM-DD（Asia/Shanghai）→ 当日 CST 零点的 epoch ms（CLI --start-ms/--end-ms 入参） */
export function cstDateToDateMs(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new IfindCliError({ code: "IFIND_BAD_DATE", message: `业务日必须是 YYYY-MM-DD：${date}` });
  }
  return Date.parse(`${date}T00:00:00+08:00`);
}

// ---------------------------------------------------------------------------
// 白名单命令构造（参数面收口；调用方不自行拼 argv）
// ---------------------------------------------------------------------------

/** thscode 规范：6 位数字 + .SH/.SZ/.BJ（CLI 契约 /^\\d{6}\\.(SH|SZ|BJ)$/iu） */
export function toThsCode(instrumentId: string): string {
  const s = String(instrumentId ?? "").trim().toUpperCase();
  // 平台内码 SH600519 → 600519.SH
  const m = /^(SH|SZ|BJ)(\d{6})$/.exec(s);
  if (m) return `${m[2]}.${m[1]}`;
  // 已是 thscode 形态则原样校验
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(s)) return s;
  throw new IfindCliError({
    code: "IFIND_BAD_INSTRUMENT",
    message: `无法解析标的：${instrumentId}（支持 SH600519 / 600519.SH 形态）`,
  });
}

/** market snapshot 参数（quote 域；单次 ≤ N 个标的） */
export function buildSnapshotArgv(thsCodes: readonly string[]): string[] {
  if (thsCodes.length === 0 || thsCodes.length > 50) {
    throw new IfindCliError({ code: "IFIND_BAD_BATCH", message: `snapshot 单批 1..50 个标的：${thsCodes.length}` });
  }
  return ["market", "snapshot", "--thscodes", thsCodes.join(",")];
}

/** market history 参数（daily-kline 域；单标的 + 窗口） */
export function buildHistoryArgv(thsCode: string, fromMs: number, toMs: number, adjust: "none" | "forward" | "backward" = "none"): string[] {
  if (toMs < fromMs) {
    throw new IfindCliError({ code: "IFIND_BAD_WINDOW", message: `窗口倒置：to(${toMs}) < from(${fromMs})` });
  }
  // CLI 契约：单次窗口 ≤ 10 年
  if (toMs - fromMs > 10 * 366 * 86400_000) {
    throw new IfindCliError({ code: "IFIND_WINDOW_TOO_LONG", message: "窗口超 10 年上限（CLI 契约）" });
  }
  return ["market", "history", "--thscode", thsCode, "--start-ms", String(fromMs), "--end-ms", String(toMs), "--adjust", adjust];
}

/** snapshot 信封 → 规范化快照行（原始字段直通，不做单位换算——换算归 adapter 清洗层） */
export interface CliSnapshotRow {
  thscode: string;
  lastPrice: number | null;
  priceChange: number | null;
  priceChangeRatioPct: number | null;
  openPrice: number | null;
  highPrice: number | null;
  lowPrice: number | null;
  prevPrice: number | null;
  volume: number | null;
  turnover: number | null;
  /** 快照数据就绪时间（毫秒；CLI data.timestamp） */
  readyMs: number | null;
  requestId: string | null;
  latencyMs: number;
}

export function parseSnapshotEnvelope(env: CliEnvelope, latencyMs: number): CliSnapshotRow[] {
  const data = env.data as { timestamp?: number | null; item?: Record<string, unknown>[] } | undefined;
  const item = Array.isArray(data?.item) ? data!.item! : [];
  return item.map((r) => ({
    thscode: String(r.thscode ?? ""),
    lastPrice: numOrNull(r.last_price),
    priceChange: numOrNull(r.price_change),
    priceChangeRatioPct: numOrNull(r.price_change_ratio_pct),
    openPrice: numOrNull(r.open_price),
    highPrice: numOrNull(r.high_price),
    lowPrice: numOrNull(r.low_price),
    prevPrice: numOrNull(r.prev_price),
    volume: numOrNull(r.volume),
    turnover: numOrNull(r.turnover),
    readyMs: data?.timestamp ?? null,
    requestId: env.meta?.request_id ?? null,
    latencyMs,
  }));
}

/** history 信封 → 规范化 K 线行（date_ms 按 CST 解释；字段直通不换算） */
export interface CliKlineRow {
  /** 业务日 YYYY-MM-DD（date_ms 按 Asia/Shanghai 解释） */
  date: string;
  /** 原始 date_ms（evidence 用） */
  dateMs: number;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  /** 成交额（源原始口径——CLI 返回原始货币「元」，万元换算归 adapter 清洗层核对） */
  turnover: number | null;
  requestId: string | null;
  latencyMs: number;
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function parseHistoryEnvelope(env: CliEnvelope, latencyMs: number): CliKlineRow[] {
  const data = env.data as { item?: Record<string, unknown>[] } | undefined;
  const item = Array.isArray(data?.item) ? data!.item! : [];
  const out: CliKlineRow[] = [];
  for (const bar of item) {
    out.push({
      date: dateMsToCstDate(Number(bar.date_ms)),
      dateMs: Number(bar.date_ms),
      open: numOrNull(bar.open_price),
      high: numOrNull(bar.high_price),
      low: numOrNull(bar.low_price),
      close: numOrNull(bar.close_price),
      volume: numOrNull(bar.volume),
      turnover: numOrNull(bar.turnover),
      requestId: env.meta?.request_id ?? null,
      latencyMs,
    });
  }
  return out;
}
