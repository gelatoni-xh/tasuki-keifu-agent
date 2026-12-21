import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeOrganizations, normalizePeople, governMemberships, verifyFacts } from "../agents.js";
import { mapWithConcurrency } from "../config.js";
import {
  CONTRACT_VERSION,
  emptyMetrics,
  manifestSchema,
  type BatchInput,
  type Context,
} from "../contracts.js";
import { buildCrossCheckInput } from "../cross-check-input.js";
import { buildBatchGraph } from "../graph.js";
import {
  boundOrganizationResearchRequest,
  boundPersonResearchRequest,
  chunkBatchRequests,
  chunkCrossCheckBatchInputs,
  crossCheck,
  DEEP_PERSON_RESEARCH_MAX_CHARS,
  deepResearch,
  initialNormalization,
  lightBatch,
  NORMALIZATION_POLICY_VERSION,
  shouldSkipNormalizationCrossCheck,
} from "../normalization.js";
import type { Researcher, ResearchRequest } from "../research.js";
import { resolutionFileSchema } from "../resolver.js";
import {
  expectedOrganizationTypesForCompetition,
  inferOrganizationTypeFromName,
  isForeignNameMatch,
  isLightweightTypoRecallMatch,
  isOrganizationAbbreviationRecallMatch,
  isOrganizationNameCompatibleWithType,
  isStrictPersonNameMatch,
  normalizeOrganizationName,
  organizationAbbreviationLikePattern,
  planMembershipDeduplication,
} from "../rules.js";
import { DirectoryPayloadStore, InlinePayloadStore } from "../storage.js";

function baseBatch(): BatchInput {
  return manifestSchema.parse({
    version: CONTRACT_VERSION,
    requestKey: "wave3-test",
    eventEditionId: "ed-1",
    mode: "dry_run",
    batches: [
      {
        unitType: "group",
        unitKey: "1",
        sequence: 0,
        sourceId: "src-1",
        raceSlug: "wave3-race-1",
        organizations: [{ key: "o1", name: "青山学院大学", type: "university" }],
        rows: [
          {
            key: "r1",
            sourceKey: "athlete-1",
            name: "試験太郎",
            organizationKey: "o1",
            mark: "28:30.00",
            memberships: [],
            pbs: [],
          },
        ],
      },
    ],
  }).batches[0];
}

function baseContext(): Context {
  return {
    raceId: "race-1",
    editionId: "ed-1",
    raceDate: "2026-11-01",
    source: { id: "src-1", reliability: 4 },
    sources: [{ id: "src-1", reliability: 4 }],
    organizations: [
      {
        id: "org-agu",
        slug: "aoyama-gakuin-university",
        nameJa: "青山学院大学",
        type: "university",
        aliases: ["青学大"],
      },
      {
        id: "org-kao",
        slug: "kao",
        nameJa: "花王",
        type: "corporate_team",
        aliases: ["Kao"],
      },
      {
        id: "org-club-existing",
        slug: "tokyo-rc",
        nameJa: "東京RC",
        type: "club",
      },
    ],
    people: [{ id: "p-1", slug: "taro", displayNameJa: "試験太郎" }],
    memberships: [],
    pbs: [],
    sourceMappings: [
      { sourceId: "src-1", entityType: "person", sourceKey: "athlete-1", personId: "p-1" },
    ],
  };
}

test("#20 unknown organization uniquely matching formal org reuses it and generates membership; unmatched/ambiguous/club stay snapshot-only", async () => {
  const data = baseBatch();
  data.organizations = [
    { key: "u_match", name: "青学大", type: "unknown" },
    { key: "u_nomatch", name: "市民ランニングクラブ", type: "unknown" },
    { key: "u_club_only", name: "東京RC", type: "unknown" },
    { key: "u_ambig", name: "重複大学", type: "unknown" },
    { key: "explicit_club", name: "花王", type: "club" },
  ];
  data.rows = [
    { key: "r_match", sourceKey: "athlete-1", name: "試験太郎", organizationKey: "u_match", mark: "28:10.00", memberships: [], pbs: [] },
    { key: "r_nomatch", name: "未登録一郎", organizationKey: "u_nomatch", mark: "29:10.00", memberships: [], pbs: [] },
    { key: "r_club_only", name: "未登録二郎", organizationKey: "u_club_only", mark: "29:20.00", memberships: [], pbs: [] },
    { key: "r_ambig", name: "未登録三郎", organizationKey: "u_ambig", mark: "29:30.00", memberships: [], pbs: [] },
    { key: "r_explicit_club", name: "未登録四郎", organizationKey: "explicit_club", mark: "29:40.00", memberships: [], pbs: [] },
  ];
  const ctx = baseContext();
  ctx.organizations.push(
    { id: "dup-u1", slug: "dup-1", nameJa: "重複大学", type: "university" },
    { id: "dup-u2", slug: "dup-2", nameJa: "重複大学", type: "university" },
  );

  let llmCalls = 0;
  const result = await buildBatchGraph({
    loadContext: async () => ctx,
    research: async () => {
      llmCalls++;
      throw new Error("Should not call LLM for unknown org formal lookup or clean rule rows");
    },
  }).invoke({ batchId: "wave3-unknown-org", input: data, mode: "dry_run" });

  assert.equal(llmCalls, 0);
  assert.equal(result.resolution.organizationMap.u_match, "org-agu");
  assert.equal(result.resolution.organizationMap.u_nomatch, undefined);
  assert.equal(result.resolution.organizationMap.u_club_only, undefined);
  assert.equal(result.resolution.organizationMap.u_ambig, undefined);
  assert.equal(result.resolution.organizationMap.explicit_club, undefined);

  // Formal reused org generates race_result with organizationId AND implicit university membership!
  const matchedResult = result.plan.changes.find(
    (c) => c.operation.kind === "race_result" && c.operation.row.key === "r_match",
  );
  assert.ok(matchedResult && matchedResult.operation.kind === "race_result");
  assert.equal(matchedResult.operation.organizationId, "org-agu");
  assert.ok(
    result.plan.changes.some(
      (c) =>
        c.operation.kind === "membership" &&
        c.operation.membership.personId === "p-1" &&
        c.operation.membership.organizationId === "org-agu",
    ),
    "reused formal org from unknown input must trigger implicit membership",
  );

  // Snapshot-only orgs keep organizationNameSnapshot and never create organizations or memberships.
  assert.equal(result.plan.changes.some((c) => c.operation.kind === "create_organization"), false);
  for (const [rowKey, expectedName] of [
    ["r_nomatch", "市民ランニングクラブ"],
    ["r_club_only", "東京RC"],
    ["r_ambig", "重複大学"],
    ["r_explicit_club", "花王"],
  ] as const) {
    const rr = result.plan.changes.find(
      (c) => c.operation.kind === "race_result" && c.operation.row.key === rowKey,
    );
    assert.ok(rr && rr.operation.kind === "race_result");
    assert.equal(rr.operation.organizationId, undefined);
    assert.equal(rr.operation.organizationNameSnapshot, expectedName);
  }
});

test("#21 zero-dispute rule-only batch skips normalization_cross_check LLM completely; disputes still invoke it", async () => {
  const data = baseBatch();
  const ctx = baseContext();
  const calls: ResearchRequest[] = [];
  const res = await buildBatchGraph({
    loadContext: async () => ctx,
    research: async (req) => {
      calls.push(req);
      if (req.kind === "normalization_cross_check") {
        return { crossAnswer: { issues: [] }, evidence: [] };
      }
      throw new Error(`Unexpected research call: ${req.kind}`);
    },
  }).invoke({ batchId: "wave3-skip-cc", input: data, mode: "dry_run" });

  assert.equal(calls.length, 0, "clean rule-only batch should skip normalization_cross_check LLM");
  assert.equal(res.resolution.metrics.normalizationPolicyVersion, NORMALIZATION_POLICY_VERSION);
  const ccStage = res.resolution.metrics.normalizationStages?.find(
    (s) => s.stage === "normalization_cross_check",
  );
  assert.ok(ccStage);
  assert.equal(ccStage.remainingCount, 0);
  assert.equal(ccStage.durationMs, 0);

  // Adding a same-race duplicate mapping must disable the skip and run cross-check.
  const dupData = baseBatch();
  dupData.rows.push({
    key: "r2",
    sourceKey: "athlete-1-dup",
    name: "試験太郎",
    organizationKey: "o1",
    mark: "28:40.00",
    memberships: [],
    pbs: [],
  });
  const dupCtx = baseContext();
  dupCtx.sourceMappings.push({
    sourceId: "src-1",
    entityType: "person",
    sourceKey: "athlete-1-dup",
    personId: "p-1",
  });
  const dupCalls: ResearchRequest[] = [];
  await buildBatchGraph({
    loadContext: async () => dupCtx,
    research: async (req) => {
      dupCalls.push(req);
      return { crossAnswer: { issues: [] }, evidence: [] };
    },
  }).invoke({ batchId: "wave3-dup-cc", input: dupData, mode: "dry_run" });
  assert.equal(
    dupCalls.filter((c) => c.kind === "normalization_cross_check").length,
    1,
    "same-race duplicate must still run cross-check",
  );

  // Verify shouldSkipNormalizationCrossCheck returns false when create_organization is present.
  const state = initialNormalization();
  assert.equal(
    shouldSkipNormalizationCrossCheck(data, state, {
      organizationMap: { o1: "gov_new" },
      personMap: { r1: "p-1" },
      findings: [],
      changes: [
        {
          key: "org:new",
          idempotencyKey: "k",
          operation: {
            kind: "create_organization",
            entity: { id: "gov_new", slug: "new", nameJa: "新設大学", type: "university" },
          },
          expectedVersions: {},
          reason: "new",
          evidence: [],
          agentKey: "normalization",
        },
      ],
      metrics: emptyMetrics(),
    }),
    false,
  );
});

