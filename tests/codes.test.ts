import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCode } from "../src/shared/codes.ts";

test("normalizeCode: A股显式前缀", () => {
  assert.deepEqual(normalizeCode("SH510500"), { code: "SH510500", market: "SH" });
  assert.deepEqual(normalizeCode("sz000651"), { code: "SZ000651", market: "SZ" });
});

test("normalizeCode: 6位数字按规则推断沪深", () => {
  assert.deepEqual(normalizeCode("510500"), { code: "SH510500", market: "SH" });
  assert.deepEqual(normalizeCode("600519"), { code: "SH600519", market: "SH" });
  assert.deepEqual(normalizeCode("000651"), { code: "SZ000651", market: "SZ" });
  assert.deepEqual(normalizeCode("300750"), { code: "SZ300750", market: "SZ" });
});

test("normalizeCode: 港股补齐5位", () => {
  assert.deepEqual(normalizeCode("HK00700"), { code: "HK00700", market: "HK" });
  assert.deepEqual(normalizeCode("700"), { code: "HK00700", market: "HK" });
  assert.deepEqual(normalizeCode("hk9988"), { code: "HK09988", market: "HK" });
});

test("normalizeCode: 美股字母代码", () => {
  assert.deepEqual(normalizeCode("USAAPL"), { code: "USAAPL", market: "US" });
  assert.deepEqual(normalizeCode("us.aapl"), { code: "USAAPL", market: "US" });
  assert.deepEqual(normalizeCode("aapl"), { code: "USAAPL", market: "US" });
  assert.deepEqual(normalizeCode("us.brk.b"), { code: "USBRKB", market: "US" });
});

test("normalizeCode: 拒绝非法输入", () => {
  assert.equal(normalizeCode(""), null);
  assert.equal(normalizeCode("SH12345"), null);
  assert.equal(normalizeCode("SH1234567"), null);
  assert.equal(normalizeCode("HK123456"), null);
  assert.equal(normalizeCode("US1"), null);
  assert.equal(normalizeCode("SH12AB56"), null);
});
