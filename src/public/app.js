/* eslint-disable */
// 股票看板前端逻辑（原生 JS，无构建步骤）

// rt-dashboard-v1 §3：统一自动刷新模块（分档 15s / 时段联动 / 冻结角标 / 手动防抖 / 隐藏暂停）
import { register, fetchRealtimeQuotes } from "/refresh.js";
import { initTheme } from "/theme.js";
// board-fe-2：代码拆列/市场筛选/纯码归一（全站统一纯函数，PM 口径①②：不得各页各写一套）
import { splitCodeDisplay, matchesMarketFilter, MARKET_FILTERS, pureCodeToFull } from "/market-code.js";

const $ = (sel) => document.querySelector(sel);

const state = {
  positions: [],
  summary: null,
  exposures: null, // F2：A09 /api/v2/exposures 载荷（现金状态徽章数据源）
  watchlist: [],
  watchQuotes: new Map(), // code -> quote
  kline: { code: null, rows: [], range: 120 },
  rules: null,
  riskRules: [],
  backtest: null,
  editingId: null,
  searchTimer: null,
  quotesUpdatedAt: null, // 最近一次行情成功刷新时刻（来源标注 / 冻结角标用）
  lastQuotesMeta: null, // 最近一次行情取数元信息（source/degraded/failed/via）
  watchFilter: "all", // board-fe-2 §2-3：自选市场筛选（前端过滤）
};

const RANGE_COUNT = { 60: 60, 120: 120, 250: 250 };

// ---------- 工具 ----------
function fmt(n, digits = 2) {
  if (n == null || Number.isNaN(Number(n))) return "--";
  return Number(n).toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
function fmtMoney(n) {
  if (n == null || Number.isNaN(Number(n))) return "--";
  return Number(n).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtPct(p) {
  if (p == null || Number.isNaN(Number(p))) return "--";
  const v = Number(p) * 100;
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(2)}%`;
}
/** 输入已是百分数（5.89 表示 +5.89%），不再乘 100。 */
function fmtPctValue(p) {
  if (p == null || Number.isNaN(Number(p))) return "--";
  const v = Number(p);
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(2)}%`;
}
function cls(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return "flat";
  return n > 0 ? "up" : "down";
}
function signNum(n, digits = 2) {
  if (n == null || Number.isNaN(Number(n))) return "--";
  const v = Number(n);
  const sign = v > 0 ? "+" : "";
  return `${sign}${fmt(v, digits)}`;
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
/** 北京时间今天（③）：以 UTC+8 折算，避免凌晨把“今天”算成昨天。 */
function today() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
let toastTimer = null;
function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.className = "toast show" + (isError ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = "toast"), 2600);
}

function setStatus(text, loading = false) {
  $("#status-text").textContent = text;
  $("#status-dot").className = "dot" + (loading ? " loading" : "");
}

// ---------- 持仓 ----------
async function loadPositions() {
  try {
    setStatus("刷新行情中…", true);
    const res = await fetch("/api/positions");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.positions = data.positions || [];
    state.summary = data.summary || null;
    renderPositions();
    setStatus(`已更新 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`);
    return { ok: true };
  } catch (e) {
    setStatus("刷新失败", false);
    toast("行情刷新失败：" + e.message, true);
    return { ok: false };
  }
}

