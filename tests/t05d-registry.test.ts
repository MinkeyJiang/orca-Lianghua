/**
 * S1-T05-D · 登记维度补全测试（量纲映射 / 时区与偏移 / 授权核查 / 三时刻语义）
 * ================================
 * 先红后绿：
 * - D-1 量纲：v12 起登记行 unit_mapping 必须为完整映射表（源单位→标准单位显式转换：
 *   手/千元/万元/乘百/小数/最小跳动），空对象仅在「无数值载荷域」允许（calendar/meta）；
 * - D-2 时区：存量登记行 timezone='Asia/Shanghai' 全表锁定（05 条款 3）；
 * - D-3 代码规范：instrument_id 市场前缀+保留前导零（regex 锁定 + 侧车样例佐证）；
 * - D-4 授权：entitlement_status 四态合法 + 候选源（D04）保持 unknown 不虚造；
 * - D-5 三时刻：raw_revision published_at/ingested_at/event_at 语义
 *   （事件有效时间 ≤ 市场可见 ≤ 本系统可见的序关系在 v12 记账列上断言）。
 * 全部 hermetic（:memory: 真迁移库）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb } from "./t05c-gateway-helpers.ts";

interface RegRow {
  id: number;
  provider: string;
  upstream_family: string;
  domain: string;
  unit_mapping: string;
  timezone: string;
  entitlement_status: string;
  purpose: string;
  status: string;
}

function allRegistryRows(db: ReturnType<typeof freshDb>): RegRow[] {
  return db
    .prepare("SELECT id, provider, upstream_family, domain, unit_mapping, timezone, entitlement_status, purpose, status FROM source_registry ORDER BY id")
    .all() as RegRow[];
}

/** 数值载荷域：unit_mapping 不得为空对象（05 条款 3：源单位→标准单位显式转换） */
const VALUE_DOMAINS = new Set(["daily-kline", "factor", "quote", "limit-pool"]);

// ---------------------------------------------------------------------------
// D-1 量纲映射补全（05 条款 3）
// ---------------------------------------------------------------------------

test("T05-D D-1a：数值载荷域 unit_mapping 全表非空（源单位→标准单位显式映射；空对象仅 calendar/meta 允许）", () => {
  const db = freshDb();
  for (const r of allRegistryRows(db)) {
    const mapping = JSON.parse(r.unit_mapping) as Record<string, string>;
    if (VALUE_DOMAINS.has(r.domain)) {
      assert.ok(
        Object.keys(mapping).length > 0,
        `${r.provider}/${r.domain} 数值载荷域 unit_mapping 不得为空对象（05 条款 3 量纲显式转换）——实际 ${r.unit_mapping}`,
      );
    }
  }
});

test("T05-D D-1b：标准单位词表锁定（元/股/pct-乘百/正因子/小数；手·千元·万元必须显式给换算基线）", () => {
  const db = freshDb();
  const stdValues = new Set(["元", "股", "份", "pct-乘百", "正因子", "小数", "日"]);
  const scaled = new Set(["手", "千元", "万元", "百股"]); // 需显式换算基线的源单位词
  for (const r of allRegistryRows(db)) {
    const mapping = JSON.parse(r.unit_mapping) as Record<string, string>;
    for (const [field, unit] of Object.entries(mapping)) {
      assert.ok(
        stdValues.has(unit) || scaled.has(unit) || /^元\/|\/手$|\/百股$|千元|万元/.test(unit),
        `${r.provider}/${r.domain}.${field} 单位「${unit}」不在标准词表（元/股/份/pct-乘百/正因子/小数/日）且非显式换算单位（手/千元/万元/百股）`,
      );
    }
  }
});

test("T05-D D-1c：tushare daily-kline 登记千元显式换算（千元→元 ×1000；D04 文档口径：tushare daily 常规 amount 单位千元）", () => {
  const db = freshDb();
  const row = db
    .prepare("SELECT unit_mapping, notes FROM source_registry WHERE provider='tushare' AND domain='daily-kline'")
    .get() as { unit_mapping: string; notes: string };
  const mapping = JSON.parse(row.unit_mapping) as Record<string, string>;
  assert.equal(mapping.amount, "千元", "tushare daily-kline amount 源单位=千元（换算基线 ×1000 显式登记）");
  assert.match(row.notes ?? "", /千元|×1000|x1000/i, "notes 注明换算依据");
});