test("#21 mapWithConcurrency, deepResearch, and membership research run concurrently with bounded concurrency and deterministic ordering", async () => {
  let active = 0;
  let peak = 0;
  const output = await mapWithConcurrency([10, 20, 30, 40, 50], 2, async (item, idx) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, idx % 2 === 0 ? 25 : 10));
    active--;
    return item * 2;
  });
  assert.deepEqual(output, [20, 40, 60, 80, 100]);
  assert.equal(peak, 2);

  // deepResearch concurrency check
  let deepActive = 0;
  let deepPeak = 0;
  const data = baseBatch();
  data.rows = [
    { key: "a", name: "同名太郎", organizationKey: "o1", memberships: [], pbs: [] },
    { key: "b", name: "同名二郎", organizationKey: "o1", memberships: [], pbs: [] },
    { key: "c", name: "同名三郎", organizationKey: "o1", memberships: [], pbs: [] },
  ];
  const ctx = baseContext();
  ctx.people = [
    { id: "pa1", slug: "pa1", displayNameJa: "同名太郎" },
    { id: "pa2", slug: "pa2", displayNameJa: "同名太郎" },
    { id: "pb1", slug: "pb1", displayNameJa: "同名二郎" },
    { id: "pb2", slug: "pb2", displayNameJa: "同名二郎" },
    { id: "pc1", slug: "pc1", displayNameJa: "同名三郎" },
    { id: "pc2", slug: "pc2", displayNameJa: "同名三郎" },
  ];
  const state = initialNormalization();
  for (const [k, ids] of [
    ["a", ["pa1", "pa2"]],
    ["b", ["pb1", "pb2"]],
    ["c", ["pc1", "pc2"]],
  ] as const) {
    state.requests[`person_identity:${k}`] = {
      kind: "person_identity",
      subjectRef: k,
      question: "判断身份",
      context: {
        row: { key: k },
        candidates: ids.map((id) => ({ id })),
      },
      allowedIds: [...ids],
      allowNetwork: true,
      providedEvidence: [],
    };
  }
  const deepRes = await deepResearch(
    state,
    { organizationMap: { o1: "org-agu" }, personMap: {}, findings: [], changes: [], metrics: emptyMetrics() },
    async (req) => {
      deepActive++;
      deepPeak = Math.max(deepPeak, deepActive);
      await new Promise((resolve) => setTimeout(resolve, 20));
      deepActive--;
      return {
        answer: {
          verdict: "match",
          targetId: req.allowedIds[0],
          duplicateIds: [],
          reason: "官网确认",
          evidence: [{ url: `https://example.org/${req.subjectRef}`, quote: "确认" }],
          corrections: [],
          split: null,
        },
        evidence: [{ url: `https://example.org/${req.subjectRef}`, quote: "确认" }],
      };
    },
    2,
  );
  assert.equal(deepPeak, 2, "deepResearch should execute up to concurrency=2 in parallel");
  assert.equal(deepRes.decisions["person_identity:a"]?.answer?.targetId, "pa1");
  assert.equal(deepRes.decisions["person_identity:b"]?.answer?.targetId, "pb1");
  assert.equal(deepRes.decisions["person_identity:c"]?.answer?.targetId, "pc1");

  // governMemberships conflict research concurrency check
  let memActive = 0;
  let memPeak = 0;
  const memData = baseBatch();
  memData.rows = [
    { key: "m1", name: "履历一", organizationKey: "o1", grade: 1, memberships: [{ organizationKey: "o1", type: "enrolled", startDate: "2026-04-01", endState: "unknown" }], pbs: [] },
    { key: "m2", name: "履历二", organizationKey: "o1", grade: 1, memberships: [{ organizationKey: "o1", type: "enrolled", startDate: "2026-04-01", endState: "unknown" }], pbs: [] },
  ];
  const memCtx = baseContext();
  memCtx.people = [
    { id: "pm1", slug: "pm1", displayNameJa: "履历一" },
    { id: "pm2", slug: "pm2", displayNameJa: "履历二" },
  ];
  memCtx.memberships = [
    { id: "ex1", personId: "pm1", organizationId: "org-agu", organizationType: "university", type: "enrolled", startDate: "2023-04-01", startBasis: "source", endBasis: "unknown", endState: "unknown" },
    { id: "ex2", personId: "pm2", organizationId: "org-agu", organizationType: "university", type: "enrolled", startDate: "2023-04-01", startBasis: "source", endBasis: "unknown", endState: "unknown" },
  ];
  const memOut = await governMemberships(
    "b-mem",
    memData,
    memCtx,
    { organizationMap: { o1: "org-agu" }, personMap: { m1: "pm1", m2: "pm2" }, findings: [], changes: [], metrics: emptyMetrics() },
    async (req) => {
      memActive++;
      memPeak = Math.max(memPeak, memActive);
      await new Promise((resolve) => setTimeout(resolve, 20));
      memActive--;
      return {
        answer: {
          verdict: "keep_membership" as const,
          targetId: null,
          duplicateIds: [],
          reason: `确认保持 ${req.subjectRef}`,
          evidence: [{ url: "https://example.org/roster", quote: "在籍" }],
          corrections: [],
          split: null,
        },
        evidence: [{ url: "https://example.org/roster", quote: "在籍" }],
      };
    },
    2,
  );
  assert.equal(memPeak, 2, "membership conflict research should run concurrently up to concurrency=2");
  assert.equal(memOut.findings.filter((f) => f.status === "unresolved").length, 0);
});

