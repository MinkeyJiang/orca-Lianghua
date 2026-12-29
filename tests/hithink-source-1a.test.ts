/**
 * 期1A · hithink-source-1a · v19 迁移（ifind 来源登记三行）—— 测试
 * ================================
 * 任务条款 3：迁移与契约测试全 hermetic（:memory: / os.tmpdir()），不触碰生产库。
 * - 从空库（v0）与 v18 存量库均可应用（user_version 0→22 / 18→22；board-fe-2 起 TARGET=v22）；
 * - 三行精确存在：provider=ifind / upstream_family=ifind / domain=quote、daily-kline(stock) /
 *   daily-kline(etf)，entitlement_status=unknown / purpose=explore / status=active；
 * - 字段符合口径：adapter_version 前缀 v1-api 且三行各不同；region=CN /
 *   timezone=Asia/Shanghai；daily-kline 数值域 unit_mapping 非空（T05-D D-1a）；
 * - 幂等：重复 runMigrations / 崩溃重试（user_version 回拨）不重复插入；
 * - 不修改既有表 DDL：v1..v18 全部对象 schema 摘要 v19 前后逐字一致（纯数据迁移）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import {
  IFIND_ADAPTER_VERSIONS,
  IFIND_DOMAINS,
  IFIND_ENTITLEMENT_STATUS,
  IFIND_PROVIDER,
  IFIND_PURPOSE,
  IFIND_REGISTRY_ROWS,
  IFIND_STATUS,
  IFIND_UPSTREAM_FAMILY,
} from "../src/shared/hithinkIfind.ts";

function makeTempDb(prefix: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, file: path.join(dir, "fixture.db") };
}

function removeTempDb(t: { dir: string; file: string }): void {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(t.file + suffix, { force: true });
  fs.rmSync(t.dir, { recursive: true, force: true });
}

function openDbFile(file: string): Database.Database {
  const d = new Database(file);
  d.pragma("journal_mode = WAL");
  d.pragma("foreign_keys = ON");
  return d;
}

type RegRow = {
  id: number;
  provider: string;
  upstream_family: string;
  domain: string;
  asset_class: string | null;
  region: string;
  adapter_version: string;
  unit_mapping: string;
  timezone: string;
  expected_update_at: string | null;
  budget_ms: number | null;
  entitlement_status: string;
  purpose: string;
  status: string;
  notes: string | null;
};

function ifindRows(d: Database.Database): RegRow[] {
  return d
    .prepare(`SELECT * FROM source_registry WHERE provider = ? ORDER BY domain, adapter_version`)
    .all(IFIND_PROVIDER) as RegRow[];
}

function ifindV1ApiRows(d: Database.Database): RegRow[] {
  return d
    .prepare(
      `SELECT * FROM source_registry WHERE provider = ? AND adapter_version LIKE 'v1-api%' ORDER BY domain, adapter_version`,
    )
    .all(IFIND_PROVIDER) as RegRow[];
}

function integrityOk(d: Database.Database): boolean {
  const r = d.pragma("integrity_check") as { integrity_check: string }[];
  return r.length === 1 && r[0]!.integrity_check === "ok";
}

// ---------------------------------------------------------------------------
// 1. 可应用性：空库（v0）与 v18 存量库
// ---------------------------------------------------------------------------

test("v19 迁移：空库（v0）可应用——user_version 0→19，三行 ifind 登记精确存在", () => {
  const d = new Database(":memory:");
  d.pragma("foreign_keys = ON");
  try {
    assert.equal(TARGET_SCHEMA_VERSION, 22, "期1A：TARGET 18→19（登记）；收口 v20：成交额口径修正（万元→元）；期2 v21：ifind 池两表；board-fe-2 v22：stock_meta.industry 行业列；版本只增不减");
    runMigrations(d);
    assert.equal(Number(d.pragma("user_version", { simple: true })), 22);

    const rows = ifindV1ApiRows(d);
    assert.equal(rows.length, 3, "恰好三行 v1-api ifind 登记（quote / daily-kline stock / daily-kline etf）");

    const domains = new Set(rows.map((r) => r.domain));
    assert.deepEqual([...domains].sort(), ["daily-kline", "quote"], "domain 集合 = {quote, daily-kline}");
    assert.ok(
      rows.every((r) => r.upstream_family === IFIND_UPSTREAM_FAMILY),
      "upstream_family 必须 ifind",
    );
    assert.ok(integrityOk(d));
  } finally {
    d.close();
  }
});

test("v19 迁移：v18 存量库可应用——user_version 18→19，既有数据零丢失", () => {
  const t = makeTempDb("hithink-1a-v18-");
  try {
    const d = openDbFile(t.file);
    runMigrations(d, { targetVersion: 18 });
    assert.equal(Number(d.pragma("user_version", { simple: true })), 18, "前置：v18 中点库");

    // v18 中点先造业务行（v11 种子 + 新增 quote 行），再推进 v19——升级零丢失
    d.prepare(
      `INSERT INTO source_registry
         (provider, upstream_family, domain, asset_class, region, adapter_version,
          unit_mapping, timezone, entitlement_status, purpose, status, created_at, updated_at)
       VALUES ('probe-src', 'probe', 'quote', 'stock', 'CN', 'v9-probe',
               '{}', 'Asia/Shanghai', 'unknown', 'explore', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();
    const preCounts = {
      registryAll: (d.prepare(`SELECT COUNT(*) AS n FROM source_registry`).get() as { n: number }).n,
      kline: (d.prepare(`SELECT COUNT(*) AS n FROM kline_day`).get() as { n: number }).n,
    };

    runMigrations(d);
    assert.ok(Number(d.pragma("user_version", { simple: true })) >= 19, "v18→v19+ 增量推进应成功（期1A 收口起含 v20）");
    assert.equal(
      (d.prepare(`SELECT COUNT(*) AS n FROM source_registry`).get() as { n: number }).n,
      preCounts.registryAll + 3,
      "v19 恰新增三行 ifind（既有行零丢失）",
    );
    assert.ok((d.prepare(`SELECT COUNT(*) AS n FROM kline_day`).get() as { n: number }).n >= preCounts.kline);

    // v11 的 ifind limit-pool 行（v0-unauthorized/candidate/paused）必须原样保留
    const v11 = d
      .prepare(`SELECT * FROM source_registry WHERE provider = 'ifind' AND adapter_version = 'v0-unauthorized'`)
      .all() as RegRow[];
    assert.ok(v11.length >= 1, "v11 ifind limit-pool 候选行保留");
    assert.ok(
      v11.every((r) => r.purpose === "candidate" && r.status === "paused"),
      "v11 ifind 候选行口径不变（candidate/paused）",
    );
    d.close();
  } finally {
    removeTempDb(t);
  }
});

// ---------------------------------------------------------------------------
// 2. 三行字段口径（逐字段断言，与契约模块 IFIND_REGISTRY_ROWS 对齐）
// ---------------------------------------------------------------------------

test("v19 迁移：三行字段逐项符合口径（provider/family/entitlement/purpose/status/adapter 前缀/region/timezone）", () => {
  const d = new Database(":memory:");
  d.pragma("foreign_keys = ON");
  try {
    runMigrations(d);
    const rows = ifindV1ApiRows(d);
    assert.equal(rows.length, 3);

    // 期望键集：domain|asset_class|adapter_version 与契约模块一致
    const expected = new Map(
      IFIND_REGISTRY_ROWS.map((r) => [`${r.domain}|${r.asset_class}`, r]),
    );
    for (const r of rows) {
      const key = `${r.domain}|${r.asset_class}`;
      const exp = expected.get(key);
      assert.ok(exp, `登记行 ${key} 应在契约口径内（quote/stock、daily-kline/stock、daily-kline/etf）`);
      assert.equal(r.provider, IFIND_PROVIDER);
      assert.equal(r.upstream_family, IFIND_UPSTREAM_FAMILY, "upstream_family=ifind");
      assert.equal(r.adapter_version, exp.adapter_version, `${key} adapter_version=${exp.adapter_version}`);
      assert.ok(
        r.adapter_version.startsWith("v1-api"),
        `${key} adapter_version 必须前缀 v1-api`,
      );
      assert.equal(r.entitlement_status, IFIND_ENTITLEMENT_STATUS, "entitlement_status=unknown（不虚造授权）");
      assert.equal(r.purpose, IFIND_PURPOSE, "purpose=explore");
      assert.equal(r.status, IFIND_STATUS, "status=active");
      assert.equal(r.region, "CN", "region 默认 CN");
      assert.equal(r.timezone, "Asia/Shanghai", "timezone 默认 Asia/Shanghai");
      assert.equal(r.expected_update_at, null, "expected_update_at 不虚造（期1B 接通时补）");
      assert.equal(r.budget_ms, null, "budget_ms 不虚造（期1B 接通时补）");
      assert.equal(r.entitlement_id, null, "entitlement_id 不虚造");
      // daily-kline 数值载荷域 unit_mapping 非空（T05-D D-1a）；与契约模块逐字一致
      const mapping = JSON.parse(r.unit_mapping) as Record<string, string>;
      if (r.domain === "daily-kline") {
        assert.ok(Object.keys(mapping).length > 0, "daily-kline 数值域映射非空");
        assert.deepEqual(mapping, { price: "元", volume: "股", amount: "元" }, `${key} 量纲与契约一致（v20 修正后口径）`);
      } else {
        assert.deepEqual(mapping, { price: "元", pct: "pct-乘百" }, `${key} 量纲与契约一致`);
      }
      expected.delete(key);
    }
    assert.equal(expected.size, 0, "契约口径三行全部落库（无缺行）");
  } finally {
    d.close();
  }
});

test("v19 迁移：adapter_version 三行各不同且共享 v1-api 前缀（满足 UNIQUE(provider,domain,adapter_version)）", () => {
  const d = new Database(":memory:");
  d.pragma("foreign_keys = ON");
  try {
    runMigrations(d);
    const rows = ifindV1ApiRows(d);
    const versions = rows.map((r) => r.adapter_version).sort();
    assert.equal(new Set(versions).size, 3, "三行 adapter_version 互不相同");
    assert.deepEqual(versions, [IFIND_ADAPTER_VERSIONS.dailyKlineEtf, IFIND_ADAPTER_VERSIONS.dailyKlineStock, IFIND_ADAPTER_VERSIONS.quote].sort());
    assert.ok(versions.every((v) => v.startsWith("v1-api")), "全部前缀 v1-api");
    // daily-kline 两行靠 adapter_version 区分 stock/etf（domain 相同）
    const klines = rows.filter((r) => r.domain === "daily-kline");
    assert.equal(klines.length, 2, "daily-kline 两行（stock/etf）");
    assert.deepEqual(
      new Set(klines.map((r) => r.asset_class)),
      new Set(["stock", "etf"]),
      "daily-kline 覆盖 stock 与 etf",
    );
    // quote 恰一行
    assert.equal(rows.filter((r) => r.domain === "quote").length, 1, "quote 恰一行");
    // IFIND_DOMAINS 契约与库一致
    assert.deepEqual([...new Set(rows.map((r) => r.domain))].sort(), [...IFIND_DOMAINS].sort());
  } finally {
    d.close();
  }
});

// ---------------------------------------------------------------------------
// 3. 幂等：重复执行 / 崩溃重试不重复插入
// ---------------------------------------------------------------------------

test("v19 迁移：幂等——重复 runMigrations 不重复插入；崩溃重试（user_version 回拨 18）不重复插入", () => {
  const t = makeTempDb("hithink-1a-idem-");
  try {
    const d = openDbFile(t.file);
    runMigrations(d);
    const first = ifindV1ApiRows(d);
    assert.equal(first.length, 3, "前置：首跑插入三行");

    // 同连接复跑
    runMigrations(d);
    assert.equal(ifindV1ApiRows(d).length, 3, "同连接复跑不重复插入");

    // 关库重开复跑
    d.close();
    const again = openDbFile(t.file);
    runMigrations(again);
    assert.equal(ifindV1ApiRows(again).length, 3, "重开复跑不重复插入");

    // 崩溃重试：user_version 回拨到 18 后重跑（种子已存在，NOT EXISTS 守卫不重复插入）
    again.pragma("user_version = 18");
    runMigrations(again);
    assert.equal(ifindV1ApiRows(again).length, 3, "崩溃重试不重复插入（NOT EXISTS 守卫）");
    assert.equal(Number(again.pragma("user_version", { simple: true })), 22);
    again.close();
  } finally {
    removeTempDb(t);
  }
});

// ---------------------------------------------------------------------------
// 4. 纯数据迁移：不修改既有表 DDL（v1..v18 全部对象 schema 逐字零改动）
// ---------------------------------------------------------------------------

test("v19 迁移：不修改既有表 DDL——v1..v18 对象 schema 摘要 v19 前后逐字一致（纯数据迁移）", () => {
  const t = makeTempDb("hithink-1a-ddl-");
  try {
    const d = openDbFile(t.file);
    runMigrations(d, { targetVersion: 18 });
    // v18 全量对象（表/索引/触发器）快照
    const dump = (excludePool: boolean) =>
      (d.prepare(`SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'${excludePool ? " AND name NOT LIKE '%ifind_pool%'" : ""} ORDER BY type,name`).all() as {
        type: string;
        name: string;
        sql: string;
      }[])
        .map((r) => JSON.stringify(r))
        .join("\n");
    const before = dump(false);
    runMigrations(d);
    const after = dump(true); // 期2 v21 新增 ifind 池两表及其索引——既有对象面排除后比对
    // board-fe-2 裁定：v22 对 stock_meta 走 ALTER TABLE ADD COLUMN（industry 可空列，
    // 只增零破坏），SQLite ADD COLUMN 会重写该表建表 SQL——stock_meta 行从摘要中排除，
    // 列级「既有列不变 + 只增尾部列」由 industry.test.ts v22 用例与 v14 列集断言锁定。
    const stockMetaLine = (s: string) =>
      s
        .split("\n")
        .filter((line) => !line.includes('"name":"stock_meta"'))
        .join("\n");
    assert.equal(stockMetaLine(after), stockMetaLine(before), "v19 只插数据不改 DDL：v1..v18 全部对象 schema 零改动（期2 v21 新增池表、board-fe-2 v22 stock_meta 行业列追加除外）");
    d.close();
  } finally {
    removeTempDb(t);
  }
});

// ---------------------------------------------------------------------------
// 5. 原子性：中途失败回滚（预置冲突表使种子阶段失败）+ 契约模块与库对齐
// ---------------------------------------------------------------------------

test("v19 迁移：原子回滚——种子阶段失败 → user_version 停 18 且零残留", () => {
  const t = makeTempDb("hithink-1a-rollback-");
  try {
    const d = openDbFile(t.file);
    runMigrations(d, { targetVersion: 18 });
    // 人为制造中途失败：DROP source_registry 的 UNIQUE 索引并建部分覆盖版？
    // 不行——不能改 v18 库结构来做失败注入。改用：预置同键行 + 触发器拦截 INSERT。
    d.exec(`
      CREATE TRIGGER IF NOT EXISTS v19_seed_blocker
        BEFORE INSERT ON source_registry
        WHEN NEW.adapter_version LIKE 'v1-api%'
      BEGIN
        SELECT RAISE(ABORT, 'v19 test: seed blocked');
      END;
    `);
    assert.throws(
      () => runMigrations(d),
      /v19 test: seed blocked/,
      "种子 INSERT 被拦截触发器拒绝（模拟中途失败）",
    );
    assert.equal(
      Number(d.pragma("user_version", { simple: true })),
      18,
      "失败后 user_version 停在 18（事务整体回滚，不推进版本）",
    );
    // 清掉拦截触发器后重跑：正常成功（迁移可重试，无半成品残留）
    d.exec(`DROP TRIGGER v19_seed_blocker`);
    runMigrations(d);
    assert.equal(ifindV1ApiRows(d).length, 3, "重试成功且恰好三行");
    d.close();
  } finally {
    removeTempDb(t);
  }
});

test("契约模块：IFIND_REGISTRY_ROWS 口径与 v19 库逐字对齐（模块↔迁移防漂移）", () => {
  const d = new Database(":memory:");
  d.pragma("foreign_keys = ON");
  try {
    runMigrations(d);
    const rows = ifindV1ApiRows(d);
    assert.equal(rows.length, IFIND_REGISTRY_ROWS.length, "行数一致");
    const byKey = new Map(rows.map((r) => [`${r.domain}|${r.asset_class}`, r]));
    for (const exp of IFIND_REGISTRY_ROWS) {
      const got = byKey.get(`${exp.domain}|${exp.asset_class}`);
      assert.ok(got, `契约行 ${exp.domain}|${exp.asset_class} 在库中存在`);
      assert.equal(got.adapter_version, exp.adapter_version);
      assert.deepEqual(JSON.parse(got.unit_mapping), exp.unit_mapping, "unit_mapping 与契约逐字一致");
      assert.equal(got.provider, IFIND_PROVIDER);
      assert.equal(got.upstream_family, IFIND_UPSTREAM_FAMILY);
      assert.equal(got.entitlement_status, IFIND_ENTITLEMENT_STATUS);
      assert.equal(got.purpose, IFIND_PURPOSE);
      assert.equal(got.status, IFIND_STATUS);
    }
  } finally {
    d.close();
  }
});

test("契约模块：纯描述无运行时副作用——不导入 db/gateway、不发请求（静态检查）", () => {
  const src = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/shared/hithinkIfind.ts"),
    "utf8",
  );
  assert.ok(!/from\s+["'].*server\//.test(src), "不得导入 src/server/*（不接运行时）");
  assert.ok(!/import\s+["']better-sqlite3["']/.test(src), "不得导入 better-sqlite3");
  assert.ok(!/fetch\s*\(|http\.request|axios|node:net/.test(src), "不得含网络请求路径");
  assert.ok(!/process\.env/.test(src), "不得读环境变量（API Key 不入代码/环境）");
  assert.ok(!/sk|token|secret|api[_-]?key/i.test(src.replace(/adapter_version|IFIND_ADAPTER/g, "")), "不含密钥字样字段");
});

// ---------------------------------------------------------------------------
// 6. v20 收口迁移：成交额口径修正（万元→元）+ notes 实测注明（期1A 收口）
// ---------------------------------------------------------------------------

test("v20 迁移：daily-kline 两行 amount 万元→元 + notes 注明 0.2.12 实测口径；quote 行 mapping 不动", () => {
  const d = new Database(":memory:");
  d.pragma("foreign_keys = ON");
  try {
    runMigrations(d);
    assert.equal(Number(d.pragma("user_version", { simple: true })), 22, "TARGET=v22（board-fe-2 行业列追加后）");
    // daily-kline 两行：amount=元 + notes 注明实测
    for (const av of ["v1-api-stock", "v1-api-etf"]) {
      const row = d
        .prepare(`SELECT unit_mapping, notes FROM source_registry WHERE provider='ifind' AND adapter_version=?`)
        .get(av) as { unit_mapping: string; notes: string };
      const mapping = JSON.parse(row.unit_mapping) as Record<string, string>;
      assert.equal(mapping.amount, "元", `${av} amount 修正为元`);
      assert.equal(mapping.price, "元");
      assert.equal(mapping.volume, "股");
      assert.match(row.notes, /期1B 实测/, `${av} notes 注明实测口径`);
      assert.match(row.notes, /0\.2\.12/, `${av} notes 注明 CLI 版本`);
    }
    // quote 行：unit_mapping 不动（登记无 amount 字段），notes 追加实测
    const q = d
      .prepare(`SELECT unit_mapping, notes FROM source_registry WHERE provider='ifind' AND domain='quote' AND adapter_version='v1-api'`)
      .get() as { unit_mapping: string; notes: string };
    assert.deepEqual(JSON.parse(q.unit_mapping), { price: "元", pct: "pct-乘百" }, "quote mapping 不动");
    assert.match(q.notes, /期1B 实测/, "quote notes 注明实测口径");
  } finally {
    d.close();
  }
});

test("v20 迁移：不改 entitlement/status/purpose/provider/domain/adapter_version；幂等复跑零变化", () => {
  const t = makeTempDb("hithink-1a-v20-");
  try {
    const d = openDbFile(t.file);
    runMigrations(d, { targetVersion: 19 });
    // v19 时点冻结三行治理字段
    const pre = d
      .prepare(`SELECT provider, upstream_family, domain, asset_class, adapter_version, entitlement_status, purpose, status, entitlement_id, budget_ms, expected_update_at FROM source_registry WHERE provider='ifind' AND adapter_version LIKE 'v1-api%' ORDER BY adapter_version`)
      .all();
    runMigrations(d);
    const post = d
      .prepare(`SELECT provider, upstream_family, domain, asset_class, adapter_version, entitlement_status, purpose, status, entitlement_id, budget_ms, expected_update_at FROM source_registry WHERE provider='ifind' AND adapter_version LIKE 'v1-api%' ORDER BY adapter_version`)
      .all();
    assert.deepEqual(post, pre, "治理字段逐字不变（只修 unit_mapping+notes）");
    // 幂等：复跑零变化（mapping 已是元，notes 已注明——不再命中）
    const snapshot = () =>
      (d.prepare(`SELECT provider, unit_mapping, notes, updated_at FROM source_registry WHERE provider='ifind' AND adapter_version LIKE 'v1-api%' ORDER BY adapter_version`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    const before = snapshot();
    runMigrations(d);
    assert.equal(snapshot(), before, "v20 幂等复跑零变化");
    d.close();
  } finally {
    removeTempDb(t);
  }
});

test("v20 迁移：已跑 v19 的存量库收敛到正确口径（v19 库 → v20 修正送达）", () => {
  const t = makeTempDb("hithink-1a-v19stock-");
  try {
    const d = openDbFile(t.file);
    // 造一个「v19 时点」库：跑 v19 后人为把 user_version 定在 19（已部署未升级形态）
    runMigrations(d, { targetVersion: 19 });
    assert.equal(Number(d.pragma("user_version", { simple: true })), 19);
    const preMapping = d
      .prepare(`SELECT unit_mapping FROM source_registry WHERE provider='ifind' AND adapter_version='v1-api-stock'`)
      .get() as { unit_mapping: string };
    assert.match(preMapping.unit_mapping, /万元/, "前置：v19 时点确为万元口径");
    // 推进 v20 → 收敛
    runMigrations(d);
    const postMapping = d
      .prepare(`SELECT unit_mapping FROM source_registry WHERE provider='ifind' AND adapter_version='v1-api-stock'`)
      .get() as { unit_mapping: string };
    assert.equal(JSON.parse(postMapping.unit_mapping).amount, "元", "存量 v19 库升级后收敛到元口径");
    d.close();
  } finally {
    removeTempDb(t);
  }
});
