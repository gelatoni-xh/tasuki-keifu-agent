import assert from "node:assert/strict";
import test from "node:test";
import { detectSuspectedGaijiDrop, isCleanSourceOrgName, isCleanSourcePersonName, orgSchema, rowSchema } from "../contracts.js";
import {
  computeMembershipCreate,
  computeMembershipUpdate,
  computeOrganizationUpdate,
  resolutionDecisionSchema,
} from "../resolver.js";
import { isKanaKanjiSubsequenceMatch, normalizePersonDisplayNameJa } from "../rules.js";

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
    "小松 志",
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
    "長_尚汰",
    "長＿尚汰",
    "\u2ED1田泰史",
    "\u2EE4嶽悠斗",
  ]) {
    assert.equal(isCleanSourcePersonName(invalid), false, `expected invalid: ${invalid}`);
    assert.equal(rowSchema.safeParse({ key: "r1", name: invalid }).success, false);
  }
});

test("orgSchema rejects CJK Radicals Supplement / Kangxi Radicals and PUA characters", () => {
  assert.equal(isCleanSourceOrgName("青山学院大学"), true);
  assert.equal(orgSchema.safeParse({ key: "o1", name: "青山学院大学", type: "university" }).success, true);

  for (const invalid of ["\u2ED8山学院大学", "\u2FAD山学院大学", "東海大\uE00B幌"]) {
    assert.equal(isCleanSourceOrgName(invalid), false, `expected invalid org: ${invalid}`);
    assert.equal(orgSchema.safeParse({ key: "o1", name: invalid, type: "university" }).success, false);
  }
});

test("detectSuspectedGaijiDrop catches dropped JIS X 0208 gaiji without false positives", () => {
  assert.equal(detectSuspectedGaijiDrop("橋 壱星", "ﾀｶﾊｼ ｲｯｾｲ"), "suspected_gaiji_drop:taka_missing_kou");
  assert.equal(detectSuspectedGaijiDrop("大 海斗", "オオサキ カイト"), "suspected_gaiji_drop:saki_missing_saki");
  assert.equal(detectSuspectedGaijiDrop("長 尚汰", "ナガハマ ショウタ"), "suspected_gaiji_drop:hama_missing_hama");
  assert.equal(detectSuspectedGaijiDrop("川 太郎", "ヤナギカワ タロウ"), "suspected_gaiji_drop:yanagi_missing_yanagi");
  assert.equal(detectSuspectedGaijiDrop("畑 大地", "クワハタ ダイチ"), "suspected_gaiji_drop:kuwa_missing_kuwa");
  assert.equal(detectSuspectedGaijiDrop("小 龍平", "コマツ リュウヘイ"), "suspected_gaiji_drop:matsu_missing_matsu");
  assert.equal(detectSuspectedGaijiDrop("古 太郎", "セコ タロウ"), "suspected_gaiji_drop:se_missing_se");

  assert.equal(detectSuspectedGaijiDrop("髙橋 壱星", "ﾀｶﾊｼ ｲｯｾｲ"), null);
  assert.equal(detectSuspectedGaijiDrop("佐々木 哲", "ササキ テツ"), null);
  assert.equal(detectSuspectedGaijiDrop("小松 志", "コマツ ココロ"), null);
  assert.equal(detectSuspectedGaijiDrop("長濵 尚汰", "ナガハマ ショウタ"), null);
  assert.equal(detectSuspectedGaijiDrop("長谷川暖人", "ハセガワ ハルト"), null);
  assert.equal(detectSuspectedGaijiDrop("布施川大梧", "フセガワ ダイゴ"), null);
  assert.equal(rowSchema.safeParse({ key: "r1", name: "橋 壱星", kana: "ﾀｶﾊｼ ｲｯｾｲ" }).success, false);
  assert.equal(rowSchema.safeParse({ key: "r1", name: "髙橋 壱星", kana: "ﾀｶﾊｼ ｲｯｾｲ" }).success, true);
});

test("isKanaKanjiSubsequenceMatch recalls truncated gaiji candidates", () => {
  assert.equal(
    isKanaKanjiSubsequenceMatch(
      { name: "橋 壱星", kana: "ﾀｶﾊｼ ｲｯｾｲ" },
      { displayNameJa: "髙橋壱星", displayNameKana: "タカハシ イッセイ" },
    ),
    true,
  );
  assert.equal(
    isKanaKanjiSubsequenceMatch(
      { name: "橋 壱星", kana: "タカハシ イッセイ" },
      { displayNameJa: "山田太郎", displayNameKana: "ヤマダ タロウ" },
    ),
    false,
  );
  assert.equal(
    isKanaKanjiSubsequenceMatch(
      { name: "橋", kana: "タカハシ イッセイ" },
      { displayNameJa: "髙橋壱星", displayNameKana: "タカハシ イッセイ" },
    ),
    false,
  );
});