test("#22 InlinePayloadStore round-trips gzip without disk; DirectoryPayloadStore prefers DB gzip and falls back to disk", async () => {
  const data = baseBatch();
  const inline = new InlinePayloadStore();
  const stored = await inline.put(data);
  assert.ok(stored.gzip.byteLength > 0);
  const decoded = await inline.get(stored.ref, stored.hash, stored.gzip);
  assert.deepEqual(decoded, data);
  await assert.rejects(() => inline.get(stored.ref, "0".repeat(64), stored.gzip), /hash mismatch/);
  await assert.rejects(() => inline.get(stored.ref, stored.hash, null), /GOVERNANCE_PAYLOAD_DIR/);

  const dir = await mkdtemp(path.join(os.tmpdir(), "wave3-payload-test-"));
  try {
    const dirStore = new DirectoryPayloadStore(dir);
    // DB-first: even though file does not exist in `dir`, passing gzip succeeds.
    const fromDb = await dirStore.get(stored.ref, stored.hash, stored.gzip);
    assert.deepEqual(fromDb, data);
    // Disk fallback: store on disk, then read with payloadGzip = null.
    const written = await dirStore.put(data);
    const fromDisk = await dirStore.get(written.ref, written.hash, null);
    assert.deepEqual(fromDisk, data);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("#23 batch chunking splits large lightBatch and crossCheck inputs without losing items or splitting orgs", async () => {
  const ctx = baseContext();
  const requests: ResearchRequest[] = Array.from({ length: 45 }, (_, i) => ({
    kind: "person_identity",
    subjectRef: `r${i}`,
    question: "判断身份",
    context: { row: { key: `r${i}`, name: `選手${i}` } },
    allowedIds: [`p${i}`],
    allowNetwork: false,
    providedEvidence: [{ sourceId: "src-1", sourceKey: `r${i}` }],
  }));
  const chunks = chunkBatchRequests(requests, ctx, { maxItems: 20 });
  assert.deepEqual(
    chunks.map((c) => c.length),
    [20, 20, 5],
  );

  // lightBatch executes across multiple chunks and merges all 45 item decisions.
  const state = initialNormalization();
  for (const r of requests) {
    state.requests[`person_identity:${r.subjectRef}`] = r;
  }
  const chunkSizes: number[] = [];
  const fakeResearch: Researcher = async (req) => {
    const items = (
      req.context as {
        items: Array<{ itemKey: string; allowedIds: string[]; evidence: Array<{ key: string }> }>;
      }
    ).items;
    chunkSizes.push(items.length);
    return {
      batchAnswer: {
        items: items.map((item) => ({
          itemKey: item.itemKey,
          verdict: "distinct" as const,
          targetId: null,
          evidenceRefs: item.evidence.map((e) => e.key),
          reason: "独立选手",
          personAssessments: item.allowedIds.map((candidateId) => ({
            candidateId,
            nameRelation: "different" as const,
            samePersonPlausibility: "low" as const,
            reason: "不同选手",
          })),
        })),
      },
      evidence: [],
    };
  };
  const updated = await lightBatch(
    "person",
    state,
    { organizationMap: {}, personMap: {}, findings: [], changes: [], metrics: emptyMetrics() },
    ctx,
    fakeResearch,
    { maxItems: 20 },
  );
  assert.deepEqual(chunkSizes, [20, 20, 5]);
  assert.equal(Object.keys(updated.decisions).length, 45);

  // chunkCrossCheckBatchInputs groups by organizationKey so same-org rows stay together.
  const largeBatch = baseBatch();
  largeBatch.organizations = [
    { key: "orgA", name: "大学A", type: "university" },
    { key: "orgB", name: "大学B", type: "university" },
    { key: "orgC", name: "大学C", type: "university" },
  ];
  largeBatch.rows = [
    ...Array.from({ length: 30 }, (_, i) => ({ key: `a${i}`, name: `A${i}`, organizationKey: "orgA", memberships: [], pbs: [] })),
    ...Array.from({ length: 30 }, (_, i) => ({ key: `b${i}`, name: `B${i}`, organizationKey: "orgB", memberships: [], pbs: [] })),
    ...Array.from({ length: 30 }, (_, i) => ({ key: `c${i}`, name: `C${i}`, organizationKey: "orgC", memberships: [], pbs: [] })),
  ];
  const resolution = {
    organizationMap: { orgA: "org-agu", orgB: "org-kao", orgC: "org-agu" },
    personMap: Object.fromEntries(largeBatch.rows.map((r) => [r.key, `p-${r.key}`])),
    findings: [],
    changes: [],
    metrics: emptyMetrics(),
  };
  const ccChunks = chunkCrossCheckBatchInputs(largeBatch, ctx, initialNormalization(), resolution, { maxRows: 60 });
  assert.equal(ccChunks.length, 2);
  assert.equal(ccChunks[0].rows.length, 60);
  assert.equal(ccChunks[1].rows.length, 30);
  assert.deepEqual(
    ccChunks[0].organizations.map((o) => o.key).sort(),
    ["orgA", "orgB"],
  );
  assert.deepEqual(
    ccChunks[1].organizations.map((o) => o.key),
    ["orgC"],
  );
});

test("buildCrossCheckInput scopes catalog to chunk rows/orgs so byte-based chunking packs cleanly without duplicating full batch", () => {
  const batch = baseBatch();
  const teamNames = [
    "トヨタ自動車", "ヤクルト", "富士通", "旭化成",
    "安川電機", "大塚製薬", "大阪ガス", "戸上電機製作所",
    "ロジスティード", "コモディイイダ", "SUBARU", "NTN",
  ];
  const orgCount = teamNames.length;
  batch.organizations = teamNames.map((name, i) => ({
    key: `org:${i}`,
    name,
    type: "corporate_team" as const,
  }));
  batch.rows = Array.from({ length: orgCount }, (_, i) => ({
    key: `row:${i}`,
    name: `選手${String.fromCharCode(65 + i)}`,
    organizationKey: `org:${i}`,
    memberships: [],
    pbs: [],
  }));

  const ctx = baseContext();
  ctx.organizations = batch.organizations.map((o, i) => ({
    id: `db-org-${i}`,
    slug: `db-org-${i}`,
    nameJa: o.name,
    type: "corporate_team" as const,
  }));
  ctx.people = batch.rows.map((r, i) => ({
    id: `db-person-${i}`,
    slug: `db-person-${i}`,
    displayNameJa: r.name,
  }));
  ctx.memberships = batch.rows.map((_, i) => ({
    id: `mem-${i}`,
    personId: `db-person-${i}`,
    organizationId: `db-org-${i}`,
    type: "affiliated" as const,
    organizationType: "corporate_team" as const,
    startBasis: "unknown" as const,
    endBasis: "unknown" as const,
    endState: "unknown" as const,
  }));
  // Add substantial per-person history so the full 12-org catalog exceeds maxBytes while each org stays small.
  ctx.historicalResults = batch.rows.flatMap((_, i) =>
    Array.from({ length: 10 }, (_, j) => ({
      id: `res-${i}-${j}`,
      personId: `db-person-${i}`,
      organizationId: `db-org-${i}`,
      organizationName: batch.organizations[i].name,
      raceId: `race-${j}`,
      raceSlug: `japanese-championships-10000m-${100 + j}-men-final`,
      raceName: `第${100 + j}回大会 男子10000m 決勝`,
      raceDate: `202${j % 6}-12-05`,
      mark: "28:00.00",
      isStarter: true,
      sourceId: "s1",
    })),
  );
  ctx.historicalReferences = batch.rows.flatMap((_, i) =>
    Array.from({ length: 6 }, (_, j) => ({
      id: `ref-${i}-${j}`,
      personId: `db-person-${i}`,
      sourceId: `src-${j}`,
      sourceKey: `race-${j}:row:${i}`,
      entityType: "governance_person_observation",
      sourceUrl: `https://example.com/results/${j}#row-${i}`,
    })),
  );
  ctx.sourceMappings = batch.rows.map((_, i) => ({
    sourceId: "s1",
    entityType: "person" as const,
    sourceKey: `r1:row:${i}`,
    personId: `db-person-${i}`,
  }));

  const state = initialNormalization();
  state.requests["person_identity:row:5"] = {
    kind: "person_identity",
    subjectRef: "row:5",
    question: "identity",
    context: {},
    allowedIds: ["db-person-5"],
    providedEvidence: [{ sourceId: "s1" }],
  };
  const metrics = emptyMetrics();
  metrics.normalizationWarnings = [
    {
      itemKey: "person_identity:row:5",
      code: "person_match_missing_independent_evidence",
      ignoredTargetId: "db-person-5",
    },
  ];
  const resolution = {
    organizationMap: Object.fromEntries(batch.organizations.map((o, i) => [o.key, `db-org-${i}`])),
    personMap: Object.fromEntries(batch.rows.map((r, i) => [r.key, `db-person-${i}`])),
    findings: [],
    changes: [],
    metrics,
  };

  const fullPayload = buildCrossCheckInput(batch, ctx, state, resolution);
  const fullBytes = Buffer.byteLength(JSON.stringify(fullPayload), "utf8");
  const maxBytes = Math.floor(fullBytes / 3);
  const chunks = chunkCrossCheckBatchInputs(batch, ctx, state, resolution, { maxRows: 60, maxBytes });

  // Without chunk scoping, every single org exceeded maxBytes and exploded to 12 chunks.
  assert.ok(chunks.length >= 3 && chunks.length <= 5, `expected 3..5 chunks, got ${chunks.length}`);
  assert.deepEqual(
    chunks.flatMap((c) => c.rows.map((r) => r.key)).sort(),
    batch.rows.map((r) => r.key).sort(),
  );

  let totalChunkBytes = 0;
  let requestHits = 0;
  let warningHits = 0;
  for (const chunk of chunks) {
    const scoped = buildCrossCheckInput(chunk, ctx, state, resolution);
    const bytes = Buffer.byteLength(JSON.stringify(scoped), "utf8");
    totalChunkBytes += bytes;
    assert.ok(bytes <= maxBytes, `chunk bytes ${bytes} exceeded maxBytes ${maxBytes}`);
    const expectedPeople = new Set(chunk.rows.map((r) => resolution.personMap[r.key]));
    const expectedOrgs = new Set(chunk.organizations.map((o) => resolution.organizationMap[o.key]));
    assert.deepEqual(new Set(scoped.catalog.people.map((p) => p.id)), expectedPeople);
    assert.deepEqual(new Set(scoped.catalog.organizations.map((o) => o.id)), expectedOrgs);
    const ownsRow5 = chunk.rows.some((r) => r.key === "row:5");
    assert.equal(scoped.items.length, ownsRow5 ? 1 : 0);
    assert.equal(scoped.validationWarnings.length, ownsRow5 ? 1 : 0);
    requestHits += scoped.items.length;
    warningHits += scoped.validationWarnings.length;
  }
  assert.equal(requestHits, 1);
  assert.equal(warningHits, 1);
  // Total serialized size across all chunks stays close to 1x full payload (not 12x).
  assert.ok(totalChunkBytes < fullBytes * 1.5, `totalChunkBytes ${totalChunkBytes} too large vs fullBytes ${fullBytes}`);
});

test("#23 foreign-name Katakana↔Latin and kanji typo recall expand candidates without loosening strict auto-match", async () => {
  assert.equal(isForeignNameMatch("Alexander MUTISO", "アレクサンダー・ムティソ"), true);
  assert.equal(isForeignNameMatch("ガユ・サミュエル", "サミュエル・ガユ"), true);
  assert.equal(isForeignNameMatch("KISAISA LEDAMA", "キサイサ レダマ"), true);
  assert.equal(isForeignNameMatch("Alexander MUTISO", "Samuel GAYU"), false);
  assert.equal(isForeignNameMatch("吉田悠騎", "吉田悠基"), false);

  assert.equal(isLightweightTypoRecallMatch("吉田悠騎", "吉田悠基"), true);
  assert.equal(isLightweightTypoRecallMatch("佐藤大", "佐藤大樹"), true);
  assert.equal(isLightweightTypoRecallMatch("佐藤翔", "佐藤健"), false);
  assert.equal(isLightweightTypoRecallMatch("選手a", "選手b"), false);
  assert.equal(isLightweightTypoRecallMatch("吉田悠騎", "吉田悠騎"), false);

  assert.equal(
    isStrictPersonNameMatch({ name: "Alexander MUTISO" }, { displayNameJa: "アレクサンダー・ムティソ" }),
    false,
  );
  assert.equal(
    isStrictPersonNameMatch({ name: "吉田悠騎" }, { displayNameJa: "吉田悠基" }),
    false,
  );

  // Verify normalizePeople recalls both into triage and NEVER auto-matches them as deterministic rules!
  const data = baseBatch();
  data.organizations = [{ key: "o1", name: "青山学院大学", type: "university" }];
  data.rows = [
    { key: "foreign", name: "Alexander MUTISO", organizationKey: "o1", memberships: [], pbs: [] },
    { key: "typo", name: "吉田悠騎", organizationKey: "o1", memberships: [], pbs: [] },
  ];
  const ctx = baseContext();
  ctx.people = [
    { id: "p-mutiso", slug: "mutiso", displayNameJa: "アレクサンダー・ムティソ" },
    { id: "p-yoshida", slug: "yoshida", displayNameJa: "吉田悠基" },
  ];
  ctx.memberships = [
    { id: "m-mutiso", personId: "p-mutiso", organizationId: "org-agu", organizationType: "university", type: "enrolled", startBasis: "unknown", endBasis: "unknown", endState: "unknown" },
    { id: "m-yoshida", personId: "p-yoshida", organizationId: "org-agu", organizationType: "university", type: "enrolled", startBasis: "unknown", endBasis: "unknown", endState: "unknown" },
  ];
  const seen = new Map<string, string[]>();
  const res = await normalizePeople(
    "b-recall",
    data,
    ctx,
    { organizationMap: { o1: "org-agu" }, personMap: {}, findings: [], changes: [], metrics: emptyMetrics() },
    async (req) => {
      seen.set(req.subjectRef, req.allowedIds);
      return { stopReason: "pending_normalization", evidence: [] };
    },
    true,
  );
  assert.deepEqual(seen.get("foreign"), ["p-mutiso"]);
  assert.deepEqual(seen.get("typo"), ["p-yoshida"]);
  assert.ok(res.findings.some((f) => f.subjectRef === "foreign" && f.status === "unresolved"));
  assert.ok(res.findings.some((f) => f.subjectRef === "typo" && f.status === "unresolved"));
});

test("#18 resolutionFileSchema validates all 5 decision types and rejects invalid shapes", () => {
  const valid = resolutionFileSchema.parse({
    version: "governance-resolution/1",
    actorId: "operator-test",
    decisions: [
      {
        kind: "merge_person",
        canonicalId: "p1",
        duplicateId: "p2",
        reason: "官网确认同人",
        evidence: [{ url: "https://example.org/p1", quote: "同人" }],
        profilePatch: { displayNameEn: "Taro Test", birthDate: "2002-05-01" },
      },
      {
        kind: "merge_organization",
        canonicalId: "o1",
        duplicateId: "o2",
        reason: "学校更名合并",
        evidence: [{ quote: "旧校名" }],
      },
      {
        kind: "bind_race_result_person",
        personId: "p1",
        raceId: "r1",
        sourceId: "s1",
        row: { key: "row-1", mark: "28:15.00", rank: 1 },
        reason: "人工确认身份后补录成绩",
      },
      {
        kind: "bind_race_result_organization",
        raceResultIds: ["rr-1"],
        organizationId: "o1",
        reason: "确认正式所属",
      },
      {
        kind: "dedupe_membership",
        canonicalMembershipId: "m1",
        duplicateMembershipId: "m2",
        reason: "折叠同人同组织重复履历",
        findingIds: ["11111111-1111-4111-8111-111111111111"],
      },
      {
        kind: "resolve_finding",
        findingIds: ["11111111-1111-4111-8111-111111111111"],
        resolutionStatus: "ignored",
        reason: "确认无需处理",
      },
    ],
  });
  assert.equal(valid.decisions.length, 6);

  assert.throws(() =>
    resolutionFileSchema.parse({
      version: "governance-resolution/1",
      decisions: [
        {
          kind: "dedupe_membership",
          canonicalMembershipId: "m1",
          duplicateMembershipId: "m1",
          reason: "自折叠非法",
        },
      ],
    }),
  );

  assert.throws(() =>
    resolutionFileSchema.parse({
      version: "governance-resolution/1",
      decisions: [
        {
          kind: "merge_person",
          canonicalId: "p1",
          duplicateId: "p2",
          reason: "缺证据",
          evidence: [],
        },
      ],
    }),
  );
  assert.throws(() =>
    resolutionFileSchema.parse({
      version: "governance-resolution/1",
      decisions: [
        {
          kind: "bind_race_result_person",
          personId: "p1",
          reason: "缺少 raceResultId 或完整 row",
        },
      ],
    }),
  );
});

test("school abbreviation recall surfaces Japanese university/high-school candidates without auto-matching, and create_person preserves kana/roman", async () => {
  assert.equal(isOrganizationAbbreviationRecallMatch("明大", "明治大学", "university"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("立大", "立教大学", "university"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("拓大", "拓殖大学", "university"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("東国大", "東京国際大学", "university"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("流経大", "流通経済大学", "university"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("専大", "専修大学", "university"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("市船橋", "市立船橋高校", "high_school"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("四学香川西", "四国学院大学香川西高校", "high_school"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("東海大", "明治大学", "university"), false);
  assert.equal(isOrganizationAbbreviationRecallMatch("明大", "明大", "university"), false);
  assert.equal(isOrganizationAbbreviationRecallMatch("SGH", "SGホールディングス", "corporate_team"), false);

  assert.equal(organizationAbbreviationLikePattern("東国大", "university"), "東%国%大%");
  assert.equal(organizationAbbreviationLikePattern("明大", "university"), "明%大%");
  assert.equal(organizationAbbreviationLikePattern("SGH", "corporate_team"), undefined);

  const batch = baseBatch();
  batch.organizations = [
    { key: "org:明大", name: "明大", type: "university" },
    { key: "org:立大", name: "立大", type: "university" },
    { key: "org:東国大", name: "東国大", type: "university" },
  ];
  batch.rows = [
    {
      key: "new-runner",
      name: "新入 太郎",
      kana: "シンニュウ タロウ",
      roman: "SHINNYU Taro",
      birthDate: "2007-04-10",
      organizationKey: "org:明大",
      memberships: [],
      pbs: [],
    },
  ];
  const ctx = baseContext();
  ctx.organizations = [
    { id: "org-meiji", slug: "meiji", nameJa: "明治大学", type: "university" },
    { id: "org-rikkyo", slug: "rikkyo", nameJa: "立教大学", type: "university" },
    { id: "org-tiu", slug: "tiu", nameJa: "東京国際大学", type: "university" },
  ];
  ctx.people = [];

  const captured: Array<{ subjectRef: string; allowedIds: string[] }> = [];
  const captureResearch: Researcher = async (req) => {
    captured.push({ subjectRef: req.subjectRef, allowedIds: [...req.allowedIds] });
    return { evidence: [] };
  };
  const orgRes = await normalizeOrganizations("b1", batch, ctx, captureResearch, true);
  assert.deepEqual(
    captured,
    [
      { subjectRef: "org:明大", allowedIds: ["org-meiji"] },
      { subjectRef: "org:立大", allowedIds: ["org-rikkyo"] },
      { subjectRef: "org:東国大", allowedIds: ["org-tiu"] },
    ],
  );
  // Abbreviation recall must NOT deterministically auto-match without LLM confirmation.
  assert.notEqual(orgRes.organizationMap["org:明大"], "org-meiji");

  const peopleRes = await normalizePeople("b1", batch, ctx, orgRes, captureResearch, true);
  const created = peopleRes.changes.find((c) => c.operation.kind === "create_person");
  assert.ok(created && created.operation.kind === "create_person");
  assert.equal(created.operation.entity.displayNameJa, "新入太郎");
  assert.equal(created.operation.entity.displayNameKana, "シンニュウ タロウ");
  assert.equal(created.operation.entity.displayNameRoman, "SHINNYU Taro");
  assert.equal(created.operation.entity.birthDate, "2007-04-10");
});

test("buildCrossCheckInput compacts raw fields, omits uncontested history, and crossCheck skips clean multi-chunks", async () => {
  const batch = baseBatch();
  batch.organizations = Array.from({ length: 8 }, (_, i) => ({
    key: `org:${i}`,
    name: `テスト大学${i}`,
    type: "university" as const,
  }));
  batch.rows = Array.from({ length: 16 }, (_, i) => ({
    key: `row:${i}`,
    name: `選手${i}`,
    organizationKey: `org:${Math.floor(i / 2)}`,
    memberships: [{ organizationKey: `org:${Math.floor(i / 2)}`, type: "enrolled" as const, endState: "unknown" as const }],
    pbs: [{ discipline: "m10000", mark: "29:00.00" }],
    mark: "29:10.00",
    rank: i + 1,
  }));
  const hugeObservations = Array.from({ length: 25 }, (_, j) => ({
    rowKey: `old-row-${j}`,
    raceDate: `2025-10-${String((j % 28) + 1).padStart(2, "0")}`,
    sourceId: `source-old-${j}`,
  }));
  const ctx = baseContext();
  ctx.organizations = batch.organizations.map((o, i) => ({
    id: `db-org-${i}`,
    slug: `org-${i}`,
    nameJa: o.name,
    type: "university" as const,
    aliases: [o.name, `略称大${i}`],
    ...({ description: "x".repeat(300), updatedAt: "2026-12-14T00:00:00Z" } as Record<string, unknown>),
  }));
  ctx.people = batch.rows.map((r, i) => ({
    id: `db-person-${i}`,
    slug: `person-${i}`,
    displayNameJa: r.name,
    aliases: [r.name],
    ...({ bio: "y".repeat(300), updatedAt: "2026-12-14T00:00:00Z" } as Record<string, unknown>),
  }));
  ctx.memberships = batch.rows.map((_, i) => ({
    id: `mem-${i}`,
    personId: `db-person-${i}`,
    organizationId: `db-org-${Math.floor(i / 2)}`,
    organizationType: "university" as const,
    type: "enrolled" as const,
    startDate: "2023-04-01",
    endDate: "2027-03-31",
    startBasis: "inferred" as const,
    endBasis: "inferred" as const,
    endState: "ongoing" as const,
    evidence: { kind: "university", raceObservations: hugeObservations },
    ...({ dateEvidence: { kind: "university", raceObservations: hugeObservations } } as Record<string, unknown>),
  }));
  ctx.historicalResults = batch.rows.flatMap((_, i) =>
    Array.from({ length: 10 }, (_, j) => ({
      id: `res-${i}-${j}`,
      personId: `db-person-${i}`,
      organizationId: `db-org-${Math.floor(i / 2)}`,
      organizationName: `テスト大学${Math.floor(i / 2)}`,
      raceId: `race-${j}`,
      raceSlug: `meet-${j}-10000m`,
      raceName: `第${j}回テスト競技会 男子10000m`,
      raceDate: `2025-0${(j % 9) + 1}-01`,
      isStarter: true,
      sourceId: "s1",
    })),
  );
  ctx.historicalReferences = batch.rows.flatMap((_, i) =>
    Array.from({ length: 8 }, (_, j) => ({
      id: `ref-${i}-${j}`,
      personId: `db-person-${i}`,
      sourceId: `src-${j}`,
      sourceKey: `meet-${j}:row:${i}`,
      entityType: "governance_person_observation",
      sourceUrl: `https://example.com/meet/${j}#row-${i}`,
    })),
  );

  const state = initialNormalization();
  // Only row:14 is disputed; row:2 has an identityRule citing res-2-0.
  state.requests["person_identity:row:14"] = {
    kind: "person_identity",
    subjectRef: "row:14",
    question: "identity",
    context: {},
    allowedIds: ["db-person-14"],
    providedEvidence: [{ sourceId: "s1" }],
  };
  const metrics = emptyMetrics();
  metrics.normalizationRuleMatches = [
    {
      subjectRef: "row:2",
      targetId: "db-person-2",
      rule: "exact_history_match",
      evidenceRefs: ["result:res-2-0"],
      weakerCandidateIds: [],
    },
  ];
  const resolution = {
    organizationMap: Object.fromEntries(batch.organizations.map((o, i) => [o.key, `db-org-${i}`])),
    personMap: Object.fromEntries(batch.rows.map((r, i) => [r.key, `db-person-${i}`])),
    findings: [],
    changes: [],
    metrics,
  };

  const payload = buildCrossCheckInput(batch, ctx, state, resolution);
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes("raceObservations"), "membership dateEvidence raceObservations must be stripped");
  assert.ok(!serialized.includes("xxxxxxxx"), "raw DB org columns must be stripped");
  assert.ok(!serialized.includes("yyyyyyyy"), "raw DB person columns must be stripped");
  const evKeys = new Set(payload.catalog.evidence.map((e) => e.key));
  assert.ok(evKeys.has("result:res-14-0"), "contested person keeps historical results");
  assert.ok(evKeys.has("reference:ref-14-0"), "contested person keeps source references");
  assert.ok(evKeys.has("result:res-2-0"), "cited rule match result must be retained");
  assert.ok(evKeys.has("membership:mem-2"), "uncontested person still retains compact membership");
  assert.ok(!evKeys.has("result:res-2-1"), "uncited historical results for uncontested person should be omitted");
  assert.ok(!evKeys.has("result:res-0-0"), "uncontested person historical results should be omitted");
  assert.ok(!evKeys.has("reference:ref-0-0"), "uncontested person source references should be omitted");
  assert.ok((payload.overview.historyOmittedForUncontestedCount ?? 0) >= 14);

  const calledSubjects: string[] = [];
  await crossCheck(
    batch,
    ctx,
    state,
    resolution,
    async (req) => {
      calledSubjects.push(req.subjectRef);
      return { crossAnswer: { issues: [] }, evidence: [] };
    },
    { maxRows: 4 },
  );
  assert.equal(calledSubjects.length, 1, `expected only the 1 disputed chunk to invoke LLM, got ${calledSubjects.join(",")}`);
});

test("boundPersonResearchRequest and boundOrganizationResearchRequest compact bloat and rank-truncate oversized candidates under 22KB", () => {
  const hugeObservations = Array.from({ length: 40 }, (_, j) => ({
    rowKey: `obs-${j}`,
    raceDate: "2025-10-01",
    sourceId: `source-very-long-identifier-${j}`,
  }));
  const nineCandidates = Array.from({ length: 9 }, (_, i) => ({
    id: `cand-${i}`,
    slug: `kojima-${i}`,
    displayNameJa: "小島大輝",
    aliases: ["小島大輝", "コジマダイキ"],
    ...({ bio: "z".repeat(400), updatedAt: "2026-12-14T00:00:00Z" } as Record<string, unknown>),
  }));
  const nineMemberships = nineCandidates.map((c, i) => ({
    id: `m-${i}`,
    personId: c.id,
    organizationId: i === 4 ? "org-josai" : `org-other-${i}`,
    organizationType: "university" as const,
    type: "enrolled" as const,
    startBasis: "inferred" as const,
    endBasis: "inferred" as const,
    endState: "ongoing" as const,
    evidence: { raceObservations: hugeObservations },
    ...({ dateEvidence: { raceObservations: hugeObservations } } as Record<string, unknown>),
  }));
  const rawNineReq = {
    kind: "person_identity" as const,
    subjectRef: "row-kojima",
    question: "确认同人或不同人",
    allowedIds: nineCandidates.map((c) => c.id),
    allowNetwork: true,
    context: {
      row: { key: "row-kojima", name: "小島大輝", organizationKey: "o1", memberships: [], pbs: [{ discipline: "m10000", mark: "30:16.02" }] },
      affiliation: { source: { key: "o1", name: "城西大", type: "university" }, organizationId: "org-josai", canonical: { id: "org-josai", slug: "josai", nameJa: "城西大学", type: "university", aliases: ["城西大"] } },
      candidates: nineCandidates,
      memberships: nineMemberships,
    },
  };
  assert.ok(JSON.stringify(rawNineReq).length > 24_000, "raw uncompacted 9-candidate request should exceed 24KB");
  const boundedNine = boundPersonResearchRequest(rawNineReq);
  assert.ok(JSON.stringify(boundedNine).length < 22_000, "compacted 9-candidate request should fit well under 22KB");
  assert.equal(boundedNine.allowedIds.length, 9, "all 9 candidates should be preserved after compaction");

  const sixtyCandidates = Array.from({ length: 60 }, (_, i) => ({
    id: `p-${i}`,
    slug: `p-${i}`,
    displayNameJa: i === 55 ? "佐藤翔太" : `佐藤翔太${i}`,
    displayNameKana: "サトウ ショウタ",
    birthDate: i === 58 ? "2000-01-01" : undefined,
    aliases: [`サトウショウタ${i}`, `SATO Shota ${i}`, `AliasExtraLongNameVariantForTesting${i}`],
  }));
  const sixtyMemberships = sixtyCandidates.flatMap((c, i) => [
    {
      id: `m-${i}-a`,
      personId: c.id,
      organizationId: i === 55 ? "org-target" : `org-a-${i}`,
      organizationType: "university" as const,
      type: "enrolled" as const,
      startDate: "2023-04-01",
      endDate: "2027-03-31",
      startBasis: "inferred" as const,
      endBasis: "inferred" as const,
      endState: "ongoing" as const,
    },
    {
      id: `m-${i}-b`,
      personId: c.id,
      organizationId: `org-b-${i}`,
      organizationType: "high_school" as const,
      type: "enrolled" as const,
      startDate: "2020-04-01",
      endDate: "2023-03-31",
      startBasis: "inferred" as const,
      endBasis: "inferred" as const,
      endState: "ended" as const,
    },
  ]);
  const rawSixtyReq = {
    kind: "person_identity" as const,
    subjectRef: "row-sato",
    question: "确认同人或不同人",
    allowedIds: sixtyCandidates.map((c) => c.id),
    allowNetwork: true,
    context: {
      row: { key: "row-sato", name: "佐藤翔太", birthDate: "2004-05-01", organizationKey: "o1", memberships: [], pbs: [] },
      affiliation: { source: { key: "o1", name: "青山学院大学", type: "university" }, organizationId: "org-target" },
      candidates: sixtyCandidates,
      memberships: sixtyMemberships,
      lightAssessment: {
        reason: "候选众多",
        assessments: sixtyCandidates.map((c, i) => ({
          candidateId: c.id,
          nameRelation: i === 55 ? "exact" : "different",
          samePersonPlausibility: i === 55 ? ("high" as const) : i === 50 ? ("medium" as const) : ("low" as const),
          reason: `评估原因说明文本-${i}-${"详情".repeat(12)}`,
        })),
      },
    },
  };
  const boundedSixty = boundPersonResearchRequest(rawSixtyReq);
  assert.ok(JSON.stringify(boundedSixty).length <= 22_000, "truncated request must fit under 22KB");
  assert.ok(boundedSixty.allowedIds.length < 60 && boundedSixty.allowedIds.length >= 5);
  assert.equal(boundedSixty.allowedIds[0], "p-55", "high-plausibility + exact name + same org candidate must rank #1");
  assert.ok(boundedSixty.allowedIds.includes("p-50"), "medium-plausibility candidate must be retained");
  assert.ok(boundedSixty.allowedIds.includes("p-58"), "explicit birthConflict candidate must be retained");
  const trunc = (boundedSixty.context as { candidateTruncation?: { totalCandidates: number; includedCandidates: number; omittedLowPriorityCount: number } }).candidateTruncation;
  assert.equal(trunc?.totalCandidates, 60);
  assert.equal(trunc?.includedCandidates, boundedSixty.allowedIds.length);
  assert.equal(trunc?.omittedLowPriorityCount, 60 - boundedSixty.allowedIds.length);

  const manyOrgs = Array.from({ length: 220 }, (_, i) => ({
    id: `o-${i}`,
    slug: `o-${i}`,
    nameJa: i === 180 ? "青山学院大学" : `関東地区大学陸上競技部テスト組織名称${i}`,
    type: "university" as const,
    aliases: [`別名組織${i}`, `旧称大学陸上競技部${i}`],
  }));
  const boundedOrg = boundOrganizationResearchRequest({
    kind: "organization_identity",
    subjectRef: "org-agu",
    question: "组织核验",
    allowedIds: manyOrgs.map((o) => o.id),
    allowNetwork: true,
    context: { organization: { key: "org-agu", name: "青山学院大", type: "university" }, candidates: manyOrgs },
  });
  assert.ok(JSON.stringify(boundedOrg).length <= 22_000);
  assert.equal(boundedOrg.allowedIds[0], "o-180", "exact normalized org match must rank #1");
});

test("deepResearch drops low-plausibility candidates to reserve headroom for footprints and clarifies distinct rule", async () => {
  const candidates = Array.from({ length: 21 }, (_, i) => ({
    id: `fujita-${i}`,
    slug: `fujita-${i}`,
    displayNameJa: i === 0 ? "藤田悠舜" : i === 1 ? "藤田悠聖" : `藤田候補${i}`,
    displayNameKana: i === 0 ? "フジタ ユウシュン" : i === 1 ? "フジタ ユウセイ" : `フジタ コウホ${i}`,
  }));
  const memberships = candidates.map((c, i) => ({
    id: `m-${i}`,
    personId: c.id,
    organizationId: `org-${i}`,
    organizationType: "university" as const,
    type: "enrolled" as const,
    startBasis: "inferred" as const,
    endBasis: "inferred" as const,
    endState: "ongoing" as const,
  }));
  const assessments = candidates.map((c, i) => ({
    candidateId: c.id,
    nameRelation: i < 2 ? ("possible_transcription" as const) : ("different" as const),
    samePersonPlausibility: i < 2 ? ("medium" as const) : ("low" as const),
    reason: `轻量评估说明-${i}-${"理由".repeat(25)}`,
  }));
  let seenReq: ResearchRequest | undefined;
  const mockResearch: Researcher = async (req) => {
    seenReq = req;
    return {
      answer: {
        verdict: "distinct",
        targetId: null,
        duplicateIds: [],
        reason: "独立官方记录证实藤田悠（东海大）与藤田悠舜（中央大）、藤田悠圣（上武大）为不同选手。",
        evidence: [{ url: "https://example.org/tokai", quote: "藤田 悠 東海大" }],
        corrections: [],
        split: null,
      },
      evidence: [{ url: "https://example.org/tokai", quote: "藤田 悠 東海大" }],
    };
  };
  const state = {
    requests: {
      "person_identity:bib-438": {
        kind: "person_identity" as const,
        subjectRef: "bib-438",
        question: "确认同人或不同人",
        allowedIds: candidates.map((c) => c.id),
        allowNetwork: false,
        context: {
          row: { key: "bib-438", name: "藤田 悠", roman: "FUJITA Yu", organizationKey: "org:tokai", memberships: [], pbs: [] },
          affiliation: { source: { key: "org:tokai", name: "東海大", type: "university" }, organizationId: "org-tokai" },
          candidates,
          memberships,
        },
      },
    },
    decisions: {
      "person_identity:bib-438": {
        answer: {
          verdict: "unresolved" as const,
          targetId: null,
          duplicateIds: [],
          reason: "需进一步核查",
          evidence: [],
          corrections: [],
          split: null,
        },
        personAssessments: assessments,
        evidence: [],
      },
    },
    issues: [],
    organizationOverrides: {},
    affectedPersonKeys: [],
  };
  const resolution = {
    organizationMap: {},
    personMap: {},
    changes: [],
    findings: [],
    metrics: emptyMetrics(),
  };
  const next = await deepResearch(state, resolution, mockResearch, 1);
  assert.ok(seenReq, "deepResearch should invoke researcher");
  assert.deepEqual(seenReq!.allowedIds, ["fujita-0", "fujita-1"], "only medium/high plausible candidates should be forwarded");
  assert.ok(
    JSON.stringify(seenReq!).length <= DEEP_PERSON_RESEARCH_MAX_CHARS,
    `bounded deep research request must stay <= ${DEEP_PERSON_RESEARCH_MAX_CHARS} chars to leave headroom for footprints`,
  );
  assert.match(seenReq!.question, /其余19名已在轻量层评估为低相关不同姓名/);
  assert.match(seenReq!.question, /即使缺少出生日期字段，也应判定为 distinct/);
  assert.equal(next.decisions["person_identity:bib-438"]?.answer?.verdict, "distinct");
});

test("resolutionFileSchema validates create_person and informational/ignored resolve_finding statuses", () => {
  const parsed = resolutionFileSchema.parse({
    version: "governance-resolution/1",
    decisions: [
      {
        kind: "create_person",
        displayNameJa: "山田 遼翔",
        displayNameKana: "ヤマダ ハルト",
        registeredPrefecture: "兵庫",
        sourceId: "source-kokuspo-80-jaaf",
        sourceMappingKey: "kokuspo80:bib-28",
        sourceUrl: "https://example.org/kokuspo80",
        reason: "确认须磨学园1年山田辽翔与早大同山田遥大为不同选手，新建人物档案",
        evidence: [{ url: "https://example.org/kokuspo80", quote: "山田 遼翔 須磨学園高" }],
        findingIds: ["11111111-1111-4111-8111-111111111111"],
      },
      {
        kind: "resolve_finding",
        findingIds: ["22222222-2222-4222-8222-222222222222"],
        resolutionStatus: "informational",
        reason: "标记为参考记录",
      },
    ],
  });
  assert.equal(parsed.decisions.length, 2);

  assert.throws(() =>
    resolutionFileSchema.parse({
      version: "governance-resolution/1",
      decisions: [
        {
          kind: "create_person",
          displayNameJa: "藤田 悠",
          sourceMappingKey: "missing-source-id",
          reason: "缺 sourceId",
          evidence: [{ quote: "x" }],
        },
      ],
    }),
  );
});

test("#103 parallel multi-chunk lightBatch and crossCheck preserve deterministic ordering", async () => {
  const ctx = baseContext();
  const requests: ResearchRequest[] = Array.from({ length: 15 }, (_, i) => ({
    kind: "person_identity",
    subjectRef: `r${i}`,
    question: "判断身份",
    context: { row: { key: `r${i}`, name: `選手${i}` } },
    allowedIds: [`p${i}`],
    allowNetwork: false,
    providedEvidence: [{ sourceId: "src-1", sourceKey: `r${i}` }],
  }));
  const state = initialNormalization();
  for (const r of requests) state.requests[`person_identity:${r.subjectRef}`] = r;
  let active = 0;
  let peak = 0;
  const res = { organizationMap: {}, personMap: {}, findings: [], changes: [], metrics: emptyMetrics() };
  const next = await lightBatch(
    "person",
    state,
    res,
    ctx,
    async (req) => {
      active++;
      peak = Math.max(peak, active);
      const chunkNum = Number(req.subjectRef.match(/#(\d+)\//)?.[1] ?? 1);
      // Reverse completion order so chunk 3 finishes before chunk 1.
      await new Promise((resolve) => setTimeout(resolve, (4 - chunkNum) * 15));
      active--;
      const items = (
        req.context as {
          items: Array<{ itemKey: string; allowedIds: string[]; evidence: Array<{ key: string }> }>;
        }
      ).items;
      return {
        batchAnswer: {
          items: items.map((item) => ({
            itemKey: item.itemKey,
            verdict: "distinct" as const,
            targetId: null,
            evidenceRefs: item.evidence.map((e) => e.key),
            reason: "独立选手",
            personAssessments: item.allowedIds.map((candidateId) => ({
              candidateId,
              nameRelation: "different" as const,
              samePersonPlausibility: "low" as const,
              reason: "不同选手",
            })),
          })),
        },
        evidence: [],
      };
    },
    { maxItems: 5 },
    3,
  );
  assert.equal(peak, 3, "3 lightBatch chunks should run concurrently at concurrency=3");
  assert.equal(Object.keys(next.decisions).length, 15);
  assert.deepEqual(
    res.metrics.personIdentityTriage?.map((t) => t.subjectRef),
    Array.from({ length: 15 }, (_, i) => `r${i}`),
    "triage output must remain in deterministic chunk order",
  );
});

test("#103 zero-loss crossCheck skip gate skips clean-org unresolved/distinct triage while keeping deepResearch and all real conflict triggers", async () => {
  // 1. Clean org + unresolved person_light_batch -> skips crossCheck (0 calls) while STILL running deepResearch (1 call).
  const batch = baseBatch();
  batch.rows = [
    { key: "r1", name: "吉田 悠騎", kana: "ヨシダ ユウキ", organizationKey: "o1", memberships: [], pbs: [] },
  ];
  const ctx = baseContext();
  ctx.people = [
    { id: "p-near", slug: "p-near", displayNameJa: "吉田悠基", displayNameKana: "ヨシダ ユウキ" },
  ];
  ctx.sourceMappings = [];
  const seenKinds: string[] = [];
  const res1 = await buildBatchGraph({
    loadContext: async () => ctx,
    research: async (req) => {
      seenKinds.push(req.kind);
      if (req.kind === "normalization_light") {
        const item = (req.context as { items: Array<{ itemKey: string; allowedIds: string[]; evidence: Array<{ key: string }> }> }).items[0];
        return {
          batchAnswer: {
            items: [
              {
                itemKey: item.itemKey,
                verdict: "unresolved",
                targetId: null,
                evidenceRefs: item.evidence.map((e) => e.key),
                reason: "同音一字差异需深研",
                personAssessments: [
                  { candidateId: "p-near", nameRelation: "possible_transcription", samePersonPlausibility: "medium", reason: "一字之差" },
                ],
              },
            ],
          },
          evidence: [],
        };
      }
      if (req.kind === "person_identity") {
        return {
          answer: {
            verdict: "distinct",
            targetId: null,
            duplicateIds: [],
            reason: "官方确认不同人",
            evidence: [{ url: "https://example.org/official", quote: "吉田悠騎" }],
            corrections: [],
            split: null,
          },
          evidence: [{ url: "https://example.org/official", quote: "吉田悠騎" }],
        };
      }
      throw new Error(`Unexpected call: ${req.kind}`);
    },
  }).invoke({ batchId: "b-skip-cc-keep-deep", input: batch, mode: "dry_run" });
  assert.deepEqual(seenKinds, ["normalization_light", "person_identity"]);
  assert.equal(res1.plan.findings.filter((f) => f.status === "unresolved").length, 0);

  // 2. Cross-type exact-name org collision MUST still trigger crossCheck.
  const collisionCtx = structuredClone(ctx);
  collisionCtx.organizations.push({
    id: "org-agu-corp",
    slug: "agu-corp",
    nameJa: "青山学院大学",
    type: "corporate_team",
  });
  let collisionCrossCalls = 0;
  await buildBatchGraph({
    loadContext: async () => collisionCtx,
    research: async (req) => {
      if (req.kind === "normalization_cross_check") {
        collisionCrossCalls++;
        return { crossAnswer: { issues: [] }, evidence: [] };
      }
      if (req.kind === "normalization_light") {
        const item = (req.context as { items: Array<{ itemKey: string; evidence: Array<{ key: string }> }> }).items[0];
        return {
          batchAnswer: {
            items: [
              {
                itemKey: item.itemKey,
                verdict: "distinct",
                targetId: null,
                evidenceRefs: item.evidence.map((e) => e.key),
                reason: "不同人",
                personAssessments: [
                  { candidateId: "p-near", nameRelation: "different", samePersonPlausibility: "low", reason: "不同人" },
                ],
              },
            ],
          },
          evidence: [],
        };
      }
      throw new Error(`Unexpected call: ${req.kind}`);
    },
  }).invoke({ batchId: "b-org-collision", input: batch, mode: "dry_run" });
  assert.equal(collisionCrossCalls, 1, "cross-type org exact-name collision must still invoke crossCheck");

  // 3. Rule-matched person with competing strict-same-name person, sourcedTimelineConflict, or cross-chunk duplicate MUST still invoke crossCheck.
  const strictBatch = baseBatch();
  strictBatch.rows = [
    { key: "r1", sourceKey: "athlete-1", name: "藤井 雄大", organizationKey: "o1", memberships: [], pbs: [] },
  ];
  const strictCtx = baseContext();
  strictCtx.people = [
    { id: "p-1", slug: "fujii-1", displayNameJa: "藤井雄大" },
    { id: "p-2", slug: "fujii-2", displayNameJa: "藤井雄大" },
  ];
  const strictState = initialNormalization();
  const strictResolution = {
    organizationMap: { o1: "org-agu" },
    personMap: { r1: "p-1" },
    findings: [],
    changes: [],
    metrics: emptyMetrics(),
  };
  let strictCalls = 0;
  await crossCheck(strictBatch, strictCtx, strictState, strictResolution, async () => {
    strictCalls++;
    return { crossAnswer: { issues: [] }, evidence: [] };
  });
  assert.equal(strictCalls, 1, "competing strict-same-name candidate must trigger crossCheck");

  // 4. Sourced timeline conflict (source-backed endDate before raceDate) MUST trigger crossCheck.
  const timelineCtx = baseContext();
  timelineCtx.people = [{ id: "p-1", slug: "taro", displayNameJa: "試験太郎" }];
  timelineCtx.memberships = [
    {
      id: "m-ended",
      personId: "p-1",
      organizationId: "org-agu",
      organizationType: "university",
      type: "enrolled",
      startDate: "2020-04-01",
      endDate: "2024-03-31",
      startBasis: "source",
      endBasis: "source",
      endState: "ended",
    },
  ];
  let timelineCalls = 0;
  await crossCheck(baseBatch(), timelineCtx, initialNormalization(), strictResolution, async () => {
    timelineCalls++;
    return { crossAnswer: { issues: [] }, evidence: [] };
  });
  assert.equal(timelineCalls, 1, "sourcedTimelineConflict must trigger crossCheck");

  // 5. Cross-chunk same-race duplicate MUST trigger crossCheck on both chunks.
  const crossDupBatch = baseBatch();
  crossDupBatch.organizations = [
    { key: "o1", name: "青山学院大学", type: "university" },
    { key: "o2", name: "花王", type: "corporate_team" },
  ];
  crossDupBatch.rows = [
    { key: "r1", name: "試験太郎", organizationKey: "o1", memberships: [], pbs: [] },
    { key: "r2", name: "試験太郎", organizationKey: "o2", memberships: [], pbs: [] },
  ];
  const crossDupRes = {
    organizationMap: { o1: "org-agu", o2: "org-kao" },
    personMap: { r1: "p-1", r2: "p-1" },
    findings: [],
    changes: [],
    metrics: emptyMetrics(),
  };
  let crossDupCalls = 0;
  await crossCheck(
    crossDupBatch,
    baseContext(),
    initialNormalization(),
    crossDupRes,
    async () => {
      crossDupCalls++;
      return { crossAnswer: { issues: [] }, evidence: [] };
    },
    { maxRows: 1 },
    2,
  );
  assert.equal(crossDupCalls, 2, "cross-chunk duplicate provisionalPersonId must trigger crossCheck");
});

test("#103 buildCrossCheckInput omits unrelated weaker typo/homophone candidate history while retaining exact-name rival history", () => {
  const batch = baseBatch();
  batch.rows = [
    { key: "r-clean", name: "伊藤亘輝", kana: "イトウ コウキ", organizationKey: "o1", memberships: [], pbs: [] },
    { key: "r-rival", name: "藤井雄大", kana: "フジイ ユウダイ", organizationKey: "o1", memberships: [], pbs: [] },
  ];
  const ctx = baseContext();
  ctx.people = [
    { id: "p-ito-real", slug: "ito-real", displayNameJa: "伊藤亘輝", displayNameKana: "イトウ コウキ" },
    { id: "p-ito-typo", slug: "ito-typo", displayNameJa: "伊藤光輝", displayNameKana: "イトウ コウキ" },
    { id: "p-fujii-1", slug: "fujii-1", displayNameJa: "藤井雄大", displayNameKana: "フジイ ユウダイ" },
    { id: "p-fujii-2", slug: "fujii-2", displayNameJa: "藤井雄大", displayNameKana: "フジイ ユウダイ" },
  ];
  ctx.memberships = [
    { id: "m-ito-real", personId: "p-ito-real", organizationId: "org-agu", organizationType: "university", type: "enrolled", startBasis: "unknown", endBasis: "unknown", endState: "unknown" },
    { id: "m-ito-typo", personId: "p-ito-typo", organizationId: "org-kao", organizationType: "corporate_team", type: "affiliated", startBasis: "unknown", endBasis: "unknown", endState: "unknown" },
    { id: "m-fujii-2", personId: "p-fujii-2", organizationId: "org-kao", organizationType: "corporate_team", type: "affiliated", startBasis: "unknown", endBasis: "unknown", endState: "unknown" },
  ];
  ctx.historicalResults = [
    { id: "res-ito-typo", personId: "p-ito-typo", organizationId: "org-kao", raceId: "r-old", raceSlug: "old-1", raceName: "旧", isStarter: true, sourceId: "src-1" },
    { id: "res-fujii-2", personId: "p-fujii-2", organizationId: "org-kao", raceId: "r-old", raceSlug: "old-2", raceName: "旧", isStarter: true, sourceId: "src-1" },
  ];
  ctx.sourceMappings = [
    { sourceId: "src-1", entityType: "person", sourceKey: "k-typo", personId: "p-ito-typo" },
    { sourceId: "src-1", entityType: "person", sourceKey: "k-fujii-2", personId: "p-fujii-2" },
  ];
  const resolution = {
    organizationMap: { o1: "org-agu" },
    personMap: { "r-clean": "p-ito-real", "r-rival": "p-fujii-1" },
    findings: [],
    changes: [],
    metrics: emptyMetrics(),
  };
  const payload = buildCrossCheckInput(batch, ctx, initialNormalization(), resolution);
  const cleanRow = payload.rows.find((r) => r.key === "r-clean")!;
  assert.ok(cleanRow.candidateIds.includes("p-ito-typo"), "weaker candidateId stays listed on row");
  assert.ok(payload.catalog.people.some((p) => p.id === "p-ito-typo"), "weaker candidate stays in catalog.people");
  const evKeys = new Set(payload.catalog.evidence.map((e) => e.key));
  assert.ok(evKeys.has("membership:m-ito-real"), "mapped person keeps membership");
  assert.ok(!evKeys.has("membership:m-ito-typo"), "unrelated weaker candidate membership must be omitted");
  assert.ok(!evKeys.has("result:res-ito-typo"), "unrelated weaker candidate history must be omitted");
  assert.ok(!payload.catalog.sourceMappings.some((m) => m.personId === "p-ito-typo"), "unrelated weaker candidate sourceMapping must be omitted");
  // Exact-name rival keeps full evidence!
  assert.ok(evKeys.has("membership:m-fujii-2"), "exact-name rival keeps membership");
  assert.ok(evKeys.has("result:res-fujii-2"), "exact-name rival keeps historical result");
  assert.ok(payload.catalog.sourceMappings.some((m) => m.personId === "p-fujii-2"), "exact-name rival keeps sourceMapping");
});

test("#105 membership deduplication folds school origin+enrolled and overlapping windows while protecting transfers and distinct roles", async () => {
  const plans = planMembershipDeduplication([
    // Same school, enrolled + origin -> fold into enrolled
    { id: "m-enrolled", personId: "p1", organizationId: "hs1", organizationType: "high_school", type: "enrolled", role: "athlete", startYear: 2020, endYear: 2023, endState: "ended" },
    { id: "m-origin", personId: "p1", organizationId: "hs1", organizationType: "high_school", type: "origin", role: "athlete", startYear: 2020, endYear: 2023, endState: "unknown" },
    // Real transfer to a different high school -> must stay untouched
    { id: "m-transfer", personId: "p1", organizationId: "hs2", organizationType: "high_school", type: "enrolled", role: "athlete", startYear: 2022, endYear: 2023, endState: "ended" },
    // Same university, athlete vs coach -> distinct roles must stay untouched
    { id: "m-athlete", personId: "p2", organizationId: "u1", organizationType: "university", type: "enrolled", role: "athlete", startYear: 2020, endYear: 2024, endState: "ended" },
    { id: "m-coach", personId: "p2", organizationId: "u1", organizationType: "university", type: "staff", role: "coach", startYear: 2026, endState: "ongoing" },
  ]);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].keep.id, "m-enrolled");
  assert.deepEqual(plans[0].duplicates.map((d) => d.id), ["m-origin"]);

  // resolveMembershipRules upgrades existing origin to enrolled in-place without inserting a new gov_* row
  const data = baseBatch();
  data.organizations = [{ key: "hs", name: "学法石川高校", type: "high_school" }];
  data.rows = [{ key: "r1", name: "試験太郎", organizationKey: "hs", memberships: [], pbs: [] }];
  const ctx = baseContext();
  ctx.organizations = [{ id: "org-hs", slug: "gakuho", nameJa: "学法石川高校", type: "high_school" }];
  ctx.memberships = [
    {
      id: "cmr-existing-origin",
      personId: "p-1",
      organizationId: "org-hs",
      organizationType: "high_school",
      type: "origin",
      role: "athlete",
      startYear: 2020,
      endYear: 2023,
      startDate: "2020-04-01",
      endDate: "2023-03-31",
      startBasis: "inferred",
      endBasis: "inferred",
      endState: "unknown",
    },
  ];
  const res = await governMemberships(
    "b-origin-upgrade",
    data,
    ctx,
    { organizationMap: { hs: "org-hs" }, personMap: { r1: "p-1" }, findings: [], changes: [], metrics: emptyMetrics() },
    async () => { throw new Error("no research expected"); },
  );
  const memChanges = res.changes.filter((c) => c.operation.kind === "membership");
  assert.equal(memChanges.length, 1);
  assert.ok(memChanges[0].operation.kind === "membership");
  assert.equal(memChanges[0].operation.membership.id, "cmr-existing-origin", "must reuse existing origin ID instead of creating gov_*");
  assert.equal(memChanges[0].operation.membership.type, "enrolled");
});

test("#105 org type guards block cross-type university-to-high-school mismatches, mis-typed creations, and dirty aliases", async () => {
  assert.deepEqual(expectedOrganizationTypesForCompetition("hakone-ekiden", "東京箱根間往復大学駅伝競走"), ["university", "student_union_select"]);
  assert.equal(inferOrganizationTypeFromName("学法石川高"), "high_school");
  assert.equal(inferOrganizationTypeFromName("長岡高専"), "high_school");
  assert.equal(inferOrganizationTypeFromName("岡山商科大学付属高校"), "high_school");
  assert.equal(inferOrganizationTypeFromName("帝京大学"), "university");
  assert.equal(isOrganizationNameCompatibleWithType("駒大", "high_school"), false);
  assert.equal(isOrganizationNameCompatibleWithType("駒澤大学", "high_school"), false);
  assert.equal(isOrganizationNameCompatibleWithType("宮崎日大", "high_school"), true);

  // University competition must NEVER match a high_school even if it has a polluted university alias,
  // while still allowing origin high_school memberships in the same batch.
  const data = baseBatch();
  data.raceSlug = "hakone-ekiden-103-team-entry";
  data.organizations = [
    { key: "team-koma", name: "駒澤大学", type: "unknown" },
    { key: "origin-hs", name: "学法石川高", type: "corporate_team" },
  ];
  data.rows = [
    {
      key: "r1",
      name: "試験太郎",
      organizationKey: "team-koma",
      memberships: [{ organizationKey: "origin-hs", type: "origin", endState: "unknown" }],
      pbs: [],
    },
  ];
  const ctx = baseContext();
  ctx.competitionSlug = "hakone-ekiden";
  ctx.competitionName = "東京箱根間往復大学駅伝競走";
  ctx.expectedOrganizationTypes = ["university", "student_union_select"];
  ctx.organizations = [
    { id: "org-koma-hs", slug: "koma-hs", nameJa: "駒澤大学高校", type: "high_school", aliases: ["駒澤大学", "駒大"] },
    { id: "org-koma-univ", slug: "koma-univ", nameJa: "駒澤大学", type: "university" },
  ];
  const orgRes = await normalizeOrganizations("b-hakone", data, ctx, async () => ({ evidence: [] }), true);
  assert.equal(orgRes.organizationMap["team-koma"], "org-koma-univ", "university race must resolve to university, never high_school");
  const createdHs = orgRes.changes.find((c) => c.operation.kind === "create_organization");
  assert.ok(createdHs && createdHs.operation.kind === "create_organization");
  assert.equal(createdHs.operation.entity.type, "high_school", "学法石川高 must be corrected from corporate_team to high_school");
});

test("#105 org normalization and abbreviation recall match Japanese school variants while keeping 市立 vs 県立 distinct", () => {
  assert.equal(normalizeOrganizationName("鹿児島実業高校"), normalizeOrganizationName("鹿児島実業高"));
  assert.equal(normalizeOrganizationName("白鴎大学足利高校"), normalizeOrganizationName("白鷗大学足利高"));
  assert.equal(isOrganizationAbbreviationRecallMatch("創大", "創価大学", "university"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("駒大高", "駒澤大学高校", "high_school"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("白鷗大足利", "白鴎大学足利高校", "high_school"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("埼玉・東農大三高", "東京農業大学第三高", "high_school"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("市立橘高", "川崎橘高校", "high_school"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("私立愛知", "愛知高校", "high_school"), true);
  assert.equal(isOrganizationAbbreviationRecallMatch("市立浦和高", "県立浦和", "high_school"), false);
  assert.equal(isOrganizationAbbreviationRecallMatch("市立岐阜商業高", "県立岐阜商業高", "high_school"), false);
  assert.equal(organizationAbbreviationLikePattern("市立橘高", "high_school"), "%橘%高%");
});

test("#105 verifyFacts populates competitionName on personal_best operations from context or explicit override", () => {
  const data = baseBatch();
  data.rows = [
    {
      key: "r1",
      name: "試験太郎",
      organizationKey: "o1",
      memberships: [],
      pbs: [
        { discipline: "m10000", mark: "28:10.00" },
        { discipline: "m5000", mark: "13:30.00", competitionName: "明示大会名" },
      ],
    },
  ];
  const ctx = baseContext();
  ctx.competitionName = "日本学生ハーフマラソン選手権大会";
  const facts = verifyFacts("b-pb", data, ctx, {
    organizationMap: { o1: "org-agu" },
    personMap: { r1: "p-1" },
    findings: [],
    changes: [],
    metrics: emptyMetrics(),
  });
  const pb10k = facts.changes.find((c) => c.operation.kind === "personal_best" && c.operation.discipline === "m10000");
  const pb5k = facts.changes.find((c) => c.operation.kind === "personal_best" && c.operation.discipline === "m5000");
  assert.ok(pb10k && pb10k.operation.kind === "personal_best");
  assert.equal(pb10k.operation.competitionName, "日本学生ハーフマラソン選手権大会");
  assert.ok(pb5k && pb5k.operation.kind === "personal_best");
  assert.equal(pb5k.operation.competitionName, "明示大会名");
});

test("same-day different-school homonym is deterministically distinct and confirmed homonym pool blocks blind unconfirmed-org auto-match", async () => {
  const ctx = baseContext();
  ctx.raceDate = "2025-12-06";
  ctx.organizations = [
    { id: "org-kanoya", slug: "kanoya", nameJa: "鹿屋体育大学", type: "university" },
    { id: "org-niu", slug: "niu", nameJa: "長崎国際大学", type: "university" },
  ];
  ctx.people = [
    { id: "p-kanoya", slug: "p-kanoya", displayNameJa: "山口大貴", displayNameKana: "ヤマグチ ダイキ" },
  ];
  ctx.memberships = [
    {
      id: "m-kanoya",
      personId: "p-kanoya",
      organizationId: "org-kanoya",
      organizationType: "university",
      type: "enrolled",
      startYear: 2022,
      endYear: 2026,
      startDate: "2022-04-01",
      endDate: "2026-03-31",
      startBasis: "inferred",
      endBasis: "inferred",
      endState: "unknown",
    },
  ];
  ctx.historicalResults = [
    {
      id: "rr-kanoya-same-day",
      personId: "p-kanoya",
      organizationId: "org-kanoya",
      raceId: "race-shimabara-2025-leg4",
      raceSlug: "shimabara-2025-leg4",
      raceName: "第43回島原学生駅伝 4区",
      raceDate: "2025-12-06",
      isStarter: true,
      sourceId: "src-shimabara",
    },
  ];
  const data = baseBatch();
  data.organizations = [{ key: "o-niu", name: "長崎国際大学", type: "university" }];
  data.rows = [{ key: "r-niu", name: "山口 大貴", organizationKey: "o-niu", memberships: [], pbs: [] }];
  const orgRes = {
    organizationMap: { "o-niu": "org-niu" },
    personMap: {},
    findings: [],
    changes: [],
    metrics: emptyMetrics(),
  };
  let researchCalls = 0;
  const res1 = await normalizePeople("b-same-day", data, ctx, orgRes, async () => {
    researchCalls++;
    assert.fail("same-day different-school homonym must not invoke LLM research");
  });
  assert.equal(researchCalls, 0);
  assert.notEqual(res1.personMap["r-niu"], "p-kanoya");
  assert.equal(res1.findings.filter((f) => f.status === "unresolved").length, 0);
  assert.ok(res1.changes.some((c) => c.operation.kind === "create_person"));

  // Confirmed homonym pool (>=2 exact same-name people in DB) must never auto-bind an unconfirmed club/association label.
  ctx.people.push({ id: "p-niu", slug: "p-niu", displayNameJa: "山口大貴", displayNameKana: "ヤマグチ ダイキ" });
  const data2 = baseBatch();
  data2.organizations = [{ key: "o-chiba", name: "千葉陸協", type: "unknown" }];
  data2.rows = [{ key: "r-chiba", name: "山口 大貴", organizationKey: "o-chiba", memberships: [], pbs: [] }];
  const orgRes2 = { organizationMap: {}, personMap: {}, findings: [], changes: [], metrics: emptyMetrics() };
  const res2 = await normalizePeople("b-pool", data2, ctx, orgRes2, async () => ({
    answer: {
      verdict: "unresolved",
      targetId: null,
      duplicateIds: [],
      reason: "同名池无法确定归属",
      evidence: [],
      corrections: [],
      split: null,
    },
    evidence: [],
  }));
  assert.notEqual(res2.personMap["r-chiba"], "p-kanoya");
  assert.notEqual(res2.personMap["r-chiba"], "p-niu");
  assert.ok(res2.findings.some((f) => f.subjectRef === "r-chiba" && f.status === "unresolved"));
});

test("educational stage timeline inversion deterministically separates junior high homonym from older HS/university runner", async () => {
  const ctx = baseContext();
  ctx.raceDate = "2026-01-18";
  ctx.organizations = [
    { id: "org-rakunan", slug: "rakunan", nameJa: "洛南高校", type: "high_school" },
    { id: "org-chuo", slug: "chuo", nameJa: "中央大学", type: "university" },
    { id: "org-ouchi", slug: "ouchi-jhs", nameJa: "山口市立大内中学校", type: "junior_high_school" },
    { id: "org-yamaguchi", slug: "yamaguchi-pref", nameJa: "山口県", type: "prefecture_representative" },
  ];
  ctx.people = [
    { id: "p-chuo", slug: "miyake-chuo", displayNameJa: "三宅悠斗" },
  ];
  ctx.memberships = [
    {
      id: "m-hs",
      personId: "p-chuo",
      organizationId: "org-rakunan",
      organizationType: "high_school",
      type: "enrolled",
      startDate: "2022-04-01",
      endDate: "2025-03-31",
      startBasis: "inferred",
      endBasis: "inferred",
      endState: "ended",
    },
    {
      id: "m-univ",
      personId: "p-chuo",
      organizationId: "org-chuo",
      organizationType: "university",
      type: "enrolled",
      startDate: "2025-04-01",
      endDate: "2029-03-31",
      startBasis: "inferred",
      endBasis: "inferred",
      endState: "ongoing",
    },
  ];
  const data = baseBatch();
  data.organizations = [
    { key: "o-pref", name: "山口県", type: "prefecture_representative" },
    { key: "o-jhs", name: "山口市立大内中学校", type: "junior_high_school" },
  ];
  data.rows = [
    {
      key: "r-jhs",
      name: "三宅悠斗",
      organizationKey: "o-pref",
      memberships: [{ organizationKey: "o-jhs", type: "enrolled", grade: 3, endState: "ongoing" }],
      pbs: [],
    },
  ];
  const orgRes = {
    organizationMap: { "o-pref": "org-yamaguchi", "o-jhs": "org-ouchi" },
    personMap: {},
    findings: [],
    changes: [],
    metrics: emptyMetrics(),
  };
  let researchCalls = 0;
  const res = await normalizePeople("b-stage-inv", data, ctx, orgRes, async () => {
    researchCalls++;
    assert.fail("stage timeline inversion must not invoke LLM research");
  });
  assert.equal(researchCalls, 0);
  assert.notEqual(res.personMap["r-jhs"], "p-chuo");
  assert.equal(res.findings.filter((f) => f.status === "unresolved").length, 0);
  assert.ok(res.changes.some((c) => c.operation.kind === "create_person"));
});

test("chunkBatchRequests skips person history scans for organization_identity and stays fast on large contexts", () => {
  const ctx = baseContext();
  ctx.historicalResults = Array.from({ length: 5000 }, (_, i) => ({
    id: `hr-${i}`,
    personId: `p-${i % 200}`,
    raceId: `race-${i}`,
    raceSlug: `race-slug-${i}`,
    raceName: "Test Marathon",
    raceDate: "2025-12-07",
    mark: "2:10:00",
    sourceId: "src-1",
  }));
  const orgCandidates = Array.from({ length: 150 }, (_, i) => `org-cand-${i}`);
  const orgRequests = Array.from({ length: 100 }, (_, i) => ({
    kind: "organization_identity" as const,
    subjectRef: `o-${i}`,
    question: "match org",
    context: { organization: { key: `o-${i}`, name: `Club ${i}`, type: "club" } },
    allowedIds: orgCandidates,
    allowNetwork: false,
  }));
  const started = Date.now();
  const chunks = chunkBatchRequests(orgRequests, ctx, { maxItems: 20, maxBytes: 100_000 });
  const elapsedMs = Date.now() - started;
  assert.ok(chunks.length >= 5, "should chunk 100 org requests into at least 5 chunks");
  assert.equal(chunks.reduce((sum, c) => sum + c.length, 0), 100);
  assert.ok(elapsedMs < 1000, `chunkBatchRequests took ${elapsedMs}ms, expected < 1000ms`);
});

test("createPersonRecallMatcher matches isPersonRecallMatch identically and runs fast at scale", async () => {
  const { createPersonRecallMatcher, isPersonRecallMatch } = await import("../rules.js");
  const rows = [
    { name: "西山雄介", roman: "NISHIYAMA Yusuke" },
    { name: "バイエリン・イエグゾー", roman: "YEGZAW Bayelign Teshager" },
    { name: "吉田悠騎", kana: "ヨシダユウキ" },
    { name: "橋壱星", kana: "タカハシイッセイ" },
    ...Array.from({ length: 180 }, (_, i) => ({
      name: `選手${i}太郎`,
      roman: `SENSHU${i} Taro`,
    })),
  ];
  const people = [
    { displayNameJa: "西山雄介", displayNameKana: "ニシヤマユウスケ", aliases: ["NISHIYAMA Yusuke"] },
    { displayNameJa: "バイエリン・イエグゾー", displayNameKana: null, aliases: ["Bayelign Yegzaw"] },
    { displayNameJa: "吉田悠基", displayNameKana: "ヨシダユウキ", aliases: [] },
    { displayNameJa: "髙橋壱星", displayNameKana: "タカハシイッセイ", aliases: [] },
    ...Array.from({ length: 2000 }, (_, i) => ({
      displayNameJa: `無関係選手${i}`,
      displayNameKana: `ムカンケイセンシュ${i}`,
      aliases: [`MUKANKEI${i} Hanako`],
    })),
  ];
  const matcher = createPersonRecallMatcher(rows);
  const started = Date.now();
  const fastMatches = people.map((p) => matcher(p));
  const elapsedMs = Date.now() - started;
  // Verify exact parity on the first 20 people (4 positive + 16 negative).
  for (let i = 0; i < 20; i++) {
    assert.equal(fastMatches[i], rows.some((r) => isPersonRecallMatch(r, people[i])), `parity mismatch at ${i}`);
  }
  assert.deepEqual(fastMatches.slice(0, 4), [true, true, true, true]);
  assert.ok(elapsedMs < 1500, `createPersonRecallMatcher took ${elapsedMs}ms for 2004×184, expected < 1500ms`);
});