function renderPositions() {
  const tbody = $("#positions-tbody");
  if (state.positions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="13" class="empty-hint">暂无持仓，点击右上角「＋ 添加持仓」手动录入</td></tr>`;
  } else {
    tbody.innerHTML = state.positions
      .map((p) => {
        const q = p.quote;
        const pctCls = q ? cls(q.percent) : "muted";
        const cd = splitCodeDisplay(p.code); // board-fe-2：股市|代码 拆列（统一纯函数）
        const weightBar =
          p.weightPercent != null
            ? `<div class="pct-bar" style="width:${Math.min(p.weightPercent * 2, 100)}%;background:var(--accent)"></div>`
            : "";
        const buyDate = p.buyDate ? p.buyDate : "—";
        return `<tr data-id="${p.id}">
          <td>${esc(cd.marketLabel)}</td>
          <td><a class="code-link" data-kline="${p.code}">${esc(cd.code)}</a></td>
          <td>${esc(q?.name && q.name !== "---" ? q.name : p.name) || "—"}</td>
          <td class="num">${fmt(p.quantity, p.quantity % 1 === 0 ? 0 : 3)}</td>
          <td class="num">${fmt(p.costPrice)}</td>
          <td class="num muted">${buyDate}</td>
          <td class="num">${q ? fmt(q.now) : "—"}</td>
          <td class="num ${pctCls}">${q ? fmtPct(q.percent) : "—"}</td>
          <td class="num">${p.marketValue != null ? fmtMoney(p.marketValue) : "—"}</td>
          <td class="num ${cls(p.pnl)}">${signNum(p.pnl)}</td>
          <td class="num ${cls(p.pnlPercent)}">${p.pnlPercent != null ? fmtPctValue(p.pnlPercent) : "—"}</td>
          <td class="num pct-cell">${p.weightPercent != null ? p.weightPercent.toFixed(2) + "%" : "—"}${weightBar}</td>
          <td>
            <button class="ghost" data-edit="${p.id}" title="编辑">✎</button>
            <button class="ghost danger" data-del="${p.id}" title="删除">✕</button>
          </td>
        </tr>`;
      })
      .join("");
  }

  const s = state.summary;
  if (s) {
    // T09（C09-1/C09-3）：全量未知 → 总市值/总盈亏显式未知（不冒充 0）；
    // 现金未核 → 独立「现金未核」状态展示（PM 口径），不计入总权益权重。
    const mvUnknown = s.totalMarketValue == null;
    $("#sum-mv").textContent = mvUnknown ? "未知" : fmtMoney(s.totalMarketValue);
    $("#sum-mv").innerHTML = mvUnknown
      ? `未知 <small>（行情缺失，不冒充 0）</small>`
      : `${fmtMoney(s.totalMarketValue)} <small>CNY等值（各币种原值合计）</small>`;
    $("#sum-cost").textContent = fmtMoney(s.totalCost);
    $("#sum-pnl").textContent = s.totalPnl == null ? "未知" : signNum(s.totalPnl);
    $("#sum-pnl").className = "value muted";
    $("#sum-pnl-pct").textContent = s.totalPnl == null ? "--" : s.totalPnlPercent ? fmtPctValue(s.totalPnlPercent) : "0.00%";
    $("#sum-pnl-pct").className = "value " + (s.totalPnl == null ? "muted" : cls(s.totalPnlPercent));
    const miss = s.missingQuoteCodes || [];
    $("#positions-meta").textContent = miss.length
      ? `（行情缺失：${miss.join("、")}）`
      : `（${state.positions.length} 只）`;
  }
  renderCashStatusBadge();
}

/**
 * F2（PM 终审）：独立「现金未核」状态徽章（#cash-status-badge）。
 * - 读 A09 GET /api/v2/exposures 的 availableCash.status（UNKNOWN/VERIFIED），不与行情缺失文案混排；
 * - 独立于 #positions-meta（h2 hint）的独立元素；A09 不可达时隐藏（不虚造状态）。
 */
function renderCashStatusBadge() {
  const el = $("#cash-status-badge");
  if (!el) return;
  const cash = state.exposures?.availableCash;
  if (!cash || !cash.status) {
    el.hidden = true; // A09 未取得：不虚造状态（不显示也不冒充已核）
    return;
  }
  if (cash.status === "VERIFIED") {
    el.hidden = false;
    el.className = "cash-badge verified";
    el.textContent = `现金已核${cash.amount != null ? `：${fmtMoney(cash.amount)}${cash.currency ? " " + cash.currency : ""}` : ""}`;
  } else {
    el.hidden = false;
    el.className = "cash-badge unknown";
    el.textContent = "现金未核";
  }
}

/** F2：拉取 A09 exposures（现金状态徽章数据源；失败不阻塞持仓渲染，不虚造状态） */
async function loadExposuresStatus() {
  try {
    const res = await fetch("/api/v2/exposures");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    state.exposures = body?.data ?? null;
  } catch {
    state.exposures = null; // 不可达：徽章隐藏（不虚造）
  }
  renderCashStatusBadge();
}

// ---------- 自选 ----------
async function loadWatchlist() {
  try {
    const res = await fetch("/api/watchlist");
    state.watchlist = await res.json();
    return await refreshWatchQuotes();
  } catch (e) {
    toast("自选加载失败：" + e.message, true);
    return { ok: false };
  }
}

/**
 * rt-dashboard-v1 §3：行情取数走统一模块 fetchRealtimeQuotes（优先 /api/realtime/quotes
 * 契约，自动回退既有 /api/quotes）。冻结语义：ok:false/degraded/failed 时
 * **不清空旧数据**（角标由 refresh.js 统一标注「数据可能滞后」）。
 */
async function refreshWatchQuotes() {
  const codes = state.watchlist.map((w) => w.code);
  let result = { ok: true, degraded: false, failed: [], ageMs: null, source: null, via: "none" };
  if (codes.length > 0) {
    try {
      const r = await fetchRealtimeQuotes(codes);
      result = {
        ok: r.ok !== false && (r.quotes || []).length > 0,
        degraded: !!r.degraded,
        failed: r.failed || [],
        ageMs: r.ageMs != null ? r.ageMs : null,
        source: r.source != null ? r.source : null,
        via: r.via,
      };
      // 干净成功才应用新数据；degraded/failed/空 → 保留旧 map（不清空旧数据）
      if (result.ok && !result.degraded && result.failed.length === 0) {
        state.watchQuotes.clear();
        for (const q of r.quotes) state.watchQuotes.set(String(q.code).toUpperCase(), q);
        state.quotesUpdatedAt = Date.now();
      }
    } catch (e) {
      result = { ok: false, degraded: false, failed: [], ageMs: null, source: null, reason: e.message };
      toast("行情获取失败：" + e.message, true);
    }
  }
  state.lastQuotesMeta = result;
  renderWatchlist();
  renderWatchUpdated(result);
  return result;
}

/** §3.3 来源标注：自选卡标题旁显示 最后更新时间 + 来源（混合源为 "a+b"） */
function renderWatchUpdated(r) {
  const el = $("#watch-updated");
  if (!el) return;
  const meta = r || state.lastQuotesMeta;
  if (meta && meta.ok === false) {
    el.textContent = "行情获取失败 · 保留最近一次数据";
    return;
  }
  if (!state.quotesUpdatedAt) {
    el.textContent = "";
    return;
  }
  const src = (meta && meta.source) || (state.lastQuotesMeta && state.lastQuotesMeta.source) || "";
  el.textContent = `最后更新 ${new Date(state.quotesUpdatedAt).toLocaleTimeString("zh-CN", { hour12: false })}${src ? " · 来源 " + src : ""}`;
}

function renderWatchlist() {
  const tbody = $("#watch-tbody");
  // board-fe-2 §2-3：市场筛选（前端过滤；空结果如实显示「该市场无标的」，不冒充）
  const filtered = state.watchlist.filter((w) => matchesMarketFilter(w.code, state.watchFilter));
  renderWatchFilterBar();
  if (state.watchlist.length === 0) {
    tbody.innerHTML = `<tr><td colspan="12" class="empty-hint">暂无自选，搜索或输入代码添加关注</td></tr>`;
    return;
  }
  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="12" class="empty-hint">该市场无标的（当前筛选：${esc(MARKET_FILTERS.find((f) => f.key === state.watchFilter)?.label || "")}）</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered
    .map((w) => {
      const q = state.watchQuotes.get(w.code.toUpperCase());
      const pctCls = q ? cls(q.percent) : "muted";
      const name = (q?.name && q.name !== "---" ? q.name : w.name) || "—";
      const cd = splitCodeDisplay(w.code); // board-fe-2：股市|代码 拆列（统一纯函数）
      return `<tr>
        <td>${esc(cd.marketLabel)}</td>
        <td><a class="code-link" data-kline="${w.code}">${esc(cd.code)}</a></td>
        <td>${esc(name)}</td>
        <td class="num">${q ? fmt(q.now) : "—"}</td>
        <td class="num ${pctCls}">${q ? signNum(q.now - q.yesterday) : "—"}</td>
        <td class="num ${pctCls}">${q ? fmtPct(q.percent) : "—"}</td>
        <td class="num">${q ? fmt(q.yesterday) : "—"}</td>
        <td class="num">${q ? fmt(q.high) : "—"}</td>
        <td class="num">${q ? fmt(q.low) : "—"}</td>
        <td class="num">${q ? fmt(q.open ?? q.yesterday) : "—"}</td>
        <td class="num muted">${q?.source ? esc(q.source) : "—"}</td>
        <td><button class="ghost danger" data-unwatch="${esc(w.code)}" title="取消关注">✕</button></td>
      </tr>`;
    })
    .join("");
}

// ---------- 市场筛选按钮条（board-fe-2 §2-3；样式沿用现有 toolbar button） ----------
function renderWatchFilterBar() {
  const bar = $("#watch-filter-bar");
  if (!bar) return;
  bar.innerHTML = MARKET_FILTERS.map(
    (f) => `<button data-watch-filter="${f.key}" class="${state.watchFilter === f.key ? "primary" : ""}" style="padding:3px 10px;font-size:12px">${f.label}</button>`,
  ).join("");
}

// ---------- 搜索 ----------
async function doSearch(key) {
  const box = $("#search-results");
  if (!key || key.trim().length < 1) {
    box.style.display = "none";
    return;
  }
  try {
    // board-fe-2 §2-2：纯代码归一（000651 → SZ000651 等，对齐 normalizeCode 推断口径，
    // 不另造）；命中后与完整代码输入行为一致。非纯码（null）走既有搜索（名称/完整代码）。
    const raw = key.trim();
    const pure = pureCodeToFull(raw);
    const fetchKey = pure ?? raw;
    const res = await fetch("/api/search?key=" + encodeURIComponent(fetchKey));
    if (!res.ok) throw new Error("搜索失败");
    let list = await res.json();
    // 纯码直查结果为空时的兜底：再把原词交给既有搜索逻辑（如港股 5 位纯数字在
    // 搜索源里可能按模糊码命中 A 股），仍空则如实显示「无结果」。
    if (pure && (!Array.isArray(list) || list.length === 0)) {
      const res2 = await fetch("/api/search?key=" + encodeURIComponent(raw));
      list = res2.ok ? await res2.json() : [];
    }
    if (!Array.isArray(list) || list.length === 0) {
      box.innerHTML = `<div class="sr-item muted">无结果</div>`;
      box.style.display = "block";
      return;
    }
    box.innerHTML = list
      .slice(0, 12)
      .map(
        (s) =>
          `<div class="sr-item" data-code="${esc(s.code)}" data-name="${esc(s.name)}"><span>${esc(s.name || "-")}</span><span class="sr-code">${esc(s.code)}</span></div>`,
      )
      .join("");
    box.style.display = "block";
  } catch (e) {
    box.style.display = "none";
  }
}

// ---------- K线 ----------
async function loadKline(code, range = state.kline.range) {
  const norm = normalizeClient(code);
  if (!norm) {
    toast("无效代码：" + code, true);
    return;
  }
  state.kline.code = norm;
  $("#kline-title").textContent = `${norm} 日K线`;
  $("#kline-quote").textContent = "加载中…";
  $("#kline-meta").textContent = "";
  try {
    const res = await fetch(`/api/klines/${encodeURIComponent(norm)}?count=${range}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const data = await res.json();
    state.kline.rows = data.rows || [];
    if (data.sync) {
      $("#kline-meta").textContent = `已同步：新增 ${data.sync.inserted} · 更新 ${data.sync.updated} · 区间 ${data.sync.rangeStart || "-"} ~ ${data.sync.rangeEnd || "-"}`;
    } else if (data.syncError) {
      $("#kline-meta").textContent = `同步失败（显示本地缓存）：${data.syncError}`;
    }
    // Quote panel from last close + live quote if available
    const q = state.watchQuotes.get(norm.toUpperCase()) || findQuoteAnywhere(norm);
    const rows = state.kline.rows;
    if (rows.length > 0) {
      const last = rows[rows.length - 1];
      const prev = rows.length > 1 ? rows[rows.length - 2] : null;
      const chg = prev ? last.close - prev.close : null;
      const chgPct = prev && prev.close > 0 ? (last.close - prev.close) / prev.close : null;
      $("#kline-quote").innerHTML =
        `<span class="${cls(chgPct)}">${fmt(last.close)}</span>` +
        (chgPct != null ? ` <span class="${cls(chgPct)}">${signNum(chg)} (${fmtPct(chgPct)})</span>` : "");
    } else {
      $("#kline-quote").textContent = "暂无K线数据";
    }
    renderKlineChart();
    for (const b of document.querySelectorAll("#range-tabs button")) {
      b.classList.toggle("active", Number(b.dataset.range) === Number(range));
    }
  } catch (e) {
    $("#kline-quote").textContent = "加载失败：" + e.message;
  }
}

