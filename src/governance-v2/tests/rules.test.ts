import assert from "node:assert/strict";
import test from "node:test";
import {
  academicWindow,
  adjacentSchoolWindow,
  canonicalPrefectureLabel,
  fillUnknownDates,
  hasPrefectureConflict,
  inferOrganizationTypeFromName,
  isBareJuniorHighSchoolName,
  isDistinctJuniorHighSchoolConflict,
  isDistinctUniversityBranchConflict,
  isDnsRow,
  isOrganizationAbbreviationRecallMatch,
  isUnsafeJuniorHighSchoolAlias,
  juniorHighSchoolMunicipalityPrefix,
  markMillis,
  membershipConflict,
  normalizeName,
  normalizeSearchName,
  safeOrganizationAliases,
  shouldUpdatePB,
  universityBranchQualifier,
} from "../rules.js";
import { adaptRacePayload } from "../legacy-adapter.js";
import {
  batchInputSchema,
  manifestSchema,
  type Membership,
} from "../contracts.js";
import { governMemberships, verifyFacts } from "../agents.js";
import { parseMailConfig } from "../notifications.js";
import type { Context, Resolution } from "../contracts.js";

const membership = (overrides: Partial<Membership> = {}): Membership => ({
  id: "m",
  personId: "p",
  organizationId: "h",
  type: "enrolled",
  organizationType: "high_school",
  startBasis: "unknown",
  endBasis: "unknown",
  endState: "unknown",
  ...overrides,
});
test("academic year boundary and reciprocal school anchors", () => {
  assert.equal(
    academicWindow("university", 1, "2024-03-31")?.startDate,
    "2023-04-01",
  );
  assert.equal(
    academicWindow("university", 1, "2024-04-01")?.startDate,
    "2024-04-01",
  );
  assert.equal(academicWindow("high_school", 4, "2024-04-01"), null);
  assert.equal(academicWindow("club", 1, "2024-04-01"), null);
  assert.equal(
    adjacentSchoolWindow("university", [
      membership({ endDate: "2024-03-31", endBasis: "source" }),
    ])?.endDate,
    "2028-03-31",
  );
  assert.equal(
    adjacentSchoolWindow("high_school", [
      membership({
        organizationType: "university",
        startDate: "2024-04-01",
        startBasis: "source",
      }),
    ])?.startDate,
    "2021-04-01",
  );
  assert.equal(
    adjacentSchoolWindow("high_school", [
      membership({
        organizationType: "university",
        startDate: "2024-04-01",
        startBasis: "inferred",
      }),
    ]),
    null,
  );
  // Complete standard Japanese academic window inferred from university chains to junior high school
  const chainedJh = adjacentSchoolWindow("junior_high_school", [
    membership({
      organizationType: "high_school",
      startDate: "2021-04-01",
      endDate: "2024-03-31",
      startYear: 2021,
      endYear: 2024,
      startBasis: "inferred",
      endBasis: "inferred",
      evidence: { rule: "university_start_to_high_school" },
    }),
  ]);
  assert.equal(chainedJh?.startDate, "2018-04-01");
  assert.equal(chainedJh?.endDate, "2021-03-31");
});
test("inference fills blanks and does not treat estimates as facts or end employment", () => {
  const old = membership({ startDate: "2022-04-01", startBasis: "source" });
  const next = fillUnknownDates(old, {
    startDate: "2021-04-01",
    endDate: "2024-03-31",
    startBasis: "inferred",
    endBasis: "inferred",
    endState: "unknown",
  });
  assert.equal(next.startDate, "2022-04-01");
  assert.equal(next.endState, "unknown");
  assert.equal(
    membershipConflict(
      membership({ organizationType: "corporate_team" }),
      membership({
        organizationId: "other",
        organizationType: "corporate_team",
      }),
    ),
    false,
  );
});
test("PB parser refuses uncertain text and source recency cannot worsen PB", () => {
  assert.equal(markMillis("２８:３０.５０"), 1710500);
  for (const s of ["28:??", "28:99", "DNF", "28分30秒?", "0"])
    assert.equal(markMillis(s), null);
  assert.equal(
    shouldUpdatePB(1720000, 5, { markMillis: 1700000, reliability: 4 }),
    false,
  );
  assert.equal(
    shouldUpdatePB(1690000, 4, { markMillis: 1700000, reliability: 4 }),
    true,
  );
  assert.equal(shouldUpdatePB(1690000, 1), false);
});
test("PB accepts a faster trusted source even below the old source rating", () => {
  assert.equal(shouldUpdatePB(1690000, 3, { markMillis: 1700000, reliability: 5 }), true);
  assert.equal(shouldUpdatePB(1690000, 3), true);
  assert.equal(shouldUpdatePB(1700000, 5, { markMillis: 1700000, reliability: 3 }), false);
  assert.equal(shouldUpdatePB(1690000, 2, { markMillis: 1700000, reliability: 5 }), false);
  assert.equal(shouldUpdatePB(null, 5), false);
  assert.equal(shouldUpdatePB(1690000, 5, { markMillis: null, reliability: 5 }), false);
});

