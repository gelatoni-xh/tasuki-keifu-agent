import assert from "node:assert/strict";
import test from "node:test";
import { isCleanSourcePersonName, rowSchema } from "../contracts.js";
import { normalizePersonDisplayNameJa } from "../rules.js";

test("kanji display names remove inter-name whitespace", () => {
  assert.equal(normalizePersonDisplayNameJa("山田 太郎"), "山田太郎");
  assert.equal(normalizePersonDisplayNameJa("鄭　文皓"), "鄭文皓");
  assert.equal(normalizePersonDisplayNameJa("  西田  壮志  "), "西田壮志");
});

test("katakana and other non-Han names retain normalized separators", () => {
  assert.equal(normalizePersonDisplayNameJa("ジョンソン　モゲニ"), "ジョンソン モゲニ");
  assert.equal(normalizePersonDisplayNameJa("フェスタス・キモルウォ"), "フェスタス キモルウォ");
  assert.equal(normalizePersonDisplayNameJa("ムソニ・ジョー・キアリエ"), "ムソニ ジョー キアリエ");
  assert.equal(normalizePersonDisplayNameJa("John   Smith"), "John Smith");
  assert.equal(normalizePersonDisplayNameJa("DEJEN Tesufalemweldu"), "DEJEN Tesufalemweldu");
  assert.equal(normalizePersonDisplayNameJa("Александр Иванов"), "Александр Иванов");
});

test("rowSchema circuit-breaks dirty symbol person names while allowing legitimate names", () => {
  for (const valid of [
    "野村 颯斗",
    "フェスタス・キモルウォ",
    "J.M.ダビリ",
    "Jean-Paul Ndayisenga",
    "KIM, YONG SOO",
    "O'Brien Sean",
  ]) {
    assert.equal(isCleanSourcePersonName(valid), true, `expected valid: ${valid}`);
    assert.equal(rowSchema.safeParse({ key: "r1", name: valid }).success, true);
  }

  for (const invalid of [
    "-野村颯斗",
    "- GideonRonoh",
    "三浦琥亜(高校2)",
    "助川皓洸(M1)",
    "アモス クルガト( )",
    "107楠康成",
    "?下拓斗",
    "吉田\uE007\uE02D也",
    "※山田太郎",
  ]) {
    assert.equal(isCleanSourcePersonName(invalid), false, `expected invalid: ${invalid}`);
    assert.equal(rowSchema.safeParse({ key: "r1", name: invalid }).success, false);
  }
});
