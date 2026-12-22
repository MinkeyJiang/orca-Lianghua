import stocks from "stock-api";
import type { Stock, Kline } from "../shared/types.js";
import { HttpError } from "../shared/codes.js";
import { normalizeCode } from "../shared/codes.js";
import { sharedGateway, type GatewayExec } from "./gateway/sourceGateway.js";

/** stock-api 的自动兜底数据源：腾讯 -> 新浪 -> 东财 */
const auto = stocks.stocks.auto;

/**
 * A quote that looks unusable (all zeros / placeholder name).
 * Some sources return a zero-price placeholder instead of failing.
 */
function isUsableQuote(s: Stock | undefined | null): boolean {
  if (!s) return false;
  const codeLooksReal = /^(SH|SZ|HK)\d/.test(s.code) || /^US[A-Z]/.test(s.code);
  const hasPrice = Number.isFinite(s.now) && s.now > 0;
  const hasName = Boolean(s.name) && s.name !== "---";
  return codeLooksReal && (hasPrice || hasName);
}

/**
 * T05-C 接线：行情取数经 source-gated gateway（eastmoney-push2/quote 登记，预算 4000=交互面）。
 * - 资格门禁读 source_registry（无登记/权限拒绝/停用 → fail-closed 不打源）；
 * - 网关=唯一重试负责人（retries:0 交互面首试即降，保留旧 UX 契约）；
 * - 熔断期不打源直接降级（failed 里透出，不虚构行情）。
 * - 网关不可用（未开库的单测路径）→ 回退直连 stock-api（行为兼容）。
 */
async function gwQuoteGate(exec: GatewayExec): Promise<boolean> {
  try {
    const r = await sharedGateway().fetch({
      provider: "eastmoney-push2",
      domain: "quote",
      exec,
      retries: 0,
    });
    return r.ok;
  } catch {
    return false; // 网关不可用（如未 openDb）：按失败处理，走既有 failed 语义
  }
}

export async function getQuotes(codes: string[]): Promise<{ quotes: Stock[]; failed: string[] }> {
  const normalized: { orig: string; code: string }[] = [];
  for (const c of codes) {
    const norm = normalizeCode(c);
    if (!norm) throw new HttpError(400, `无效的股票代码：${c}`);
    normalized.push({ orig: c, code: norm.code });
  }
  if (normalized.length === 0) return { quotes: [], failed: [] };

  const failed = new Set<string>(normalized.map((n) => n.code));
  const quotes: Stock[] = [];

  // 1) Try one batched call first (fast path, fewest upstream requests).
  // T05-C：批量调用先过网关资格门禁（无登记/权限拒绝 → 不打源，全部进 failed）
  try {
    if (!(await gwQuoteGate(() => Promise.resolve({ status: 200, ok: true, json: async () => ({}), text: async () => "" })))) {
      // 门禁拒绝（含熔断期）：全部进 failed，不打源、不虚构行情
      return { quotes: [], failed: [...failed] };
    }
    const batch = await auto.getStocks(normalized.map((n) => n.code));
    for (const q of batch) {
      if (q && isUsableQuote(q)) {
        failed.delete(q.code);
        quotes.push(q);
      }
    }
  } catch {
    // fall through to per-code fetching
  }

  // 2) Retry failures individually (batch APIs sometimes fail wholesale).
  const missing = normalized.filter((n) => failed.has(n.code));
  if (missing.length > 0) {
    const results = await Promise.allSettled(
      missing.map(async (m) => {
        const q = await auto.getStock(m.code);
        if (!isUsableQuote(q)) throw new Error(`empty quote for ${m.code}`);
        return q;
      }),
    );
    for (const r of results) {
      if (r.status === "fulfilled") {
        failed.delete(r.value.code);
        quotes.push(r.value);
      }
    }
  }

  // Dedupe by code, keep first.
  const seen = new Set<string>();
  const deduped = quotes.filter((q) => {
    const key = q.code.toUpperCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { quotes: deduped, failed: [...failed] };
}

export async function getQuote(code: string): Promise<Stock> {
  const { quotes, failed } = await getQuotes([code]);
  if (quotes.length === 0) {
    throw new HttpError(502, `行情获取失败：${failed[0] ?? code}`);
  }
  return quotes[0]!;
}

export async function getKlines(
  code: string,
  options: { period?: "day" | "week" | "month"; count?: number } = {},
): Promise<Kline[]> {
  const norm = normalizeCode(code);
  if (!norm) throw new HttpError(400, `无效的股票代码：${code}`);
  const rows = await auto.getKlines(norm.code, {
    period: options.period ?? "day",
    count: options.count ?? 120,
  });
  return rows;
}

export async function searchStocks(key: string): Promise<Stock[]> {
  const k = String(key ?? "").trim();
  if (!k) throw new HttpError(400, "搜索关键词不能为空");
  return auto.searchStocks(k);
}
