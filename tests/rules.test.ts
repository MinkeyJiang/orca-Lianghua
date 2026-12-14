import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluatePosition,
  isForbiddenBoard,
  isIntegerLots,
  isT1Locked,
} from "../src/shared/rules.ts";

const base = {
  quantity: 500,
  buyDate: "2026-12-01",
  code: "SH600519",
  today: "2026-12-14",
};

test("规则：止损阶梯触发最严重已越过档", () => {
  const s = evaluatePosition({ ...base, pnlPercent: -6.5, weightPercent: 30 });
  const stop = s.find((x) => x.rule.includes("止损"));
  assert.ok(stop);
  assert.equal(stop.action, "reduce50");

  const s2 = evaluatePosition({ ...base, pnlPercent: -9, weightPercent: 30 });
  const stop2 = s2.find((x) => x.rule.includes("止损"));
  assert.equal(stop2?.action, "clear");
  assert.equal(stop2?.severity, "danger");

  // -2% 不触发
  const s3 = evaluatePosition({ ...base, pnlPercent: -2, weightPercent: 30 });
  assert.ok(!s3.some((x) => x.rule.includes("止损")));
});

test("规则：止盈阶梯 +8 减半 / +15 清仓", () => {
  const s = evaluatePosition({ ...base, pnlPercent: 8.2, weightPercent: 30 });
  assert.equal(s[0].action, "reduce50");
  const s2 = evaluatePosition({ ...base, pnlPercent: 15.1, weightPercent: 30 });
  assert.equal(s2[0].action, "clear");
});

test("规则：仓位过重告警", () => {
  const s = evaluatePosition({ ...base, pnlPercent: 2, weightPercent: 55 });
  const w = s.find((x) => x.rule.includes("单票仓位"));
  assert.ok(w);
  assert.equal(w.severity, "warn");
});

test("规则：整数手校验", () => {
  assert.ok(isIntegerLots(500));
  assert.ok(!isIntegerLots(550));
  const s = evaluatePosition({ ...base, quantity: 550, pnlPercent: 0, weightPercent: 10 });
  assert.ok(s.some((x) => x.rule === "整数手"));
});

test("规则：整数手/T+1 仅适用 A股（港股美股不受限）", () => {
  // 美股 50 股正常
  const us = evaluatePosition({
    pnlPercent: 0,
    weightPercent: 10,
    quantity: 50,
    buyDate: "2026-12-14",
    code: "USAAPL",
    today: "2026-12-14",
  });
  assert.ok(!us.some((s) => s.rule === "整数手" || s.rule === "T+1"));
  // 港股 200 股正常（不按 A股手数校验）
  const hk = evaluatePosition({
    pnlPercent: 0,
    weightPercent: 10,
    quantity: 200,
    buyDate: "2026-12-14",
    code: "HK00700",
    today: "2026-12-14",
  });
  assert.ok(!hk.some((s) => s.rule === "整数手" || s.rule === "T+1"));
  // A股当日买入仍触发 T+1
  const a = evaluatePosition({
    pnlPercent: 0,
    weightPercent: 10,
    quantity: 100,
    buyDate: "2026-12-14",
    code: "SH600519",
    today: "2026-12-14",
  });
  assert.ok(a.some((s) => s.rule === "T+1"));
});

test("规则：T+1 当日买入锁定", () => {
  assert.equal(isT1Locked("2026-12-14", "2026-12-14"), true);
  assert.equal(isT1Locked("2026-12-13", "2026-12-14"), false);
  assert.equal(isT1Locked(null, "2026-12-14"), false);
});

test("规则：创业板科创板禁买，ETF 不受限", () => {
  assert.equal(isForbiddenBoard("SZ300750"), true);
  assert.equal(isForbiddenBoard("SH688981"), true);
  assert.equal(isForbiddenBoard("SH600519"), false);
  assert.equal(isForbiddenBoard("SZ000651"), false);
  assert.equal(isForbiddenBoard("SH510500"), false);
  assert.equal(isForbiddenBoard("SZ159915"), false);
  assert.equal(isForbiddenBoard("HK00700"), false);
});

test("规则：无触发时返回 hold", () => {
  const s = evaluatePosition({ ...base, pnlPercent: 2, weightPercent: 20 });
  assert.equal(s.length, 1);
  assert.equal(s[0].severity, "info");
  assert.equal(s[0].action, "hold");
});
