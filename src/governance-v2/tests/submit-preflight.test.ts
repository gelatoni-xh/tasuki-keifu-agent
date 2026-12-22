import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_BATCH_LLM_BYTES,
  MAX_BATCH_LLM_ITEMS,
  MAX_CROSS_CHECK_BYTES,
  chunkBatchRequests,
} from "../normalization.js";
import { GovernanceDB } from "../database.js";
import type { Context } from "../contracts.js";
import type { ResearchRequest } from "../research.js";

const emptyCtx: Context = {
  raceId: "race-test",
  editionId: "edition-test",
  source: { id: "source-test", reliability: 5 },
  sources: [],
  people: [],
  organizations: [],
  memberships: [],
  pbs: [],
  sourceMappings: [],
  historicalResults: [],
  historicalReferences: [],
};

test("normalization_light default chunk limits are tightened without changing cross-check byte limit", () => {
  assert.equal(MAX_BATCH_LLM_ITEMS, 15);
  assert.equal(MAX_BATCH_LLM_BYTES, 70_000);
  assert.equal(MAX_CROSS_CHECK_BYTES, 240_000);

  const requests: ResearchRequest[] = Array.from({ length: 16 }, (_, i) => ({
    kind: "person_identity",
    subjectRef: `row-${i}`,
    question: "test",
    context: { row: { key: `row-${i}`, name: `選手${i}` }, candidates: [] },
    allowedIds: [],
    allowNetwork: false,
  }));
  const chunks = chunkBatchRequests(requests, emptyCtx);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 15);
  assert.equal(chunks[1].length, 1);
});

function makeManifest() {
  return {
    version: "event-governance/1",
    requestKey: "preflight-test-v1",
    eventEditionId: "edition-test-2026",
    mode: "apply",
    agentMode: "full",
    batches: [
      {
        unitType: "group",
        unitKey: "men",
        sequence: 0,
        sourceId: "source-test-2026",
        raceSlug: "race-test-2026-men",
        sourcePayload: {},
        organizations: [],
        rows: [
          {
            key: "row-1",
            sourceKey: "row-1",
            name: "テスト太郎",
            pbs: [{ discipline: "marathon", mark: "2:10:00", sourceId: "source-pb-2026" }],
          },
        ],
      },
    ],
  };
}

function mockDb(opts: { edition?: boolean; races?: string[]; sources?: string[] }) {
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('"CompetitionEdition"')) {
        return { rows: opts.edition === false ? [] : [{ id: "edition-test-2026" }] };
      }
      if (sql.includes('"Race"')) {
        return { rows: (opts.races ?? ["race-test-2026-men"]).map((slug) => ({ slug })) };
      }
      if (sql.includes('"Source"')) {
        return {
          rows: (opts.sources ?? ["source-test-2026", "source-pb-2026"]).map((id) => ({ id })),
        };
      }
      return { rows: [] };
    },
  };
  return new GovernanceDB(pool as never, pool as never);
}

test("validateManifestTargets passes when edition, races, and sources exist", async () => {
  const db = mockDb({});
  await assert.doesNotReject(() => db.validateManifestTargets(makeManifest()));
});

test("validateManifestTargets rejects missing CompetitionEdition", async () => {
  const db = mockDb({ edition: false });
  await assert.rejects(
    () => db.validateManifestTargets(makeManifest()),
    /CompetitionEdition not found: edition-test-2026/,
  );
});

test("validateManifestTargets rejects missing Race", async () => {
  const db = mockDb({ races: [] });
  await assert.rejects(
    () => db.validateManifestTargets(makeManifest()),
    /Race\(s\) missing or not in CompetitionEdition edition-test-2026: race-test-2026-men/,
  );
});

test("validateManifestTargets rejects missing Source (including PB sourceId)", async () => {
  const db = mockDb({ sources: ["source-test-2026"] });
  await assert.rejects(
    () => db.validateManifestTargets(makeManifest()),
    /Source\(s\) not found: source-pb-2026/,
  );
});