test("person facts select the fastest trusted PB across sources without rating conflicts", () => {
  const input = batchInputSchema.parse({
    unitType: "heat", unitKey: "pb", sequence: 0, sourceId: "s", raceSlug: "race",
    organizations: [],
    rows: [{ key: "r", name: "選手", pbs: [
      { discipline: "m10000", mark: "28:20.00", sourceId: "higher" },
      { discipline: "m10000", mark: "28:10.00", sourceId: "trusted" },
      { discipline: "m10000", mark: "28:15.00", sourceId: "higher" },
    ] }],
  });
  const context: Context = { ...ctx,
    sources: [{ id: "s", reliability: 4 }, { id: "higher", reliability: 4 }, { id: "trusted", reliability: 3 }],
    pbs: [{ id: "old-pb", updatedAt: "2024-01-01T00:00:00Z", personId: "p", discipline: "m10000", mark: "28:30.00", markMillis: 1710000, reliability: 5 }],
  };
  const facts = verifyFacts("b", input, context, res);
  assert.deepEqual(facts.findings, []);
  assert.equal(facts.changes.length, 1);
  assert.equal(facts.changes[0].operation.kind, "personal_best");
  if (facts.changes[0].operation.kind !== "personal_best") assert.fail();
  assert.equal(facts.changes[0].operation.mark, "28:10.00");
  assert.equal(facts.changes[0].operation.sourceId, "trusted");
  assert.equal(facts.metrics.llmCalls, 0);
  for (const mark of ["28:30.00", "28:40.00"]) {
    input.rows[0].pbs = [{ discipline: "m10000", mark, sourceId: "trusted" }];
    const skipped = verifyFacts("b", input, context, res);
    assert.equal(skipped.changes.length, 0);
    assert.equal(skipped.findings.length, 0);
  }
  input.rows[0].pbs = [{ discipline: "m10000", mark: "28:10.00", sourceId: "trusted" }];
  for (const old of [context.pbs, []]) {
    const blocked = verifyFacts("b", input, { ...context, pbs: old,
      sources: [{ id: "trusted", reliability: 2 }] }, res);
    assert.equal(blocked.changes.length, 0);
    assert.equal(blocked.findings[0]?.code, "insufficient_evidence");
  }
  const empty = verifyFacts("b", input, { ...context, pbs: [] }, res);
  assert.equal(empty.changes.length, 1);
  assert.equal(empty.findings.length, 0);
});
test("PB changes carry the race date from graph context", async () => {
  const input = batchInputSchema.parse({
    unitType: "group",
    unitKey: "1",
    sequence: 0,
    sourceId: "s",
    raceSlug: "race",
    organizations: [],
    rows: [{ key: "r", name: "選手", pbs: [{ discipline: "m10000", mark: "28:30.00" }] }],
  });
  const result = verifyFacts("batch", input, { ...ctx, raceDate: "2026-11-21" }, { ...res, personMap: { r: "p" } });
  assert.equal(result.changes[0]?.operation.kind, "personal_best");
  assert.equal((result.changes[0]?.operation as { achievedOn?: string }).achievedOn, "2026-11-21");
});
test("manifest rejects duplicate units and accepts the reopened qualifier", () => {
  const batch = batchInputSchema.parse({
    unitType: "leg",
    unitKey: "1",
    sequence: 0,
    sourceId: "s",
    raceSlug: "race-1",
    organizations: [],
    rows: [{ key: "r", name: "選手" }],
  });
  assert.equal(
    manifestSchema.safeParse({
      version: "event-governance/1",
      requestKey: "r",
      eventEditionId: "e",
      batches: [batch, batch],
    }).success,
    false,
  );
  assert.equal(batchInputSchema.safeParse({
    ...batch,
    raceSlug: "hakone-qualifier-103-men-half-marathon",
    sourceId: "source-hakone-103-qualifier-official",
  }).success, true);
});
const ctx: Context = {
  raceId: "race",
  raceDate: "2024-11-01",
  editionId: "e",
  source: { id: "s", reliability: 4 },
  sources: [{ id: "s", reliability: 4 }],
  organizations: [],
  people: [],
  memberships: [],
  pbs: [],
  sourceMappings: [],
};
const res: Resolution = {
  organizationMap: { u: "u", h: "h" },
  personMap: { r: "p" },
  changes: [],
  findings: [],
  metrics: {
    ruleDecisions: 0,
    llmCalls: 0,
    networkCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    llmModels: [],
    durationMs: 0,
    stoppedReasons: [],
  },
};
test("college race grade must not be applied to the athlete's high school", async () => {
  const input = batchInputSchema.parse({
    unitType: "leg",
    unitKey: "1",
    sequence: 0,
    sourceId: "s",
    raceSlug: "race",
    organizations: [
      { key: "u", name: "大学", type: "university" },
      { key: "h", name: "高校", type: "high_school" },
    ],
    rows: [
      {
        key: "r",
        name: "選手",
        organizationKey: "u",
        grade: 1,
        memberships: [
          { organizationKey: "u", type: "enrolled" },
          { organizationKey: "h", type: "enrolled" },
        ],
      },
    ],
  });
  const result = await governMemberships("b", input, ctx, res, async () => {
    assert.fail("Ordinary memberships must not research");
  });
  const highSchool = result.changes
    .map((c) => c.operation)
    .find(
      (o) => o.kind === "membership" && o.membership.organizationId === "h",
    );
  assert.equal(
    highSchool?.kind === "membership"
      ? highSchool.membership.startDate
      : undefined,
    "2021-04-01",
  );
  assert.equal(result.metrics.llmCalls, 0);
});
test("an unparseable supplied PB is unresolved without invoking research", () => {
  const input = batchInputSchema.parse({
    unitType: "leg",
    unitKey: "1",
    sequence: 0,
    sourceId: "s",
    raceSlug: "race",
    organizations: [],
    rows: [
      {
        key: "r",
        name: "選手",
        pbs: [{ discipline: "m10000", mark: "28:??" }],
      },
    ],
  });
  const facts = verifyFacts("b", input, ctx, res);
  assert.equal(facts.changes.length, 0);
  assert.equal(facts.findings.length, 1);
  assert.equal(facts.findings[0].code, "insufficient_evidence");
  assert.equal(facts.findings[0].status, "unresolved");
  assert.equal(facts.metrics.llmCalls, 0);
});

