import type { Market } from "./types.js";

const MARKETS: readonly Market[] = ["SH", "SZ", "HK", "US"] as const;

/**
 * Parse and normalize a user-entered stock code.
 *
 * Accepted shapes (case-insensitive):
 *   SH510500 / sh510500 / 510500 (SH inferred) — Shanghai
 *   SZ000651 / 000651 (SZ inferred when starts with 0/3) — Shenzhen
 *   600519 -> SH600519, HK00700 / 00700 -> HK00700
 *   USAAPL / US.AAPL / AAPL -> USAAPL (letters after US prefix)
 * Returns null when the code cannot be normalized.
 */
export function normalizeCode(raw: string): { code: string; market: Market } | null {
  const s = String(raw ?? "").trim().toUpperCase();
  if (!s) return null;

  // Explicit market prefix (SH/SZ/HK/US), allowing a dot after the prefix.
  const prefixed = /^(SH|SZ|HK|US)[.·]?(.+)$/.exec(s);
  if (prefixed) {
    const market = prefixed[1] as Market;
    const rest = (prefixed[2] ?? "").replace(/[.\s]/g, "");
    if (!rest) return null;
    if (market === "US") {
      // US tickers: letters, optionally with share-class dot (BRK.B -> BRKB)
      const cleaned = (prefixed[2] ?? "").replace(/\s/g, "");
      if (!/^[A-Z]{1,6}(?:\.[A-Z])?$/.test(cleaned)) return null;
      const ticker = cleaned.replace(/[^A-Z0-9]/g, "");
      if (!ticker) return null;
      return { code: `US${ticker}`, market };
    }
    const digits = rest.replace(/\D/g, "");
    if (market === "HK") {
      // HK codes are 1-5 digits, normalized to 5: HK00700
      if (!digits || digits.length > 5) return null;
      return { code: `HK${digits.padStart(5, "0")}`, market };
    }
    // SH/SZ: exactly 6 digits
    if (!/^\d{6}$/.test(digits)) return null;
    return { code: `${market}${digits}`, market };
  }

  // Bare code without prefix — infer from shape.
  if (/^\d{6}$/.test(s)) {
    // Shanghai: 6xxxxx (stocks), 5xxxxx (funds/ETF); Shenzhen: 0/3xxxxx
    const market: Market = /^(5|6|9)/.test(s) ? "SH" : "SZ";
    return { code: `${market}${s}`, market };
  }
  if (/^\d{1,5}$/.test(s)) {
    return { code: `HK${s.padStart(5, "0")}`, market: "HK" };
  }
  if (/^[A-Z]{1,6}$/.test(s)) {
    return { code: `US${s}`, market: "US" };
  }
  return null;
}

export function marketOf(code: string): Market | null {
  const m = /^(\w{2})/.exec(code);
  if (!m) return null;
  const p = m[1] as Market;
  return MARKETS.includes(p) ? p : null;
}

/** In-server error with an HTTP status attached. */
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
