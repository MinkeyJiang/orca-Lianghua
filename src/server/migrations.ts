import crypto from "node:crypto";
import type Database from "better-sqlite3";

/**
 * 轻量版本化迁移（基于 PRAGMA user_version）。
 *
 * 设计约定：
 * - 每个迁移步骤一个编号，从小到大依次执行；
 * - user_version 记录已应用到的最新版本号，低于目标版本才执行对应步骤；
 * - 每个步骤（DDL + 数据搬迁 + user_version 推进）在同一事务内执行：
 *   中途失败原子回滚，不残留半建表，也不推进版本号；
 * - 所有语句使用 IF NOT EXISTS / 幂等写法，重复执行（服务重启、多开）不报错、不重复变更；
 * - 迁移在 openDb() 内自动执行，调用方无感。
 */

/** 当前 schema 目标版本（新增迁移时递增，并在 MIGRATIONS 追加对应步骤） */
export const TARGET_SCHEMA_VERSION = 22;

type MigrationStep = {
  version: number;
  name: string;
  up: (d: Database.Database) => void;
};

/** v1：初始 3 表结构（positions / watchlist / kline_day），自 db.ts 迁移逻辑拆入 */
const v1: MigrationStep = {
  version: 1,
  name: "init-3-tables",
  up: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS positions (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        code        TEXT    NOT NULL,
        name        TEXT    NOT NULL DEFAULT '',
        quantity    REAL    NOT NULL CHECK (quantity > 0),
        cost_price  REAL    NOT NULL CHECK (cost_price >= 0),
        buy_date    TEXT,
        note        TEXT,
        created_at  TEXT    NOT NULL,
        updated_at  TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watchlist (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        code       TEXT NOT NULL UNIQUE,
        name       TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kline_day (
        code       TEXT    NOT NULL,
        date       TEXT    NOT NULL,
        open       REAL    NOT NULL,
        high       REAL    NOT NULL,
        low        REAL    NOT NULL,
        close      REAL    NOT NULL,
        volume     REAL,
        source     TEXT,
        updated_at TEXT    NOT NULL,
        PRIMARY KEY (code, date)
      );
      CREATE INDEX IF NOT EXISTS idx_kline_day_date ON kline_day (code, date DESC);
    `);
  },
};

/**
 * v2：kline_day 增加复权因子两列（批1a）。
 * - adj_factor REAL：后复权因子（当日收盘价 × adj_factor = 后复权价；上市首日归一为 1）。
 * - qfq_price REAL：预计算的前复权价（可选缓存；为 NULL 时由 adj_factor 现算）。
 * 均可空，旧行不受影响；重跑不重复加列（先查表结构）。
 */
const v2: MigrationStep = {
  version: 2,
  name: "kline-day-adjust-columns",
  up: (d) => {
    const cols = (
      d.prepare(`PRAGMA table_info(kline_day)`).all() as { name: string }[]
    ).map((c) => c.name);
    if (!cols.includes("adj_factor")) {
      d.exec(`ALTER TABLE kline_day ADD COLUMN adj_factor REAL;`);
    }
    if (!cols.includes("qfq_price")) {
      d.exec(`ALTER TABLE kline_day ADD COLUMN qfq_price REAL;`);
    }
  },
};

/**
 * v3：盘后全市场扫描流水线（v2阶段2批2a）。
 * - stock_meta：全市场元数据（代码主键 / 名称 / 上市日 / ST 标记）；
 *   本批由 AKSHARE_META_FILE fixture 注入，批2c 接侧车真实数据。
 * - scan_results：扫描信号结果（date+strategy+code 幂等重跑：先删后插该 date）。
 */
const v3: MigrationStep = {
  version: 3,
  name: "scan-pipeline-tables",
  up: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS stock_meta (
        code      TEXT PRIMARY KEY,
        name      TEXT,
        list_date TEXT,
        is_st     INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS scan_results (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        date        TEXT NOT NULL,
        strategy    TEXT NOT NULL,
        code        TEXT NOT NULL,
        signal_json TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scan_results_date_strategy
        ON scan_results (date, strategy);
    `);
  },
};

/**
 * v4：策略管理表（v2阶段2批2c）。
 * - strategies：策略启停与参数（name 主键 / enabled 启停 / params_json 参数）。
 *   scan.ts 的 enabledStrategies() 已约定读此表（表不存在/为空回退内置默认集）；
 *   迁移时 seed 内置两策略 ma_cross / breakout（enabled=1 + params 默认值），
 *   保证既有部署升级后行为不变（默认全启用、参数默认）。
 * - 幂等：CREATE TABLE IF NOT EXISTS；seed 用 INSERT OR IGNORE，不覆盖已有行。
 */
const v4: MigrationStep = {
  version: 4,
  name: "strategy-admin-table",
  up: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS strategies (
        name        TEXT PRIMARY KEY,
        enabled     INTEGER NOT NULL DEFAULT 1,
        params_json TEXT,
        created_at  TEXT    NOT NULL,
        updated_at  TEXT    NOT NULL
      );
    `);
    // 内置策略 seed（幂等：已存在的行不覆盖）。
    const now = new Date().toISOString();
    const seed = d.prepare(
      `INSERT OR IGNORE INTO strategies (name, enabled, params_json, created_at, updated_at)
       VALUES (?, 1, ?, ?, ?)`,
    );
    const seedTx = d.transaction(() => {
      seed.run("ma_cross", JSON.stringify({ fast: 5, slow: 20 }), now, now);
      seed.run("breakout", JSON.stringify({ lookback: 20, slow: 20 }), now, now);
    });
    seedTx();
  },
};

/**
 * v5：风控规则表（v2阶段3批3a，M7 风控规则引擎）。
 * - risk_rules：用户可配置的风控规则（name 主键 / enabled 启停 / params_json 参数阈值），
 *   迁移时 seed 全部内置规则（含 N4 异动阈值规则化迁移入表的 4 条 anomaly 规则），
 *   默认值与批2e anomaly.ts 写死常量完全一致（回归保障：默认行为不变）；
 * - 规则清单与默认参数以 risk.ts 的 RISK_RULE_DEFS 为唯一来源（此处 hardcode 同值，
 *   由 risk-rules.test.ts 断言两边一致防漂移）；
 * - 幂等：CREATE TABLE IF NOT EXISTS；seed 用 INSERT OR IGNORE，不覆盖用户已有改动。
 */
const v5: MigrationStep = {
  version: 5,
  name: "risk-rules-table",
  up: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS risk_rules (
        name        TEXT PRIMARY KEY,
        enabled     INTEGER NOT NULL DEFAULT 1,
        params_json TEXT,
        created_at  TEXT    NOT NULL,
        updated_at  TEXT    NOT NULL
      );
    `);
    // 内置规则 seed（幂等：已存在的行不覆盖，保护用户改动）。
    const now = new Date().toISOString();
    const seed = d.prepare(
      `INSERT OR IGNORE INTO risk_rules (name, enabled, params_json, created_at, updated_at)
       VALUES (?, 1, ?, ?, ?)`,
    );
    const seedTx = d.transaction(() => {
      seed.run("max_monthly_trades", JSON.stringify({ limit: 20 }), now, now);
      seed.run("sector_exposure", JSON.stringify({ maxPct: 40 }), now, now);
      seed.run("single_position", JSON.stringify({ maxPct: 30 }), now, now);
      seed.run("anomaly_surge", JSON.stringify({ surgePct: 3.0, windowMs: 300000 }), now, now);
      seed.run("anomaly_volume", JSON.stringify({ volumeRatio: 2.0 }), now, now);
      seed.run("anomaly_limit", JSON.stringify({ upPct: 9.9, downPct: -9.9 }), now, now);
    });
    seedTx();
  },
};

/**
 * v6：信号跟踪表（v2阶段3批3b，M9 信号跟踪 + 触发后表现）。
 * - signal_tracker：登记 scan_results 当日产生的买入信号（含被风控降级 riskDowngraded），
 *   回填 T+1/T+5 收盘相对 trigger_price 涨跌幅（交易日序取 kline_day 实际K线，停牌顺延）；
 * - status：tracking（等待回填/数据不足）/ done（T+5 已回填或已可结算）；
 *   trigger_price 缺失时显式 trigger_price_missing=1，绝不虚造；
 * - 幂等：CREATE TABLE IF NOT EXISTS；同 code+date+strategy 唯一（UNIQUE 索引），
 *   登记用 INSERT OR IGNORE（重跑扫描不重复登记）。
 */
const v6: MigrationStep = {
  version: 6,
  name: "signal-tracker-table",
  up: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS signal_tracker (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        code                  TEXT    NOT NULL,
        strategy              TEXT    NOT NULL,
        signal_date           TEXT    NOT NULL,
        signal_type           TEXT    NOT NULL DEFAULT 'buy',
        trigger_price         REAL,
        trigger_price_missing INTEGER NOT NULL DEFAULT 0,
        risk_downgraded       INTEGER NOT NULL DEFAULT 0,
        status                TEXT    NOT NULL DEFAULT 'tracking',
        t1_return             REAL,
        t1_date               TEXT,
        t5_return             REAL,
        t5_date               TEXT,
        created_at            TEXT    NOT NULL,
        updated_at            TEXT    NOT NULL,
        UNIQUE (code, signal_date, strategy)
      );
      CREATE INDEX IF NOT EXISTS idx_signal_tracker_date ON signal_tracker (signal_date DESC);
      CREATE INDEX IF NOT EXISTS idx_signal_tracker_status ON signal_tracker (status);
    `);
  },
};

/**
 * v7：盘后推送表（v2阶段3批3c，M8 盘后推送）。
 * - push_messages：盘后速递内容物化快照（发送时生成并存库，随后续数据变化不再更新）；
 * - UNIQUE(date)：每个交易日最多一条快照（定时路径当日去重；手动 force 重建覆盖）；
 * - read：0 未读 / 1 已读，未读时看板首页顶部通知条展示；
 * - 幂等：CREATE TABLE IF NOT EXISTS + IF NOT EXISTS 索引，重复执行不报错不重复变更。
 */
const v7: MigrationStep = {
  version: 7,
  name: "postclose-push-table",
  up: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS push_messages (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        date     TEXT    NOT NULL,
        title    TEXT    NOT NULL,
        body     TEXT    NOT NULL,
        sent_at  TEXT    NOT NULL,
        read     INTEGER NOT NULL DEFAULT 0,
        UNIQUE (date)
      );
      CREATE INDEX IF NOT EXISTS idx_push_messages_read ON push_messages (read);
      CREATE INDEX IF NOT EXISTS idx_push_messages_date ON push_messages (date DESC);
    `);
  },
};

/**
 * v8：策略注册表升级（Q2 策略注册，零破坏）。
 * - strategies 新增列：version / display_name / owner / required_data / params_schema /
 *   status / params_version（全部可空或带默认，旧行不受影响）；
 * - enabled 布尔保留一个版本兼容（读侧以 status 为准）：迁移时 enabled=1 → status=active，
 *   enabled=0 → status=paused（语义映射，不丢数据）；
 * - seed 内置两策略注册为 platform（required_data 按各自实际所需声明：
 *   ma_cross/breakout 均为 qfq 口径信号，日线窗口 ≥ slow/lookback 上限 250，取 1600 根）：
 *   required_data=["klines:qfq:1600"]（契约 v1 数据域:参数:量 形式）；
 *   params_schema 按 v4 params_json 现值推导类型与默认值（fast/slow/lookback 正整数）；
 * - 迁移零数据丢失：旧行全部保留（name/enabled/params_json/created_at/updated_at 不动），
 *   只加列不删列（ALTER TABLE ADD COLUMN）；幂等：加列前先查表结构。
 */
