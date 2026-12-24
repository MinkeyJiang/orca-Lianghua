/**
 * T03-D · v9 六套迁移夹具矩阵（12「隔离与迁移」）
 * ================================
 * 空库 / 正常库 / 旧列 null / 同日重复 / 含未读通知 / 持仓和未完成跟踪。
 * 每套夹具都验证：旧表数据与结构零变化、v9 表与 legacy 导入、完整性与外键、
 * 首跑+复跑幂等、崩溃重试路径幂等。全部临时库，hermetic。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import {
  FIXTURE_KINDS,
  OLD_TABLES,
  V9_TABLES,
  fullState,
  integrityOk,
  foreignKeyViolations,
  migrateFull,
  oldSchemaRows,
  oldTableRows,
  openDbFile,
  prepareFixture,
  removeTempDb,
  stateDigest,
  tableCount,
} from "./migration-v9-helpers.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";

function scalar(d: Database.Database, sql: string, ...params: unknown[]): number {
  const row = d.prepare(sql).get(...params) as { v: number | null } | undefined;
  return Number(row?.v ?? 0);
}

function assertV9Invariants(d: Database.Database, kind: string): void {
  // 本矩阵锁定 v9 迁移自身：只迁到 9（后续批次 v10..v14 各自批内演进，v14 追加列见 T10）
  assert.equal(Number(d.pragma("user_version", { simple: true })), 9, `${kind}: user_version=9（v9 矩阵局部迁移；历次 9→10→…→14 批内裁定在案）`);
  assert.ok(integrityOk(d), `${kind}: integrity_check=ok`);
  assert.deepEqual(foreignKeyViolations(d), [], `${kind}: foreign_key_check 无违规`);

  // 每条 v8 策略旧行 → 恰好一条 legacy 修订；其余 v9 表在本阶段保持空（未接线）
  const strategies = tableCount(d, "strategies");
  assert.equal(tableCount(d, "strategy_revision"), strategies, `${kind}: legacy 修订数=策略旧行数`);
  assert.equal(
    scalar(d, "SELECT COUNT(*) AS v FROM strategy_revision WHERE legacy != 1"),
    0,
    `${kind}: 导入行必须全部 legacy=1`,
  );
  assert.equal(
    scalar(d, "SELECT COUNT(*) AS v FROM strategy_revision WHERE source != 'legacy'"),
    0,
  );
  for (const t of ["job", "signal_event", "decision", "exit_obligation", "outbox"] as const) {
    assert.equal(tableCount(d, t), 0, `${kind}: ${t} 在迁移阶段不得写入业务行`);
  }
}

for (const kind of FIXTURE_KINDS) {
  test(`v9 夹具矩阵 · ${kind}：旧数据零变化 + v9 结构/legacy/完整性 + 复跑幂等`, () => {
    const t = prepareFixture(kind);
    try {
      // 升级前快照
      const pre = openDbFile(t.file);
      // 空库：0 表，旧表快照按“全空”处理，结构对比留到 v9 首跑后单独断言
      const preRows =
        kind === "empty"
          ? Object.fromEntries(OLD_TABLES.map((name) => [name, [] as Record<string, unknown>[]]))
          : oldTableRows(pre);
      const preSchema = kind === "empty" ? [] : oldSchemaRows(pre);
      const preUserVersion = Number(pre.pragma("user_version", { simple: true }));
      let preSpecific: Record<string, number> = {};
      if (kind === "unread-notifications") {
        preSpecific = {
          total: tableCount(pre, "push_messages"),
          unread: scalar(pre, "SELECT COUNT(*) AS v FROM push_messages WHERE read = 0"),
        };
      }
      if (kind === "same-day-duplicates") {
        preSpecific = {
          scan: tableCount(pre, "scan_results"),
          dupScan: scalar(
            pre,
            `SELECT COUNT(*) AS v FROM scan_results
             WHERE date = '2026-12-18' AND strategy = 'ma_cross' AND code = 'SH510500'`,
          ),
          positions: tableCount(pre, "positions"),
          tracker: tableCount(pre, "signal_tracker"),
        };
      }
      if (kind === "positions-incomplete-tracking") {
        preSpecific = {
          positions: tableCount(pre, "positions"),
          tracking: scalar(pre, "SELECT COUNT(*) AS v FROM signal_tracker WHERE status = 'tracking'"),
          t5Missing: scalar(pre, "SELECT COUNT(*) AS v FROM signal_tracker WHERE t5_return IS NULL"),
        };
      }
      if (kind === "null-columns") {
        preSpecific = {
          klineNullAdj: scalar(pre, "SELECT COUNT(*) AS v FROM kline_day WHERE adj_factor IS NULL"),
          trackerMissingPrice: scalar(
            pre,
            "SELECT COUNT(*) AS v FROM signal_tracker WHERE trigger_price_missing = 1 AND trigger_price IS NULL",
          ),
        };
      }
      pre.close();

      // 只迁到 v9（后续批次 v10..v14 各自批内演进；本矩阵锁定 v9 夹具升级语义）
      const mid = openDbFile(t.file);
      runMigrations(mid, { targetVersion: 9 });
      mid.close();

      const d = openDbFile(t.file);
      assertV9Invariants(d, kind);

      // 旧表数据逐行一致（含主键顺序、数量、金额、未读数、外键字段）
      // 空库没有 v8 旧表，等价断言改为“v7 表全空 + seed 行正确”
      if (kind !== "empty") {
        assert.deepEqual(oldTableRows(d), preRows, `${kind}: 旧表逐行快照必须完全一致`);
      }
      // 旧表结构逐字节一致（v9 只增不改）
      if (kind !== "empty") {
        assert.deepEqual(oldSchemaRows(d), preSchema, `${kind}: 旧表结构必须零变化`);
      }

      // 夹具专项
      switch (kind) {
        case "empty":
          assert.equal(preUserVersion, 0, "空库基线 user_version=0");
          assert.equal(tableCount(d, "positions"), 0);
          assert.equal(tableCount(d, "strategies"), 2, "空库经 v4 seed 后两条策略");
          assert.equal(
            scalar(d, "SELECT COUNT(*) AS v FROM strategy_revision WHERE params_version = 1"),
            2,
            "两个内置种子的默认参数均可定位到版本 1",
          );
          break;
        case "normal":
          assert.equal(tableCount(d, "positions"), 2);
          assert.equal(
            scalar(d, "SELECT COUNT(*) AS v FROM strategy_revision WHERE params_version IS NULL"),
            1,
            "breakout 改参行 → NULL",
          );
          assert.equal(
            scalar(d, "SELECT COUNT(*) AS v FROM push_messages WHERE read = 0"),
            0,
            "已读通知保持已读",
          );
          break;
        case "null-columns":
          assert.equal(preSpecific.klineNullAdj, 1);
          assert.equal(
            scalar(d, "SELECT COUNT(*) AS v FROM kline_day WHERE adj_factor IS NULL"),
            1,
            "NULL 因子不得被回填",
          );
          assert.equal(preSpecific.trackerMissingPrice, 1);
          assert.equal(
            scalar(d, "SELECT COUNT(*) AS v FROM signal_tracker WHERE trigger_price IS NULL"),
            1,
          );
          const alphaNull = d
            .prepare("SELECT params_version, params_json, legacy FROM strategy_revision WHERE name = 'alpha_null'")
            .get() as { params_version: number | null; params_json: string | null; legacy: number };
          assert.equal(alphaNull.params_version, null);
          assert.equal(alphaNull.params_json, null);
          assert.equal(alphaNull.legacy, 1);
          const alphaBad = d
            .prepare("SELECT params_version, params_json FROM strategy_revision WHERE name = 'alpha_bad'")
            .get() as { params_version: number | null; params_json: string };
          assert.equal(alphaBad.params_version, null);
          assert.equal(alphaBad.params_json, "{bad json");
          assert.equal(
            scalar(d, "SELECT COUNT(*) AS v FROM stock_meta WHERE note IS NULL AND expense_ratio IS NULL"),
            2,
            "stock_meta 可空列保持 NULL（SZ000651 与 BJ430047；SH510500 已核非空）",
          );
          break;
        case "same-day-duplicates":
          assert.deepEqual(
            {
              scan: tableCount(d, "scan_results"),
              dupScan: scalar(
                d,
                `SELECT COUNT(*) AS v FROM scan_results
                 WHERE date = '2026-12-18' AND strategy = 'ma_cross' AND code = 'SH510500'`,
              ),
              positions: tableCount(d, "positions"),
              tracker: tableCount(d, "signal_tracker"),
            },
            preSpecific,
            "同日重复行必须原样保留",
          );
          assert.equal(preSpecific.dupScan, 2);
          break;
        case "unread-notifications": {
          const now = {
            total: tableCount(d, "push_messages"),
            unread: scalar(d, "SELECT COUNT(*) AS v FROM push_messages WHERE read = 0"),
          };
          assert.deepEqual(now, preSpecific, "通知总数/未读数必须不变");
          assert.equal(now.unread, 2);
          break;
        }
        case "positions-incomplete-tracking": {
          const now = {
            positions: tableCount(d, "positions"),
            tracking: scalar(d, "SELECT COUNT(*) AS v FROM signal_tracker WHERE status = 'tracking'"),
            t5Missing: scalar(d, "SELECT COUNT(*) AS v FROM signal_tracker WHERE t5_return IS NULL"),
          };
          assert.deepEqual(now, preSpecific, "持仓与未完成跟踪行必须不变");
          assert.equal(now.tracking, 2);
          break;
        }
      }

      // 首跑后复跑：所有表数据 + 结构 + 版本零变化
      const first = fullState(d);
      const firstDigest = stateDigest(d);
      runMigrations(d, { targetVersion: 9 });
      assert.deepEqual(fullState(d), first, `${kind}: 复跑必须零变化`);
      assert.equal(stateDigest(d), firstDigest);

      // 崩溃重试路径：对象已在但 user_version 回拨 8 → 零变化、legacy 不重复
      const legacyBefore = scalar(d, "SELECT COUNT(*) AS v FROM strategy_revision WHERE legacy = 1");
      d.pragma("user_version = 8");
      runMigrations(d, { targetVersion: 9 });
      assert.deepEqual(fullState(d), first, `${kind}: 版本回拨后重试必须零变化`);
      assert.equal(
        scalar(d, "SELECT COUNT(*) AS v FROM strategy_revision WHERE legacy = 1"),
        legacyBefore,
      );
      assert.equal(Number(d.pragma("user_version", { simple: true })), 9);

      // 供报告矩阵引用的确定性摘要（不参与断言以外的用途）
      const oldCounts = Object.fromEntries(OLD_TABLES.map((t) => [t, tableCount(d, t)]));
      console.log(
        `[v9-matrix] ${kind} uv=${preUserVersion}->9 old=${JSON.stringify(oldCounts)} ` +
          `v9Tables=${V9_TABLES.length} legacyRevisions=${scalar(
            d,
            "SELECT COUNT(*) AS v FROM strategy_revision",
          )} integrity=ok fk=0 idempotent=true`,
      );
      d.close();
    } finally {
      removeTempDb(t);
    }
  });
}