test("source dates may correct estimates without treating ordinary blank fields as research", () => {
  const updated = fillUnknownDates(
    membership({ startDate: "2021-04-01", startBasis: "inferred" }),
    {
      startDate: "2022-04-01",
      startBasis: "source",
      endBasis: "unknown",
      endState: "unknown",
    },
  );
  assert.equal(updated.startDate, "2022-04-01");
  assert.equal(updated.startBasis, "source");
});
test("explicit exclusive employment can conflict; ordinary club memberships may coexist", () => {
  const a = membership({
    organizationType: "corporate_team",
    type: "affiliated",
    exclusivityGroup: "employment",
    startDate: "2020-04-01",
    startBasis: "source",
    endState: "ongoing",
  });
  const b = membership({
    ...a,
    id: "other",
    organizationId: "other-team",
    startDate: "2022-04-01",
  });
  assert.equal(membershipConflict(a, b), true);
  assert.equal(
    membershipConflict(
      { ...a, exclusivityGroup: undefined },
      { ...b, exclusivityGroup: undefined },
    ),
    false,
  );
});

test("historical school evidence matches university entrant without research; incompatible cohorts do not auto-match", async () => {
  const { normalizePeople } = await import("../agents.js");
  const input = batchInputSchema.parse({
    unitType: "leg",
    unitKey: "1",
    sequence: 0,
    sourceId: "s",
    raceSlug: "race",
    organizations: [
      { key: "u", name: "大学", type: "university" },
      { key: "h", name: "高校", type: "high_school" },
    ],
    rows: [
      {
        key: "r",
        name: "選手",
        organizationKey: "u",
        grade: 1,
        memberships: [
          { organizationKey: "h", type: "graduated" },
          { organizationKey: "u", type: "enrolled" },
        ],
      },
    ],
  });
  const person = { id: "p", slug: "p", displayNameJa: "選手" };
  const result = await normalizePeople(
    "b",
    input,
    { ...ctx, people: [person], memberships: [membership()] },
    res,
    async () => {
      assert.fail("Known school should resolve by rule");
    },
  );
  assert.equal(result.personMap.r, "p");
  let called = false;
  const different = await normalizePeople(
    "b",
    input,
    {
      ...ctx,
      people: [person],
      memberships: [
        membership({
          organizationId: "u",
          organizationType: "university",
          startDate: "2010-04-01",
          endDate: "2014-03-31",
          startBasis: "source",
          endBasis: "source",
        }),
      ],
    },
    res,
    async () => {
      called = true;
      return { evidence: [], stopReason: "insufficient_evidence" };
    },
  );
  assert.equal(called, true);
  assert.notEqual(different.personMap.r, "p");
  assert.equal(different.findings[0].status, "unresolved");
});