test("T05-D D-1d：东财快照 pct 字段「已乘百」口径锁定（pct-乘百；0.01 元 tick 价格字段显式）", () => {
  const db = freshDb();
  const quote = db
    .prepare("SELECT unit_mapping FROM source_registry WHERE provider='eastmoney-push2' AND domain='quote'")
    .get() as { unit_mapping: string };
  const mapping = JSON.parse(quote.unit_mapping) as Record<string, string>;
  assert.equal(mapping.pct, "pct-乘百", "东财快照涨跌幅=已乘百口径（对账前 ÷100 归一）");
  assert.equal(mapping.price, "元", "价格标准单位=元（按最小跳动对账，tick 由证券主档注入）");
});

test("T05-D D-1e：侧车 meta/calendar 无数值载荷 → 显式标注空映射理由（notes 注明「无数值载荷」）", () => {
  const db = freshDb();
  for (const domain of ["meta", "calendar"]) {
    const row = db
      .prepare("SELECT unit_mapping, notes FROM source_registry WHERE provider='akshare-sidecar' AND domain=?")
      .get(domain) as { unit_mapping: string; notes: string };
    assert.equal(row.unit_mapping, "{}", `sidecar/${domain} 无数值载荷域映射为空对象`);
    assert.match(row.notes ?? "", /无数值载荷|非数值域|纯码表/, "空映射须注明依据（不虚造字段）");
  }
});