const v8: MigrationStep = {
  version: 8,
  name: "strategy-registry-v8",
  up: (d) => {
    const cols = (
      d.prepare(`PRAGMA table_info(strategies)`).all() as { name: string }[]
    ).map((c) => c.name);
    const addCol = (name: string, ddl: string) => {
      if (!cols.includes(name)) d.exec(`ALTER TABLE strategies ADD COLUMN ${ddl};`);
    };
    // 版本化与展示字段
    addCol("version", "version TEXT NOT NULL DEFAULT 'v1'");
    addCol("display_name", "display_name TEXT");
    addCol("owner", "owner TEXT NOT NULL DEFAULT 'platform' CHECK (owner IN ('quant_team', 'platform'))");
    // required_data：JSON 数组，逐项 "数据域[:参数][:量]"（如 "klines:qfq:1600"）
    addCol("required_data", "required_data TEXT");
    // params_schema：JSON 对象，键=参数名，值={type, default, min?, max?}（类型与默认值推导）
    addCol("params_schema", "params_schema TEXT");
    // status：active|paused|retired（读侧以 status 为准；enabled 布尔保留一个版本兼容）
    // 首次迁移（本次才加列）时按 enabled 映射语义；重跑幂等（列已存在）不碰 status，保护用户/注册方状态不被重置。
    const statusAdded = !cols.includes("status");
    addCol(
      "status",
      "status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'retired'))",
    );
    // params_version：params_json 每次经 enable(name, params) 白名单校验后写入时递增
    addCol("params_version", "params_version INTEGER NOT NULL DEFAULT 1");

    // ---- kline_day：成交额列（W2 增补，随 v8 迁移一并）：
    // 可空 REAL，零破坏；新写入路径（syncKlines）落 amount，存量行保持 NULL 不回填（不虚造）。
    // ADV20 估算校验基准口径：volume×100×close（测试注释约定，A股一手=100 股）。
    const kcols = (
      d.prepare(`PRAGMA table_info(kline_day)`).all() as { name: string }[]
    ).map((c) => c.name);
    if (!kcols.includes("amount")) {
      d.exec(`ALTER TABLE kline_day ADD COLUMN amount REAL;`);
    }

    // ---- stock_meta：Q2 增补二/三/四（ETF 行补源随批）：三个可空列，只增零破坏。
    // note：ETF 因子事件两级标注（「拆分口径已核」/「待公告终核」/「因子可信度待核」，
    //   首席官公告检索核验结论）；个股行为 NULL。
    // expense_ratio / tracking_error：W2.5 择优规则（费率优先→跟踪误差→ADV）依赖字段，
    //   源实测无费率/跟踪误差数据（fund_etf_category_sina 为行情快照）——列预留 NULL
    //   显式不虚造，源接入后再落真值（报告注明「字段预留、源待接」）。
    const mcols = (
      d.prepare(`PRAGMA table_info(stock_meta)`).all() as { name: string }[]
    ).map((c) => c.name);
    const addMetaCol = (name: string, ddl: string) => {
      if (!mcols.includes(name)) d.exec(`ALTER TABLE stock_meta ADD COLUMN ${ddl};`);
    };
    addMetaCol("note", "note TEXT");
    addMetaCol("expense_ratio", "expense_ratio REAL");
    addMetaCol("tracking_error", "tracking_error REAL");

    // seed 迁移：内置两策略补注册信息（幂等：已有值不覆盖，保护用户/注册方改动）。
    // required_data 按 ma_cross/breakout 实际所需声明：日线 qfq 信号，窗口最长 slow=20/
    // lookback=20（参数上限 250），取 1600 根留足均线/突破窗口余量（契约 KLINE_MAX_COUNT=1600）。
    const upd = d.prepare(
      `UPDATE strategies
       SET version = COALESCE(version, ?),
           display_name = COALESCE(display_name, ?),
           owner = 'platform',
           required_data = COALESCE(required_data, ?),
           params_schema = COALESCE(params_schema, ?),
           status = ${statusAdded ? "CASE WHEN enabled = 1 THEN 'active' ELSE 'paused' END" : "status"},
           params_version = COALESCE(params_version, 1)
       WHERE name = ?`,
    );
    const seedTx = d.transaction(() => {
      upd.run(
        "v1",
        "均线金叉/死叉",
        JSON.stringify(["klines:qfq:1600"]),
        JSON.stringify({
          fast: { type: "int", default: 5, min: 1, max: 250 },
          slow: { type: "int", default: 20, min: 2, max: 250 },
        }),
        "ma_cross",
      );
      upd.run(
        "v1",
        "突破20日新高",
        JSON.stringify(["klines:qfq:1600"]),
        JSON.stringify({
          lookback: { type: "int", default: 20, min: 1, max: 250 },
          slow: { type: "int", default: 20, min: 2, max: 250 },
        }),
        "breakout",
      );
    });
    seedTx();
  },
};

/** v4 seed 的默认参数（唯一来源）：旧行 params_json 与之一致才可定位到 params_version=1 */
const SEED_PARAMS: Record<string, unknown> = {
  ma_cross: { fast: 5, slow: 20 },
  breakout: { lookback: 20, slow: 20 },
};

/** 递归按键排序的稳定 JSON 表示（对象键顺序不同不视为参数变化） */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

/**
 * legacy 旧行参数版本定位：
 * - 仅内置策略的 v4 seed 默认参数可定位（=种子参数版本 1）；
 * - 用户改参、自定义策略、NULL/坏 JSON 一律 NULL（不虚造历史修订）。
 */
function locateSeedParamsVersion(name: string, paramsJson: string | null): number | null {
  const seed = SEED_PARAMS[name];
  if (seed === undefined || paramsJson == null) return null;
  try {
    return canonicalJson(JSON.parse(paramsJson)) === canonicalJson(seed) ? 1 : null;
  } catch {
    return null;
  }
}

/**
 * v9：S0 批次留痕数据/迁移基础（T03-D，纯存储层，本批不接线）。
 * 对照 07「实体与迁移」v9 行 + 09 T03-D「job/attempt、旧行来源」：
 * - strategy_revision：唯一(name, params_version)；legacy 旧行导入带 legacy 标识，
 *   可定位种子参数版本=1，否则 NULL；另加部分唯一索引保证每策略最多一条 legacy 行；
 * - job：唯一(run_key, attempt)；runKey 组成字段建齐（市场日/类型/范围/策略修订/
 *   冻结快照/规则摘要），本模块不接线；含租约、状态、父任务与对账计数；
 *   对账 CHECK：planned = excluded + evaluated + missing + failed；
 * - signal_event：job 1:N；承接判定、原因、原始事件；计数按证券×策略对，
 *   job 另存去重证券数（count_unique_securities）；
 * - decision：事件 1:N；signalId/policyId/validationId/riskFlags/allowed/reasons/
 *   exitPending（对应 07 A04，T04 集成时使用）；
 * - exit_obligation：关联原始策略修订（暂停/退役后离场义务仍可追溯原版本）；
 * - outbox：唯一 event_id（同事务提交、发送前重读资格由后续 B 任务接线）。
 * 事务：本步骤由 runMigrations 统一包在事务内，最后推进 user_version 8→9；
 * 中途失败整体回滚且不推进版本。legacy 导入带 NOT EXISTS 守卫，崩溃重试不重复导入。
 */
const v9: MigrationStep = {
  version: 9,
  name: "s0-job-ledger-v9",
  up: (d) => {
    d.exec(`
      -- 策略修订：唯一(name, params_version)；legacy 行 params_version 可为 NULL
      CREATE TABLE IF NOT EXISTS strategy_revision (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        name             TEXT    NOT NULL,
        strategy_version TEXT    NOT NULL DEFAULT 'v1',
        params_version   INTEGER,
        params_json      TEXT,
        status           TEXT    NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active', 'paused', 'retired')),
        source           TEXT    NOT NULL DEFAULT 'legacy'
                         CHECK (source IN ('legacy', 'registry', 'manual')),
        legacy           INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),
        created_at       TEXT    NOT NULL,
        imported_at      TEXT    NOT NULL,
        UNIQUE (name, params_version)
      );
      CREATE INDEX IF NOT EXISTS idx_strategy_revision_strategy
        ON strategy_revision (name);
      -- SQLite 的 UNIQUE 对 NULL 不去重：legacy 行必须每策略最多一条，防重试重复导入
      CREATE UNIQUE INDEX IF NOT EXISTS idx_strategy_revision_legacy_unique
        ON strategy_revision (name) WHERE legacy = 1;

      -- 作业：唯一(run_key, attempt)；runKey 六要素字段齐全（本批不接线）
      CREATE TABLE IF NOT EXISTS job (
        id                      INTEGER PRIMARY KEY AUTOINCREMENT,
        run_key                 TEXT    NOT NULL,
        attempt                 INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
        state                   TEXT    NOT NULL DEFAULT 'queued'
                                CHECK (state IN ('queued', 'running', 'succeeded', 'partial',
                                                 'failed', 'cancelled', 'blocked', 'interrupted')),
        parent_job_id           INTEGER REFERENCES job(id),
        market_date             TEXT    NOT NULL,   -- runKey 1：市场日 YYYY-MM-DD
        job_type                TEXT    NOT NULL,   -- runKey 2：scan/backtest/tracking...
        scope                   TEXT    NOT NULL,   -- runKey 3：范围
        strategy_revision_id    INTEGER NOT NULL REFERENCES strategy_revision(id), -- runKey 4
        snapshot_id             TEXT    NOT NULL,   -- runKey 5：冻结快照
        rule_digest             TEXT    NOT NULL,   -- runKey 6：规则摘要
        lease_owner             TEXT,
        lease_expires_at        TEXT,
        heartbeat_at            TEXT,
        state_revision          INTEGER NOT NULL DEFAULT 0 CHECK (state_revision >= 0),
        trace_id                TEXT,
        count_planned           INTEGER NOT NULL DEFAULT 0 CHECK (count_planned >= 0),
        count_excluded          INTEGER NOT NULL DEFAULT 0 CHECK (count_excluded >= 0),
        count_evaluated         INTEGER NOT NULL DEFAULT 0 CHECK (count_evaluated >= 0),
        count_missing           INTEGER NOT NULL DEFAULT 0 CHECK (count_missing >= 0),
        count_failed            INTEGER NOT NULL DEFAULT 0 CHECK (count_failed >= 0),
        count_signals           INTEGER NOT NULL DEFAULT 0 CHECK (count_signals >= 0),
        count_exits             INTEGER NOT NULL DEFAULT 0 CHECK (count_exits >= 0),
        count_unique_securities INTEGER NOT NULL DEFAULT 0 CHECK (count_unique_securities >= 0),
        created_at              TEXT    NOT NULL,
        started_at              TEXT,
        ended_at                TEXT,
        error_class             TEXT,
        UNIQUE (run_key, attempt),
        -- 07 单次执行第 3 条：预定数 = 排除数 + 入选评估数 + 缺失/失败数（按证券×策略对）
        CHECK (count_planned = count_excluded + count_evaluated + count_missing + count_failed),
        CHECK (count_unique_securities <= count_planned)
      );
      CREATE INDEX IF NOT EXISTS idx_job_market_date ON job (market_date DESC);
      CREATE INDEX IF NOT EXISTS idx_job_state ON job (state);
      CREATE INDEX IF NOT EXISTS idx_job_parent ON job (parent_job_id);

      -- 信号事件：job 1:N；每评估对象保留判定、原因与原始事件（一对象可多事件）
      CREATE TABLE IF NOT EXISTS signal_event (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id         INTEGER NOT NULL REFERENCES job(id),
        seq            INTEGER NOT NULL CHECK (seq >= 0),
        code           TEXT    NOT NULL,
        strategy       TEXT    NOT NULL,
        revision_id    INTEGER REFERENCES strategy_revision(id),
        event_type     TEXT    NOT NULL
                       CHECK (event_type IN ('evaluation', 'candidate', 'exit', 'blocked')),
        outcome        TEXT    NOT NULL DEFAULT 'evaluated'
                       CHECK (outcome IN ('excluded', 'evaluated', 'missing', 'failed')),
        judgement      TEXT,
        reason         TEXT,
        raw_event_json TEXT,
        created_at     TEXT    NOT NULL,
        UNIQUE (job_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_signal_event_job_pair
        ON signal_event (job_id, code, strategy);
      CREATE INDEX IF NOT EXISTS idx_signal_event_job_type
        ON signal_event (job_id, event_type);
      CREATE INDEX IF NOT EXISTS idx_signal_event_revision
        ON signal_event (revision_id);

      -- 决策：事件 1:N；字段对应 07 A04（拒绝也是可读决策）
      CREATE TABLE IF NOT EXISTS decision (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        signal_id     INTEGER NOT NULL REFERENCES signal_event(id),
        policy_id     TEXT    NOT NULL,
        validation_id TEXT,
        risk_flags    TEXT    NOT NULL DEFAULT '[]',
        allowed       INTEGER NOT NULL CHECK (allowed IN (0, 1)),
        reasons       TEXT    NOT NULL DEFAULT '[]',
        exit_pending  INTEGER NOT NULL DEFAULT 0 CHECK (exit_pending IN (0, 1)),
        decided_at    TEXT    NOT NULL,
        trace_id      TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_decision_signal ON decision (signal_id);

      -- 离场义务：关联原始策略修订版本（暂停不取消离场）
      CREATE TABLE IF NOT EXISTS exit_obligation (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        signal_id            INTEGER REFERENCES signal_event(id),
        strategy_revision_id INTEGER NOT NULL REFERENCES strategy_revision(id),
        job_id               INTEGER REFERENCES job(id),
        code                 TEXT    NOT NULL,
        strategy             TEXT    NOT NULL,
        status               TEXT    NOT NULL DEFAULT 'pending'
                             CHECK (status IN ('pending', 'done', 'cancelled')),
        reason               TEXT,
        created_at           TEXT    NOT NULL,
        resolved_at          TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_exit_obligation_status
        ON exit_obligation (status);
      CREATE INDEX IF NOT EXISTS idx_exit_obligation_revision
        ON exit_obligation (strategy_revision_id);

      -- 发件箱：唯一 event_id；发送前重读资格由后续任务接线
      CREATE TABLE IF NOT EXISTS outbox (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id     TEXT    NOT NULL UNIQUE,
        topic        TEXT    NOT NULL,
        payload_json TEXT    NOT NULL,
        status       TEXT    NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'sent', 'failed', 'blocked')),
        attempts     INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        created_at   TEXT    NOT NULL,
        sent_at      TEXT,
        last_error   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox (status, created_at);
    `);

    // ---- 旧行导入（legacy）：每条 v8 strategies 行恰一条修订；重试不重复 ----
    const strategies = d
      .prepare(
        `SELECT name, version, params_json, status, created_at
         FROM strategies ORDER BY name`,
      )
      .all() as {
      name: string;
      version: string | null;
      params_json: string | null;
      status: string | null;
      created_at: string;
    }[];
    const alreadyImported = d.prepare(
      `SELECT 1 AS x FROM strategy_revision WHERE name = ? AND legacy = 1 LIMIT 1`,
    );
    const insertLegacy = d.prepare(
      `INSERT INTO strategy_revision
         (name, strategy_version, params_version, params_json, status,
          source, legacy, created_at, imported_at)
       VALUES (?, ?, ?, ?, ?, 'legacy', 1, ?, ?)`,
    );
    // imported_at 是迁移事实时间（非业务时间）；created_at 保留旧行原始值
    const importedAt = new Date().toISOString();
    for (const s of strategies) {
      if (alreadyImported.get(s.name)) continue;
      insertLegacy.run(
        s.name,
        s.version ?? "v1",
        locateSeedParamsVersion(s.name, s.params_json),
        s.params_json ?? null,
        s.status ?? "active",
        s.created_at,
        importedAt,
      );
    }
  },
};