test("batch mail uses natural language and does not claim dry run repairs", async () => {
  const { batchReportText } = await import("../notifications.js");
  const body = batchReportText({
    taskId: "t",
    mode: "dry_run",
    summary: { plannedRows: 44, importedRows: 0, repairs: 0, plannedRepairs: 2, unresolved: 1 },
    unresolved: [
      { subjectRef: "選手", reason: "官方资料不足，保留独立来源档案" },
    ],
  });
  assert.match(body, /修复 0 项/);
  assert.match(body, /输入 44 条/);
  assert.match(body, /计划修复 2 项/);
  assert.match(body, /官方资料不足/);
  assert.doesNotMatch(body, /"subjectRef"/);
});
test("governance mail accepts gelatoni-xh MAIL_CONFIG shapes", () => {
  assert.deepEqual(
    parseMailConfig(
      JSON.stringify({
        provider: "smtp",
        host: "smtp.163.com",
        port: 465,
        username: "sender@example.com",
        password: "app-password",
        from: "sender@example.com",
        to: "recipient@example.com",
      }),
    ),
    {
      provider: "smtp",
      host: "smtp.163.com",
      port: 465,
      username: "sender@example.com",
      password: "app-password",
      from: "sender@example.com",
      to: "recipient@example.com",
    },
  );
  assert.equal(
    parseMailConfig(
      JSON.stringify({
        provider: "resend",
        api_key: "key",
        from: "Reports <reports@example.com>",
        to: "recipient@example.com",
      }),
    ).provider,
    "resend",
  );
  assert.throws(() => parseMailConfig('{"provider":"smtp"}'), /requires/);
});

test("membership provider failures block; incomplete corrections do not partially mutate dates", async () => {
  const input = batchInputSchema.parse({ unitType: "group", unitKey: "1", sequence: 0, sourceId: "s", raceSlug: "race", organizations: [], rows: [{ key: "r", name: "選手" }] });
  const fixture = structuredClone(ctx);
  fixture.memberships = [membership({ id: "one", startDate: "2020-04-01", endDate: "2023-03-31", startBasis: "source", endBasis: "source" }),
    membership({ id: "two", organizationId: "h2", startDate: "2021-04-01", endDate: "2024-03-31", startBasis: "source", endBasis: "source" })];
  await assert.rejects(governMemberships("b", input, fixture, res, async () => ({ stopReason: "research_timeout", evidence: [] })), /Membership research model failure/);
  const result = await governMemberships("b", input, fixture, res, async () => ({ answer: { verdict: "correct_membership", targetId: null, duplicateIds: [], reason: "不能部分应用", evidence: [], corrections: [
    { membershipId: "one", startDate: null, endDate: "2021-03-31" },
    { membershipId: "foreign", startDate: "2022-01-01", endDate: null },
  ], split: null }, evidence: [] }));
  assert.ok(result.findings.some(f => f.status === "unresolved"));
  assert.equal(result.changes.filter(c => c.operation.kind === "membership").length, 0);
});