function findQuoteAnywhere(code) {
  const c = code.toUpperCase();
  for (const p of state.positions) {
    if (p.code.toUpperCase() === c) return p.quote;
  }
  return state.watchQuotes.get(c) || null;
}

function normalizeClient(code) {
  const s = String(code || "").trim().toUpperCase();
  const m = /^(SH|SZ|HK|US)[.]?(.+)$/.exec(s);
  if (m) {
    if (m[1] === "US") return "US" + m[2].replace(/[^A-Z0-9]/g, "");
    if (m[1] === "HK") return "HK" + String(m[2]).padStart(5, "0");
    return s.replace(".", "");
  }
  if (/^\d{6}$/.test(s)) return (/^(5|6|9)/.test(s) ? "SH" : "SZ") + s;
  if (/^\d{1,5}$/.test(s)) return "HK" + s.padStart(5, "0");
  if (/^[A-Z]{1,6}$/.test(s)) return "US" + s;
  return null;
}

let candleLayout = null;

function renderKlineChart() {
  const el = document.getElementById("kline-chart");
  const rows = state.kline.rows.slice(-state.kline.range);
  if (!rows.length) {
    el.innerHTML = `<div class="empty-hint" style="padding-top:120px">该股票暂无日K数据，请先刷新</div>`;
    return;
  }
  const W = el.clientWidth || 900;
  const H = 360;
  const padL = 56, padR = 12, padT = 14, padB = 26;
  const volH = 60;
  const chartH = H - padT - padB - volH - 8;
  const n = rows.length;
  const bw = Math.max((W - padL - padR) / n, 1);
  const prices = rows.flatMap((r) => [r.open, r.close, r.high, r.low]);
  let pMin = Math.min(...prices), pMax = Math.max(...prices);
  const pad = (pMax - pMin) * 0.06 || pMax * 0.02 || 1;
  pMin -= pad; pMax += pad;
  const y = (p) => padT + chartH * (1 - (p - pMin) / (pMax - pMin));
  const x = (i) => padL + bw * i + bw / 2;
  const vMax = Math.max(...rows.map((r) => r.volume || 0), 1);
  const vy = (v) => H - padB - volH * (v / vMax);

  let gridLines = "";
  for (let i = 0; i <= 4; i++) {
    const p = pMin + ((pMax - pMin) * i) / 4;
    const yy = y(p);
    gridLines += `<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="var(--chart-grid)" stroke-width="1"/>` +
      `<text x="${padL - 6}" y="${yy + 4}" fill="var(--chart-text)" font-size="10" text-anchor="end">${p.toFixed(pMax < 10 ? 3 : 2)}</text>`;
  }

  let candles = "";
  let areaPath = "";
  rows.forEach((r, i) => {
    const up = r.close >= r.open;
    // board-themes-1：K线红涨绿跌从 CSS 变量取色（主题切换时重绘，语义不反转）
    const css = getComputedStyle(document.documentElement);
    const color = up ? css.getPropertyValue("--up").trim() || "#e0202c" : css.getPropertyValue("--down").trim() || "#0a9e4b";
    const cx = x(i);
    const bodyTop = y(Math.max(r.open, r.close));
    const bodyBot = y(Math.min(r.open, r.close));
    const bodyW = Math.max(bw * 0.62, 1);
    candles += `<line x1="${cx}" y1="${y(r.high)}" x2="${cx}" y2="${y(r.low)}" stroke="${color}" stroke-width="1"/>`;
    candles += `<rect x="${cx - bodyW / 2}" y="${bodyTop}" width="${bodyW}" height="${Math.max(bodyBot - bodyTop, 1)}" fill="${color}"/>`;
    const vx = vy(r.volume || 0);
    candles += `<rect x="${cx - bodyW / 2}" y="${vx}" width="${bodyW}" height="${H - padB - vx}" fill="${color}" opacity="0.45"/>`;
    if (i === 0) areaPath = `M ${cx} ${y(r.close)}`;
    else areaPath += ` L ${cx} ${y(r.close)}`;
  });
  areaPath += ` L ${x(n - 1)} ${padT + chartH} L ${x(0)} ${padT + chartH} Z`;

  // 日期轴：约8个刻度
  let dateTicks = "";
  const step = Math.max(Math.floor(n / 8), 1);
  for (let i = n - 1; i >= 0; i -= step) {
    const d = rows[i].date.slice(5);
    dateTicks += `<text x="${x(i)}" y="${H - 8}" fill="var(--chart-text)" font-size="10" text-anchor="middle">${d}</text>`;
  }

  const last = rows[n - 1];
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" style="display:block">
    ${gridLines}
    <path d="${areaPath}" fill="var(--chart-area)" stroke="none"/>
    ${candles}
    ${dateTicks}
    <text x="${padL - 6}" y="${padT - 2}" fill="var(--chart-text)" font-size="10" text-anchor="end">价</text>
    <text x="${W - padR}" y="${H - padB + 12}" fill="var(--chart-text)" font-size="10" text-anchor="end">最近: ${last.date} 收 ${fmt(last.close)}</text>
  </svg>`;
}

// ---------- 持仓表单 ----------
function openPositionDialog(position = null) {
  state.editingId = position ? position.id : null;
  $("#position-dialog-title").textContent = position ? "编辑持仓" : "添加持仓";
  const f = $("#position-form");
  f.code.value = position?.code || "";
  f.name.value = position?.name || "";
  f.quantity.value = position?.quantity ?? "";
  f.costPrice.value = position?.costPrice ?? "";
  f.buyDate.value = position?.buyDate || "";
  f.note.value = position?.note || "";
  $("#position-dialog").showModal();
  setTimeout(() => f.code.focus(), 50);
}

async function savePosition(e) {
  e.preventDefault();
  const f = $("#position-form");
  const payload = {
    code: f.code.value.trim(),
    name: f.name.value.trim(),
    quantity: Number(f.quantity.value),
    costPrice: Number(f.cost.value),
    buyDate: f.buyDate.value || null,
    note: f.note.value.trim() || null,
  };
  const btn = $("#btn-save-position");
  btn.disabled = true;
  try {
    const url = state.editingId != null ? `/api/positions/${state.editingId}` : "/api/positions";
    const res = await fetch(url, {
      method: state.editingId != null ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `保存失败 HTTP ${res.status}`);
    }
    $("#position-dialog").close();
    toast(state.editingId != null ? "持仓已更新" : "持仓已添加");
    await refreshAll();
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function deletePosition(id) {
  const p = state.positions.find((x) => x.id === id);
  if (!p) return;
  if (!confirm(`确认删除持仓 ${p.code}（${p.name || "未命名"}）？`)) return;
  try {
    const res = await fetch(`/api/positions/${id}`, { method: "DELETE" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    toast("已删除");
    await refreshAll();
  } catch (e) {
    toast("删除失败：" + e.message, true);
  }
}

async function addWatch(code, name = "") {
  if (!code) {
    toast("请输入股票代码", true);
    return;
  }
  const norm = normalizeClient(code);
  if (!norm) {
    toast("无效代码：" + code, true);
    return;
  }
  try {
    const res = await fetch("/api/watchlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: norm, name }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    toast(`已关注 ${norm}`);
    await loadWatchlist();
  } catch (e) {
    toast(e.message, true);
  }
}

async function removeWatch(code) {
  try {
    const res = await fetch(`/api/watchlist/${encodeURIComponent(code)}`, { method: "DELETE" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    toast(`已取消关注 ${code}`);
    await loadWatchlist();
  } catch (e) {
    toast("操作失败：" + e.message, true);
  }
}

// ---------- 风控信号 ----------
// ---------- 盘后推送（批3c M8） ----------
let pushCache = null; // 最近一次 /api/push/latest 结果

function renderPushBar() {
  const bar = $("#push-bar");
  const p = pushCache && pushCache.push;
  if (!pushCache || !p || !pushCache.unread) {
    bar.className = "";
    return;
  }
  $("#push-bar-title").textContent = p.title;
  // 摘要：正文第一行有效行（四档计数或无数据提示）
  const firstLine = (p.body || "").split("\n").find((l) => l.trim() !== "") || "";
  $("#push-bar-hint").textContent = firstLine.slice(0, 80);
  bar.className = "show";
}

function showPushDialog(p) {
  if (!p) return;
  $("#push-dialog-title").textContent = p.title;
  $("#push-dialog-body").textContent = p.body; // textContent 防 XSS，保留换行
  $("#push-dialog").showModal();
}

async function loadPush() {
  try {
    const res = await fetch("/api/push/latest");
    if (!res.ok) return;
    pushCache = await res.json();
    renderPushBar();
  } catch {
    /* 推送条加载失败静默（不影响看板主功能） */
  }
}

async function markPushRead(id) {
  try {
    const res = await fetch("/api/push/mark-read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(id != null ? { id } : {}),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (pushCache && pushCache.push) pushCache.push.read = true;
    pushCache.unread = false;
    renderPushBar();
    toast("已标记为已读");
  } catch (e) {
    toast("标记已读失败：" + e.message, true);
  }
}

async function openPushHistory() {
  const box = $("#push-history");
  box.innerHTML = '<div class="empty-hint">加载中…</div>';
  $("#push-history-dialog").showModal();
  try {
    const res = await fetch("/api/push/list?limit=20");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.pushes || data.pushes.length === 0) {
      box.innerHTML = '<div class="empty-hint">暂无历史推送</div>';
      return;
    }
    box.innerHTML = data.pushes
      .map(
        (p) =>
          `<div class="push-hist-row" data-push-id="${p.id}">` +
          `<span class="${p.read ? "read-dot" : "unread-dot"}" title="${p.read ? "已读" : "未读"}"></span>` +
          `<span>${esc(p.date)}</span><span style="flex:1">${esc(p.title)}</span>` +
          `<span class="muted" style="font-size:12px">${esc((p.sentAt || "").replace("T", " ").slice(0, 16))}</span></div>`,
      )
      .join("");
  } catch (e) {
    box.innerHTML = `<div class="empty-hint">历史推送加载失败：${esc(e.message)}</div>`;
  }
}

async function loadRules() {
  try {
    const res = await fetch("/api/rules");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.rules = await res.json();
    renderRules();
  } catch (e) {
    $("#rules-body").innerHTML = `<div class="empty-hint">风控信号加载失败：${esc(e.message)}</div>`;
  }
}

function renderRules() {
  const el = $("#rules-body");
  const data = state.rules;
  if (!data || !data.positions || data.positions.length === 0) {
    el.innerHTML = `<div class="empty-hint">暂无持仓，添加后这里会显示每只持仓的风控体检结果</div>`;
    return;
  }
  el.innerHTML = data.positions
    .map((p) => {
      const badges = p.signals
        .map((s) => `<span class="signal-badge ${s.severity}" title="${esc(s.rule)}">${esc(s.message)}</span>`)
        .join("");
      return `<div class="sig-row">
        <span class="sig-code"><a class="code-link" data-kline="${esc(p.code)}">${esc(p.code)}</a></span>
        <span class="muted">${esc(p.name || "")}</span>
        <span style="flex:1">${badges}</span>
      </div>`;
    })
    .join("");
  $("#rules-meta").textContent = `体检日期 ${data.today}（北京时间）· 阶梯仅对 A 股生效：止损 -3%减30% / -5%减50% / -8%清仓 · 止盈 +8%减半 / +15%清仓 · 单票 ≤50% · T+1（债券/货币/黄金/跨境 ETF 为 T+0）· 整数手仅 A 股`;
}

// ---------- 策略建议（N1，批2d） ----------
const ADVICE_CLS = { "强买": "adv-strongbuy", "持有": "adv-hold", "减持": "adv-reduce", "卖出": "adv-sell" };

async function loadAdvice() {
  try {
    const res = await fetch("/api/advice");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderAdvice(await res.json());
  } catch (e) {
    $("#adv-grid").innerHTML = `<div class="empty-hint">策略建议加载失败：${esc(e.message)}</div>`;
    $("#adv-summary").textContent = "";
  }
}

function renderAdvice(data) {
  const grid = $("#adv-grid");
  const summary = $("#adv-summary");
  const items = Array.isArray(data.items) ? data.items : [];
  if (items.length === 0) {
    grid.innerHTML = `<div class="empty-hint">暂无建议（今日未运行扫描或无持仓）</div>`;
    summary.textContent = "";
    return;
  }
  const s = data.summary || {};
  summary.innerHTML =
    `<span>日期 ${esc(data.date)}</span>` +
    `<span>强买 <b class="up">${s["强买"] ?? 0}</b></span>` +
    `<span>持有 <b>${s["持有"] ?? 0}</b></span>` +
    `<span>减持 <b style="color:var(--warn)">${s["减持"] ?? 0}</b></span>` +
    `<span>卖出 <b class="down">${s["卖出"] ?? 0}</b></span>`;
  grid.innerHTML = items
    .map((it) => {
      const cls = ADVICE_CLS[it.advice] || "adv-hold";
      return `<div class="adv-card">
        <div class="adv-head">
          <a class="adv-code code-link" data-kline="${esc(it.code)}" href="/?code=${encodeURIComponent(it.code)}">${esc(it.code)}</a>
          <span class="adv-name">${esc(it.name || "")}</span>
          <span class="adv-rec adv-badge ${cls}">${esc(it.advice)}</span>
        </div>
        <div class="adv-reason">${it.reasons.map((r) => esc(r)).join("；")}</div>
        ${Array.isArray(it.riskFlags) && it.riskFlags.length ? `<div class="adv-risk">${it.riskFlags.map((f) => `<span class="risk-flag-badge ${esc(f.status)}" title="${esc(f.missingData ? f.message + "（缺失：" + f.missingData + "）" : f.message)}">${esc(f.status === "triggered" ? "⛔" : f.status === "passed" ? "✓" : "–")} ${esc(f.rule)}</span>`).join("")}</div>` : ""}
        <div class="adv-risk">${esc(it.riskNote || "")}</div>
      </div>`;
    })
    .join("");
}

// ---------- 实时涨幅榜 + 异动流（N3/N4，批2e） ----------
async function loadSpotRank() {
  const tbody = $("#spot-rank-tbody");
  if (!tbody) return;
  try {
    const res = await fetch("/api/spot/rank?limit=10");
    const body = await res.json();
    if (!res.ok || !body.ok) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-hint">实时数据不可用${body.reason ? `（${esc(body.reason).slice(0, 80)}）` : ""}</td></tr>`;
      return;
    }
    const stocks = Array.isArray(body.stocks) ? body.stocks : [];
    if (stocks.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-hint">暂无快照数据</td></tr>`;
      return;
    }
    const fetchedAt = $("#spot-fetched-at");
    if (fetchedAt && body.fetchedAt) fetchedAt.textContent = `快照 ${String(body.fetchedAt).slice(11, 19)}`;
    tbody.innerHTML = stocks
      .map((s, i) => {
        const amtWan = s.amount != null ? fmt(s.amount / 10000, 0) : "--";
        const cd = splitCodeDisplay(s.code); // board-fe-2：股市|代码 拆列
        return `<tr>
          <td class="muted">${i + 1}</td>
          <td>${esc(cd.marketLabel)}</td>
          <td><a class="code-link" data-kline="${esc(s.code)}" href="/?code=${encodeURIComponent(s.code)}">${esc(cd.code)}</a></td>
          <td>${esc(s.name || "")}</td>
          <td class="num">${fmt(s.price)}</td>
          <td class="num ${cls(s.pct_chg)}">${fmtPctValue(s.pct_chg)}</td>
          <td class="num muted">${amtWan}</td>
        </tr>`;
      })
      .join("");
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-hint">实时数据不可用（${esc(e.message).slice(0, 80)}）</td></tr>`;
  }
}

