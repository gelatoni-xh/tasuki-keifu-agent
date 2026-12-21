import assert from "node:assert/strict";
import test from "node:test";
import { buildReadablePersonSlug, isOpaquePersonSlug } from "../person-slug.js";

test("buildReadablePersonSlug converts romanized names and strips diacritics", () => {
  assert.equal(buildReadablePersonSlug("MASHIKO Yota"), "mashiko-yota");
  assert.equal(buildReadablePersonSlug("SHIOJIRI Kazuya"), "shiojiri-kazuya");
  assert.equal(buildReadablePersonSlug("Sato, Kōta"), "sato-kota");
});

test("buildReadablePersonSlug rejects single-word, empty, or opaque inputs", () => {
  assert.equal(buildReadablePersonSlug(null), null);
  assert.equal(buildReadablePersonSlug(""), null);
  assert.equal(buildReadablePersonSlug("TOCHIGI"), null);
  assert.equal(buildReadablePersonSlug("person foo"), null);
});

test("isOpaquePersonSlug distinguishes legacy person-* slugs from readable slugs", () => {
  assert.equal(isOpaquePersonSlug("person-gov_12345"), true);
  assert.equal(isOpaquePersonSlug("mashiko-yota"), false);
  assert.equal(isOpaquePersonSlug(null), false);
});