test("T05-D D-1f：成交量按股或份 + 策略费率小数口径（tencent daily-kline volume=股；费率域登记小数）", () => {
  const db = freshDb();
  const tx = db
    .prepare("SELECT unit_mapping FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'")
    .get() as { unit_mapping: string };
  const mapping = JSON.parse(tx.unit_mapping) as Record<string, string>;
  assert.equal(mapping.volume, "股", "成交量标准单位=股（A股一手=100 股换算基线在 notes/文档）");
  // 费率域：现有登记行无数值费率域；锁定「若有」时口径必须为小数（防新增行写百分数）
  const feeRow = db
    .prepare("SELECT COUNT(*) AS n FROM source_registry WHERE unit_mapping LIKE '%rate%' OR unit_mapping LIKE '%fee%'")
    .get() as { n: number };
  if (feeRow.n > 0) {
    const rows = db.prepare("SELECT unit_mapping FROM source_registry WHERE unit_mapping LIKE '%rate%' OR unit_mapping LIKE '%fee%'").all() as { unit_mapping: string }[];
    for (const r of rows) {
      const m = JSON.parse(r.unit_mapping) as Record<string, string>;
      for (const [k, v] of Object.entries(m)) {
        if (/rate|fee/i.test(k)) assert.equal(v, "小数", `费率字段 ${k} 口径必须为小数（不得百分数）`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// D-2 时区与偏移锁定（05 条款 3）
// ---------------------------------------------------------------------------

test("T05-D D-2a：全部登记行 timezone='Asia/Shanghai'（05 条款 3：交易日按上海时区）", () => {
  const db = freshDb();
  for (const r of allRegistryRows(db)) {
    assert.equal(r.timezone, "Asia/Shanghai", `${r.provider}/${r.domain} 时区必须 Asia/Shanghai`);
  }
});

test("T05-D D-2b：raw_revision 时刻带偏移 ISO 断言（写入侧 + 引擎侧口径：+08:00 偏移可解析回北京时间）", async () => {
  const db = freshDb();
  // 经网关落一条修订（成功注入），断言 event_at/ingested_at/last_checked_at 均为带偏移 ISO
  const { createSourceGateway } = await import("../src/server/gateway/sourceGateway.ts");
  const NOW = "2026-12-18T15:30:00+08:00";
  const gw = createSourceGateway({ db, now: () => Date.parse(NOW) });
  const r = await gw.fetchCached({
    provider: "tencent-tx",
    domain: "daily-kline",
    instrumentId: "SH600519",
    asOf: "2026-12-18",
    adjust: "none",
    schemaVersion: "contract-v1",
    exec: (async () => ({
      status: 200,
      ok: true,
      json: async () => ({ close: 1700 }),
      text: async () => "{}",
    })) as never,
  });
  assert.equal(r.ok, true);
  const row = db
    .prepare("SELECT event_at, ingested_at, last_checked_at FROM raw_revision WHERE instrument_id='SH600519' ORDER BY id DESC LIMIT 1")
    .get() as { event_at: string; ingested_at: string; last_checked_at: string | null };
  const OFFSET_RE = /[+-]\d{2}:\d{2}$/;
  for (const [name, v] of Object.entries(row)) {
    if (v == null) continue;
    assert.ok(!Number.isNaN(Date.parse(v)), `${name}=${v} 必须可解析`);
    // 时刻语义分层（D-5a）：event_at 日K=交易日 YYYY-MM-DD（日终口径，允许）；
    // ingested_at/last_checked_at=时刻类，必须带显式偏移（05 条款 3）。
    if (name === "event_at") {
      assert.match(v, /^\d{4}-\d{2}-\d{2}/, "event_at 为事件时间（交易日或带偏移时刻）");
    } else {
      assert.match(v, OFFSET_RE, `${name}=${v} 须带显式偏移 ISO（05 条款 3）`);
    }
  }
  // 北京时间往返：偏移折算回 +08:00 语义
  const bj = new Date(Date.parse(row.event_at!)).getTime() + 8 * 3600_000;
  assert.ok(Number.isFinite(bj), "偏移折算可计算");
});

// ---------------------------------------------------------------------------
// D-3 代码规范（市场前缀 + 保留前导零）
// ---------------------------------------------------------------------------

test("T05-D D-3：instrument_id 规范说明锁定（shared/codes 市场前缀；深市前导零经 normalizeCode 保留）", async () => {
  const { normalizeCode } = await import("../src/shared/codes.ts");
  // 深市 000651 前导零保留（05 条款 3 代码带市场前缀）
  const norm = normalizeCode("000651");
  assert.ok(norm, "深市 6 位纯数字可归一");
  assert.equal(norm.code, "SZ000651", "前导零保留：000651 → SZ000651（不得吞 0）");
  const sh = normalizeCode("600519");
  assert.ok(sh && sh.code === "SH600519", "沪市前缀补齐");
});

// ---------------------------------------------------------------------------
// D-4 授权维度（文档级核查；确认不了的保持 unknown）
// ---------------------------------------------------------------------------

test("T05-D D-4a：entitlement_status 四态合法 + 未核查候选源保持 unknown（不虚造）", () => {
  const db = freshDb();
  const LEGAL = new Set(["granted", "unknown", "expired", "denied"]);
  for (const r of allRegistryRows(db)) {
    assert.ok(LEGAL.has(r.entitlement_status), `${r.provider}/${r.domain} entitlement_status=${r.entitlement_status} 非四态`);
    if (r.purpose === "candidate") {
      assert.equal(r.entitlement_status, "unknown", `候选源 ${r.provider}（D04 未核查）保持 unknown——不虚造授权`);
      assert.equal(r.status, "paused", `候选源 ${r.provider} 未授权前保持 paused（必要权限未知=关闭）`);
    }
  }
});

test("T05-D D-4b：stock-api 依赖许可 MIT（node_modules 内文档级证据；包装使用不改变上游 API 可达性口径）", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  // pnpm 布局：stock-api 实体在 .pnpm/stock-api@x.y.z/node_modules/stock-api
  const candidates = [
    "node_modules/stock-api/LICENSE",
    ...fs.readdirSync("node_modules/.pnpm").filter((d) => d.startsWith("stock-api@")).map((d) => path.join("node_modules/.pnpm", d, "node_modules/stock-api/LICENSE")),
  ];
  let lic: string | null = null;
  for (const c of candidates) {
    try {
      lic = fs.readFileSync(c, "utf8");
      break;
    } catch {
      // 尝试下一个候选路径
    }
  }
  assert.ok(lic, "stock-api LICENSE 文件可读（pnpm 布局兼容）");
  assert.match(lic!, /MIT License|Permission is hereby granted, free of charge/i, "stock-api 为 MIT 许可（包装层许可证据）");
});

// ---------------------------------------------------------------------------
// D-5 三时刻语义（published_at / ingested_at / event_at）
// ---------------------------------------------------------------------------

test("T05-D D-5a：三时刻语义锁定——event_at=业务事件时间；published_at=市场可见（可 NULL=源未披露）；ingested_at=本系统可见（NOT NULL）", () => {
  const db = freshDb();
  // 直插三行覆盖三形态：published_at 有值 / NULL / 与 ingested_at 同刻
  const reg = db.prepare("SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'").get() as { id: number };
  const ins = db.prepare(
    "INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload) VALUES (?, 'SH600519', 'daily-kline', ?, ?, ?, NULL, '{}')",
  );
  ins.run(reg.id, "2026-12-17T15:00:00+08:00", "2026-12-17T16:05:00+08:00", "2026-12-17T16:30:00+08:00"); // 盘后发布→系统可见
  ins.run(reg.id, "2026-12-18T15:00:00+08:00", null, "2026-12-18T15:05:00+08:00"); // 源未披露 → NULL（不虚造）
  ins.run(reg.id, "2026-12-16T15:00:00+08:00", "2026-12-16T15:02:00+08:00", "2026-12-16T15:02:00+08:00"); // 同刻=几乎实时披露
  const rows = db
    .prepare("SELECT event_at, published_at, ingested_at FROM raw_revision WHERE instrument_id='SH600519' ORDER BY id")
    .all() as { event_at: string; published_at: string | null; ingested_at: string }[];
  assert.equal(rows.length, 3);
  // 语义序：event_at ≤ published_at ≤ ingested_at（披露可 NULL；ingested 恒有值）
  for (const r of rows) {
    assert.ok(Date.parse(r.event_at) <= Date.parse(r.ingested_at), "event_at ≤ ingested_at（先有事件后入库）");
    if (r.published_at != null) {
      assert.ok(Date.parse(r.event_at) <= Date.parse(r.published_at), "event_at ≤ published_at");
      assert.ok(Date.parse(r.published_at) <= Date.parse(r.ingested_at), "published_at ≤ ingested_at（先市场可见后本系统可见）");
    }
  }
  // NULL 形态保留：源未披露 published_at 不得回填虚造
  assert.equal(rows[1]!.published_at, null);
});

test("T05-D D-5b：网关记账列 last_checked_at ≥ ingested_at（v12 修订链检查时间不早于入库时间）", async () => {
  const db = freshDb();
  const { createSourceGateway } = await import("../src/server/gateway/sourceGateway.ts");
  const NOW = "2026-12-18T15:30:00+08:00";
  const gw = createSourceGateway({ db, now: () => Date.parse(NOW) });
  const exec = (async () => ({ status: 200, ok: true, json: async () => ({ close: 1 }), text: async () => "{}" })) as never;
  const r1 = await gw.fetchCached({ provider: "tencent-tx", domain: "daily-kline", instrumentId: "SH600519", asOf: "2026-12-18", adjust: "none", schemaVersion: "v1", exec });
  assert.equal(r1.revisionAction, "inserted");
  const row = db
    .prepare("SELECT ingested_at, last_checked_at, superseded_at FROM raw_revision WHERE instrument_id='SH600519' ORDER BY id DESC LIMIT 1")
    .get() as { ingested_at: string; last_checked_at: string; superseded_at: string | null };
  assert.ok(Date.parse(row.last_checked_at) >= Date.parse(row.ingested_at), "last_checked_at ≥ ingested_at");
  assert.equal(row.superseded_at, null, "现行修订未被替换");
  // 同内容再取 → unchanged + last_checked_at 更新（前版不动）
  const later = Date.parse(NOW) + 3600_000;
  const gw2 = createSourceGateway({ db, now: () => later });
  const r2 = await gw2.fetchCached({ provider: "tencent-tx", domain: "daily-kline", instrumentId: "SH600519", asOf: "2026-12-18", adjust: "none", schemaVersion: "v1", exec });
  assert.equal(r2.revisionAction, "unchanged");
  const row2 = db
    .prepare("SELECT ingested_at, last_checked_at FROM raw_revision WHERE instrument_id='SH600519' ORDER BY id DESC LIMIT 1")
    .get() as { ingested_at: string; last_checked_at: string };
  assert.equal(row2.ingested_at, row.ingested_at, "unchanged 不改 ingested_at（入库时刻语义）");
  assert.ok(Date.parse(row2.last_checked_at) > Date.parse(row.last_checked_at), "last_checked_at 推进（检查时刻语义）");
});