async function loadAnomaly() {
  const bodyEl = $("#anomaly-body");
  if (!bodyEl) return;
  try {
    const res = await fetch("/api/anomaly");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const events = Array.isArray(data.events) ? data.events : [];
    if (events.length === 0) {
      bodyEl.innerHTML = `<div class="empty-hint" id="anomaly-empty">暂无异动事件</div>`;
      return;
    }
    bodyEl.innerHTML = events
      .slice(0, 5)
      .map((ev) => {
        const t = String(ev.ts || "").slice(11, 19);
        return `<div class="anomaly-item">
          <span class="anomaly-kind ${esc(ev.kind)}">${esc(ev.kind)}</span>
          <a class="code-link" data-kline="${esc(ev.code)}" href="/?code=${encodeURIComponent(ev.code)}">${esc(ev.code)}</a>
          <span>${esc(ev.detail || "")}</span>
          <span class="anomaly-time" style="margin-left:auto">${esc(t)}</span>
        </div>`;
      })
      .join("");
  } catch (e) {
    bodyEl.innerHTML = `<div class="empty-hint">异动流加载失败：${esc(e.message).slice(0, 80)}</div>`;
  }
}

// ---------- 策略回测 ----------
function fmtSignedPct(p) {
  if (p == null || Number.isNaN(Number(p))) return "--";
  const v = Number(p);
  return `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
}

async function runBacktest() {
  const code = normalizeClient($("#bt-code").value.trim());
  if (!code) {
    toast("请输入有效的股票代码，如 SH510500", true);
    return;
  }
  const btn = $("#btn-run-bt");
  btn.disabled = true;
  btn.textContent = "回测中…";
  const resultEl = $("#bt-result");
  resultEl.style.display = "block";
  resultEl.textContent = "正在同步日K并回测…";
  try {
    const payload = {
      code,
      strategy: $("#bt-strategy").value,
      initialCapital: Number($("#bt-capital").value) || 100000,
      count: Number($("#bt-count").value) || 250,
    };
    const res = await fetch("/api/backtest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    state.backtest = await res.json();
    renderBacktest();
  } catch (e) {
    resultEl.textContent = "回测失败：" + e.message;
    state.backtest = null;
  } finally {
    btn.disabled = false;
    btn.textContent = "运行回测";
  }
}

function renderBacktest() {
  const bt = state.backtest;
  const resultEl = $("#bt-result");
  const summaryEl = $("#bt-summary");
  if (!bt) {
    summaryEl.style.display = "none";
    return;
  }
  resultEl.style.display = "none";
  summaryEl.style.display = "grid";
  const items = [
    ["区间", `${bt.startDate || "-"} ~ ${bt.endDate || "-"}`],
    ["总收益率", fmtSignedPct(bt.totalReturnPercent)],
    ["最大回撤", `-${bt.maxDrawdownPercent.toFixed(2)}%`],
    ["买入持有", fmtSignedPct(bt.buyHoldReturnPercent)],
    ["平仓次数", String(bt.closedTrades)],
    ["胜率", bt.winRatePercent != null ? `${bt.winRatePercent.toFixed(0)}%` : "—"],
    ["期末权益", fmtMoney(bt.finalEquity)],
  ];
  summaryEl.innerHTML = items
    .map(([label, value]) => `<div><div class="label">${label}</div><div class="value">${value}</div></div>`)
    .join("");
  const retEl = summaryEl.children[1]?.querySelector(".value");
  if (retEl) retEl.className = "value " + cls(bt.totalReturnPercent);
  renderEquityChart();
}

function renderEquityChart() {
  const bt = state.backtest;
  const el = document.getElementById("bt-chart");
  if (!bt || !bt.equity || bt.equity.length < 2) {
    el.innerHTML = "";
    return;
  }
  const rows = bt.equity;
  const W = el.clientWidth || 900;
  const H = 220;
  const padL = 60, padR = 12, padT = 10, padB = 22;
  const n = rows.length;
  const vals = rows.map((r) => r.equity);
  let vMin = Math.min(...vals, bt.initialCapital);
  let vMax = Math.max(...vals, bt.initialCapital);
  const pad = (vMax - vMin) * 0.08 || vMax * 0.02 || 1;
  vMin -= pad; vMax += pad;
  const x = (i) => padL + ((W - padL - padR) * i) / (n - 1);
  const y = (v) => padT + (H - padT - padB) * (1 - (v - vMin) / (vMax - vMin));

  let grid = "";
  for (let i = 0; i <= 4; i++) {
    const v = vMin + ((vMax - vMin) * i) / 4;
    const yy = y(v);
    grid += `<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="var(--chart-grid)" stroke-width="1"/>` +
      `<text x="${padL - 6}" y="${yy + 4}" fill="var(--chart-text)" font-size="10" text-anchor="end">${Math.round(v).toLocaleString("zh-CN")}</text>`;
  }
  const baseY = y(bt.initialCapital);
  grid += `<line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="var(--chart-text)" stroke-dasharray="4 4" stroke-width="1"/>`;

  let path = "";
  rows.forEach((r, i) => {
    path += (i === 0 ? "M" : "L") + ` ${x(i).toFixed(1)} ${y(r.equity).toFixed(1)} `;
  });

  let ticks = "";
  const step = Math.max(Math.floor(n / 6), 1);
  for (let i = n - 1; i >= 0; i -= step) {
    ticks += `<text x="${x(i)}" y="${H - 6}" fill="var(--chart-text)" font-size="10" text-anchor="middle">${rows[i].date.slice(0, 7)}</text>`;
  }

  const lastVal = rows[n - 1].equity;
  // board-themes-1：权益曲线颜色随主题（盈利=红涨系，亏损=绿跌系，语义不反转）
  const c = getComputedStyle(document.documentElement);
  const lineColor = lastVal >= bt.initialCapital ? (c.getPropertyValue("--up").trim() || "#e0202c") : (c.getPropertyValue("--down").trim() || "#0a9e4b");
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" style="display:block">
    ${grid}
    <path d="${path}" fill="none" stroke="${lineColor}" stroke-width="1.6"/>
    ${ticks}
    <text x="${W - padR}" y="${padT + 8}" fill="var(--chart-text)" font-size="10" text-anchor="end">权益曲线（虚线=本金）</text>
  </svg>`;
}