test("update_person resolution schema validates required update fields", () => {
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "update_person",
      personId: "p1",
      displayNameJa: "髙橋壱星",
      reason: "修复上游外字丢失",
      evidence: [{ sourceId: "src1", quote: "ﾀｶﾊｼ ｲｯｾｲ -> 髙橋壱星" }],
    }).success,
    true,
  );
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "update_person",
      personId: "p1",
      reason: "empty update",
      evidence: [{ sourceId: "src1" }],
    }).success,
    false,
  );
});

test("update_membership schema and computeMembershipUpdate enforce date/year/basis invariants", () => {
  const valid = resolutionDecisionSchema.safeParse({
    kind: "update_membership",
    membershipId: "m1",
    startDate: "2025-04-01",
    startDateBasis: "source",
    endState: "ongoing",
    reason: "修正比赛日误作入队日",
    evidence: [{ url: "https://example.com/roster", quote: "2025年4月1日入社" }],
  });
  assert.equal(valid.success, true);

  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "update_membership",
      membershipId: "m1",
      reason: "empty update",
      evidence: [{ quote: "none" }],
    }).success,
    false,
  );

  const baseRow = {
    id: "m1",
    personId: "p1",
    organizationId: "o1",
    type: "affiliated",
    role: "athlete",
    startDate: new Date("2025-11-03T00:00:00.000Z"),
    endDate: null,
    startYear: 2025,
    endYear: null,
    startDateBasis: "unknown",
    endDateBasis: "unknown",
    endState: "ongoing",
    exclusivityGroup: null,
    status: "pending",
    notes: null,
    sourceId: null,
  };

  if (valid.success && valid.data.kind === "update_membership") {
    const next = computeMembershipUpdate(baseRow, valid.data);
    assert.equal(next.startDate, "2025-04-01");
    assert.equal(next.startYear, 2025);
    assert.equal(next.startDateBasis, "source");
  }

  // Auto-syncs startYear when startDate changes to a new year
  const resync = computeMembershipUpdate(baseRow, {
    kind: "update_membership",
    membershipId: "m1",
    startDate: "2024-04-01",
    startDateBasis: "source",
    reason: "re-anchor joining date",
    evidence: [{ quote: "2024-04-01" }],
    findingIds: [],
    findingKeys: [],
  });
  assert.equal(resync.startDate, "2024-04-01");
  assert.equal(resync.startYear, 2024);

  // Rejects explicit startDate/startYear mismatch
  assert.throws(
    () =>
      computeMembershipUpdate(baseRow, {
        kind: "update_membership",
        membershipId: "m1",
        startDate: "2024-04-01",
        startYear: 2025,
        reason: "bad mismatch",
        evidence: [{ quote: "bad" }],
        findingIds: [],
        findingKeys: [],
      }),
    /mismatches startYear/,
  );

  // Rejects inverted window
  assert.throws(
    () =>
      computeMembershipUpdate(baseRow, {
        kind: "update_membership",
        membershipId: "m1",
        startDate: "2025-04-01",
        endDate: "2024-03-31",
        reason: "inverted",
        evidence: [{ quote: "bad" }],
        findingIds: [],
        findingKeys: [],
      }),
    /startDate .* > endDate/,
  );

  // Rejects non-unknown basis when both date and year are null
  assert.throws(
    () =>
      computeMembershipUpdate(
        { ...baseRow, startDate: null, startYear: null },
        {
          kind: "update_membership",
          membershipId: "m1",
          startDateBasis: "source",
          reason: "basis without date",
          evidence: [{ quote: "bad" }],
          findingIds: [],
          findingKeys: [],
        },
      ),
    /requires startDate or startYear/,
  );

  // delete_membership schema validation
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "delete_membership",
      membershipId: "m-bogus",
      reason: "删除改绑后残留的误绑履历",
      evidence: [{ quote: "八王子长距离中電误绑为中電工" }],
    }).success,
    true,
  );
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "delete_membership",
      membershipId: "m-bogus",
      reason: "missing evidence",
      evidence: [],
    }).success,
    false,
  );

  // create_membership schema & invariant validation
  const createMemValid = resolutionDecisionSchema.safeParse({
    kind: "create_membership",
    personId: "p-new",
    organizationId: "o-univ",
    type: "enrolled",
    startDate: "2026-04-01",
    endDate: "2030-03-31",
    startDateBasis: "source",
    endDateBasis: "inferred",
    endState: "ongoing",
    reason: "为拆出的同名新生建履历",
    evidence: [{ quote: "第329回日体大 2026-05-30 日本体育大学" }],
  });
  assert.equal(createMemValid.success, true);
  if (createMemValid.success && createMemValid.data.kind === "create_membership") {
    const computed = computeMembershipCreate(createMemValid.data);
    assert.equal(computed.startYear, 2026);
    assert.equal(computed.endYear, 2030);
    assert.equal(computed.role, "athlete");
    assert.equal(computed.endState, "ongoing");
  }
  assert.throws(
    () =>
      computeMembershipCreate({
        kind: "create_membership",
        personId: "p-new",
        organizationId: "o-univ",
        type: "enrolled",
        role: "athlete",
        startDate: "2026-04-01",
        startYear: 2025,
        startDateBasis: "source",
        endDateBasis: "unknown",
        endState: "ongoing",
        status: "pending",
        reason: "mismatch",
        evidence: [{ quote: "bad" }],
        findingIds: [],
        findingKeys: [],
      }),
    /mismatches startYear/,
  );
  assert.throws(
    () =>
      computeMembershipCreate({
        kind: "create_membership",
        personId: "p-new",
        organizationId: "o-univ",
        type: "enrolled",
        role: "athlete",
        startDate: null,
        startYear: null,
        startDateBasis: "source",
        endDateBasis: "unknown",
        endState: "unknown",
        status: "pending",
        reason: "basis without date",
        evidence: [{ quote: "bad" }],
        findingIds: [],
        findingKeys: [],
      }),
    /requires startDate or startYear/,
  );

  // reassign_personal_best schema validation
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "reassign_personal_best",
      personalBestId: "pb-1",
      personId: "p-new",
      reason: "拆分同名选手后迁移错挂PB",
      evidence: [{ quote: "2026-05-30 第329回日体大 1500m 4:03.79" }],
    }).success,
    true,
  );
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "reassign_personal_best",
      personalBestId: "pb-1",
      personId: "p-new",
      reason: "missing evidence",
      evidence: [],
    }).success,
    false,
  );
});

