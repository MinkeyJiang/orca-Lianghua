import stocks from "stock-api";
import type { Stock, Kline } from "../shared/types.js";
import { HttpError } from "../shared/codes.js";
import { normalizeCode } from "../shared/codes.js";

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
  try {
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