/**
 * v10：decision 表放宽（T04 批内设计裁定，主管批准）：
 * - signal_id 由 NOT NULL 放宽为可空——四类出口（advice/strategy-board/postclose/index 通知）
 *   的决策上下文只有 scan_results 行（历史批次/存量行无 signal_event），统一门禁决策
 *   必须可落库（A04「拒绝也是可读决策」+ C04「被拒候选落待办可查」）；
 * - 新增 source 列（出口维度审计：advice/strategy-board/postclose/index-notification/exit），
 *   可空（存量行 NULL=批次扫描决策）——signal_id 可空时决策必须带出口维度（主管约束 3）。
 * SQLite 无法直接 ALTER COLUMN：标准表重建法（新表→copy→drop→rename），事务内幂等，
 * 存量行与 signal_event 关联零丢失（migration 夹具断言）。
 */
const v10: MigrationStep = {
  version: 10,
  name: "decision-relax-signal-id",
  up: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS decision_v10 (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        signal_id     INTEGER REFERENCES signal_event(id),
        policy_id     TEXT    NOT NULL,
        validation_id TEXT,
        risk_flags    TEXT    NOT NULL DEFAULT '[]',
        allowed       INTEGER NOT NULL CHECK (allowed IN (0, 1)),
        reasons       TEXT    NOT NULL DEFAULT '[]',
        exit_pending  INTEGER NOT NULL DEFAULT 0 CHECK (exit_pending IN (0, 1)),
        decided_at    TEXT    NOT NULL,
        trace_id      TEXT,
        source        TEXT
      );
      INSERT INTO decision_v10
        (id, signal_id, policy_id, validation_id, risk_flags, allowed, reasons, exit_pending, decided_at, trace_id)
      SELECT id, signal_id, policy_id, validation_id, risk_flags, allowed, reasons, exit_pending, decided_at, trace_id
      FROM decision;
      DROP TABLE decision;
      ALTER TABLE decision_v10 RENAME TO decision;
      CREATE INDEX IF NOT EXISTS idx_decision_signal ON decision (signal_id);
      CREATE INDEX IF NOT EXISTS idx_decision_source ON decision (source, decided_at);
      CREATE INDEX IF NOT EXISTS idx_decision_pending ON decision (allowed, exit_pending, decided_at);
    `);
  },
};

/**
 * v11：来源注册与修订链（S1 T05-A 存储层，本批不接线业务读写）。
 * 对照 07「实体与迁移」v10 行治理部分 + 05「来源注册和运行流程」条款 1-3：
 * - source_registry：按 provider/upstream_family/domain/asset_class/region/adapter_version 登记，
 *   写入口径（unit_mapping/unit_raw→unit_std/timezone/expected_update_at/budget_ms/entitlement）。
 *   purpose 三态落 D04/D05 口径：现有腾讯系/东财系/侧车='explore'（单源仅探索，
 *   权威单源白名单后续另行决策，本批不建）；tushare/investoday/ifind 未授权='candidate'+'paused'。
 *   唯一约束 (provider, domain, adapter_version)。
 * - raw_revision：原始层（响应摘要/采集时刻/请求耗时/许可版本，按许可留原件或摘要）；
 *   索引 (source_id, instrument_id, domain, event_at) 支撑 B worker 对账查询。
 * - clean_revision：清洗层（转换版本/标准单位/标准值/业务约束检查结果/异常隔离标记）。
 * - conflict：冲突候选组（★B 写/A05 读：candidates JSON 含 {sourceId, family, value, unit, eventAt}，
 *   同 upstream_family 仲裁时只投一票——族票逻辑由 B 实现，本批落库 family 数据）。
 * - source_check_log：四级健康日志（accessible/parseable/fresh/quality × pass/fail/unknown），
 *   不能以 HTTP 200 代替后三级（05 条款 2）；★B 四级健康写这里，本批只建表。
 * - legacy 导入种子（幂等，与 v4/v8/v9 导入同风格，INSERT 前先查重）：
 *   tencent-tx（daily-kline/factor，同 family='tencent' 显式表达同源疑点）、
 *   eastmoney-push2（quote/limit-pool，同 family='eastmoney'）、
 *   akshare-sidecar（calendar/meta，family='akshare-proxy'——侧车是代理不是独立源，
 *   notes 注明上游仍是 tencent/eastmoney，未证明独立的一组）、
 *   tushare/investoday/ifind（candidate/paused/unknown，D04：未授权不接，仅登记）。
 * 事务：本步骤由 runMigrations 统一包在事务内，最后推进 user_version 10→11；
 * 中途失败整体回滚且不推进版本。种子带 NOT EXISTS 守卫，崩溃重试不重复导入。
 */

/** v11 legacy 登记种子（唯一来源：任务书 1.6 + 05 条款 1 + 01 E09）。
 * family 语义：同族只投一票（B worker 仲裁用）；proxy 族=未证明独立的一组。 */
const V11_SEED: {
  provider: string;
  family: string;
  domain: string;
  assetClass: string | null;
  adapterVersion: string;
  purpose: "production" | "explore" | "candidate";
  status: "active" | "paused" | "retired";
  unitMapping: Record<string, string>;
  expectedUpdateAt: string | null;
  budgetMs: number | null;
  notes: string | null;
}[] = [
  // 腾讯系（stock-api 腾讯日线 + 侧车腾讯因子）：05 条款 1 点名可能同源，显式同族
  { provider: "tencent-tx", family: "tencent", domain: "daily-kline", assetClass: "stock", adapterVersion: "v1", purpose: "explore", status: "active", unitMapping: { price: "元", volume: "股", amount: "元", factor: "正因子" }, expectedUpdateAt: "交易日盘后（15:00-16:00）", budgetMs: 20000, notes: "stock-api 腾讯日线；量纲：价格元/量股/额元（成交额 T05-C 起可得才落），A股一手=100股换算基线；与侧车腾讯因子可能同源（05 条款 1）" },
  { provider: "tencent-tx", family: "tencent", domain: "factor", assetClass: "stock", adapterVersion: "v1", purpose: "explore", status: "active", unitMapping: { factor: "正因子", qfq_price: "元" }, expectedUpdateAt: "交易日盘后（15:00-16:00）", budgetMs: 25000, notes: "侧车腾讯因子（akshare 推导）；量纲：因子=无量纲正因子（上市首日锚定 1.0），qfq_price 元；与 stock-api 腾讯日线可能同源（05 条款 1）" },
  // 东财系（push2 快照 + 涨停池）：05 条款 1 点名快照与包装结果不互投信任票，显式同族
  { provider: "eastmoney-push2", family: "eastmoney", domain: "quote", assetClass: "stock", adapterVersion: "v1", purpose: "explore", status: "active", unitMapping: { price: "元", pct: "pct-乘百", volume: "股", amount: "元" }, expectedUpdateAt: "盘中 30 秒刷新目标", budgetMs: 4000, notes: "东财 push2 快照；量纲：价格元（对账按最小跳动 tick 量化），涨跌幅已乘百（对账前 ÷100 归一），量股/额元；与包装后的东财结果同源不互投信任票（05 条款 1）" },
  { provider: "eastmoney-push2", family: "eastmoney", domain: "limit-pool", assetClass: "stock", adapterVersion: "v1", purpose: "explore", status: "active", unitMapping: { amount: "元", ratio: "pct-乘百", price: "元" }, expectedUpdateAt: "盘中/盘后", budgetMs: 4000, notes: "东财涨停池；量纲：额元/封成比已乘百/价元；与东财快照同源（05 条款 1）" },
  // 侧车（akshare-sidecar）：代理不是独立源，family 标代理族，notes 说明上游归属
  { provider: "akshare-sidecar", family: "akshare-proxy", domain: "calendar", assetClass: "stock", adapterVersion: "v1", purpose: "explore", status: "active", unitMapping: {}, expectedUpdateAt: "每日/变更时", budgetMs: 25000, notes: "代理源：上游仍是 tencent/eastmoney（akshare 封装），未证明独立，不投独立信任票（05 条款 1）；量纲：无数值载荷（纯码表，trade_dates 日期字符串），unit_mapping 空对象为显式口径非缺登记" },
  { provider: "akshare-sidecar", family: "akshare-proxy", domain: "meta", assetClass: "stock", adapterVersion: "v1", purpose: "explore", status: "active", unitMapping: {}, expectedUpdateAt: "每日/变更时", budgetMs: 25000, notes: "代理源：上游仍是 tencent/eastmoney（akshare 封装），未证明独立，不投独立信任票（05 条款 1）；量纲：无数值载荷（code/name/list_date 码表，is_st 0/1 标志），unit_mapping 空对象为显式口径非缺登记" },
  // 未授权候选（D04：无授权不接，仅登记；PM 已确认 tushare/investoday/ifind 只登记不接）
  { provider: "tushare", family: "tushare", domain: "daily-kline", assetClass: "stock", adapterVersion: "v0-unauthorized", purpose: "candidate", status: "paused", unitMapping: { price: "元", volume: "股", amount: "千元", factor: "正因子" }, expectedUpdateAt: null, budgetMs: null, notes: "D04：未授权不接，仅登记候选；实际取数仍走现有链路；量纲：tushare pro daily 成交额 vol/amount 常规口径为千元（×1000→元显式换算，接前须以实样本核对）" },
  { provider: "tushare", family: "tushare", domain: "factor", assetClass: "stock", adapterVersion: "v0-unauthorized", purpose: "candidate", status: "paused", unitMapping: { factor: "正因子" }, expectedUpdateAt: null, budgetMs: null, notes: "D04：未授权不接，仅登记候选；量纲：因子=无量纲正因子" },
  { provider: "tushare", family: "tushare", domain: "meta", assetClass: "stock", adapterVersion: "v0-unauthorized", purpose: "candidate", status: "paused", unitMapping: {}, expectedUpdateAt: null, budgetMs: null, notes: "D04：未授权不接，仅登记候选；量纲：无数值载荷（码表）" },
  { provider: "investoday", family: "investoday", domain: "quote", assetClass: "stock", adapterVersion: "v0-unauthorized", purpose: "candidate", status: "paused", unitMapping: { price: "元", pct: "pct-乘百" }, expectedUpdateAt: null, budgetMs: null, notes: "D04：未授权不接，仅登记候选（公告/研报域后按授权另登记）；量纲：价格元/涨跌幅已乘百（按行业惯例登记，接前须以实样本核对）" },
  { provider: "investoday", family: "investoday", domain: "meta", assetClass: "stock", adapterVersion: "v0-unauthorized", purpose: "candidate", status: "paused", unitMapping: {}, expectedUpdateAt: null, budgetMs: null, notes: "D04：未授权不接，仅登记候选；量纲：无数值载荷（码表）" },
  { provider: "ifind", family: "ifind", domain: "limit-pool", assetClass: "stock", adapterVersion: "v0-unauthorized", purpose: "candidate", status: "paused", unitMapping: { amount: "万元", ratio: "pct-乘百", price: "元" }, expectedUpdateAt: null, budgetMs: null, notes: "D04：未授权不接，仅登记候选（盘后急查域）；量纲：同花顺 iFinD 常规口径成交额万元（×10000→元显式换算，接前须以实样本核对）/封成比已乘百/价元" },
];

const v11: MigrationStep = {
  version: 11,
  name: "source-registry-revision-chain-v11",
  up: (d) => {
    d.exec(`
      -- 来源注册表：★B 按此读；唯一 (provider, domain, adapter_version)
      CREATE TABLE IF NOT EXISTS source_registry (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        provider          TEXT    NOT NULL,
        upstream_family   TEXT    NOT NULL,
        domain            TEXT    NOT NULL,
        asset_class       TEXT,
        region            TEXT    NOT NULL DEFAULT 'CN',
        adapter_version   TEXT    NOT NULL,
        unit_mapping      TEXT    NOT NULL DEFAULT '{}',
        timezone          TEXT    NOT NULL DEFAULT 'Asia/Shanghai',
        expected_update_at TEXT,
        budget_ms         INTEGER,
        entitlement_id    TEXT,
        entitlement_status TEXT   NOT NULL DEFAULT 'unknown'
                           CHECK (entitlement_status IN ('granted', 'unknown', 'expired', 'denied')),
        purpose           TEXT    NOT NULL DEFAULT 'explore'
                           CHECK (purpose IN ('production', 'explore', 'candidate')),
        status            TEXT    NOT NULL DEFAULT 'active'
                           CHECK (status IN ('active', 'paused', 'retired')),
        notes             TEXT,
        created_at        TEXT    NOT NULL,
        updated_at        TEXT    NOT NULL,
        UNIQUE (provider, domain, adapter_version)
      );
      CREATE INDEX IF NOT EXISTS idx_source_registry_family
        ON source_registry (upstream_family, domain);
      CREATE INDEX IF NOT EXISTS idx_source_registry_status
        ON source_registry (status, purpose);

      -- 原始层：★B 对账用；响应摘要/采集时刻/请求耗时/许可版本（05 条款 2 只读适配返回）
      CREATE TABLE IF NOT EXISTS raw_revision (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id       INTEGER NOT NULL REFERENCES source_registry(id),
        instrument_id   TEXT    NOT NULL,
        domain          TEXT    NOT NULL,
        event_at        TEXT    NOT NULL,
        published_at    TEXT,
        ingested_at     TEXT    NOT NULL,
        response_digest TEXT,
        payload         TEXT    NOT NULL,
        request_ms      INTEGER,
        license_version TEXT,
        unit_raw        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_raw_revision_source_instrument
        ON raw_revision (source_id, instrument_id, domain, event_at);
      CREATE INDEX IF NOT EXISTS idx_raw_revision_event_at
        ON raw_revision (domain, event_at);

      -- 清洗层：转换版本/标准单位/标准值/业务约束检查/异常隔离（05 条款 3）
      CREATE TABLE IF NOT EXISTS clean_revision (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        raw_id           INTEGER NOT NULL REFERENCES raw_revision(id),
        transform_version TEXT   NOT NULL,
        unit_std         TEXT    NOT NULL,
        payload_std      TEXT    NOT NULL,
        business_checks  TEXT    NOT NULL DEFAULT '{}',
        isolated         INTEGER NOT NULL DEFAULT 0 CHECK (isolated IN (0, 1)),
        isolation_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_clean_revision_raw
        ON clean_revision (raw_id);
      CREATE INDEX IF NOT EXISTS idx_clean_revision_isolated
        ON clean_revision (isolated);

      -- 冲突候选组：★B 写/A05 读；同 upstream_family 只投一票（族票逻辑 B 实现）
      CREATE TABLE IF NOT EXISTS conflict (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        domain        TEXT    NOT NULL,
        instrument_id TEXT    NOT NULL,
        event_at      TEXT    NOT NULL,
        candidates    TEXT    NOT NULL,
        tolerance     TEXT    NOT NULL,
        delta         TEXT,
        status        TEXT    NOT NULL DEFAULT 'open'
                      CHECK (status IN ('open', 'resolved', 'waived')),
        resolution    TEXT,
        created_at    TEXT    NOT NULL,
        resolved_at   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_conflict_open
        ON conflict (status, domain, instrument_id, event_at);

      -- 四级健康日志：★B 四级健康写这里；本批只建表（05 条款 2：不能以 HTTP 200 代替后三级）
      CREATE TABLE IF NOT EXISTS source_check_log (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id  INTEGER NOT NULL REFERENCES source_registry(id),
        checked_at TEXT    NOT NULL,
        check_type TEXT    NOT NULL CHECK (check_type IN ('accessible', 'parseable', 'fresh', 'quality')),
        result     TEXT    NOT NULL CHECK (result IN ('pass', 'fail', 'unknown')),
        detail     TEXT,
        latency_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_source_check_log_source
        ON source_check_log (source_id, checked_at DESC);
    `);

    // ---- legacy 登记种子（幂等）：NOT EXISTS 守卫，崩溃重试不重复导入 ----
    const already = d.prepare(
      `SELECT 1 AS x FROM source_registry
       WHERE provider = ? AND domain = ? AND adapter_version = ? LIMIT 1`,
    );
    const insertSeed = d.prepare(
      `INSERT INTO source_registry
         (provider, upstream_family, domain, asset_class, region, adapter_version,
          unit_mapping, timezone, expected_update_at, budget_ms, entitlement_id,
          entitlement_status, purpose, status, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'CN', ?,
               ?, 'Asia/Shanghai', ?, ?, NULL,
               'unknown', ?, ?, ?, ?, ?)`,
    );
    const seededAt = new Date().toISOString();
    const seedTx = d.transaction(() => {
      for (const s of V11_SEED) {
        if (already.get(s.provider, s.domain, s.adapterVersion)) continue;
        insertSeed.run(
          s.provider,
          s.family,
          s.domain,
          s.assetClass,
          s.adapterVersion,
          JSON.stringify(s.unitMapping),
          s.expectedUpdateAt,
          s.budgetMs,
          s.purpose,
          s.status,
          s.notes,
          seededAt,
          seededAt,
        );
      }
    });
    seedTx();
  },
};

/**
 * v12：修订链记账列（S1 T05-C 网关接线，不新增表——任务书红线「不新增表」指不建新表，
 * 修订链禁覆盖所需的标记/检查时间属 v11 raw_revision 的增量列，只增零破坏）：
 * - superseded_at：前版标记（不同内容追加修订时标记前版，行永不删除/覆盖——05 条款 4）；
 * - last_checked_at：内容相同时只更新最后检查时间（05 条款 4「内容相同只更新最后检查时间」）。
 * 旧行两列 NULL（=从未被替换/未记检查时间），语义不变；幂等：加列前先查表结构。
 */
const v12: MigrationStep = {
  version: 12,
  name: "raw-revision-chain-columns-v12",
  up: (d) => {
    const cols = (
      d.prepare(`PRAGMA table_info(raw_revision)`).all() as { name: string }[]
    ).map((c) => c.name);
    if (!cols.includes("superseded_at")) {
      d.exec(`ALTER TABLE raw_revision ADD COLUMN superseded_at TEXT;`);
    }
    if (!cols.includes("last_checked_at")) {
      d.exec(`ALTER TABLE raw_revision ADD COLUMN last_checked_at TEXT;`);
    }
  },
};

/**
 * v13：点时快照存储与公司行动事件账（S1 T06-A 存储层，本批不接线业务读写）。
 * 对照 07「实体与迁移」v10 行快照部分 + 05「点时快照与血缘」+ 任务书 §1：
 * - snapshot：快照头。snapshot_id 唯一（如 'snap-20261222-001'）；as_of=市场日；
 *   decision_at=判定时刻（带偏移 ISO）；digest=全清单内容摘要 SHA-256；
 *   status frozen/superseded（★C06-1 语义的存储侧：旧快照标记 superseded，
 *   旧 digest/行永不修改——supersede 只改头表状态列）。
 * - snapshot_item：快照清单（★B：点时查询的输出行）。clean_revision_id 可空=缺口；
 *   reconstruction（★历史重建单列）：actual=当时可用 / rebuilt=回补历史无当时采集记录，
 *   不得冒充当时可用、不进严格发布验证（05 条款）；行级 digest_partial 摘要。
 * - snapshot_gap：不可用理由清单（★B/A06 excluded）：UNAVAILABLE_AT_TIME（点时无可见版）/n *   CONFLICT（冲突禁用）/ NO_REVISION（无任何修订行）/ RECONSTRUCTION_ONLY（仅回补行）；
 *   instrument_id 可空=全域缺口。
 * - event_ledger：公司行动事件账（★B 语义层核心：split/dividend/announcement/correction）；
 *   confidence（★疑点阻断键）：confirmed/pending/suspected——pending/suspected 阻断跨事件
 *   研究（阻断判定由 B 语义层实现，本批落库字段与索引）。
 * legacy/种子：无（全新表，v12 数据零迁移；升级零丢失由升级夹具断言）。
 * 事务：本步骤由 runMigrations 统一包在事务内，最后推进 user_version 12→13；
 * 中途失败整体回滚且不推进版本。
 */
const v13: MigrationStep = {
  version: 13,
  name: "snapshot-pit-event-ledger-v13",
  up: (d) => {
    d.exec(`
      -- 快照头：★B/A06 契约；UNIQUE(snapshot_id) 是同输入幂等的存储键
      CREATE TABLE IF NOT EXISTS snapshot (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_id  TEXT    NOT NULL UNIQUE,
        as_of        TEXT    NOT NULL,
        decision_at  TEXT    NOT NULL,
        universe_id  TEXT    NOT NULL,
        digest       TEXT    NOT NULL,
        status       TEXT    NOT NULL DEFAULT 'frozen'
                     CHECK (status IN ('frozen', 'superseded')),
        created_at   TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_snapshot_as_of ON snapshot (as_of, decision_at);

      -- 快照清单：★B 点时查询的输出行；clean_revision_id 可空=缺口行无冻结版本
      CREATE TABLE IF NOT EXISTS snapshot_item (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_id       TEXT    NOT NULL REFERENCES snapshot(snapshot_id),
        domain            TEXT    NOT NULL,
        instrument_id     TEXT    NOT NULL,
        clean_revision_id INTEGER REFERENCES clean_revision(id),
        raw_revision_id   INTEGER REFERENCES raw_revision(id),
        event_at          TEXT,
        valid_from        TEXT,
        valid_to          TEXT,
        published_at      TEXT,
        ingested_at       TEXT,
        reconstruction    TEXT    NOT NULL DEFAULT 'actual'
                          CHECK (reconstruction IN ('actual', 'rebuilt')),
        digest_partial    TEXT,
        -- 冻结清单只增：同快照同域同标的一行（点时选择唯一）
        UNIQUE (snapshot_id, domain, instrument_id)
      );
      CREATE INDEX IF NOT EXISTS idx_snapshot_item_snapshot
        ON snapshot_item (snapshot_id, domain, instrument_id);
      CREATE INDEX IF NOT EXISTS idx_snapshot_item_clean
        ON snapshot_item (clean_revision_id);

      -- 不可用理由清单：★B/A06 excluded；instrument_id 可空=全域缺口
      CREATE TABLE IF NOT EXISTS snapshot_gap (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_id   TEXT    NOT NULL REFERENCES snapshot(snapshot_id),
        domain        TEXT    NOT NULL,
        instrument_id TEXT,
        reason        TEXT    NOT NULL
                      CHECK (reason IN ('UNAVAILABLE_AT_TIME', 'CONFLICT',
                                        'NO_REVISION', 'RECONSTRUCTION_ONLY')),
        detail        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_snapshot_gap_snapshot
        ON snapshot_gap (snapshot_id, domain);

      -- 公司行动事件账：★B 语义层核心；published_at=公告时刻（市场可见）；
      -- confidence 三态：confirmed 可信 / pending 待核 / suspected 存疑——
      -- pending/suspected 阻断跨事件研究（05「事件待核时封锁跨事件研究」；阻断逻辑归 B）
      CREATE TABLE IF NOT EXISTS event_ledger (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        instrument_id     TEXT    NOT NULL,
        event_type        TEXT    NOT NULL
                          CHECK (event_type IN ('split', 'dividend', 'announcement', 'correction')),
        event_date        TEXT    NOT NULL,
        split_ratio       TEXT,
        dividend_per_unit TEXT,
        published_at      TEXT    NOT NULL,
        ingested_at       TEXT    NOT NULL,
        source_raw_id     INTEGER REFERENCES raw_revision(id),
        source_provider   TEXT,
        confidence        TEXT    NOT NULL DEFAULT 'pending'
                          CHECK (confidence IN ('confirmed', 'pending', 'suspected')),
        notes             TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_event_ledger_instrument
        ON event_ledger (instrument_id, event_date);
      CREATE INDEX IF NOT EXISTS idx_event_ledger_confidence
        ON event_ledger (confidence);
    `);
  },
};

/**
 * v14：观察与偏好（S1 T12 observation 模块本体，07 v10 实体行「新增 observation、preferences」）。
 * 对照 07 A12 接口 + 05 留存语义 + 任务书 §1：
 * - observation：观察条件行（instrument_id 标的 / source_ref 条件来源引用 / condition
 *   JSON 条件结构 / condition_digest canonical SHA-256 幂等键 / expires_at 到期时刻 /
 *   review_note 到期复核提示（只出提示不触发扫描——C12）/ revision 修订号 / status active|archived）；
 *   UNIQUE(instrument_id, condition_digest)：同标的同条件重复创建返回原记录（07 A12）。
 *   留存语义（05）：行永不物理删除——归档只改 status（archived），条件/来源/创建时间原样保留。
 * - preferences：用户偏好键值（密度 density 等）；UNIQUE(user_key, pref_key)——
 *   同键覆盖写入不重复建行。单用户部署 user_key 恒 'local'，留列支持多用户扩展。
 * 红线（C12）：观察与自选独立（不触碰 watchlist 表）；零 scan_results/scan_jobs 写入；
 * 规则写权限独立（观察不需要 risk_rules 写权限——本迁移不涉及 risk_rules）。
 * legacy/种子：无（全新表，v13 数据零迁移；升级零丢失由 v14 夹具断言）。
 * 事务：本步骤由 runMigrations 统一包在事务内，最后推进 user_version 13→14；
 * 中途失败整体回滚且不推进版本。
 */
const v14: MigrationStep = {
  version: 14,
  name: "observation-preferences-v14",
  up: (d) => {
    d.exec(`
      -- 观察条件行：07 A12 字段面 + 05 留存语义
      CREATE TABLE IF NOT EXISTS observation (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        instrument_id    TEXT    NOT NULL,
        source_ref       TEXT,
        condition        TEXT    NOT NULL,
        condition_canonical TEXT NOT NULL,
        condition_digest TEXT    NOT NULL,
        expires_at       TEXT,
        review_note      TEXT,
        revision         INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        status           TEXT    NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active', 'archived')),
        created_at       TEXT    NOT NULL,
        updated_at       TEXT    NOT NULL
        -- 注：同标的同条件幂等不落 UNIQUE(instrument_id, condition_digest)——
        -- 重复条件只对 active 行返回原记录（归档后同条件可重建新行），
        -- 存储键用下方部分唯一索引（WHERE status = 'active'）。存档行仍保留旧 digest，
        -- 旧新行共存不违反留存语义。
      );
      CREATE INDEX IF NOT EXISTS idx_observation_instrument
        ON observation (instrument_id, status);
      CREATE INDEX IF NOT EXISTS idx_observation_condition_digest
        ON observation (instrument_id, condition_digest);
      -- 重复条件返回原记录的存储键：仅约束 active 行（归档后同条件可重建）
      CREATE UNIQUE INDEX IF NOT EXISTS idx_observation_active_unique
        ON observation (instrument_id, condition_digest) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS idx_observation_expires
        ON observation (expires_at);

      -- 用户偏好键值（密度等）；UNIQUE(user_key, pref_key) 同键覆盖不重复建行
      CREATE TABLE IF NOT EXISTS preferences (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_key   TEXT    NOT NULL DEFAULT 'local',
        pref_key   TEXT    NOT NULL,
        pref_value TEXT    NOT NULL,
        created_at TEXT    NOT NULL,
        updated_at TEXT    NOT NULL,
        UNIQUE (user_key, pref_key)
      );
      CREATE INDEX IF NOT EXISTS idx_preferences_user_key
        ON preferences (user_key, pref_key);
    `);
  },
};

/**
 * v15：信号跟踪批次引用（S1 集成裁定：T12 observation 已占 v14，本批顺延）与缺失原因（S1-T10，A10 分母口径存储层）。
 * 对照任务书 §1（分母口径 + 版本隔离）+ E12（第 N 根 K 行 ≠ 第 N 个市场交易日）：
 * - signal_tracker 只增列（ALTER TABLE ADD COLUMN；存量行 NULL = 旧批次无批次留痕，
 *   「旧批次不可验证」口径与 scan_results.legacy 同语义，不虚造引用）：
 *   · batch_job_id：登记来源 job（T03-B 按事件认领延续；scan 直登路径 NULL）；
 *   · revision_id / snapshot_id：信号绑定的版本引用（= job.strategy_revision_id / job.snapshot_id），
 *     重复投递幂等重登记时只在首插落值（INSERT OR IGNORE 不覆盖）；
 *   · t1_missing_reason / t5_missing_reason：期限级缺回填原因（停牌/缺 K 线/价格缺失），
 *     缺价保留 null 与 missingReason，不推移日期（C10/R10：停牌不顺延留空可解释）。
 * - 索引：批次与修订查询路径（A10 jobId/revisionId 过滤）。
 * - 幂等：加列前查表结构（PRAGMA table_info），重复执行不报错不重复变更。
 */
const v15: MigrationStep = {
  version: 15,
  name: "signal-tracker-batch-refs-v15",
  up: (d) => {
    const cols = (d.prepare("PRAGMA table_info(signal_tracker)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("batch_job_id")) d.exec("ALTER TABLE signal_tracker ADD COLUMN batch_job_id INTEGER REFERENCES job(id);");
    if (!cols.includes("revision_id")) d.exec("ALTER TABLE signal_tracker ADD COLUMN revision_id INTEGER REFERENCES strategy_revision(id);");
    if (!cols.includes("snapshot_id")) d.exec("ALTER TABLE signal_tracker ADD COLUMN snapshot_id TEXT;");
    if (!cols.includes("t1_missing_reason")) d.exec("ALTER TABLE signal_tracker ADD COLUMN t1_missing_reason TEXT;");
    if (!cols.includes("t5_missing_reason")) d.exec("ALTER TABLE signal_tracker ADD COLUMN t5_missing_reason TEXT;");
    d.exec(`CREATE INDEX IF NOT EXISTS idx_signal_tracker_batch ON signal_tracker (batch_job_id);`);
    d.exec(`CREATE INDEX IF NOT EXISTS idx_signal_tracker_revision ON signal_tracker (revision_id);`);
  },
};

/**
 * v16：统一撮合引擎（S2-T07）——五张新表 + append-only DB 级触发器 + 种子三行。
 * 对照任务书 §2.1～§2.5（迁号 v16=T07 预分配，禁撞号）：
 * - run：回测执行头（snapshot/revision/cost/rules 四引用 + engine_id 硬区分双跑
 *   'legacy-zero-slippage' vs 'execution-v1'，A07 只读 execution-v1 run）。
 *   PM 三轮复检（msg_f2d014a80d27 阻塞 4）：run 表定义**一次到位**——params_digest
 *   （P1 run 复现性）与 data_source/degraded_reason（P0 数据源 provenance 审计）
 *   均在 v16 建表 DDL 内；任务书 v1.2 §1/§3.8/§6/§7 契约 T07=v16/T08=v17 禁越界，
 *   v17 保留给 T08（round-3 的 v17 追加步已撤销）。
 * - fill_event：逐笔（UNIQUE(run_id,seq)；方向/价格/数量/费用/现金余额/拒绝原因）；
 * - equity：逐日净值（UNIQUE(run_id,day)）；
 * - cost_rule：成本规则版本行（etf-w3 / stock-default 种子两行，D08/D10 口径）——
 *   ★ append-only=DB 级 SQLite 触发器强制（§2.3 v1.2 修订：不接受应用层二选一）：
 *   BEFORE UPDATE/DELETE RAISE(ABORT,'append-only: …')，任何直接 SQL 也被拒绝；
 *   调参只能 INSERT 新版本行（新 id）；
 * - rules_version：规则参数版本行（canonical_rules_json=六规则全量参数快照 canonical
 *   序列化 + digest=SHA-256(canonical)，§5-3 接线防漏：执行读被引用快照，禁止回读当前
 *   risk_rules）——同样 append-only 触发器四枚强制；种子一行（当前 risk_rules 快照）。
 * 幂等：CREATE TABLE IF NOT EXISTS + INSERT OR IGNORE 种子（已存在行不覆盖）。
 * 事务：本步骤由 runMigrations 统一包在事务内，最后推进 user_version 15→16；
 * 中途失败整体回滚且不推进版本。
 */
const v16: MigrationStep = {
  version: 16,
  name: "execution-engine-v16",
  up: (d) => {
    d.exec(`
      -- 回测执行头：四引用 + 双跑 engine 硬区分
      CREATE TABLE IF NOT EXISTS run (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_id     TEXT    NOT NULL,
        revision_id     INTEGER NOT NULL REFERENCES strategy_revision(id),
        cost_id         INTEGER NOT NULL REFERENCES cost_rule(id),
        rules_id        INTEGER NOT NULL REFERENCES rules_version(id),
        engine_id       TEXT    NOT NULL CHECK (engine_id IN ('legacy-zero-slippage', 'execution-v1')),
        status          TEXT    NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'running', 'done', 'failed')),
        code            TEXT,
        strategy        TEXT,
        params_json     TEXT,
        -- P1 run 复现性（PM 二轮复检深化+三轮复检阻塞 4）：canonical 参数快照 digest
        -- （SHA-256(canonical params_json)）——run 行可独立复验、重放前置校验依据。
        -- 与 data_source/degraded_reason 一并在 v16 建表定义（一次到位，v17 留给 T08）。
        params_digest   TEXT,
        -- P0 数据源 provenance（PM 三轮复检阻塞 3）：frozen=冻结载荷消费 / live=活表显式降级；
        -- degraded_reason=降级原因（冻结路径为 NULL）——GET/replay 信封与 POST 一致的持久化依据。
        data_source     TEXT CHECK (data_source IS NULL OR data_source IN ('frozen', 'live')),
        degraded_reason TEXT,
        initial_capital REAL    NOT NULL,
        final_equity    REAL,
        created_at      TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_snapshot ON run (snapshot_id);
      CREATE INDEX IF NOT EXISTS idx_run_revision ON run (revision_id);
      CREATE INDEX IF NOT EXISTS idx_run_engine ON run (engine_id, created_at);

      -- 逐笔成交/拒单：序号/方向/价格/数量/费用/现金余额/拒绝原因
      CREATE TABLE IF NOT EXISTS fill_event (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id        INTEGER NOT NULL REFERENCES run(id),
        seq           INTEGER NOT NULL CHECK (seq >= 0),
        trade_date    TEXT    NOT NULL,
        action        TEXT    NOT NULL CHECK (action IN ('buy', 'sell')),
        shares        INTEGER NOT NULL CHECK (shares >= 0),
        price         REAL    NOT NULL CHECK (price >= 0),
        fee           REAL    NOT NULL DEFAULT 0 CHECK (fee >= 0),
        cash_after    REAL,
        reject_reason TEXT,
        reason        TEXT,
        created_at    TEXT    NOT NULL,
        UNIQUE (run_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_fill_event_run ON fill_event (run_id, seq);

      -- 逐日净值：UNIQUE(run_id, day)
      CREATE TABLE IF NOT EXISTS equity (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id   INTEGER NOT NULL REFERENCES run(id),
        day      TEXT    NOT NULL,
        equity   REAL    NOT NULL,
        UNIQUE (run_id, day)
      );
      CREATE INDEX IF NOT EXISTS idx_equity_run ON equity (run_id, day);

      -- 成本规则版本行（append-only；种子两行 D08/D10 口径）
      CREATE TABLE IF NOT EXISTS cost_rule (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        provider         TEXT    NOT NULL,
        commission_rate  REAL    NOT NULL,
        min_commission   REAL    NOT NULL DEFAULT 0,
        stamp_tax_rate   REAL    NOT NULL DEFAULT 0,
        slippage_rate    REAL    NOT NULL,
        etf_first_lot    INTEGER NOT NULL DEFAULT 200,
        stock_first_lot  INTEGER NOT NULL DEFAULT 200,
        created_at       TEXT    NOT NULL
      );

      -- 规则参数版本行（append-only；canonical 快照 + digest，§5-3）
      CREATE TABLE IF NOT EXISTS rules_version (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        version_tag          TEXT    NOT NULL,
        canonical_rules_json TEXT    NOT NULL,
        digest               TEXT    NOT NULL,
        created_at           TEXT    NOT NULL
      );

      -- ★ append-only DB 级强制（§2.3）：任何 UPDATE/DELETE 直接 SQL 也被拒绝；
      -- 调参只能 INSERT 新版本行（新 id）。四枚触发器各表 BEFORE UPDATE/DELETE。
      CREATE TRIGGER IF NOT EXISTS cost_rule_no_update
        BEFORE UPDATE ON cost_rule
      BEGIN
        SELECT RAISE(ABORT, 'append-only: cost_rule 行不可 UPDATE（调参=INSERT 新版本行）');
      END;
      CREATE TRIGGER IF NOT EXISTS cost_rule_no_delete
        BEFORE DELETE ON cost_rule
      BEGIN
        SELECT RAISE(ABORT, 'append-only: cost_rule 行不可 DELETE');
      END;
      CREATE TRIGGER IF NOT EXISTS rules_version_no_update
        BEFORE UPDATE ON rules_version
      BEGIN
        SELECT RAISE(ABORT, 'append-only: rules_version 行不可 UPDATE（升版=INSERT 新行）');
      END;
      CREATE TRIGGER IF NOT EXISTS rules_version_no_delete
        BEFORE DELETE ON rules_version
      BEGIN
        SELECT RAISE(ABORT, 'append-only: rules_version 行不可 DELETE');
      END;
    `);

    // ---- 种子三行（幂等：INSERT OR IGNORE 语义，已存在行不覆盖） ----
    // cost_rule etf-w3（D10 终裁：ETF 佣金 0/印花税 0/单边滑点 20bp；D08：首笔 200 股=2 手）
    // cost_rule stock-default（万 2.5 最低 5 元 + 印花税万 5 + 滑点 20bp；STOCK_BUY_MIN=200）
    // rules_version 一行（当前 risk_rules 六规则全量参数 canonical 快照 + digest）
    const seededAt = new Date().toISOString();
    const seedCost = d.prepare(
      `INSERT INTO cost_rule
         (provider, commission_rate, min_commission, stamp_tax_rate, slippage_rate, etf_first_lot, stock_first_lot, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM cost_rule WHERE provider = ?)`,
    );
    const seedTx = d.transaction(() => {
      seedCost.run("etf-w3", 0, 0, 0, 0.002, 200, 200, seededAt, "etf-w3");
      seedCost.run("stock-default", 0.00025, 5, 0.0005, 0.002, 200, 200, seededAt, "stock-default");
      if (!d.prepare(`SELECT 1 AS x FROM rules_version LIMIT 1`).get()) {
        // canonical 快照：六规则全量参数（risk_rules 行 → canonical 序列化 → SHA-256）
        const rows = d.prepare(`SELECT name, params_json FROM risk_rules ORDER BY name`).all() as {
          name: string;
          params_json: string | null;
        }[];
        const snapshot: Record<string, unknown> = {};
        for (const r of rows) {
          snapshot[r.name] = { enabled: true, params: r.params_json != null ? JSON.parse(r.params_json) : {} };
        }
        const cj = canonicalJson(snapshot);
        const digest = crypto.createHash("sha256").update(cj).digest("hex");
        d.prepare(
          `INSERT INTO rules_version (version_tag, canonical_rules_json, digest, created_at) VALUES ('seed-v1', ?, ?, ?)`,
        ).run(cj, digest, seededAt);
      }
    });
    seedTx();
  },
};

/**
 * v17：W3 验证框架（S2-T08）——两表 + 看结果前冻结 D10 触发器（PM 强化口径）。
 * - protocol：W3 协议冻结头（看结果前冻结）——四源引用齐备：
 *   · version_tag：协议版本号（冻结字面值 'w3-research-protocol-v1.0'，PM msg_b79cfdd9e112）；
 *   · pool_doc_ref：候选池文档 v1.0 引用；
 *   · bucket_map_ref：W2.5 §4.1 桶映射唯一权威引用；
 *   · universe_json_sha256：docs/quant/w3-universe.json 内容 SHA-256；
 *   · protocol_doc_commit：协议文档 git commit（d3550ea）；
 *   · windows_json/rounds_json/thresholds_json：窗口/回合/判定阈值 canonical JSON；
 *   · frozen_at：冻结时刻。UNIQUE(version_tag)：同版本唯一冻结。
 * - validation：验证账本（runIds JSON / protocol_id FK / status validated|insufficient /
 *   metrics_json / reasons_json / digest canonical SHA-256）。
 * - ★ 看结果前冻结（D10 + PM 复检强化 msg_cdeffe9171c8）：仅拒 UPDATE 可被
 *   「DELETE 后重插」绕过——DB 级触发器 UPDATE 与 DELETE 均拒绝（RAISE ABORT，
 *   四枚：两表 × UPDATE/DELETE）；破坏测试直接 SQL 三连（UPDATE 红/DELETE 红/
 *   DROP 触发器后 DELETE 再重插同 id/同 version_tag 仍红）见 migration-v17.test.ts。
 * - F1 窄修（PM handoff msg_afa5df46791c，老板已批）：v17 run provenance 契约放宽——
 *   v16 建表 run.data_source CHECK 仅容 NULL/'frozen'/'live'，engine 已返回 'preloaded'
 *   （B4 行注入口径），persistRun 原样写入触发 CHECK 失败，平台主跑/第三方被迫用
 *   data_source=NULL+degraded_reason 伪装绕过。实现在 v18 步（run-provenance-preloaded）：
 *   本步（v17）保持原两表+冻结触发器语义不变（PM 已签收面不动），重建载体在 v18——
 *   原因：user_version=17 的存量库（含生产）不会再跑 v17.up，只有 v18 才能把放宽
 *   送达全部已迁移库；fresh 建库直接吃到 v17+v18 连续两步，效果等同。
 *   v18 重建：新表（CHECK 放宽容 'preloaded'）+stash+同名重建（SQLite 标准重建法，同 v10 先例），
 *   全程普通事务（runMigrations 统一包事）+defer_foreign_keys（单事务作用域，COMMIT 后自动复位，
 *   非「永久关闭外键」）、不用 writable_schema；v16→v17→v18 与存量 v17→v18 双路径均成立；
 *   升级完整保留既有 run/fill_event/equity 行、索引随之重建、AUTOINCREMENT 序延续；
 *   未知枚举（如 'fabricated'）仍拒绝（CHECK 枚举面只增不删）；degraded_reason 语义不变。
 * 幂等：CREATE TABLE IF NOT EXISTS + IF NOT EXISTS 索引/触发器（v17 步语义不变；
 * run 重建幂等自检在 v18 步内：已放宽库零变化）。
 * 事务：本步骤由 runMigrations 统一包在事务内，最后推进 user_version 16→17；
 * 中途失败整体回滚且不推进版本。v16 段 DDL 文本（T07 交付物）零改动（重建发生在 v18 步）。
 */

/** F1：run 表重建（data_source CHECK 放宽容 'preloaded'）；已放宽则幂等跳过。
 *
 * 实现口径（SQLite 标准重建法的 FK 安全变体，全程普通事务、foreign_keys 保持 ON）：
 * - DROP 被引用表（fill_event/equity 的 FK 父表）在 FK 立即检查下被拒（COMMIT 时亦然），
 *   RENAME 交换法会让子表 FK 挂到旧表名上（DROP 旧表仍失败）——两者均不可用；
 * - 本函数用 PRAGMA defer_foreign_keys=ON（单事务作用域，COMMIT 后自动复位）：
 *   stash（CREATE TABLE AS SELECT）→ DROP run → 同名 CREATE run（新 CHECK）→ 回填 →
 *   DROP stash → 重建三索引。COMMIT 时统一 FK 复验：任何行级违规（含回填数据坏行）
 *   仍拒绝，事务整体回滚；defer 不是「永久关闭外键」，事务外 FK 立即强制不变（测试锁死）。
 * - AUTOINCREMENT 序延续：sqlite_sequence.run 行随同名重建保留（回填 id 推进 seq），
 *   新 INSERT 不重号不跳号（测试锁死）。
 */
function rebuildRunTableForPreloaded(d: Database.Database): void {
  const ddl = (d.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='run'`).get() as { sql: string } | undefined)?.sql ?? "";
  if (ddl.includes("'preloaded'")) return; // 幂等：fresh 重跑/已放宽库零变化
  d.pragma("defer_foreign_keys = ON");
  d.exec(`
    -- 暂存既有行（含 id；AUTOINCREMENT 主键原样）
    CREATE TABLE run_v17_stash AS SELECT * FROM run;
    DROP TABLE run;
    CREATE TABLE run (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id     TEXT    NOT NULL,
      revision_id     INTEGER NOT NULL REFERENCES strategy_revision(id),
      cost_id         INTEGER NOT NULL REFERENCES cost_rule(id),
      rules_id        INTEGER NOT NULL REFERENCES rules_version(id),
      engine_id       TEXT    NOT NULL CHECK (engine_id IN ('legacy-zero-slippage', 'execution-v1')),
      status          TEXT    NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'running', 'done', 'failed')),
      code            TEXT,
      strategy        TEXT,
      params_json     TEXT,
      -- P1 run 复现性：canonical 参数快照 digest（与 v16 同列同语义）
      params_digest   TEXT,
      -- P0 数据源 provenance（F1：+ 'preloaded'——引擎行注入口径正式落库；
      -- frozen=冻结载荷消费 / live=活表显式降级 / preloaded=调用方注入行（qfq 行价）；
      -- NULL=历史遗留未记——v16 时代行为保留可读）
      data_source     TEXT CHECK (data_source IS NULL OR data_source IN ('frozen', 'live', 'preloaded')),
      degraded_reason TEXT,
      initial_capital REAL    NOT NULL,
      final_equity    REAL,
      created_at      TEXT    NOT NULL
    );
    INSERT INTO run
      (id, snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy,
       params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
    SELECT id, snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy,
           params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at
    FROM run_v17_stash;
    DROP TABLE run_v17_stash;
    CREATE INDEX IF NOT EXISTS idx_run_snapshot ON run (snapshot_id);
    CREATE INDEX IF NOT EXISTS idx_run_revision ON run (revision_id);
    CREATE INDEX IF NOT EXISTS idx_run_engine ON run (engine_id, created_at);
  `);
}

const v17: MigrationStep = {
  version: 17,
  name: "w3-validation-framework-v17",
  up: (d) => {
    d.exec(`
      -- 协议冻结头：四源引用；看结果前冻结（UPDATE/DELETE 双拒，DB 级）。
      -- version_tag 由独立 UNIQUE 索引强制（不依赖触发器——PM 强化：DROP 触发器后
      -- 「DELETE 后重插」同 version_tag 仍被索引拒绝；行级归档保护见下方 INSERT 守卫）。
      CREATE TABLE IF NOT EXISTS protocol (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        version_tag          TEXT    NOT NULL,
        pool_doc_ref         TEXT    NOT NULL,
        bucket_map_ref       TEXT    NOT NULL,
        universe_json_sha256 TEXT    NOT NULL,
        protocol_doc_commit  TEXT    NOT NULL,
        windows_json         TEXT    NOT NULL,
        rounds_json          TEXT    NOT NULL,
        thresholds_json      TEXT    NOT NULL,
        frozen_at            TEXT    NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_protocol_version_tag ON protocol (version_tag);
      -- 哨兵表：冻结标记独立于 protocol 行存续（PM 强化防「DELETE 后重插」绕过）
      CREATE TABLE IF NOT EXISTS protocol_freeze_guard (
        id        INTEGER PRIMARY KEY CHECK (id = 1),
        frozen    INTEGER NOT NULL CHECK (frozen IN (0, 1)),
        frozen_at TEXT
      );
      CREATE TRIGGER IF NOT EXISTS protocol_freeze_guard_no_update
        BEFORE UPDATE ON protocol_freeze_guard
      BEGIN
        SELECT RAISE(ABORT, 'freeze: protocol_freeze_guard 不可 UPDATE');
      END;
      CREATE TRIGGER IF NOT EXISTS protocol_freeze_guard_no_delete
        BEFORE DELETE ON protocol_freeze_guard
      BEGIN
        SELECT RAISE(ABORT, 'freeze: protocol_freeze_guard 不可 DELETE（防重置冻结哨兵）');
      END;
      -- PM 强化：防「DELETE 后重插」绕过——独立哨兵表 protocol_freeze_guard：
      -- BEFORE INSERT 守卫从哨兵表读取「已冻结」标记（独立于 protocol 行存续，
      -- DELETE protocol 行无法重置它）。首建行由应用层 ensureProtocol 在同一事务内
      -- 置位哨兵+插入头行；此后任何 INSERT（含重插同 id/同 version_tag）一律拒绝。
      -- 哨兵行本身 append-only（UPDATE/DELETE 双拒），且 id 恒 1（无第二行可插）。
      CREATE TRIGGER IF NOT EXISTS protocol_no_reinsert
        BEFORE INSERT ON protocol
        WHEN (SELECT COALESCE(MAX(frozen), 0) FROM protocol_freeze_guard) = 1
      BEGIN
        SELECT RAISE(ABORT, 'freeze: protocol 已冻结，禁止再 INSERT（防「DELETE 后重插」绕过；新版本=v1.1 另行流程）');
      END;

      -- 验证账本：引用 protocol；append-only 冻结（UPDATE/DELETE 双拒，DB 级）
      CREATE TABLE IF NOT EXISTS validation (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        run_ids_json TEXT    NOT NULL,
        protocol_id  INTEGER NOT NULL REFERENCES protocol(id),
        status       TEXT    NOT NULL CHECK (status IN ('validated', 'insufficient')),
        metrics_json TEXT,
        reasons_json TEXT,
        digest       TEXT,
        created_at   TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_validation_protocol ON validation (protocol_id);
      CREATE INDEX IF NOT EXISTS idx_validation_status ON validation (status, created_at);

      -- ★ 看结果前冻结（D10 + PM 强化）：UPDATE/DELETE 双拒 + INSERT 守卫防重插绕过。
      -- 协议头行由应用层（validation.ts ensureProtocol）首次建行（表空时允许），
      -- 建行后 BEFORE INSERT 守卫拒绝任何再插入；迁移只建表不种子 protocol 行。
      -- 直接 SQL 三连破坏测试见 migration-v17.test.ts（UPDATE 红/DELETE 红/DELETE 后重插红）。
      CREATE TRIGGER IF NOT EXISTS protocol_no_update
        BEFORE UPDATE ON protocol
      BEGIN
        SELECT RAISE(ABORT, 'freeze: protocol 冻结行不可 UPDATE（看结果前冻结 D10；变更=出 v1.1 新版本行）');
      END;
      CREATE TRIGGER IF NOT EXISTS protocol_no_delete
        BEFORE DELETE ON protocol
      BEGIN
        SELECT RAISE(ABORT, 'freeze: protocol 冻结行不可 DELETE（防「DELETE 后重插」绕过冻结）');
      END;
      CREATE TRIGGER IF NOT EXISTS validation_no_update
        BEFORE UPDATE ON validation
      BEGIN
        SELECT RAISE(ABORT, 'freeze: validation 行不可 UPDATE（验证账本 append-only）');
      END;
      CREATE TRIGGER IF NOT EXISTS validation_no_delete
        BEFORE DELETE ON validation
      BEGIN
        SELECT RAISE(ABORT, 'freeze: validation 行不可 DELETE（验证账本 append-only）');
      END;
    `);
  },
};

/**
 * v18：F1 窄修（PM handoff msg_afa5df46791c，老板已批）——run provenance 契约放宽。
 * run.data_source CHECK 增容 'preloaded'（引擎行注入口径正式落库；删 NULL+degraded_reason 伪装绕过）。
 * 载体为 v18（非 v17.up 内改）：user_version=17 的存量库（含生产 dashboard.db）不会再跑 v17.up，
 * 只有新版本步才能把放宽送达全部已迁移库；v17 步（PM 已签收面：两表+冻结触发器）不动。
 * 实现：rebuildRunTableForPreloaded（stash+同名重建，defer_foreign_keys 单事务作用域，
 * 全程普通事务、无 writable_schema、非永久关外键；幂等：已放宽库零变化）。
 */
const v18: MigrationStep = {
  version: 18,
  name: "run-provenance-preloaded-v18",
  up: (d) => {
    rebuildRunTableForPreloaded(d);
  },
};

/**
 * v19：同花顺 iFind 来源登记（期1A · hithink-source-1a，纯数据迁移，不接运行时）。
 * 任务范围：只登记不取数——3 行 source_registry（provider=ifind/upstream_family=ifind），
 * entitlement_status=unknown（不虚造授权）、purpose=explore、status=active，
 * adapter_version 前缀 v1-api；domain 三域：quote / daily-kline（stock） / daily-kline（etf）。
 * 约束：不修改任何既有表 DDL（无 ALTER/重建）；NOT EXISTS 守卫幂等（崩溃重试不重复插入）；
 * adapter_version 三行各不同（v1-api / v1-api-stock / v1-api-etf）以满足
 * UNIQUE (provider, domain, adapter_version) 且共享 v1-api 前缀。
 * daily-kline 数值载荷域 unit_mapping 非空（T05-D D-1a 口径）：价元/量股/额万元
 * （iFind 常规口径成交额万元，×10000→元显式换算，与 v11 ifind limit-pool 行登记一致）。
 * 与 v11 ifind limit-pool 行（v0-unauthorized/candidate/paused）并存不冲突：
 * domain 与 adapter_version 均不同，UNIQUE 键不相交（v19 是 v1-api 探索接入口径）。
 * 事务：本步骤由 runMigrations 统一包在事务内，最后推进 user_version 18→19；
 * 中途失败整体回滚且不推进版本。
 */

/** v19 ifind 登记种子（唯一来源：期1A 任务书条款 1） */
const V19_IFIND_SEED: {
  domain: string;
  adapterVersion: string;
  assetClass: string | null;
  unitMapping: Record<string, string>;
  notes: string;
}[] = [
  {
    domain: "quote",
    adapterVersion: "v1-api",
    assetClass: "stock",
    unitMapping: { price: "元", pct: "pct-乘百" },
    notes: "同花顺 iFind 行情快照（期1A 仅登记，不接运行时不发请求）；量纲：价格元/涨跌幅已乘百（按行业惯例登记，接前须以实样本核对）",
  },
  {
    domain: "daily-kline",
    adapterVersion: "v1-api-stock",
    assetClass: "stock",
    unitMapping: { price: "元", volume: "股", amount: "万元" },
    notes: "同花顺 iFind 股票日线（期1A 仅登记，不接运行时不发请求）；量纲：价格元/量股（A股一手=100股换算基线）/成交额万元（×10000→元显式换算，接前须以实样本核对）",
  },
  {
    domain: "daily-kline",
    adapterVersion: "v1-api-etf",
    assetClass: "etf",
    unitMapping: { price: "元", volume: "股", amount: "万元" },
    notes: "同花顺 iFind ETF 日线（期1A 仅登记，不接运行时不发请求）；量纲：价格元/量股（A股一手=100股换算基线）/成交额万元（×10000→元显式换算，接前须以实样本核对）",
  },
];

const v19: MigrationStep = {
  version: 19,
  name: "hithink-ifind-registry-v19",
  up: (d) => {
    // ---- 种子三行（幂等：NOT EXISTS 守卫，已存在行不插不覆盖；崩溃重试不重复插入） ----
    const already = d.prepare(
      `SELECT 1 AS x FROM source_registry
       WHERE provider = ? AND domain = ? AND adapter_version = ? LIMIT 1`,
    );
    const insertSeed = d.prepare(
      `INSERT INTO source_registry
         (provider, upstream_family, domain, asset_class, region, adapter_version,
          unit_mapping, timezone, expected_update_at, budget_ms, entitlement_id,
          entitlement_status, purpose, status, notes, created_at, updated_at)
       VALUES (?, 'ifind', ?, ?, 'CN', ?,
               ?, 'Asia/Shanghai', NULL, NULL, NULL,
               'unknown', 'explore', 'active', ?, ?, ?)`,
    );
    const seededAt = new Date().toISOString();
    const seedTx = d.transaction(() => {
      for (const s of V19_IFIND_SEED) {
        if (already.get("ifind", s.domain, s.adapterVersion)) continue;
        insertSeed.run(
          "ifind",
          s.domain,
          s.assetClass,
          s.adapterVersion,
          JSON.stringify(s.unitMapping),
          s.notes,
          seededAt,
          seededAt,
        );
      }
    });
    seedTx();
  },
};

/**
 * v20：期1A 收口——ifind 三行成交额口径修正（纯数据迁移，不接运行时）。
 * 背景：期1B 实测 CLI 0.2.12（market history / snapshot）成交额字段 turnover
 * 返回原始货币元（600519 单日 2.88e9 元 ≈ 28.8 亿元，与实际相符）——v19 登记的
 * 「万元（×10000→元）」与实测不符（×10000 会把 28.8 亿虚化成 2.88 万亿）。
 * 修正口径（任务书：只修成交额口径，不动 entitlement/status/purpose/provider/
 * domain/adapter_version）：
 * - daily-kline 两行（v1-api-stock / v1-api-etf）unit_mapping amount 万元→元；
 * - quote 行登记无 amount 字段，unit_mapping 不动；
 * - 三行 notes 追加 0.2.12 实测口径注明（元，实测于期1B 600519 样本）。
 * 幂等：仅 UPDATE 命中「仍为万元口径」的行（unit_mapping LIKE '%万元%'），
 * 已修正库零变化；重跑不重复追加 notes（LIKE 判定后不再命中）。
 * 事务：本步骤由 runMigrations 统一包在事务内，最后推进 user_version 19→20。
 */
const v20: MigrationStep = {
  version: 20,
  name: "hithink-ifind-unit-fix-v20",
  up: (d) => {
    const fixedAt = new Date().toISOString();
    // daily-kline 两行：amount 万元→元 + notes 追加实测口径（幂等：仅万元口径行命中）
    const rows = d
      .prepare(
        `SELECT id, unit_mapping, notes FROM source_registry
         WHERE provider = 'ifind' AND domain = 'daily-kline' AND adapter_version IN ('v1-api-stock', 'v1-api-etf')
           AND unit_mapping LIKE '%万元%'`,
      )
      .all() as { id: number; unit_mapping: string; notes: string | null }[];
    const upd = d.prepare(
      `UPDATE source_registry SET unit_mapping = ?, notes = ?, updated_at = ? WHERE id = ?`,
    );
    for (const r of rows) {
      const mapping = JSON.parse(r.unit_mapping) as Record<string, string>;
      mapping.amount = "元";
      const measured = "；期1B 实测（CLI 0.2.12）：成交额字段 turnover 返回原始货币元（600519 单日样本 2.88e9 元≈28.8 亿元），登记口径万元→元修正（×10000 换算已废弃，不虚算）";
      const notes = r.notes ? `${r.notes}${measured}` : measured;
      upd.run(JSON.stringify(mapping), notes, fixedAt, r.id);
    }
    // quote 行（v1-api）：登记无 amount 字段，unit_mapping 不动；notes 追加快照实测口径
    const quoteRow = d
      .prepare(
        `SELECT id, notes FROM source_registry
         WHERE provider = 'ifind' AND domain = 'quote' AND adapter_version = 'v1-api'
           AND notes NOT LIKE '%期1B 实测%'`,
      )
      .get() as { id: number; notes: string | null } | undefined;
    if (quoteRow) {
      const measured = "；期1B 实测（CLI 0.2.12）：快照价格元/pct 已乘百/成交量股/成交额元（600519 样本 turnover 4.14e9 元），量纲与登记一致无修正";
      d.prepare(`UPDATE source_registry SET notes = ?, updated_at = ? WHERE id = ?`).run(
        quoteRow.notes ? `${quoteRow.notes}${measured}` : measured,
        fixedAt,
        quoteRow.id,
      );
    }
  },
};

/**
 * v21：期2——ifind 专用数据池两表（隔离测试环境写入；不碰 kline_day/既有表）。
 * - ifind_pool_kline_day：专用池表（独立于 kline_day，无外键无关联）；行内 source='ifind'
 *   来源标注；PRIMARY KEY (code, date) 是「只插缺失日期」的存储键（同日重复 INSERT OR
 *   IGNORE 由写入器前置 Set 过滤 + PK 双保险）；CHECK 约束锁定 source 恒 ifind。
 * - ifind_pool_provenance：行级溯源映射表（池行 → raw_revision/clean_revision/
 *   source_registry 五元组 + request_id/adapter_version/ingested_at 冗余列便于审计）。
 * - 既有表 DDL 零改动（纯新增两表）；旧行零迁移（全新空表）。
 * - 事务：本步骤由 runMigrations 统一包在事务内，最后推进 user_version 20→21。
 */
const v21: MigrationStep = {
  version: 21,
  name: "hithink-ifind-pool-tables-v21",
  up: (d) => {
    d.exec(`
      -- ifind 专用数据池：期2（隔离测试环境；不写 kline_day、不接主源；
      -- 写入器 ifindPoolWriter 只接收明确传入的测试库路径，拒绝生产库路径）
      CREATE TABLE IF NOT EXISTS ifind_pool_kline_day (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        code       TEXT    NOT NULL,
        date       TEXT    NOT NULL,
        open       REAL    NOT NULL,
        high       REAL    NOT NULL,
        low        REAL    NOT NULL,
        close      REAL    NOT NULL,
        volume     REAL,
        amount     REAL,
        source     TEXT    NOT NULL DEFAULT 'ifind' CHECK (source = 'ifind'),
        ingested_at TEXT   NOT NULL,
        UNIQUE (code, date)
      );
      CREATE INDEX IF NOT EXISTS idx_ifind_pool_kline_date ON ifind_pool_kline_day (code, date DESC);

      -- 行级溯源映射：池行 → 证据链三表（raw_revision/clean_revision/source_registry）
      CREATE TABLE IF NOT EXISTS ifind_pool_provenance (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        pool_kline_id      INTEGER NOT NULL REFERENCES ifind_pool_kline_day(id),
        source_registry_id INTEGER NOT NULL REFERENCES source_registry(id),
        raw_revision_id    INTEGER NOT NULL REFERENCES raw_revision(id),
        clean_revision_id  INTEGER NOT NULL REFERENCES clean_revision(id),
        request_id         TEXT,
        adapter_version    TEXT    NOT NULL,
        ingested_at        TEXT    NOT NULL,
        UNIQUE (pool_kline_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ifind_pool_prov_raw ON ifind_pool_provenance (raw_revision_id);
      CREATE INDEX IF NOT EXISTS idx_ifind_pool_prov_clean ON ifind_pool_provenance (clean_revision_id);
    `);
  },
};

/**
 * v22（board-fe-2 §1-②）：stock_meta.industry 行业归属列（只增零破坏）。
 * 背景：持仓板块暴露依赖 stock_meta.industry，schema 有列但行业数据源从未接入
 *（字段全库为空，risk.ts sector_exposure 规则「板块归属未接入，暂不拦截」）。
 * 本迁移补上列；数据由行业回填服务（industry.ts，侧车 /industry-map 同花顺行业
 * 源）UPSERT 回填，不在此处虚构数据。可空 TEXT，旧行不受影响；重跑幂等（先查表结构）。
 * 覆盖范围：仅 A 股（SH/SZ/BJ）；港股/美股无可用免费源保持 NULL（不虚构，报告披露）。
 * 回滚：`ALTER TABLE stock_meta DROP COLUMN industry;`（SQLite ≥3.35；备份三件随报告）。
 */
const v22: MigrationStep = {
  version: 22,
  name: "stock-meta-industry-column-v22",
  up: (d) => {
    const cols = (
      d.prepare(`PRAGMA table_info(stock_meta)`).all() as { name: string }[]
    ).map((c) => c.name);
    if (!cols.includes("industry")) {
      d.exec(`ALTER TABLE stock_meta ADD COLUMN industry TEXT;`);
    }
  },
};

/** 按版本号升序排列的迁移步骤 */
const MIGRATIONS: MigrationStep[] = [v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12, v13, v14, v15, v16, v17, v18, v19, v20, v21, v22];

/**
 * 执行迁移：从 user_version 逐级推进到 TARGET_SCHEMA_VERSION。
 * 幂等：重复调用（重复启动）时 user_version 已达目标，直接跳过，不报错不重复变更。
 * 每一步（DDL + 数据搬迁 + user_version 推进）包在事务里：中途失败原子回滚。
 */
export type RunMigrationsOptions = {
  /**
   * 只推进到指定版本（缺省=最新）。仅供迁移夹具构造旧版本库使用；
   * 高于 TARGET_SCHEMA_VERSION 自动收敛到目标版本，低于 0 视为 0。
   */
  targetVersion?: number;
};

export function runMigrations(d: Database.Database, opts: RunMigrationsOptions = {}): void {
  const requested = opts.targetVersion ?? TARGET_SCHEMA_VERSION;
  const target = Math.min(Math.max(0, Math.floor(requested)), TARGET_SCHEMA_VERSION);
  let current = Number(d.pragma("user_version", { simple: true }) ?? 0);
  if (current >= target) return;
  for (const step of MIGRATIONS) {
    if (step.version > target) break;
    if (current >= step.version) continue;
    const apply = d.transaction(() => {
      step.up(d);
      // 同一事务内最后推进版本号：失败时随 DDL/数据一起回滚
      d.pragma(`user_version = ${step.version}`);
    });
    apply();
    current = step.version;
  }
}
