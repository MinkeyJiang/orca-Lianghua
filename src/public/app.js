/* eslint-disable */
// 股票看板前端逻辑（原生 JS，无构建步骤）

const $ = (sel) => document.querySelector(sel);

const state = {
  positions: [],
  summary: null,
  watchlist: [],
  watchQuotes: new Map(), // code -> quote
  kline: { code: null, rows: [], range: 120 },
  editingId: null,
  autoTimer: null,
  searchTimer: null,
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
function today() {
  return new Date().toISOString().slice(0, 10);
}
/** 简单判断 A股/港股/美股是否盘中（按本地时间估算，含周末判断） */
function inTradingHours() {
  const now = new Date();
  const day = now.getDay();
  if (day === 0 || day === 6) return false;
  const h = now.getHours() + now.getMinutes() / 60;
  // A股 9:30-15:00；港股重叠；美股夜间（北京时间 21:30-4:00 冬令时近似 22:30-5:00）
  const aShare = h >= 9.4 && h < 15.1;
  const usShare = h >= 21.5 || h < 5;
  return aShare || usShare;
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
  } catch (e) {
    setStatus("刷新失败", false);
    toast("行情刷新失败：" + e.message, true);
  }
}

function renderPositions() {
  const tbody = $("#positions-tbody");
  if (state.positions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="12" class="empty-hint">暂无持仓，点击右上角「＋ 添加持仓」手动录入</td></tr>`;
  } else {
    tbody.innerHTML = state.positions
      .map((p) => {
        const q = p.quote;
        const pctCls = q ? cls(q.percent) : "muted";
        const weightBar =
          p.weightPercent != null
            ? `<div class="pct-bar" style="width:${Math.min(p.weightPercent * 2, 100)}%;background:${p.weightPercent > 0 ? "#58a6ff" : "#8b949e"}"></div>`
            : "";
        const buyDate = p.buyDate ? p.buyDate : "—";
        return `<tr data-id="${p.id}">
          <td><a class="code-link" data-kline="${p.code}">${esc(p.code)}</a></td>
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
    $("#sum-mv").textContent = fmtMoney(s.totalMarketValue);
    $("#sum-mv").innerHTML = `${fmtMoney(s.totalMarketValue)} <small>CNY等值（各币种原值合计）</small>`;
    $("#sum-cost").textContent = fmtMoney(s.totalCost);
    $("#sum-pnl").textContent = signNum(s.totalPnl);
    $("#sum-pnl").className = "value " + cls(s.totalPnl);
    $("#sum-pnl-pct").textContent = s.totalPnlPercent ? fmtPctValue(s.totalPnlPercent) : "0.00%";
    $("#sum-pnl-pct").className = "value " + cls(s.totalPnlPercent);
    const miss = s.missingQuoteCodes || [];
    $("#positions-meta").textContent = miss.length
      ? `（行情缺失：${miss.join("、")}）`
      : `（${state.positions.length} 只）`;
  }
}

// ---------- 自选 ----------
async function loadWatchlist() {
  try {
    const res = await fetch("/api/watchlist");
    state.watchlist = await res.json();
    await refreshWatchQuotes();
  } catch (e) {
    toast("自选加载失败：" + e.message, true);
  }
}

async function refreshWatchQuotes() {
  const codes = state.watchlist.map((w) => w.code);
  if (codes.length > 0) {
    try {
      const res = await fetch("/api/quotes?codes=" + encodeURIComponent(codes.join(",")));
      const data = await res.json();
      state.watchQuotes.clear();
      for (const q of data.quotes || []) state.watchQuotes.set(q.code.toUpperCase(), q);
    } catch (e) {
      toast("行情获取失败：" + e.message, true);
    }
  }
  renderWatchlist();
}

function renderWatchlist() {
  const tbody = $("#watch-tbody");
  if (state.watchlist.length === 0) {
    tbody.innerHTML = `<tr><td colspan="11" class="empty-hint">暂无自选，搜索或输入代码添加关注</td></tr>`;
    return;
  }
  tbody.innerHTML = state.watchlist
    .map((w) => {
      const q = state.watchQuotes.get(w.code.toUpperCase());
      const pctCls = q ? cls(q.percent) : "muted";
      const name = (q?.name && q.name !== "---" ? q.name : w.name) || "—";
      return `<tr>
        <td><a class="code-link" data-kline="${w.code}">${esc(w.code)}</a></td>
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

// ---------- 搜索 ----------
async function doSearch(key) {
  const box = $("#search-results");
  if (!key || key.trim().length < 1) {
    box.style.display = "none";
    return;
  }
  try {
    const res = await fetch("/api/search?key=" + encodeURIComponent(key.trim()));
    if (!res.ok) throw new Error("搜索失败");
    const list = await res.json();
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
    gridLines += `<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="#21262d" stroke-width="1"/>` +
      `<text x="${padL - 6}" y="${yy + 4}" fill="#8b949e" font-size="10" text-anchor="end">${p.toFixed(pMax < 10 ? 3 : 2)}</text>`;
  }

  let candles = "";
  let areaPath = "";
  rows.forEach((r, i) => {
    const up = r.close >= r.open;
    const color = up ? "#f85149" : "#3fb950";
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
    dateTicks += `<text x="${x(i)}" y="${H - 8}" fill="#8b949e" font-size="10" text-anchor="middle">${d}</text>`;
  }

  const last = rows[n - 1];
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" style="display:block">
    ${gridLines}
    <path d="${areaPath}" fill="rgba(88,166,255,0.06)" stroke="none"/>
    ${candles}
    ${dateTicks}
    <text x="${padL - 6}" y="${padT - 2}" fill="#8b949e" font-size="10" text-anchor="end">价</text>
    <text x="${W - padR}" y="${H - padB + 12}" fill="#8b949e" font-size="10" text-anchor="end">最近: ${last.date} 收 ${fmt(last.close)}</text>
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

// ---------- 刷新 ----------
async function refreshAll() {
  await Promise.all([loadPositions(), loadWatchlist()]);
  if (state.kline.code) await loadKline(state.kline.code);
}

function setupAutoRefresh() {
  const cb = $("#auto-refresh");
  clearInterval(state.autoTimer);
  if (cb.checked) {
    state.autoTimer = setInterval(() => {
      if (inTradingHours()) {
        refreshAll();
      } else {
        setStatus("休市中，暂停自动刷新");
      }
    }, 30000);
  }
}

// ---------- 事件绑定 ----------
function bindEvents() {
  $("#btn-refresh").addEventListener("click", refreshAll);
  $("#auto-refresh").addEventListener("change", setupAutoRefresh);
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

  window.addEventListener("resize", () => renderKlineChart());
}

// ---------- 启动 ----------
async function init() {
  bindEvents();
  // 首屏展示三只示例行情（若自选为空且持仓为空）
  await Promise.all([loadWatchlist(), loadPositions()]);
  setupAutoRefresh();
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