test("update_organization schema and computeOrganizationUpdate enforce active/dissolved invariants", () => {
  const valid = resolutionDecisionSchema.safeParse({
    kind: "update_organization",
    organizationId: "org-dena",
    isActive: false,
    dissolvedAt: "2025-04-14",
    reason: "DeNA Athletics Elite ended operations in April 2025",
    evidence: [{ quote: "Official DeNA site closed 2025-04-14" }],
  });
  assert.equal(valid.success, true);

  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "update_organization",
      organizationId: "org-dena",
      reason: "empty update",
      evidence: [{ quote: "none" }],
    }).success,
    false,
  );

  const activeOrg = {
    id: "org-dena",
    type: "corporate_team",
    isActive: true,
    dissolvedAt: null,
    websiteUrl: "https://example.com",
    status: "verified",
    notes: null,
  };

  if (valid.success && valid.data.kind === "update_organization") {
    const next = computeOrganizationUpdate(activeOrg, valid.data);
    assert.equal(next.type, "corporate_team");
    assert.equal(next.isActive, false);
    assert.equal(next.dissolvedAt, "2025-04-14");
    assert.equal(next.websiteUrl, "https://example.com");
  }

  // Allows reclassifying organization type
  const reclassified = computeOrganizationUpdate(activeOrg, {
    kind: "update_organization",
    organizationId: "org-dena",
    type: "university",
    reason: "reclassify misfiled school",
    evidence: [{ quote: "official university" }],
    findingIds: [],
    findingKeys: [],
  });
  assert.equal(reclassified.type, "university");
  assert.equal(reclassified.isActive, true);

  // Rejects setting dissolvedAt while organization remains active
  assert.throws(
    () =>
      computeOrganizationUpdate(activeOrg, {
        kind: "update_organization",
        organizationId: "org-dena",
        dissolvedAt: "2025-04-14",
        reason: "missing isActive=false",
        evidence: [{ quote: "bad" }],
        findingIds: [],
        findingKeys: [],
      }),
    /active organization cannot have dissolvedAt/,
  );

  // Allows reactivating when dissolvedAt is cleared to null
  const reactivated = computeOrganizationUpdate(
    { ...activeOrg, isActive: false, dissolvedAt: new Date("2025-04-14T00:00:00.000Z") },
    {
      kind: "update_organization",
      organizationId: "org-dena",
      isActive: true,
      dissolvedAt: null,
      reason: "re-launched team",
      evidence: [{ quote: "official relaunch" }],
      findingIds: [],
      findingKeys: [],
    },
  );
  assert.equal(reactivated.isActive, true);
  assert.equal(reactivated.dissolvedAt, null);
});

test("unbind_race_result_organization and delete_organization schemas validate required fields", () => {
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "unbind_race_result_organization",
      raceResultIds: ["rr-1", "rr-2"],
      reason: "non-corporate citizen club result should keep snapshot only",
      evidence: [{ quote: "citizen club entry" }],
    }).success,
    true,
  );
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "unbind_race_result_organization",
      raceResultIds: [],
      reason: "empty list",
      evidence: [{ quote: "bad" }],
    }).success,
    false,
  );
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "unbind_race_result_organization",
      raceResultIds: ["rr-1"],
      reason: "missing evidence",
      evidence: [],
    }).success,
    false,
  );

  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "delete_organization",
      organizationId: "org-empty-1",
      reason: "zero-reference empty shell organization",
      evidence: [{ quote: "0 memberships, 0 race results" }],
    }).success,
    true,
  );
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "delete_organization",
      organizationId: "org-empty-1",
      clearPersonalBestOrganizationRef: true,
      reason: "cleanup non-corporate shell",
      evidence: [{ quote: "verified" }],
    }).success,
    true,
  );
  assert.equal(
    resolutionDecisionSchema.safeParse({
      kind: "delete_organization",
      organizationId: "org-empty-1",
      reason: "missing evidence",
      evidence: [],
    }).success,
    false,
  );
});