// ---------- 风控规则设置（批3a M7） ----------
const RISK_PARAM_LABELS = {
  limit: "次数",
  maxPct: "上限%",
  surgePct: "拉升≥%",
  windowMs: "窗口ms",
  volumeRatio: "量比≥",
  upPct: "涨停≥%",
  downPct: "跌停≤%",
};

async function loadRiskRules() {
  const body = $("#risk-rules-body");
  if (!body) return;
  try {
    const res = await fetch("/api/risk/rules");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.riskRules = Array.isArray(data.rules) ? data.rules : [];
    renderRiskRules();
  } catch (e) {
    body.innerHTML = `<div class="empty-hint">风控规则加载失败：${esc(e.message)}</div>`;
  }
}

function renderRiskRules() {
  const body = $("#risk-rules-body");
  const rules = state.riskRules || [];
  if (rules.length === 0) {
    body.innerHTML = `<div class="empty-hint">暂无规则配置</div>`;
    return;
  }
  body.innerHTML = rules
    .map((r) => {
      const paramsHtml = (Object.keys(r.params || {}))
        .map((k) => {
          const label = RISK_PARAM_LABELS[k] || k;
          return `<label data-param="${esc(k)}">${esc(label)}
            <input type="number" data-rule="${esc(r.name)}" data-key="${esc(k)}" value="${r.params[k]}" step="any" />
          </label>`;
        })
        .join("");
      const missingNote =
        r.name === "max_monthly_trades"
          ? `<span class="risk-hint" title="当前库无成交记录，评估时显式标注缺失不拦截">暂无成交数据，暂不拦截</span>`
          : r.name === "sector_exposure"
            ? `<span class="risk-hint" title="stock_meta 无行业字段，归属数据未接入">板块归属未接入，暂不拦截</span>`
            : "";
      return `<div class="risk-rule-row" data-rule-row="${esc(r.name)}">
        <span class="risk-rule-name">${esc(r.label)}
          <span class="rule-desc">${esc(r.description || "")}</span>
        </span>
        <label class="risk-switch" title="启用/停用">
          <input type="checkbox" data-enabled="${esc(r.name)}" ${r.enabled ? "checked" : ""} /> 启用
        </label>
        <span class="risk-params">${paramsHtml}</span>
        ${missingNote}
        <button data-save-rule="${esc(r.name)}">保存</button>
      </div>`;
    })
    .join("");
}

