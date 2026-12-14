import assert from "node:assert/strict";
import test from "node:test";
import { positiveInteger, nonNegativeInteger, nonNegative } from "../config.js";

test("research timeout accepts the configured 120-second value", () => {
  assert.equal(positiveInteger("120000", 25000, 600000), 120000);
});

test("positive integer configuration keeps defaults for invalid and out-of-range values", () => {
  assert.equal(positiveInteger(undefined, 25000, 600000), 25000);
  assert.equal(positiveInteger("0", 25000, 600000), 25000);
  assert.equal(positiveInteger("120000.5", 25000, 600000), 25000);
  assert.equal(positiveInteger("600001", 25000, 600000), 25000);
  assert.equal(positiveInteger("100001", 3), 3);
});

test("non-negative integer configuration allows zero and falls back on invalid values", () => {
  assert.equal(nonNegativeInteger("0", 7, 365), 0);
  assert.equal(nonNegativeInteger("14", 0, 365), 14);
  assert.equal(nonNegativeInteger(undefined, 0, 365), 0);
  assert.equal(nonNegativeInteger("  ", 0, 365), 0);
  assert.equal(nonNegativeInteger("-1", 0, 365), 0);
  assert.equal(nonNegativeInteger("366", 0, 365), 0);
  assert.equal(nonNegativeInteger("1.5", 0, 365), 0);
});

test("missing or invalid pricing remains unknown; explicit zero is a known rate", () => {
  for (const value of [undefined, "", "  ", "bad", "-1", "Infinity"]) assert.equal(nonNegative(value), undefined);
  assert.equal(nonNegative("0"), 0);
  assert.equal(nonNegative("2.5"), 2.5);
});
