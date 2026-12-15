import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_RESEARCH_CONCURRENCY,
  MAX_RESEARCH_CONCURRENCY,
  mapWithConcurrency,
  positiveInteger,
  nonNegativeInteger,
  nonNegative,
} from "../config.js";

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

test("research concurrency defaults to 4 and caps at 8 with deterministic ordering", async () => {
  assert.equal(DEFAULT_RESEARCH_CONCURRENCY, 4);
  assert.equal(MAX_RESEARCH_CONCURRENCY, 8);
  assert.equal(positiveInteger(undefined, DEFAULT_RESEARCH_CONCURRENCY, MAX_RESEARCH_CONCURRENCY), 4);
  assert.equal(positiveInteger("8", DEFAULT_RESEARCH_CONCURRENCY, MAX_RESEARCH_CONCURRENCY), 8);
  assert.equal(positiveInteger("9", DEFAULT_RESEARCH_CONCURRENCY, MAX_RESEARCH_CONCURRENCY), 4);

  let active = 0;
  let peak = 0;
  const values = Array.from({ length: 12 }, (_, i) => i + 1);
  const out = await mapWithConcurrency(values, 12, async (v, idx) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, idx % 2 === 0 ? 18 : 8));
    active--;
    return v * 10;
  });
  assert.equal(peak, 8);
  assert.deepEqual(
    out,
    values.map((v) => v * 10),
  );
});