async function saveRiskRule(name) {
  const row = document.querySelector(`[data-rule-row="${name}"]`);
  if (!row) return;
  const enabled = row.querySelector("[data-enabled]")?.checked ?? true;
  const params = {};
  for (const input of row.querySelectorAll("input[data-key]")) {
    params[input.dataset.key] = Number(input.value);
  }
  const btn = row.querySelector("[data-save-rule]");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "保存中…";
  }
  try {
    const res = await fetch(`/api/risk/rules/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled, params }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    toast(`风控规则已保存：${body.label || name}`);
    await loadRiskRules();
  } catch (e) {
    toast("风控规则保存失败：" + e.message, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "保存";
    }
  }
}

// ---------- 持仓板块（board-fe-2 §1-②）：行业分布 ----------
async function loadIndustryBreakdown() {
  const body = $("#industry-body");
  const meta = $("#industry-meta");
  if (!body) return;
  try {
    const res = await fetch("/api/v2/industry/breakdown");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rows = Array.isArray(data.rows) ? data.rows : [];
    if (meta && data.note) meta.title = data.note; // 覆盖范围披露（悬停可见，不虚构）
    if (rows.length === 0) {
      body.innerHTML = `<div class="empty-hint">暂无持仓，添加后这里会显示行业分布</div>`;
      return;
    }
    const cov = data.coverage || { withIndustry: 0, total: 0 };
    if (meta) {
      meta.textContent = `行业覆盖 ${cov.withIndustry}/${cov.total}${cov.withIndustry < cov.total ? "（缺口含港股/美股无行业源，如实标注）" : ""}`;
    }
    const maxW = Math.max(...rows.map((r) => r.weightPercent), 0.01);
    body.innerHTML = rows
      .map((r) => {
        const label = r.industry == null ? "未接入/未覆盖" : r.industry;
        const barW = Math.min((r.weightPercent / maxW) * 100, 100);
        const muted = r.industry == null ? "muted" : "";
        return `<div class="sig-row">
          <span class="sig-code ${muted}" style="min-width:120px">${esc(label)}</span>
          <span class="muted">${r.count} 只</span>
          <span class="num ${r.industry == null ? "muted" : ""}" style="min-width:80px;text-align:right">${r.weightPercent.toFixed(2)}%</span>
          <span style="flex:1"><div class="pct-bar-wrap" style="background:var(--panel-2);border-radius:4px;height:10px"><div style="width:${barW}%;background:${r.industry == null ? "#8b949e" : "#58a6ff"};border-radius:4px;height:10px"></div></div></span>
        </div>`;
      })
      .join("");
  } catch (e) {
    body.innerHTML = `<div class="empty-hint">行业分布加载失败：${esc(e.message)}</div>`;
  }
}

// ---------- 刷新（rt-dashboard-v1 §3：轮询引擎统一走 refresh.js） ----------
async function refreshAll() {
  const [watchRes, posRes] = await Promise.all([loadWatchlist(), loadPositions(), loadRules(), loadExposuresStatus()]);
  // N3/N4（批2e）：自动刷新时同步轮询涨幅榜与异动流（Node 侧 30s 进程缓存控频）
  loadSpotRank();
  loadAnomaly();
  loadRiskRules();
  loadIndustryBreakdown(); // board-fe-2 §1-②：持仓板块行业分布随刷
  if (state.kline.code) await loadKline(state.kline.code);
  // 聚合 tick 结果供 refresh.js 冻结判定（行情健康为主；持仓/自选失败计入 ok）
  return {
    ok: (watchRes && watchRes.ok !== false && posRes && posRes.ok !== false) || false,
    degraded: !!(watchRes && watchRes.degraded),
    failedCount: (watchRes && Array.isArray(watchRes.failed) ? watchRes.failed.length : 0),
    ageMs: watchRes && watchRes.ageMs != null ? watchRes.ageMs : null,
    source: watchRes && watchRes.source != null ? watchRes.source : null,
  };
}

// ---------- 事件绑定 ----------
function bindEvents() {
  // 盘后推送（批3c M8）：查看 / 已读 / 历史
  $("#btn-push-view").addEventListener("click", () => showPushDialog(pushCache && pushCache.push));
  $("#btn-push-read").addEventListener("click", () => markPushRead(pushCache && pushCache.push && pushCache.push.id));
  $("#btn-push-history").addEventListener("click", openPushHistory);
  $("#btn-push-close").addEventListener("click", () => $("#push-dialog").close());
  $("#btn-push-markread").addEventListener("click", () => markPushRead(pushCache && pushCache.push && pushCache.push.id));
  $("#btn-push-history-close").addEventListener("click", () => $("#push-history-dialog").close());
  // 历史列表点击行：查看该条全文（未读顺带标记已读）
  $("#push-history").addEventListener("click", (e) => {
    const row = e.target.closest("[data-push-id]");
    if (!row) return;
    const id = Number(row.dataset.pushId);
    fetch("/api/push/list?limit=100")
      .then((r) => r.json())
      .then((d) => {
        const p = (d.pushes || []).find((x) => x.id === id);
        if (p) {
          $("#push-history-dialog").close();
          showPushDialog(p);
          if (!p.read) markPushRead(id);
        }
      })
      .catch(() => {});
  });

  // 手动刷新 + 自动刷新开关由 refresh.js 统一接管（register 时绑定）
  $("#btn-add-position").addEventListener("click", () => openPositionDialog());
  $("#btn-cancel-position").addEventListener("click", () => $("#position-dialog").close());
  $("#position-form").addEventListener("submit", savePosition);

  $("#btn-add-watch").addEventListener("click", () => {
    addWatch($("#manual-code").value.trim());
    $("#manual-code").value = "";
  });
  $("#manual-code").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      addWatch(e.target.value.trim());
      e.target.value = "";
    }
  });
  $("#btn-run-bt").addEventListener("click", runBacktest);

  // 风控规则保存（批3a：事件代理，动态渲染的行）
  document.addEventListener("click", (e) => {
    const save = e.target.closest("[data-save-rule]");
    if (save) {
      saveRiskRule(save.dataset.saveRule);
    }
  });

  const searchInput = $("#search-input");
  searchInput.addEventListener("input", () => {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => doSearch(searchInput.value), 350);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") $("#search-results").style.display = "none";
  });
  $("#search-results").addEventListener("click", (e) => {
    const item = e.target.closest(".sr-item");
    if (item?.dataset.code) {
      addWatch(item.dataset.code, item.dataset.name || "");
      $("#search-results").style.display = "none";
      searchInput.value = "";
    }
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search-wrap")) $("#search-results").style.display = "none";
  });

  // 表格上的代理点击：K线 / 编辑 / 删除 / 取消关注
  document.addEventListener("click", (e) => {
    // board-fe-2 §2-3：自选市场筛选（前端过滤，事件代理）
    const wf = e.target.closest("[data-watch-filter]");
    if (wf) {
      state.watchFilter = wf.dataset.watchFilter;
      renderWatchlist();
      return;
    }
    const k = e.target.closest("[data-kline]");
    if (k) {
      loadKline(k.dataset.kline);
      document.getElementById("kline-card").scrollIntoView({ behavior: "smooth" });
      return;
    }
    const ed = e.target.closest("[data-edit]");
    if (ed) {
      const p = state.positions.find((x) => x.id === Number(ed.dataset.edit));
      if (p) openPositionDialog(p);
      return;
    }
    const del = e.target.closest("[data-del]");
    if (del) {
      deletePosition(Number(del.dataset.del));
      return;
    }
    const un = e.target.closest("[data-unwatch]");
    if (un) {
      removeWatch(un.dataset.unwatch);
    }
  });

  document.querySelectorAll("#range-tabs button").forEach((b) => {
    b.addEventListener("click", () => {
      if (!state.kline.code) {
        toast("请先选择一只股票", true);
        return;
      }
      state.kline.range = Number(b.dataset.range);
      loadKline(state.kline.code, state.kline.range);
    });
  });

  window.addEventListener("resize", () => {
    renderKlineChart();
    renderEquityChart();
  });
  // board-themes-1：主题切换时图表重绘（K线/权益曲线取 CSS 变量色，随主题即时刷新）
  window.addEventListener("rt-theme-change", () => {
    renderKlineChart();
    renderEquityChart();
  });
}

// ---------- 启动 ----------
async function init() {
  bindEvents();
  initTheme(); // 主题初始化（localStorage 持久化 + [data-theme-toggle] 绑定）
  // 首屏展示三只示例行情（若自选为空且持仓为空）；F2：A09 现金状态同拉（徽章数据源）
  await Promise.all([loadWatchlist(), loadPositions(), loadExposuresStatus()]);
  loadRules();
  loadAdvice();
  loadSpotRank();
  loadAnomaly();
  loadRiskRules();
  loadIndustryBreakdown();
  loadPush();
  // rt-dashboard-v1 §3：统一刷新引擎接管轮询（index 档位 15s；手动按钮 #btn-refresh；
  // 状态文本 #status-text 维持「已更新/刷新失败」既有口径）
  const rt = register({
    id: "index",
    tick: refreshAll,
    manualButton: "#btn-refresh",
    statusEl: "#status-text",
  });
  const autoCb = $("#auto-refresh");
  if (autoCb) {
    autoCb.addEventListener("change", () => {
      if (rt && rt.engine) rt.engine.setEnabled(autoCb.checked);
    });
  }
  // 若两者都为空，默认展示 SH510500 的K线便于查看
  if (state.watchlist.length === 0 && state.positions.length === 0) {
    loadKline("SH510500");
  } else if (state.watchlist.length > 0) {
    loadKline(state.watchlist[0].code);
  } else if (state.positions.length > 0) {
    loadKline(state.positions[0].code);
  }
}

init();