test("isDnsRow recognizes Japanese absence markers, variant kanji search stays separate from exact match, and legacy adapter skips club/company memberships", () => {
  assert.equal(isDnsRow({ notes: "DNS" }), true);
  assert.equal(isDnsRow({ notes: "欠場" }), true);
  assert.equal(isDnsRow({ mark: "欠" }), true);
  assert.equal(isDnsRow({ mark: "14:10.00" }), false);

  assert.equal(normalizeSearchName("野﨑翔太郎"), normalizeSearchName("野崎翔太郎"));
  assert.equal(normalizeSearchName("髙橋"), normalizeSearchName("高橋"));
  assert.notEqual(normalizeName("野﨑翔太郎"), normalizeName("野崎翔太郎"));

  const adapted = adaptRacePayload(
    {
      sourceId: "src",
      raceSlug: "race-1",
      entries: [
        {
          displayNameJa: "選手A",
          raceOrganizationSlug: "team-club",
          raceOrganizationNameJa: "架空クラブ",
          raceOrganizationType: "club",
          affiliationOrganizationSlug: "corp-co",
          affiliationOrganizationNameJa: "架空株式会社",
          affiliationOrganizationType: "company",
          universitySlug: "u-1",
          universityNameJa: "架空大学",
        },
      ],
    },
    { unitType: "heat", unitKey: "1", sequence: 0 },
  );
  assert.deepEqual(adapted.rows[0].memberships, [
    { organizationKey: "u-1", type: "enrolled", endState: "unknown" },
  ]);
});

test("cross-regional-federation university branches stay distinct from main campuses and other branches", () => {
  assert.equal(universityBranchQualifier("東海大学九州", "university"), "九州");
  assert.equal(universityBranchQualifier("東海大九州", "university"), "九州");
  assert.equal(universityBranchQualifier("東海大学札幌", "university"), "札幌");
  assert.equal(universityBranchQualifier("日本大学工学部", "university"), "工学部");
  assert.equal(universityBranchQualifier("近畿大学工学部", "university"), "工学部");
  assert.equal(universityBranchQualifier("東京農業大学北海道オホーツク", "university"), "北海道オホーツク");
  assert.equal(universityBranchQualifier("東京農大オホーツク", "university"), "北海道オホーツク");
  assert.equal(universityBranchQualifier("放送大学関西", "university"), "関西");
  assert.equal(universityBranchQualifier("北里大学獣医学部", "university"), "獣医学部");
  assert.equal(universityBranchQualifier("東海大学", "university"), undefined);
  assert.equal(universityBranchQualifier("専修大学陸上部", "university"), undefined);
  assert.equal(universityBranchQualifier("九州大学", "university"), undefined);
  assert.equal(universityBranchQualifier("東海大札幌高校", "high_school"), undefined);

  assert.equal(isDistinctUniversityBranchConflict("東海大学九州", "東海大学", "university"), true);
  assert.equal(isDistinctUniversityBranchConflict("東海大学九州", "東海大学札幌", "university"), true);
  assert.equal(isDistinctUniversityBranchConflict("東海大九州", "東海大学九州", "university"), false);
  assert.equal(isDistinctUniversityBranchConflict("放送大学", "放送大学関西", "university"), true);
  assert.equal(isDistinctUniversityBranchConflict("放送大関西", "放送大学関西", "university"), false);
  assert.equal(isDistinctUniversityBranchConflict("日本大学工学部", "日本大学", "university"), true);
  assert.equal(isDistinctUniversityBranchConflict("東京農大オホーツク", "東京農業大学北海道オホーツク", "university"), false);
  assert.equal(isDistinctUniversityBranchConflict("東京農大オホーツク", "東京農業大学", "university"), true);
  assert.equal(isDistinctUniversityBranchConflict("専修大学陸上部", "専修大学", "university"), false);

  assert.equal(isOrganizationAbbreviationRecallMatch("東海大九州", "東海大学", "university"), false);
  assert.equal(isOrganizationAbbreviationRecallMatch("放送大学", "放送大学関西", "university"), false);
  assert.equal(inferOrganizationTypeFromName("東海大学九州"), "university");
  assert.equal(inferOrganizationTypeFromName("日本大学工学部"), "university");
  assert.equal(inferOrganizationTypeFromName("東海大札幌高校"), "high_school");
});

test("junior high school municipality prefix, bare-name detection, and unsafe alias guards", () => {
  assert.equal(juniorHighSchoolMunicipalityPrefix("出雲市立河南中学校"), "出雲");
  assert.equal(juniorHighSchoolMunicipalityPrefix("会津美里町立高田中学校"), "会津美里");
  assert.equal(juniorHighSchoolMunicipalityPrefix("吉田町立吉田中学校"), "吉田");
  assert.equal(juniorHighSchoolMunicipalityPrefix("嬉野市立吉田中学校"), "嬉野");
  assert.equal(juniorHighSchoolMunicipalityPrefix("福井市足羽第一中学校"), "福井");
  assert.equal(juniorHighSchoolMunicipalityPrefix("四日市市立楠中学校"), "四日市");
  assert.equal(juniorHighSchoolMunicipalityPrefix("十日町市立吉田中学校"), "十日町");
  assert.equal(juniorHighSchoolMunicipalityPrefix("羽村市立羽村第一中学校"), "羽村");
  assert.equal(juniorHighSchoolMunicipalityPrefix("河南中"), undefined);
  assert.equal(juniorHighSchoolMunicipalityPrefix("市立守山"), undefined);

  assert.equal(isBareJuniorHighSchoolName("河南中"), true);
  assert.equal(isBareJuniorHighSchoolName("高田中学校"), true);
  assert.equal(isBareJuniorHighSchoolName("市立守山"), true);
  assert.equal(isBareJuniorHighSchoolName("出雲市立河南中学校"), false);
  assert.equal(isBareJuniorHighSchoolName("金沢学院大学附属中学校"), false);
  assert.equal(isBareJuniorHighSchoolName("浜松開誠館中学校"), false);

  assert.equal(isDistinctJuniorHighSchoolConflict("吉田町立吉田中学校", "嬉野市立吉田中学校", "junior_high_school"), true);
  assert.equal(isDistinctJuniorHighSchoolConflict("川崎市立川中島中学校", "長野市立川中島中学校", "junior_high_school"), true);
  assert.equal(isDistinctJuniorHighSchoolConflict("出雲市立河南中", "出雲市立河南中学校", "junior_high_school"), false);
  assert.equal(isDistinctJuniorHighSchoolConflict("河南中", "出雲市立河南中学校", "junior_high_school"), false);

  // Unsafe bare aliases on municipality-prefixed JHS orgs
  assert.equal(isUnsafeJuniorHighSchoolAlias("出雲市立河南中学校", "河南中", "junior_high_school"), true);
  assert.equal(isUnsafeJuniorHighSchoolAlias("会津美里町立高田中学校", "高田中学校", "junior_high_school"), true);
  assert.equal(isUnsafeJuniorHighSchoolAlias("吉田町立吉田中学校", "吉田中", "junior_high_school"), true);
  assert.equal(isUnsafeJuniorHighSchoolAlias("出水市立出水中学校", "出水中学校", "junior_high_school"), true);
  assert.equal(isUnsafeJuniorHighSchoolAlias("守山市立守山中学校", "市立守山", "junior_high_school"), true);
  assert.equal(isUnsafeJuniorHighSchoolAlias("南砺市立平中学校", "平中", "junior_high_school"), true);
  assert.equal(isUnsafeJuniorHighSchoolAlias("嬉野市立吉田中学校", "吉田町立吉田中学校", "junior_high_school"), true);
  assert.equal(isUnsafeJuniorHighSchoolAlias("塩尻広陵中学校", "広陵中学校", "junior_high_school"), true);

  // Safe qualified aliases remain allowed
  assert.equal(isUnsafeJuniorHighSchoolAlias("出雲市立河南中学校", "出雲市立河南中", "junior_high_school"), false);
  assert.equal(isUnsafeJuniorHighSchoolAlias("十日町市立吉田中学校", "十日町吉田中", "junior_high_school"), false);
  assert.equal(isUnsafeJuniorHighSchoolAlias("盛岡市立河南中学校", "盛岡河南中学校", "junior_high_school"), false);
  assert.equal(isUnsafeJuniorHighSchoolAlias("吉川市立南中学校", "吉川南中学校", "junior_high_school"), false);
  assert.equal(isUnsafeJuniorHighSchoolAlias("あきる野市立西中学校", "あきる野西中学校", "junior_high_school"), false);
  assert.equal(isUnsafeJuniorHighSchoolAlias("金沢学院大学附属中学校", "金沢学院中", "junior_high_school"), false);
  assert.equal(isUnsafeJuniorHighSchoolAlias("高田高校", "高田高", "high_school"), false);

  assert.deepEqual(
    safeOrganizationAliases({
      nameJa: "出雲市立河南中学校",
      type: "junior_high_school",
      aliases: ["河南中", "河南中学校", "出雲河南中"],
    }),
    ["出雲河南中"],
  );

  assert.equal(canonicalPrefectureLabel("岩手県"), "岩手");
  assert.equal(canonicalPrefectureLabel("学連"), undefined);
  assert.equal(hasPrefectureConflict(["岩手"], "島根県"), true);
  assert.equal(hasPrefectureConflict(["島根"], "島根県"), false);
  assert.equal(hasPrefectureConflict(["学連"], "島根県"), false);
});
