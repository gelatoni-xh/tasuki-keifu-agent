import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { Pool } from "pg";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import {
  cleanupExpiredCheckpoints,
  GovernanceDB,
  LeaseLostError,
  createGovernancePool,
} from "../database.js";
import { DirectoryPayloadStore, InlinePayloadStore } from "../storage.js";
import { executeResolutionFile } from "../resolver.js";
import { EventRunner } from "../runner.js";
import { buildBatchGraph } from "../graph.js";
import type { Researcher } from "../research.js";
import { CONTRACT_VERSION, manifestSchema, type Metrics } from "../contracts.js";
import { deliverNotifications, enqueueReport } from "../notifications.js";

const url = process.env.GOVERNANCE_TEST_DATABASE_URL;
if (!url)
  throw new Error(
    "Set an explicit isolated GOVERNANCE_TEST_DATABASE_URL; no .env fallback",
  );
const target = new URL(url);
if (
  !["localhost", "127.0.0.1"].includes(target.hostname) ||
  !target.pathname.endsWith("_test")
)
  throw new Error("Integration tests only run on a local *_test database");
const pool = createGovernancePool(url);
const db = new GovernanceDB(pool);
const saver = new PostgresSaver(pool, undefined, {
  schema: "governance_checkpoint",
});
const directory = await mkdtemp(
  path.join(os.tmpdir(), "tasuki-governance-tests-"),
);
const store = new DirectoryPayloadStore(directory);
after(async () => {
  await pool.end();
  await rm(directory, { recursive: true, force: true });
});
beforeEach(async () => {
  await pool.query(
    'TRUNCATE governance."EventImportTask",governance."GovernanceBatch",governance."BatchAttempt",governance."AgentExecution",governance."GovernanceFinding",governance."GovernanceChange",governance."NotificationDelivery" CASCADE',
  );
  await pool.query(
    'TRUNCATE public."Competition",public."Person",public."Organization",public."Source",public."AuditLog",public."CacheInvalidation" CASCADE',
  );
  await pool.query(`INSERT INTO public."Source" (id,name,type,reliability,"updatedAt") VALUES('s','公式','manual',4,now());
    INSERT INTO public."Competition" (id,slug,"nameJa","updatedAt") VALUES('c','test-event','試験駅伝',now());
    INSERT INTO public."CompetitionEdition" (id,"competitionId",slug,year,"officialName","updatedAt") VALUES('e','c','test-event-2024',2024,'試験駅伝2024',now());
    INSERT INTO public."Race" (id,"competitionEditionId",slug,name,discipline,leg,"startsAt","updatedAt") VALUES('r1','e','test-leg-1','1区','ekiden_leg',1,'2024-11-01',now()),('r2','e','test-leg-2','2区','ekiden_leg',2,'2024-11-01',now());
    INSERT INTO public."Organization" (id,slug,"nameJa",type,"updatedAt") VALUES('u','test-university','試験大学','university',now()),('h','test-high-school','試験高校','high_school',now());
    INSERT INTO public."Person" (id,slug,"displayNameJa","updatedAt") VALUES('p','test-athlete','試験太郎',now());
    INSERT INTO public."Membership" (id,"personId","organizationId",type,"updatedAt") VALUES('mh','p','h','enrolled',now());
    INSERT INTO public."SourceReference" (id,"sourceId","sourceEntityType","sourceEntityKey","personId","updatedAt") VALUES('ref','s','person','athlete-1','p',now());
    INSERT INTO public."PersonalBest" (id,"personId",discipline,mark,"markMillis","sourceId","updatedAt") VALUES('pb','p','m10000','29:00',1740000,'s',now());`);
  await saver.setup();
});
function manifest(key = "event-1", mode: "apply" | "dry_run" = "apply") {
  return {
    version: CONTRACT_VERSION,
    requestKey: key,
    eventEditionId: "e",
    mode,
    batches: [1, 2].map((leg, i) => ({
      unitType: "leg",
      unitKey: String(leg),
      sequence: i,
      sourceId: "s",
      raceSlug: `test-leg-${leg}`,
      organizations: [{ key: "u", name: "試験大学", type: "university" }],
      rows: [
        {
          key: `row-${leg}`,
          sourceKey: "athlete-1",
          name: "試験太郎",
          organizationKey: "u",
          grade: 1,
          memberships: [
            { organizationKey: "u", type: "enrolled", startDate: "2024-04-01" },
          ],
          pbs: [{ discipline: "m10000", mark: leg === 1 ? "28:00" : "28:30" }],
        },
      ],
    })),
  };
}
// Structured fixture for the new stages; severe-case evidence is supplied only
// by the existing deep-research fixture below.
function stagedFixture(deep: Researcher): Researcher {
  return async (request, metrics) => {
    if (request.kind === "normalization_cross_check") return { crossAnswer: { issues: [] }, evidence: [] };
    if (request.kind === "normalization_light" || request.kind === "organization_adjudication") {
      const items = (request.context as { items: Array<{ itemKey: string }> }).items;
      return { batchAnswer: { items: items.map(i => ({ itemKey: i.itemKey, verdict: "unresolved", targetId: null, evidenceRefs: [], reason: "需深入研究的竞争归属" })) }, evidence: [] };
    }
    return deep(request, metrics);
  };
}
const noResearch: Researcher = async request => {
  if (request.kind === "normalization_cross_check") return { crossAnswer: { issues: [] }, evidence: [] };
  assert.fail("Deterministic case invoked identity research");
};
test("official DNS is not a starter; DNF and DQ are starters without a valid mark", async () => {
  const input = manifestSchema.parse(manifest("starter-status"));
  input.batches = input.batches.slice(0, 1);
  const row = input.batches[0].rows[0];
  input.batches[0].rows = [
    { ...row, key: "dns", name: "欠場太郎", notes: "DNS 欠" },
    { ...row, key: "dnf", name: "途中太郎", notes: "DNF" },
    { ...row, key: "dq", name: "失格太郎", notes: "DQ,S5" },
    { ...row, key: "finish", name: "完走太郎", mark: "15:30.00" },
  ].map(({ sourceKey, memberships, pbs, grade, ...r }) => ({ ...r, memberships: [], pbs: [] }));
  const id = await db.submit(input, store);
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: noResearch,
  }).run(id);
  assert.equal(report?.status, "completed");
  const results = (await pool.query('SELECT notes,mark,"isStarter","markMillis" FROM public."RaceResult" WHERE "raceId"=\'r1\'')).rows;
  assert.equal(results.length, 4);
  assert.equal(results.find(r => r.notes === "DNS 欠").isStarter, false);
  for (const notes of ["DNF", "DQ,S5"]) {
    const result = results.find(r => r.notes === notes);
    assert.equal(result.isStarter, true);
    assert.equal(result.markMillis, null);
  }
  assert.equal(results.find(r => r.mark === "15:30.00").isStarter, true);
});
test("two batches atomically import, improve existing high school, preserve better PB, and notify once", async () => {
  const id = await db.submit(manifest(), store);
  assert.equal(await db.submit(manifest(), store), id);
  await assert.rejects(
    db.submit({ ...manifest(), mode: "dry_run" }, store),
    /different input/,
  );
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: noResearch,
  }).run(id);
  assert.equal(report?.status, "completed");
  assert.equal(report?.importedRows, 2);
  assert.ok(report?.observability?.eventDurationMs !== null);
  assert.ok((report?.observability?.eventDurationMs ?? 0) >= 0);
  assert.ok((report?.observability?.queueWaitMs ?? -1) >= 0);
  assert.equal(report?.observability?.attemptCount, 2);
  assert.equal(report?.observability?.retryCount, 0);
  assert.ok((report?.observability?.attemptDurationMs ?? 0) > 0);
  assert.equal(report?.observability?.resolved, 0);
  assert.equal(report?.observability?.unresolvedFindings, 0);
  assert.deepEqual(report?.observability?.modelUsage, []);
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"'))
      .rows[0].n,
    2,
  );
  const high = (
    await pool.query("SELECT * FROM public.\"Membership\" WHERE id='mh'")
  ).rows[0];
  assert.equal(high.startYear, 2021);
  assert.equal(high.endYear, 2024);
  assert.equal(high.startDateBasis, "inferred");
  assert.equal(high.endState, "unknown");
  assert.equal(
    (
      await pool.query(
        'SELECT "markMillis","achievedOn" FROM public."PersonalBest" WHERE id=\'pb\'',
      )
    ).rows[0].markMillis,
    1680000,
  );
  assert.equal(
    (
      await pool.query(
        'SELECT "achievedOn" FROM public."PersonalBest" WHERE id=\'pb\'',
      )
    ).rows[0].achievedOn.toISOString().slice(0, 10),
    "2024-11-01",
  );
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int AS n FROM governance."NotificationDelivery"',
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    await new EventRunner(db, store, saver, { writeEnabled: true }).run(id),
    null,
  );
  let mails = 0;
  const subjects: string[] = [];
  await deliverNotifications(pool, async (m) => {
    mails++;
    subjects.push(m.subject);
    assert.match(m.text, /导入 2 条/);
  });
  await deliverNotifications(pool, async () => {
    mails++;
  });
  assert.equal(mails, 1);
  assert.match(subjects[0], /試験駅伝2024赛事治理总结/);
  const batchId = (await pool.query('SELECT id FROM governance."GovernanceBatch" ORDER BY sequence LIMIT 1')).rows[0].id;
  await enqueueReport(pool, { batchId }, "batch_alert", "subject-test", { taskId: id, reason: "test" });
  let alertSubject = "";
  assert.equal(await deliverNotifications(pool, async m => { alertSubject = m.subject; }), 1);
  assert.match(alertSubject, /試験駅伝2024第1区治理告警/);
});
test("dry-run stores plans and summary but writes no business rows", async () => {
  const id = await db.submit(manifest("dry", "dry_run"), store);
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: false,
    researcher: noResearch,
  }).run(id);
  assert.equal(report?.importedRows, 0);
  assert.equal(report?.plannedRows, 2);
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"'))
      .rows[0].n,
    0,
  );
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM public."AuditLog"'))
      .rows[0].n,
    0,
  );
});
test("disabled writes keep apply queued while dry-run remains eligible", async () => {
  const id = await db.submit(manifest(), store);
  await assert.rejects(
    new EventRunner(db, store, saver, {
      writeEnabled: false,
      researcher: noResearch,
      maxAttempts: 1,
    }).run(id),
    /WRITE_ENABLED/,
  );
  assert.equal((await db.batches(id))[0].status, "queued");
  assert.equal((await db.batches(id))[1].status, "queued");
  assert.equal((await pool.query('SELECT status FROM governance."EventImportTask" WHERE id=$1', [id])).rows[0].status, "queued");
  assert.equal((await pool.query('SELECT count(*)::int n FROM governance."BatchAttempt"')).rows[0].n, 0);
  const dry = await db.submit(manifest("eligible-dry", "dry_run"), store);
  const report = await new EventRunner(db, store, saver, { writeEnabled: false, researcher: noResearch }).run();
  assert.equal(report?.taskId, dry);
  assert.equal(report?.status, "completed");
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"'))
      .rows[0].n,
    0,
  );
  const resumed = await new EventRunner(db, store, saver, { writeEnabled: true, researcher: noResearch }).run();
  assert.equal(resumed?.taskId, id);
  assert.equal(resumed?.status, "completed");
});
test("persisted checkpoint resumes an interrupted subgraph with a new runner instance", async () => {
  const id = await db.submit(manifest(), store);
  await assert.rejects(
    new EventRunner(db, store, saver, {
      writeEnabled: true,
      researcher: noResearch,
      maxAttempts: 1,
      failAfterNode: "person_rules",
    }).run(id),
    /Injected/,
  );
  await db.retry(id);
  const report = JSON.parse(
    execFileSync(
      process.execPath,
      ["--import", "tsx", "src/governance-v2/tests/child-runner.ts", id],
      {
        cwd: process.cwd(),
        env: { ...process.env, GOVERNANCE_TEST_PAYLOAD_DIR: directory },
        encoding: "utf8",
      },
    ),
  );
  assert.equal(report?.importedRows, 2);
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"'))
      .rows[0].n,
    2,
  );
});
test("completed legacy checkpoint drops snapshot-only team writes without rerunning research", async () => {
  const data = manifest("legacy-snapshot-team");
  data.batches = data.batches.slice(0, 1);
  const batch = data.batches[0];
  batch.organizations = [{ key: "temporary", name: "混成チーム", type: "unknown" }];
  batch.rows[0].organizationKey = "temporary";
  batch.rows[0].memberships = [];
  batch.rows[0].pbs = [];
  const id = await db.submit(data, store);
  await assert.rejects(new EventRunner(db, store, saver, {
    writeEnabled: true, researcher: noResearch, maxAttempts: 1,
    beforeApply: async () => { throw new Error("pause before write"); },
  }).run(id), /pause before write/);
  const attempt = (await pool.query(
    'SELECT a.* FROM governance."BatchAttempt" a JOIN governance."GovernanceBatch" b ON b.id=a."batchId" WHERE b."eventTaskId"=$1', [id],
  )).rows[0];
  const graph = buildBatchGraph({ loadContext: async () => { throw new Error("unexpected reload"); }, research: noResearch, checkpointer: saver });
  const config = { configurable: { thread_id: attempt.graphThreadId } };
  const state = await graph.getState(config);
  const plan = state.values.plan!;
  const obsolete = { ...plan.changes[0], key: "legacy-team", idempotencyKey: "legacy-team", operation: { kind: "team_result" as const, organizationId: undefined as unknown as string, team: { organizationKey: "temporary", leg: 1 } } };
  await graph.updateState(config, { plan: { ...plan, changes: [...plan.changes, obsolete] } }, "aggregate_governance_result");
  await pool.query(`INSERT INTO governance."GovernanceChange" (id,"batchId","changeKey","idempotencyKey",operation,"entityRef","patchAndEvidence",revision) VALUES('00000000-0000-4000-8000-000000000048',$1,'legacy-team','legacy-team','team_result','legacy-team',$2,1)`, [attempt.batchId, obsolete]);
  await db.retry(id);
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true, researcher: async () => { throw new Error("unexpected model retry"); },
  }).run(id);
  assert.equal(report?.importedRows, 1);
  assert.equal((await pool.query('SELECT "organizationNameSnapshot" FROM public."RaceResult"')).rows[0].organizationNameSnapshot, "混成チーム");
  assert.equal((await pool.query('SELECT count(*)::int n FROM public."TeamCompetitionResult"')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT status FROM governance."GovernanceChange" WHERE id=\'00000000-0000-4000-8000-000000000048\'')).rows[0].status, "superseded");
});
test("crash after business commit does not duplicate import on retry", async () => {
  const id = await db.submit(manifest(), store);
  let injected = false;
  await assert.rejects(
    new EventRunner(db, store, saver, {
      writeEnabled: true,
      researcher: noResearch,
      maxAttempts: 1,
      afterCommit: async () => {
        if (!injected) {
          injected = true;
          throw new Error("after-commit-crash");
        }
      },
    }).run(id),
    /after-commit/,
  );
  const audit = (
    await pool.query('SELECT count(*)::int AS n FROM public."AuditLog"')
  ).rows[0].n;
  assert.equal((await db.batches(id))[0].status, "completed");
  await db.retry(id);
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: noResearch,
  }).run(id);
  assert.equal(report?.importedRows, 2);
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"'))
      .rows[0].n,
    2,
  );
  assert.ok(
    (await pool.query('SELECT count(*)::int AS n FROM public."AuditLog"'))
      .rows[0].n > audit,
  );
});
test("lease replacement fences old worker writes", async () => {
  const id = await db.submit(manifest(), store),
    old = await db.claim(id);
  assert.ok(old);
  await pool.query(
    'UPDATE governance."EventImportTask" SET "leaseUntil"=now()-interval \'1 second\' WHERE id=$1',
    [id],
  );
  const next = await db.claim(id);
  assert.ok(next);
  assert.notEqual(next.leaseToken, old.leaseToken);
  await assert.rejects(
    db.fenced(old, async () => {}),
    LeaseLostError,
  );
});
test("payload tampering is detected before governance", async () => {
  const id = await db.submit(manifest(), store),
    batch = (await db.batches(id))[0];
  await writeFile(
    path.join(directory, batch.rawPayloadRef),
    Buffer.from("tampered"),
  );
  // Corrupt DB payloadGzip as well as legacy disk fallback so both storage paths reject tampering.
  await pool.query(
    'UPDATE governance."GovernanceBatch" SET "payloadGzip"=$2 WHERE id=$1',
    [batch.id, Buffer.from("tampered")],
  );
  await assert.rejects(store.get(batch.rawPayloadRef, batch.payloadHash));
  await assert.rejects(
    store.get(batch.rawPayloadRef, batch.payloadHash, Buffer.from("tampered")),
  );
  await assert.rejects(
    new EventRunner(db, store, saver, {
      writeEnabled: true,
      researcher: noResearch,
    }).run(id),
  );
  assert.equal((await db.batches(id))[0].status, "failed");
  assert.equal((await db.batches(id))[1].status, "queued");
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM governance.\"NotificationDelivery\" WHERE kind='batch_alert'",
      )
    ).rows[0].n,
    0,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM governance.\"NotificationDelivery\" WHERE kind='event_summary'",
      )
    ).rows[0].n,
    1,
  );
});

test("identity unresolved skips unconfirmed race results and emits only event summary", async () => {
  await pool.query(`INSERT INTO public."Person" (id,slug,"displayNameJa","updatedAt") VALUES('p2','second-athlete','試験太郎',now());
    INSERT INTO public."Membership" (id,"personId","organizationId",type,"updatedAt") VALUES('mp','p','u','enrolled',now()),('mp2','p2','u','enrolled',now());
    DELETE FROM public."SourceReference";`);
  const input = manifest("ambiguous");
  input.batches = input.batches.slice(0, 1);
  const id = await db.submit(input, store);
  let researchCalls = 0;
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: stagedFixture(async () => {
      researchCalls++;
      return { answer: { verdict: "unresolved", targetId: null, duplicateIds: [], reason: "资料不足", evidence: [], corrections: [], split: null }, evidence: [] };
    }),
  }).run(id);
  assert.equal(report?.status, "completed_with_unresolved");
  assert.equal(report?.plannedRows, 1);
  assert.equal(report?.importedRows, 0);
  assert.equal(researchCalls, 1);
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"'))
      .rows[0].n,
    0,
  );
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int AS n FROM governance."NotificationDelivery"',
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM governance.\"NotificationDelivery\" WHERE kind='event_summary'",
      )
    ).rows[0].n,
    1,
  );
});

test("a transaction failure rolls back data, audit and change applied status together", async () => {
  await pool.query(`CREATE OR REPLACE FUNCTION governance.fail_test_result() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected_result_failure'; END $$;
    CREATE TRIGGER fail_test_result BEFORE INSERT ON public."RaceResult" FOR EACH ROW EXECUTE FUNCTION governance.fail_test_result();`);
  try {
    const id = await db.submit(manifest("rollback"), store);
    await assert.rejects(
      new EventRunner(db, store, saver, {
        writeEnabled: true,
        researcher: noResearch,
        maxAttempts: 1,
      }).run(id),
      /injected_result_failure/,
    );
    assert.equal(
      (await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"'))
        .rows[0].n,
      0,
    );
    assert.equal(
      (await pool.query('SELECT count(*)::int AS n FROM public."AuditLog"'))
        .rows[0].n,
      0,
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM governance.\"GovernanceChange\" WHERE status='applied'",
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await pool.query(
          'SELECT "startYear" FROM public."Membership" WHERE id=\'mh\'',
        )
      ).rows[0].startYear,
      null,
    );
  } finally {
    await pool.query(
      'DROP TRIGGER fail_test_result ON public."RaceResult"; DROP FUNCTION governance.fail_test_result();',
    );
  }
});

test("mail failure persists retry and never changes imported business state", async () => {
  const id = await db.submit(manifest("mail"), store);
  await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: noResearch,
  }).run(id);
  await deliverNotifications(pool, async () => {
    throw new Error("SMTP down");
  });
  assert.equal(
    (await pool.query('SELECT status FROM governance."NotificationDelivery"'))
      .rows[0].status,
    "failed",
  );
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"'))
      .rows[0].n,
    2,
  );
  await pool.query(
    'UPDATE governance."NotificationDelivery" SET "nextAttemptAt"=now()',
  );
  assert.equal(await deliverNotifications(pool, async () => {}), 1);
});

test("evidence-backed person merge moves associations and compares PB across both profiles", async () => {
  await pool.query(`INSERT INTO public."Person" (id,slug,"displayNameJa",hometown,"updatedAt") VALUES('p2','second-athlete','試験太郎','東京都',now());
    INSERT INTO public."Membership" (id,"personId","organizationId",type,"updatedAt") VALUES('mu1','p','u','enrolled',now()),('mu2','p2','u','enrolled',now());
    INSERT INTO public."PersonalBest" (id,"personId",discipline,mark,"markMillis","sourceId","updatedAt") VALUES('pb2','p2','m10000','27:00',1620000,'s',now());
    DELETE FROM public."SourceReference";
    UPDATE public."Person" SET "registeredPrefecture"='東京' WHERE id='p';
    UPDATE public."Person" SET "registeredPrefecture"='大阪' WHERE id='p2';
    INSERT INTO public."SourceReference"(id,"sourceId","sourceEntityType","sourceEntityKey","personId",metadata,"updatedAt") VALUES
      ('assoc-a','s','person_fact','association-a','p','{"registeredAssociation":{"value":"東京","asOf":"2023-10-14"}}',now()),
      ('assoc-b','s','person_fact','association-b','p2','{"registeredAssociation":{"value":"大阪","asOf":"2025-10-18"}}',now());`);
  const input = manifest("merge");
  input.batches = input.batches.slice(0, 1);
  const id = await db.submit(input, store);
  await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: stagedFixture(async (request) =>
      request.kind === "person_identity"
        ? {
            answer: {
              verdict: "merge",
              targetId: "p",
              duplicateIds: ["p2"],
              reason: "官方资料确认同一人",
              evidence: [
                { url: "https://example.org/official", quote: "同人" },
              ],
              corrections: [],
              split: null,
            },
            evidence: [{ url: "https://example.org/official" }],
          }
        : { stopReason: "no_more_sources", evidence: [] }),
  }).run(id);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM public.\"Person\" WHERE id='p2'",
      )
    ).rows[0].n,
    0,
  );
  assert.equal((await pool.query('SELECT "registeredPrefecture" FROM public."Person" WHERE id=\'p\'')).rows[0].registeredPrefecture, "大阪");
  assert.equal((await pool.query('SELECT "personId" FROM public."SourceReference" WHERE id=\'assoc-b\'')).rows[0].personId, "p");
  assert.equal(
    (await pool.query("SELECT hometown FROM public.\"Person\" WHERE id='p'"))
      .rows[0].hometown,
    "東京都",
  );
  assert.equal(
    (
      await pool.query(
        'SELECT min("markMillis") AS best FROM public."PersonalBest" WHERE "personId"=\'p\'',
      )
    ).rows[0].best,
    1620000,
  );
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int AS n FROM public."RaceResult" WHERE "personId"=\'p\'',
      )
    ).rows[0].n,
    1,
  );
});

test("evidence-backed person merge with newer duplicate association skips older incoming row association without StalePlanError", async () => {
  await pool.query(`INSERT INTO public."Person" (id,slug,"displayNameJa","updatedAt") VALUES('p2','second-athlete','試験太郎',now());
    INSERT INTO public."Membership" (id,"personId","organizationId",type,"updatedAt") VALUES('mu1','p','u','enrolled',now()),('mu2','p2','u','enrolled',now());
    DELETE FROM public."SourceReference";
    UPDATE public."Race" SET "startsAt"='2022-06-09T08:30:00Z' WHERE id='r1';
    UPDATE public."Person" SET "registeredPrefecture"='宮城' WHERE id='p';
    UPDATE public."Person" SET "registeredPrefecture"='愛知' WHERE id='p2';
    INSERT INTO public."SourceReference"(id,"sourceId","sourceEntityType","sourceEntityKey","personId",metadata,"updatedAt") VALUES
      ('assoc-a','s','person_fact','association-a','p','{"registeredAssociation":{"value":"宮城","asOf":"2021-06-24"}}',now()),
      ('assoc-b','s','person_fact','association-b','p2','{"registeredAssociation":{"value":"愛知","asOf":"2025-05-24"}}',now());`);
  const input = manifestSchema.parse(manifest("merge-older-row-assoc"));
  input.batches = input.batches.slice(0, 1);
  input.batches[0].rows[0].registeredPrefecture = "宮城";
  const id = await db.submit(input, store);
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: stagedFixture(async (request) =>
      request.kind === "person_identity"
        ? {
            answer: {
              verdict: "merge",
              targetId: "p",
              duplicateIds: ["p2"],
              reason: "官方资料确认同一人",
              evidence: [{ url: "https://example.org/official", quote: "同人" }],
              corrections: [],
              split: null,
            },
            evidence: [{ url: "https://example.org/official" }],
          }
        : { stopReason: "no_more_sources", evidence: [] }),
  }).run(id);
  assert.equal(report?.status, "completed");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM public.\"Person\" WHERE id='p2'")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT \"registeredPrefecture\" FROM public.\"Person\" WHERE id='p'")).rows[0].registeredPrefecture, "愛知");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM governance.\"BatchAttempt\"")).rows[0].n, 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM public.\"RaceResult\" WHERE \"personId\"='p'")).rows[0].n, 1);
});

test("a mixed-person split moves only evidence-selected associations and imports the new row", async () => {
  await pool.query(`INSERT INTO public."RaceResult" (id,"personId","raceId","organizationId",mark,"sourceId","updatedAt") VALUES('old-result','p','r2','h','31:00','s',now());
    UPDATE public."Person" SET "birthDate"='1990-01-01' WHERE id='p';`);
  const input = manifest("split");
  input.batches = input.batches.slice(0, 1);
  (input.batches[0].rows[0] as Record<string, unknown>).birthDate =
    "2005-01-01";
  const id = await db.submit(input, store);
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: stagedFixture(async () => ({
      answer: {
        verdict: "split",
        targetId: null,
        duplicateIds: [],
        reason: "官方履历证明混人",
        evidence: [{ url: "https://example.org/official", quote: "新选手" }],
        corrections: [],
        split: {
          fromPersonId: "p",
          name: "試験太郎",
          raceResultIds: ["old-result"],
          membershipIds: ["mh"],
          sourceReferenceIds: [],
        },
      },
      evidence: [{ url: "https://example.org/official" }],
    })),
  }).run(id);
  assert.equal(report?.importedRows, 1);
  const target = (
    await pool.query(
      'SELECT "personId" FROM public."RaceResult" WHERE id=\'old-result\'',
    )
  ).rows[0].personId;
  assert.notEqual(target, "p");
  assert.equal(
    (
      await pool.query(
        'SELECT "personId" FROM public."Membership" WHERE id=\'mh\'',
      )
    ).rows[0].personId,
    target,
  );
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int AS n FROM public."RaceResult" WHERE "personId"=$1',
        [target],
      )
    ).rows[0].n,
    2,
  );
});

test("a stale plan reloads affected context rather than overwriting newer business data", async () => {
  const id = await db.submit(manifest("stale"), store);
  let injected = false;
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: noResearch,
    beforeApply: async () => {
      if (injected) return;
      injected = true;
      await pool.query(
        "UPDATE public.\"Person\" SET hometown='大阪府',\"updatedAt\"=clock_timestamp() WHERE id='p'",
      );
    },
  }).run(id);
  assert.equal(report?.importedRows, 2);
  assert.equal(
    (await pool.query("SELECT hometown FROM public.\"Person\" WHERE id='p'"))
      .rows[0].hometown,
    "大阪府",
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM governance.\"BatchAttempt\" WHERE status='superseded'",
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"'))
      .rows[0].n,
    2,
  );
});

test("model journal survives a crash before lightweight checkpoint commit without another physical call", async () => {
  await pool.query(`INSERT INTO public."Person" (id,slug,"displayNameJa","updatedAt") VALUES('p2','other-athlete','試験太郎',now());
    DELETE FROM public."SourceReference";`);
  const input = manifest("journal-recovery", "dry_run"); input.batches = input.batches.slice(0, 1);
  let lightweightCalls = 0;
  const research: Researcher = async (request, metrics) => {
    metrics.llmCalls++;
    metrics.inputTokens += 100;
    metrics.outputTokens += 20;
    metrics.llmModels.push("fixture-model");
    if (request.kind === "normalization_light") { lightweightCalls++; }
    return stagedFixture(async () => ({ answer: { verdict: "unresolved", targetId: null, duplicateIds: [], reason: "独立证据不足", evidence: [], corrections: [], split: null }, evidence: [] }))(request, metrics);
  };
  const id = await db.submit(input, store);
  await assert.rejects(new EventRunner(db, store, saver, { writeEnabled: false,
    researcher: research, maxAttempts: 1, failAfterNode: "person_light_batch" }).run(id), /Injected/);
  assert.equal(lightweightCalls, 1);
  const failureReport = (await pool.query(
    `SELECT payload FROM governance."NotificationDelivery" WHERE kind='event_summary'`,
  )).rows[0].payload;
  assert.equal(failureReport.failedBatches, 1);
  assert.equal(failureReport.failedRows, 1);
  assert.equal(failureReport.observability.llmCalls, 1);
  assert.equal(failureReport.observability.inputTokens, 100);
  assert.equal(failureReport.observability.outputTokens, 20);
  await db.retry(id);
  const report = await new EventRunner(db, store, saver, { writeEnabled: false, researcher: research }).run(id);
  assert.equal(lightweightCalls, 1);
  // 1 journaled person_light_batch + 1 normalization_deep_research (clean-org unresolved-only batch skips cross-check).
  assert.equal(report?.observability?.llmCalls, 2);
  assert.equal(report?.observability?.estimatedCostUsd, null);
  assert.equal(report?.importedRows, 0);
});

test("exhausted LLM retries stay journaled across task recovery and retain separate retry metrics", async () => {
  // Two competing candidates ensure the batch legitimately invokes LLM normalization (clean rule-only batches skip cross-check).
  await pool.query(`INSERT INTO public."Person" (id,slug,"displayNameJa","updatedAt") VALUES('p2','other-athlete','試験太郎',now());
    DELETE FROM public."SourceReference";`);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response("temporary failure", { status: 503 }); };
  try {
    const input = manifest("retry-exhaustion", "dry_run"); input.batches = input.batches.slice(0, 1);
    const id = await db.submit(input, store);
    const options = { writeEnabled: false, maxAttempts: 1,
      research: { apiKey: "test-only", model: "mock", timeoutMs: 1000, maxRequests: 1 } };
    await assert.rejects(new EventRunner(db, store, saver, options).run(id), /research_http_503/);
    assert.equal(calls, 3);
    const failureReport = (await pool.query(`SELECT payload FROM governance."NotificationDelivery" WHERE kind='event_summary'`)).rows[0].payload;
    assert.equal(failureReport.observability.llmCalls, 3);
    assert.equal(failureReport.observability.llmRetryCount, 2);
    assert.equal(failureReport.observability.llmRetryExhaustedCount, 1);
    const journals = (await pool.query(`SELECT a.metrics->'modelJournal' AS journal
      FROM governance."BatchAttempt" a JOIN governance."GovernanceBatch" b ON b.id=a."batchId" WHERE b."eventTaskId"=$1`, [id])).rows;
    const persistedCalls = journals.flatMap(row => Object.values(row.journal ?? {})
      .flatMap(entry => (entry as { metrics: Metrics }).metrics.researchCalls ?? []));
    assert.equal(persistedCalls.length, 3);
    assert.equal(new Set(persistedCalls.map(call => call.clientRequestId)).size, 3);
    for (const call of persistedCalls) {
      assert.equal(call.httpStatus, 503);
      assert.equal(call.diagnostic?.upstream?.message, "temporary failure");
      assert.equal(call.diagnostic?.bodyFormat, "text");
      assert.equal(call.usageReported, false);
      assert.ok((call.requestBytes ?? 0) > 0);
      assert.match(call.requestFingerprint ?? "", /^[a-f0-9]{64}$/);
    }
    await db.retry(id);
    await assert.rejects(new EventRunner(db, store, saver, options).run(id), /research_http_503/);
    assert.equal(calls, 3, "Recovery must not reset the exhausted model retry allowance");
  } finally { globalThis.fetch = original; }
});

test("duplicate membership cleanup deletes the duplicate and preserves its source in audit", async () => {
  await pool.query(`INSERT INTO public."Membership"
    (id,"personId","organizationId",type,"dateEvidence","updatedAt")
    VALUES('mh-duplicate','p','h','enrolled','{"originalEvidence":"second source"}',now())`);
  const input = manifestSchema.parse(manifest("membership-dedup"));
  input.batches = input.batches.slice(0, 1);
  input.batches[0].organizations = [{ key: "h", name: "試験高校", type: "high_school" }];
  input.batches[0].rows = [{
    key: "row", sourceKey: "athlete-1", name: "試験太郎",
    organizationKey: "h", memberships: [], pbs: [],
  }];
  const id = await db.submit(input, store);
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true, researcher: noResearch,
  }).run(id);
  assert.equal(report?.status, "completed");
  const rows = (await pool.query('SELECT * FROM public."Membership" WHERE "personId"=\'p\' AND "organizationId"=\'h\'')).rows;
  assert.equal(rows.length, 1);
  const audit = (await pool.query('SELECT * FROM public."AuditLog" WHERE "entityType"=\'Membership\' AND action=\'delete\'')).rows;
  assert.equal(audit.length, 1);
  assert.ok(audit[0].oldValue);
  assert.ok(JSON.stringify(rows[0].dateEvidence).includes("deduplicatedMembership"));
});

test("membership-only graph persists year precision and never reintroduces race-day joining dates", async () => {
  await pool.query(`UPDATE public."Organization" SET type='corporate_team' WHERE id='u';
    INSERT INTO public."Membership"(id,"personId","organizationId",type,"startDate","startYear","startDateBasis","dateEvidence","updatedAt")
    VALUES('mc','p','u','affiliated','2020-04-01',2020,'source','{"originalSource":"retained"}',now());`);
  const input = manifestSchema.parse(manifest("membership-year-only"));
  input.agentMode = "membership_only";
  input.batches = input.batches.slice(0, 1);
  input.batches[0].organizations[0].type = "corporate_team";
  input.batches[0].rows[0].memberships = [{ organizationKey: "u", type: "affiliated", startDate: "2024-04-01", endState: "unknown" }];
  let calls = 0;
  let checkpointsDuringRun = 0;
  const id = await db.submit(input, store);
  const report = await new EventRunner(db, store, saver, { writeEnabled: true, beforeApply: async () => {
    checkpointsDuringRun = (await pool.query('SELECT count(*)::int AS n FROM governance_checkpoint.checkpoints WHERE thread_id IN (SELECT "graphThreadId" FROM governance."BatchAttempt" WHERE "batchId" IN (SELECT id FROM governance."GovernanceBatch" WHERE "eventTaskId"=$1))', [id])).rows[0].n;
  }, researcher: async request => {
    calls++; assert.equal(request.kind, "membership_conflict");
    const evidence = [{ url: "https://official.example/join", quote: "2022年入部。" }];
    return { evidence, answer: { verdict: "correct_membership", reason: "仅能确认加入年份，清除错误具体日", targetId: null,
      duplicateIds: [], evidence, split: null, corrections: [{ membershipId: "mc", startDate: null, endDate: null, startYear: 2022 }] } };
  } }).run(id);
  assert.equal(report?.status, "completed"); assert.equal(calls, 1);
  const stored = (await pool.query('SELECT * FROM public."Membership" WHERE id=\'mc\'')).rows[0];
  assert.equal(stored.startDate, null); assert.equal(stored.startYear, 2022); assert.equal(stored.startDateBasis, "source");
  assert.equal(stored.dateEvidence.originalSource, "retained");
  assert.ok(checkpointsDuringRun > 0, "checkpoint must be persisted while graph runs");
  const leftoverCheckpoints = (await pool.query('SELECT count(*)::int AS n FROM governance_checkpoint.checkpoints WHERE thread_id IN (SELECT "graphThreadId" FROM governance."BatchAttempt" WHERE "batchId" IN (SELECT id FROM governance."GovernanceBatch" WHERE "eventTaskId"=$1))', [id])).rows[0].n;
  assert.equal(leftoverCheckpoints, 0, "succeeded batch checkpoint must be cleaned immediately after commit");
  const again = structuredClone(input); again.requestKey = "membership-year-preserved"; again.batches[0].rows[0].memberships = [];
  const next = await db.submit(again, store);
  assert.equal((await new EventRunner(db, store, saver, { writeEnabled: true, researcher: noResearch }).run(next))?.status, "completed");
  const retained = (await pool.query('SELECT * FROM public."Membership" WHERE id=\'mc\'')).rows[0];
  assert.equal(retained.startDate, null); assert.equal(retained.startYear, 2022); assert.equal(retained.startDateBasis, "source");
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM public."RaceResult"')).rows[0].n, 0);
});

test("deduplication retains every source footprint across multiple duplicate memberships", async () => {
  await pool.query(`INSERT INTO public."Membership"(id,"personId","organizationId",type,"dateEvidence","updatedAt") VALUES
    ('mh-copy-1','p','h','enrolled','{"sourceLabel":"first duplicate"}',now()),
    ('mh-copy-2','p','h','enrolled','{"sourceLabel":"second duplicate"}',now());`);
  const input = manifestSchema.parse(manifest("multi-membership-dedup"));
  input.batches = input.batches.slice(0, 1);
  const id = await db.submit(input, store);
  assert.equal((await new EventRunner(db, store, saver, { writeEnabled: true, researcher: noResearch }).run(id))?.status, "completed");
  const rows = (await pool.query('SELECT * FROM public."Membership" WHERE "personId"=\'p\' AND "organizationId"=\'h\'')).rows;
  assert.equal(rows.length, 1);
  const audit = (await pool.query('SELECT "oldValue" FROM public."AuditLog" WHERE "entityType"=\'Membership\' AND action=\'delete\'')).rows;
  assert.equal(audit.length, 2);
  const kept = JSON.stringify(rows[0].dateEvidence);
  assert.ok(kept.includes("first duplicate")); assert.ok(kept.includes("second duplicate"));
});

test("person-facts-only persists dated association evidence and handles reverse chronological imports", async () => {
  await pool.query(`UPDATE public."Person" SET "registeredPrefecture"='東京' WHERE id='p';
    INSERT INTO public."SourceReference"(id,"sourceId","sourceEntityType","sourceEntityKey","personId",metadata,"updatedAt")
    VALUES('association-proof','s','person_fact','registered-association:p:2025-10-18','p',
      '{"registeredAssociation":{"value":"東京","asOf":"2025-10-18"}}',now())`);
  const run = async (key: string, date: string | null, value: string, unresolved = false) => {
    await pool.query('UPDATE public."Race" SET "startsAt"=$1 WHERE id=\'r1\'', [date]);
    const input = manifestSchema.parse(manifest(key));
    input.agentMode = "person_facts_only";
    input.batches = input.batches.slice(0, 1);
    input.batches[0].organizations = [];
    input.batches[0].rows = [{ key: "a", sourceKey: "athlete-1", name: "試験太郎", registeredPrefecture: value, memberships: [], pbs: [] }];
    const id = await db.submit(input, store);
    const report = await new EventRunner(db, store, saver, { writeEnabled: true, researcher: async () => assert.fail("Association rule called LLM") }).run(id);
    assert.equal(report?.status, unresolved ? "completed_with_unresolved" : "completed");
    return (await pool.query('SELECT "registeredPrefecture" AS value FROM public."Person" WHERE id=\'p\'')).rows[0].value;
  };
  assert.equal(await run("association-older", "2024-10-19", "大阪府"), "東京");
  assert.equal(await run("association-newer", "2026-10-16T23:30:00", "大阪府"), "大阪");
  let refs = (await pool.query(`SELECT metadata FROM public."SourceReference" WHERE "personId"='p' AND metadata ? 'registeredAssociation'`)).rows;
  assert.ok(refs.some(r => r.metadata.registeredAssociation.asOf === "2026-10-17" && r.metadata.registeredAssociation.value === "大阪"));
  assert.equal(await run("association-same-value-newer", "2027-10-17", "大阪府"), "大阪");
  assert.equal(await run("association-backwards", "2026-12-01", "長野県"), "大阪");
  assert.equal(await run("association-same-day-conflict", "2027-10-17", "長野県", true), "大阪");
  assert.equal(await run("association-missing-date", null, "長野県", true), "大阪");
  assert.equal((await pool.query('SELECT count(*) FROM public."RaceResult"')).rows[0].count, "0");
});

test("association writer rejects an outdated plan even when profile version was not changed", async () => {
  await pool.query(`UPDATE public."Person" SET "registeredPrefecture"='東京' WHERE id='p';
    INSERT INTO public."SourceReference"(id,"sourceId","sourceEntityType","sourceEntityKey","personId",metadata,"updatedAt")
    VALUES('assoc-original','s','person_fact','original','p','{"registeredAssociation":{"value":"東京","asOf":"2023-10-14"}}',now())`);
  const input = manifestSchema.parse(manifest("association-stale-plan"));
  input.agentMode = "person_facts_only";
  input.batches = input.batches.slice(0, 1);
  input.batches[0].organizations = [];
  input.batches[0].rows = [{ key: "a", sourceKey: "athlete-1", name: "試験太郎", registeredPrefecture: "大阪府", memberships: [], pbs: [] }];
  const id = await db.submit(input, store);
  let injected = false;
  const report = await new EventRunner(db, store, saver, { writeEnabled: true, researcher: noResearch,
    beforeApply: async () => {
      if (injected) return;
      injected = true;
      // Simulate another source advancing evidence after plan construction.
      // Leave updatedAt alone to exercise the writer date guard, not only the version guard.
      await pool.query(`INSERT INTO public."SourceReference"(id,"sourceId","sourceEntityType","sourceEntityKey","personId",metadata,"updatedAt")
        VALUES('assoc-concurrent','s','person_fact','concurrent','p','{"registeredAssociation":{"value":"東京","asOf":"2025-10-18"}}',now())`);
    },
  }).run(id);
  assert.equal(report?.status, "completed");
  assert.equal((await pool.query('SELECT "registeredPrefecture" FROM public."Person" WHERE id=\'p\'')).rows[0].registeredPrefecture, "東京");
  assert.equal((await pool.query('SELECT count(*) FROM governance."BatchAttempt" WHERE status=\'superseded\'')).rows[0].count, "1");
});

test("standalone organization prerequisites persist atomically only in apply and recall prefixed schools", async () => {
  await pool.query(`INSERT INTO public."Organization" (id,slug,"nameJa",type,"updatedAt") VALUES('prefixed','prefixed-school','架空県立青空高校','high_school',now())`);
  for (const mode of ["dry_run", "apply"] as const) {
    const input = manifestSchema.parse(manifest(`standalone-organizations-${mode}`, mode));
    input.agentMode = "membership_only";
    input.batches = input.batches.slice(0, 1);
    input.batches[0].organizations = [{ key: "known", name: "青空高校", type: "high_school" },
      { key: "new", name: "星海中学校", type: "junior_high_school" }];
    const row = input.batches[0].rows[0];
    row.organizationKey = undefined;
    row.memberships = ["known", "new"].map(organizationKey => ({ organizationKey, type: "origin", endState: "unknown" }));
    const id = await db.submit(input, store);
    let calls = 0;
    const report = await new EventRunner(db, store, saver, { writeEnabled: true, researcher: async r => {
      calls++;
      assert.equal(r.kind, "normalization_light");
      const items = (r.context as { items: Array<{ itemKey: string; allowedIds: string[]; evidence: Array<{ key: string }> }> }).items;
      assert.deepEqual(items[0].allowedIds, ["prefixed"]);
      return { batchAnswer: { items: items.map(i => ({ itemKey: i.itemKey, verdict: "match", targetId: "prefixed", evidenceRefs: i.evidence.map(e => e.key), reason: "独立学校资料" })) }, evidence: [] };
    } }).run(id);
    assert.equal(report?.status, "completed");
    assert.equal(calls, 1);
    assert.equal((await pool.query(`SELECT count(*)::int n FROM public."Organization" WHERE "nameJa"='星海中学校'`)).rows[0].n, mode === "apply" ? 1 : 0);
    assert.equal((await pool.query(`SELECT count(*)::int n FROM public."Membership" WHERE "organizationId"='prefixed'`)).rows[0].n, mode === "apply" ? 1 : 0);
    const audit = (await pool.query(`SELECT metrics FROM governance."AgentExecution" WHERE "agentKey"='membership_organizations' ORDER BY "endedAt" DESC LIMIT 1`)).rows[0];
    assert.equal(audit.metrics.membershipOrganizations.created, 1);
    assert.equal(audit.metrics.membershipOrganizations.matched, 1);
    assert.equal((await pool.query('SELECT count(*)::int n FROM public."RaceResult"')).rows[0].n, 0);
  }
});

test("failed tasks persist summary and codeCommitSha; apply skips observation source_mapping for unresolved rows without FK errors", async () => {
  const failId = await db.submit(manifest("fail-summary-check"), store);
  await assert.rejects(
    new EventRunner(db, store, saver, {
      writeEnabled: true,
      researcher: noResearch,
      maxAttempts: 1,
      failAfterNode: "person_rules",
      codeCommitSha: "abc1234",
    }).run(failId),
    /Injected/,
  );
  const failedTask = (await pool.query('SELECT status,summary,"errorMessage" FROM governance."EventImportTask" WHERE id=$1', [failId])).rows[0];
  assert.equal(failedTask.status, "failed");
  assert.ok(failedTask.summary, "failed task should persist summary");
  assert.equal(failedTask.summary.status, "failed");
  assert.equal(failedTask.summary.observability.codeCommitSha, "abc1234");
  const failedAttempt = (await pool.query('SELECT metrics FROM governance."BatchAttempt" WHERE "batchId" IN (SELECT id FROM governance."GovernanceBatch" WHERE "eventTaskId"=$1)', [failId])).rows[0];
  assert.equal(failedAttempt.metrics.currentNode, "person_rules");
  assert.equal(failedAttempt.metrics.codeCommitSha, "abc1234");

  // Unresolved identity row without sourceKey must not break apply on SourceReference FK.
  await pool.query(`INSERT INTO public."Person"(id,slug,"displayNameJa","displayNameJaSearch","updatedAt") VALUES
    ('dup-nozaki-1','nozaki-1','野﨑翔太郎','野﨑翔太郎',now()),
    ('dup-nozaki-2','nozaki-2','野崎翔太郎','野崎翔太郎',now());
    INSERT INTO public."Organization"(id,slug,"nameJa",type,"updatedAt") VALUES
    ('hs-suffix','hs-suffix','白鴎大学足利高等学校','high_school',now());`);
  const input = manifestSchema.parse(manifest("unresolved-obs-apply"));
  input.batches = input.batches.slice(0, 1);
  input.batches[0].organizations = [
    { key: "u", name: "架空大学", type: "university" },
    { key: "hs", name: "白鴎大学足利高校", type: "high_school" },
  ];
  input.batches[0].rows = [
    { key: "ok", sourceKey: "athlete-1", name: "試験太郎", organizationKey: "u", mark: "28:10.00", rank: 1, memberships: [], pbs: [] },
    { key: "ambig", name: "野崎翔太郎", organizationKey: "hs", mark: "29:00.00", rank: 2, memberships: [], pbs: [] },
  ];
  const ctxLoaded = await db.loadContext({ id: "t", mode: "apply", status: "running", inputManifest: { version: "event-governance/1", eventEditionId: "e" }, leaseToken: "l", manifestHash: "h" }, input.batches[0]);
  assert.ok(ctxLoaded.people.some(p => p.id === "dup-nozaki-1"), "variant kanji person should be recalled by SQL");
  assert.ok(ctxLoaded.organizations.some(o => o.id === "hs-suffix"), "normalized suffix school should be recalled by SQL");

  const okId = await db.submit(input, store);
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: stagedFixture(async () => ({
      answer: { verdict: "unresolved", targetId: null, duplicateIds: [], reason: "同名异体字待确认", evidence: [], corrections: [], split: null },
      evidence: [],
    })),
    codeCommitSha: "abc1234",
  }).run(okId);
  assert.equal(report?.status, "completed_with_unresolved");
  assert.equal(report?.importedRows, 1);
  assert.equal(report?.plannedRows, 2);
  assert.equal((await pool.query('SELECT count(*)::int n FROM public."RaceResult"')).rows[0].n, 1);
  assert.equal((await pool.query('SELECT count(*)::int n FROM public."Person" WHERE id LIKE \'gov_%\'')).rows[0].n, 0);
});

test("#22 InlinePayloadStore stores payloadGzip in DB without filesystem dir and DirectoryPayloadStore falls back for legacy null rows", async () => {
  const inlineStore = new InlinePayloadStore();
  const input = manifestSchema.parse(manifest("inline-gzip-db-only"));
  input.batches = input.batches.slice(0, 1);
  const id = await db.submit(input, inlineStore);
  const batchRow = (
    await pool.query(
      'SELECT id,("payloadGzip" IS NOT NULL) AS "hasGzip",octet_length("payloadGzip") AS len FROM governance."GovernanceBatch" WHERE "eventTaskId"=$1',
      [id],
    )
  ).rows[0];
  assert.equal(batchRow.hasGzip, true);
  assert.ok(batchRow.len > 0);
  const report = await new EventRunner(db, inlineStore, saver, {
    writeEnabled: true,
    researcher: noResearch,
  }).run(id);
  assert.equal(report?.status, "completed");
  assert.equal(report?.importedRows, 1);

  // Legacy row with payloadGzip = NULL falls back to DirectoryPayloadStore disk file.
  const legacyInput = manifestSchema.parse(manifest("legacy-null-gzip-fallback"));
  legacyInput.batches = legacyInput.batches.slice(0, 1);
  const legacyId = await db.submit(legacyInput, store);
  await pool.query(
    'UPDATE governance."GovernanceBatch" SET "payloadGzip"=NULL WHERE "eventTaskId"=$1',
    [legacyId],
  );
  const legacyReport = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: noResearch,
  }).run(legacyId);
  assert.equal(legacyReport?.status, "completed");
});

test("#18 executeResolutionFile dry-run rolls back; --apply merges orgs/people, deduplicates memberships, binds results, resolves findings and refreshes summaries", async () => {
  await pool.query(`INSERT INTO public."Organization" (id,slug,"nameJa",type,"updatedAt") VALUES
      ('u-dup','test-university-dup','試験大','university',now());
    INSERT INTO public."Person" (id,slug,"displayNameJa","displayNameJaSearch","updatedAt") VALUES
      ('p-dup','test-athlete-dup','試験太郎','試験太郎',now()),
      ('p-resolved','resolved-athlete','確定選手','確定選手',now());
    INSERT INTO public."Membership" (id,"personId","organizationId",type,"updatedAt") VALUES
      ('m-canon','p','u','enrolled',now()),
      ('m-dup-org','p','u-dup','enrolled',now()),
      ('m-dup-person','p-dup','u','enrolled',now());
    INSERT INTO public."RaceResult" (id,"personId","raceId","organizationId","organizationNameSnapshot",mark,"sourceId","updatedAt") VALUES
      ('rr-snap','p-resolved','r2',NULL,'仮所属大学','29:15.00','s',now());`);

  // Create a completed_with_unresolved task/batch with 2 unresolved findings to verify refresh.
  const input = manifestSchema.parse(manifest("resolve-cli-target"));
  input.batches = input.batches.slice(0, 1);
  input.batches[0].rows = [
    { key: "ambig", name: "試験太郎", organizationKey: "u", mark: "28:20.00", rank: 1, memberships: [], pbs: [] },
  ];
  await pool.query('DELETE FROM public."SourceReference"');
  const taskId = await db.submit(input, new InlinePayloadStore());
  const initialReport = await new EventRunner(db, new InlinePayloadStore(), saver, {
    writeEnabled: true,
    researcher: stagedFixture(async () => ({
      answer: { verdict: "unresolved", targetId: null, duplicateIds: [], reason: "同名待人工确认", evidence: [], corrections: [], split: null },
      evidence: [],
    })),
  }).run(taskId);
  assert.equal(initialReport?.status, "completed_with_unresolved");

  const findingRows = (
    await pool.query(
      `SELECT f.id,f."batchId",f."findingKey",f."subjectRef" FROM governance."GovernanceFinding" f
       JOIN governance."GovernanceBatch" b ON b.id=f."batchId"
       WHERE b."eventTaskId"=$1 AND f."resolutionStatus"='unresolved'`,
      [taskId],
    )
  ).rows;
  assert.ok(findingRows.length >= 1);
  const orgFindingIds = findingRows
    .filter((f) => f.subjectRef === "u" || String(f.findingKey).startsWith("org:"))
    .map((f) => f.id as string);
  const personFindingIds = findingRows
    .filter((f) => !orgFindingIds.includes(f.id as string))
    .map((f) => f.id as string);
  const allFindingIds = findingRows.map((f) => f.id as string);
  const batchId = findingRows[0].batchId as string;

  const decisionsPayload = {
    version: "governance-resolution/1",
    actorId: "operator-wave3",
    reasonNote: "Wave 3 manual resolution replay",
    decisions: [
      {
        kind: "merge_organization",
        canonicalId: "u",
        duplicateId: "u-dup",
        reason: "同一大学简称合并",
        evidence: [{ url: "https://example.org/org", quote: "試験大=試験大学" }],
        findingIds: orgFindingIds,
      },
      {
        kind: "merge_person",
        canonicalId: "p",
        duplicateId: "p-dup",
        reason: "确认同一选手",
        evidence: [{ url: "https://example.org/person", quote: "同一人" }],
        profilePatch: { displayNameEn: "Taro Shiken", hometown: "東京都" },
      },
      {
        kind: "bind_race_result_person",
        personId: "p",
        raceId: "r1",
        sourceId: "s",
        organizationId: "u",
        row: { key: "ambig", mark: "28:20.00", rank: 1 },
        sourceMappingKey: "manual:ambig",
        reason: "人工确认身份并补录成绩",
        evidence: [{ url: "https://example.org/result", quote: "1位 試験太郎" }],
        findingIds: personFindingIds,
      },
      {
        kind: "bind_race_result_organization",
        raceResultIds: ["rr-snap"],
        organizationId: "u",
        clearSnapshot: true,
        addNameVariant: "仮所属大学",
        reason: "绑定正式所属组织",
      },
    ],
  };

  // Dry-run must validate and roll back cleanly without mutating DB.
  const drySummary = await executeResolutionFile(db, decisionsPayload, {
    apply: false,
    writeEnabled: false,
  });
  assert.equal(drySummary.mode, "dry_run");
  assert.equal(drySummary.decisionsProcessed, 4);
  assert.equal(drySummary.resolvedFindingCount, allFindingIds.length);
  assert.equal((await pool.query("SELECT count(*)::int n FROM public.\"Organization\" WHERE id='u-dup'")).rows[0].n, 1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM public.\"Person\" WHERE id='p-dup'")).rows[0].n, 1);
  assert.equal((await pool.query('SELECT count(*)::int n FROM governance."GovernanceFinding" WHERE id=ANY($1::uuid[]) AND "resolutionStatus"=\'unresolved\'', [allFindingIds])).rows[0].n, allFindingIds.length);

  // --apply requires GOVERNANCE_WRITE_ENABLED=true.
  await assert.rejects(
    () => executeResolutionFile(db, decisionsPayload, { apply: true, writeEnabled: false }),
    /GOVERNANCE_WRITE_ENABLED=true/,
  );

  // --apply commits all operations atomically.
  const applySummary = await executeResolutionFile(db, decisionsPayload, {
    apply: true,
    writeEnabled: true,
  });
  assert.equal(applySummary.mode, "apply");
  assert.equal(applySummary.resolvedFindingCount, allFindingIds.length);
  assert.deepEqual(applySummary.refreshedBatchIds, [batchId]);
  assert.deepEqual(applySummary.refreshedTaskIds, [taskId]);
  assert.deepEqual(applySummary.cacheScopesInvalidated.sort(), ["competition-detail", "player-detail"]);

  // Duplicate org & person deleted; memberships automatically deduplicated down to 1 exact row!
  assert.equal((await pool.query("SELECT count(*)::int n FROM public.\"Organization\" WHERE id='u-dup'")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM public.\"Person\" WHERE id='p-dup'")).rows[0].n, 0);
  assert.equal(
    (await pool.query('SELECT count(*)::int n FROM public."Membership" WHERE "personId"=\'p\' AND "organizationId"=\'u\'')).rows[0].n,
    1,
    "exact duplicate memberships from both org merge and person merge must be deduplicated",
  );
  const patchedPerson = (await pool.query('SELECT "displayNameEn",hometown FROM public."Person" WHERE id=\'p\'')).rows[0];
  assert.equal(patchedPerson.displayNameEn, "Taro Shiken");
  assert.equal(patchedPerson.hometown, "東京都");

  // RaceResult created for previously unresolved row, and snapshot RaceResult bound to formal org.
  assert.equal((await pool.query('SELECT count(*)::int n FROM public."RaceResult" WHERE "raceId"=\'r1\' AND "personId"=\'p\'')).rows[0].n, 1);
  const boundSnap = (await pool.query('SELECT "organizationId","organizationNameSnapshot" FROM public."RaceResult" WHERE id=\'rr-snap\'')).rows[0];
  assert.equal(boundSnap.organizationId, "u");
  assert.equal(boundSnap.organizationNameSnapshot, null);

  // Findings resolved + GovernanceBatch and EventImportTask status/summary refreshed to completed!
  assert.equal((await pool.query('SELECT count(*)::int n FROM governance."GovernanceFinding" WHERE id=ANY($1::uuid[]) AND "resolutionStatus"=\'resolved\'', [allFindingIds])).rows[0].n, allFindingIds.length);
  const updatedBatch = (await pool.query('SELECT status,summary FROM governance."GovernanceBatch" WHERE id=$1', [batchId])).rows[0];
  assert.equal(updatedBatch.status, "completed");
  assert.equal(updatedBatch.summary.unresolved, 0);
  const updatedTask = (await pool.query('SELECT status,summary FROM governance."EventImportTask" WHERE id=$1', [taskId])).rows[0];
  assert.equal(updatedTask.status, "completed");
  assert.equal(updatedTask.summary.unresolved, 0);
  assert.ok((await pool.query('SELECT count(*)::int n FROM public."CacheInvalidation"')).rows[0].n >= 2);
});

test("#20 and #23 SQL loadContext recalls foreign Katakana↔Latin and single-char kanji typos while unknown org matches formal DB org", async () => {
  await pool.query(`INSERT INTO public."Person"(id,slug,"displayNameJa","displayNameJaSearch","updatedAt") VALUES
      ('p-mutiso','mutiso','アレクサンダー・ムティソ','アレクサンダームティソ',now()),
      ('p-yoshida','yoshida','吉田悠基','吉田悠基',now()),
      ('p-sato-ken','sato-ken','佐藤健','佐藤健',now());`);
  const input = manifestSchema.parse(manifest("wave3-sql-recall"));
  input.batches = input.batches.slice(0, 1);
  input.batches[0].organizations = [
    { key: "u_unknown", name: "試験大学", type: "unknown" },
    { key: "u_snap", name: "地域市民ランナーズ", type: "unknown" },
  ];
  input.batches[0].rows = [
    { key: "r_foreign", name: "Alexander MUTISO", organizationKey: "u_unknown", mark: "27:30.00", memberships: [], pbs: [] },
    { key: "r_typo", name: "吉田悠騎", organizationKey: "u_unknown", mark: "28:30.00", memberships: [], pbs: [] },
    { key: "r_sato", name: "佐藤翔", organizationKey: "u_snap", mark: "29:30.00", memberships: [], pbs: [] },
  ];
  const ctxLoaded = await db.loadContext(
    {
      id: "t-recall",
      mode: "apply",
      status: "running",
      inputManifest: { version: "event-governance/1", eventEditionId: "e" },
      leaseToken: "l",
      manifestHash: "h",
    },
    input.batches[0],
  );
  assert.ok(ctxLoaded.people.some((p) => p.id === "p-mutiso"), "foreign-script person must be recalled via SQL");
  assert.ok(ctxLoaded.people.some((p) => p.id === "p-yoshida"), "4-char 1-kanji typo must be recalled via SQL");
  assert.equal(ctxLoaded.people.some((p) => p.id === "p-sato-ken"), false, "3-char equal-length same-surname must not be false-recalled");
  assert.ok(ctxLoaded.organizations.some((o) => o.id === "u"), "existing formal university must be loaded for unknown org lookup");

  // Run full batch end-to-end with InlinePayloadStore where researcher confirms distinct for foreign/typo;
  // verify u_unknown reused formal 'u' (and created memberships) while u_snap stayed snapshot-only.
  const id = await db.submit(input, new InlinePayloadStore());
  const report = await new EventRunner(db, new InlinePayloadStore(), saver, {
    writeEnabled: true,
    researcher: async (req) => {
      if (req.kind === "normalization_cross_check") return { crossAnswer: { issues: [] }, evidence: [] };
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
            reason: "测试确认不同人",
            personAssessments: item.allowedIds.map((candidateId) => ({
              candidateId,
              nameRelation: "different" as const,
              samePersonPlausibility: "low" as const,
              reason: "测试不同人",
            })),
          })),
        },
        evidence: [],
      };
    },
  }).run(id);
  assert.equal(report?.status, "completed");
  assert.equal(report?.importedRows, 3);
  const results = (await pool.query('SELECT "organizationId","organizationNameSnapshot",mark FROM public."RaceResult"')).rows;
  assert.equal(results.filter((r) => r.organizationId === "u").length, 2);
  const snapRow = results.find((r) => r.mark === "29:30.00");
  assert.equal(snapRow?.organizationId, null);
  assert.equal(snapRow?.organizationNameSnapshot, "地域市民ランナーズ");
  assert.equal((await pool.query('SELECT count(*)::int n FROM public."Membership" WHERE "organizationId"=\'u\'')).rows[0].n, 2);
});

test("checkpoints omit read-only context blobs, clean succeeded batches immediately while keeping failed ones, and cleanupExpiredCheckpoints handles orphans and expired failed tasks", async () => {
  await pool.query('TRUNCATE governance_checkpoint.checkpoints, governance_checkpoint.checkpoint_blobs, governance_checkpoint.checkpoint_writes');

  // 1. Run full, membership_only, and person_facts_only batches and verify ZERO `context` blobs/writes are persisted
  //    during execution and succeeded checkpoints are deleted immediately upon batch commit.
  const fullId = await db.submit(manifest("slim-cp-full"), new InlinePayloadStore());
  let checkpointsBeforeApply = 0;
  let contextBlobsDuringRun = 0;
  let contextWritesDuringRun = 0;
  assert.equal(
    (await new EventRunner(db, new InlinePayloadStore(), saver, {
      writeEnabled: true,
      researcher: noResearch,
      beforeApply: async () => {
        checkpointsBeforeApply += (await pool.query(`SELECT count(*)::int n FROM governance_checkpoint.checkpoints`)).rows[0].n;
        contextBlobsDuringRun += (await pool.query(`SELECT count(*)::int n FROM governance_checkpoint.checkpoint_blobs WHERE channel='context'`)).rows[0].n;
        contextWritesDuringRun += (await pool.query(`SELECT count(*)::int n FROM governance_checkpoint.checkpoint_writes WHERE channel='context'`)).rows[0].n;
      },
    }).run(fullId))?.status,
    "completed",
  );
  const memInput = manifestSchema.parse(manifest("slim-cp-membership"));
  memInput.agentMode = "membership_only";
  memInput.batches = memInput.batches.slice(0, 1);
  const memId = await db.submit(memInput, new InlinePayloadStore());
  assert.equal(
    (await new EventRunner(db, new InlinePayloadStore(), saver, { writeEnabled: true, researcher: noResearch }).run(memId))?.status,
    "completed",
  );
  const factsInput = manifestSchema.parse(manifest("slim-cp-facts"));
  factsInput.agentMode = "person_facts_only";
  factsInput.batches = factsInput.batches.slice(0, 1);
  const factsId = await db.submit(factsInput, new InlinePayloadStore());
  assert.equal(
    (await new EventRunner(db, new InlinePayloadStore(), saver, { writeEnabled: true, researcher: noResearch }).run(factsId))?.status,
    "completed",
  );

  assert.ok(checkpointsBeforeApply > 0, "checkpoints must be written before batch commit");
  assert.equal(contextBlobsDuringRun, 0, "read-only Context must not be serialized into checkpoint_blobs");
  assert.equal(contextWritesDuringRun, 0, "read-only Context must not be serialized into checkpoint_writes");
  assert.equal(
    (await pool.query('SELECT count(*)::int n FROM governance_checkpoint.checkpoints')).rows[0].n,
    0,
    "succeeded batches must immediately delete their checkpoints",
  );

  // 2. Multi-batch task where batch 1 completes and batch 2 fails:
  //    batch 1's checkpoint is immediately deleted while batch 2's failed checkpoint is preserved for retry!
  const partialInput = manifestSchema.parse(manifest("slim-cp-partial-fail"));
  const partialId = await db.submit(partialInput, new InlinePayloadStore());
  let failOnce = true;
  await assert.rejects(
    new EventRunner(db, new InlinePayloadStore(), saver, {
      writeEnabled: true,
      researcher: noResearch,
      maxAttempts: 1,
      beforeApply: async () => {
        if (failOnce) {
          failOnce = false;
          return;
        }
        throw new Error("Simulated batch 2 failure");
      },
    }).run(partialId),
    /Simulated batch 2 failure/,
  );

  const remainingAfterFail = (await pool.query('SELECT DISTINCT thread_id FROM governance_checkpoint.checkpoints')).rows;
  assert.equal(remainingAfterFail.length, 1, "only failed batch 2 checkpoint should remain");
  const failedThreadId = remainingAfterFail[0].thread_id as string;

  // Insert an orphan checkpoint thread (no matching BatchAttempt) to verify fallback cleanup.
  await pool.query(
    `INSERT INTO governance_checkpoint.checkpoints (thread_id, checkpoint_ns, checkpoint_id, checkpoint, metadata)
     VALUES ('orphan-thread-1', '', 'cp-orphan-1', '{}'::jsonb, '{}'::jsonb)`,
  );

  const beforeObsCount = (await pool.query('SELECT count(*)::int n FROM governance."AgentExecution"')).rows[0].n;
  // With retentionDays=0 and failedRetentionDays=14, orphan is cleaned while recent failed batch 2 is preserved!
  const cleaned1 = await cleanupExpiredCheckpoints(pool, saver, 0, 14);
  assert.equal(cleaned1.deletedThreads, 1);
  assert.equal(cleaned1.retentionDays, 0);
  assert.equal(cleaned1.failedRetentionDays, 14);
  const remainingThreads = (await pool.query('SELECT DISTINCT thread_id FROM governance_checkpoint.checkpoints')).rows;
  assert.deepEqual(remainingThreads.map((r) => r.thread_id), [failedThreadId], "recent failed checkpoint must be preserved");
  // Running cleanup again immediately should be a no-op.
  assert.equal((await cleanupExpiredCheckpoints(pool, saver, 0, 14)).deletedThreads, 0);

  // Aging the abandoned failed task past 14 days allows fallback cleanup to reclaim it.
  await pool.query(
    `UPDATE governance."EventImportTask" SET "completedAt"=now()-interval '20 days', "updatedAt"=now()-interval '20 days' WHERE id=$1`,
    [partialId],
  );
  const cleaned2 = await cleanupExpiredCheckpoints(pool, saver, 0, 14);
  assert.equal(cleaned2.deletedThreads, 1);
  assert.equal((await pool.query('SELECT count(*)::int n FROM governance_checkpoint.checkpoints')).rows[0].n, 0);

  // Observability data in governance.* MUST be 100% untouched.
  assert.equal(
    (await pool.query('SELECT count(*)::int n FROM governance."AgentExecution"')).rows[0].n,
    beforeObsCount,
  );
});

test("dedupe_membership merges duplicate memberships cleanly in dry-run and apply with audit trail and mismatch guard", async () => {
  await pool.query(`INSERT INTO public."Membership"(id,"personId","organizationId",type,role,"startDate","endDate","startYear","endYear","startDateBasis","endDateBasis","endState","sourceId","updatedAt") VALUES
    ('m-keep-dated','p','u','enrolled','athlete','2022-04-01','2026-03-31',2022,2026,'unknown','unknown','unknown','s',now()),
    ('m-dup-inferred','p','u','enrolled','athlete','2022-04-01','2026-03-31',2022,2026,'inferred','inferred','ended','s',now()),
    ('m-dup-shell','p','u','enrolled','athlete',NULL,NULL,NULL,NULL,'unknown','unknown','unknown','s',now())`);

  const dry = await executeResolutionFile(
    db,
    {
      version: "governance-resolution/1",
      decisions: [
        {
          kind: "dedupe_membership",
          canonicalMembershipId: "m-keep-dated",
          duplicateMembershipId: "m-dup-inferred",
          reason: "合并同时间窗不同 basis/endState 的重复履历",
        },
        {
          kind: "dedupe_membership",
          canonicalMembershipId: "m-keep-dated",
          duplicateMembershipId: "m-dup-shell",
          reason: "合并无日期空壳履历",
        },
      ],
    },
    { apply: false, writeEnabled: false },
  );
  assert.equal(dry.mode, "dry_run");
  assert.equal(dry.decisionsProcessed, 2);
  // Dry-run rolled back cleanly:
  assert.equal(
    (await pool.query(`SELECT count(*)::int n FROM public."Membership" WHERE id IN ('m-keep-dated','m-dup-inferred','m-dup-shell')`)).rows[0].n,
    3,
  );

  const applied = await executeResolutionFile(
    db,
    {
      version: "governance-resolution/1",
      decisions: [
        {
          kind: "dedupe_membership",
          canonicalMembershipId: "m-keep-dated",
          duplicateMembershipId: "m-dup-inferred",
          reason: "合并同时间窗不同 basis/endState 的重复履历",
        },
        {
          kind: "dedupe_membership",
          canonicalMembershipId: "m-keep-dated",
          duplicateMembershipId: "m-dup-shell",
          reason: "合并无日期空壳履历",
        },
      ],
    },
    { apply: true, writeEnabled: true },
  );
  assert.equal(applied.mode, "apply");
  const survivor = (
    await pool.query(`SELECT "startDateBasis","endDateBasis","endState","dateEvidence" FROM public."Membership" WHERE id='m-keep-dated'`)
  ).rows[0];
  assert.equal(survivor.startDateBasis, "inferred");
  assert.equal(survivor.endDateBasis, "inferred");
  assert.equal(survivor.endState, "ended");
  assert.equal(survivor.dateEvidence.deduplicatedMemberships.length, 2);
  assert.equal(
    (await pool.query(`SELECT count(*)::int n FROM public."Membership" WHERE id IN ('m-dup-inferred','m-dup-shell')`)).rows[0].n,
    0,
  );
});

test("executeResolutionFile supports create_person and maps resolve_finding ignored to informational in Postgres", async () => {
  const taskId = await db.submit(
    {
      version: CONTRACT_VERSION,
      requestKey: "resolve-create-person-it",
      eventEditionId: "ed",
      mode: "apply",
      agentMode: "full",
      batches: [
        {
          unitType: "group",
          unitKey: "g-cp",
          sequence: 0,
          sourceId: "s",
          raceSlug: "race-slug",
          sourcePayload: {},
          organizations: [{ key: "o", name: "須磨学園高", type: "high_school" }],
          rows: [{ key: "bib-28", name: "山田 遼翔", organizationKey: "o", memberships: [], pbs: [] }],
          teams: [],
        },
      ],
    },
    store,
  );
  const batchId = (
    await pool.query(`SELECT id FROM governance."GovernanceBatch" WHERE "eventTaskId"=$1`, [taskId])
  ).rows[0].id as string;
  await pool.query(
    `UPDATE governance."GovernanceBatch" SET status='completed_with_unresolved', summary='{"unresolved":2}'::jsonb WHERE id=$1`,
    [batchId],
  );
  await pool.query(
    `UPDATE governance."EventImportTask" SET status='completed_with_unresolved', summary='{"unresolved":2,"unresolvedDetails":[],"observability":{"unresolvedFindings":2}}'::jsonb WHERE id=$1`,
    [taskId],
  );
  const f1 = "11111111-1111-4111-8111-111111111128";
  const f2 = "22222222-2222-4222-8222-222222222299";
  await pool.query(
    `INSERT INTO governance."GovernanceFinding" (id,"batchId","findingKey","findingCode","subjectRef",severity,"resolutionStatus",reason,"detailsAndEvidence")
     VALUES ($1,$2,'person:bib-28','identity_unresolved','bib-28','warning','unresolved','待核查','{}'::jsonb),
            ($3,$2,'person:dup-note','identity_unresolved','bib-99','warning','unresolved','重复记录','{}'::jsonb)`,
    [f1, batchId, f2],
  );

  const payload = {
    version: "governance-resolution/1" as const,
    actorId: "test-reviewer",
    decisions: [
      {
        kind: "create_person" as const,
        displayNameJa: "山田 遼翔",
        displayNameKana: "ヤマダ ハルト",
        registeredPrefecture: "兵庫",
        addNameVariants: ["山田遼翔"],
        sourceId: "s",
        sourceMappingKey: "kokuspo80:bib-28",
        sourceUrl: "https://example.org/kokuspo80",
        reason: "人工复核确认须磨学园山田辽翔为新人物",
        evidence: [{ url: "https://example.org/kokuspo80", quote: "山田 遼翔 須磨学園高" }],
        findingIds: [f1],
      },
      {
        kind: "resolve_finding" as const,
        findingIds: [f2],
        resolutionStatus: "ignored" as const,
        reason: "重复记录已由主任务追踪",
        evidence: [],
      },
    ],
  };

  const dry = await executeResolutionFile(db, payload, { apply: false, writeEnabled: false });
  assert.equal(dry.mode, "dry_run");
  assert.equal(dry.resolvedFindingCount, 2);
  const createdPersonId = dry.operations[0].details.personId as string;
  assert.equal(
    (await pool.query(`SELECT count(*)::int n FROM public."Person" WHERE id=$1`, [createdPersonId])).rows[0].n,
    0,
    "dry-run must roll back created Person",
  );

  const applied = await executeResolutionFile(db, payload, { apply: true, writeEnabled: true });
  assert.equal(applied.mode, "apply");
  assert.equal(applied.resolvedFindingCount, 2);
  assert.deepEqual(applied.cacheScopesInvalidated, ["player-detail", "competition-detail"]);

  const personRow = (
    await pool.query(
      `SELECT id,"displayNameJa","displayNameJaSearch","displayNameKana","registeredPrefecture" FROM public."Person" WHERE id=$1`,
      [createdPersonId],
    )
  ).rows[0];
  assert.equal(personRow.displayNameJa, "山田遼翔");
  assert.equal(personRow.displayNameJaSearch, "山田遼翔");
  assert.equal(personRow.displayNameKana, "ヤマダ ハルト");
  assert.equal(personRow.registeredPrefecture, "兵庫");

  const refRow = (
    await pool.query(
      `SELECT "personId","sourceUrl" FROM public."SourceReference" WHERE "sourceId"='s' AND "sourceEntityType"='person' AND "sourceEntityKey"='kokuspo80:bib-28'`,
    )
  ).rows[0];
  assert.equal(refRow.personId, createdPersonId);
  assert.equal(refRow.sourceUrl, "https://example.org/kokuspo80");

  const findingRows = (
    await pool.query(
      `SELECT id,"resolutionStatus","detailsAndEvidence" FROM governance."GovernanceFinding" WHERE id=ANY($1::uuid[])`,
      [[f1, f2]],
    )
  ).rows;
  assert.equal(findingRows.find((r) => r.id === f1)?.resolutionStatus, "resolved");
  assert.equal(findingRows.find((r) => r.id === f2)?.resolutionStatus, "informational");
  assert.equal(
    findingRows.find((r) => r.id === f2)?.detailsAndEvidence?.manualResolution?.status,
    "ignored",
  );

  const taskRow = (
    await pool.query(`SELECT status, summary FROM governance."EventImportTask" WHERE id=$1`, [taskId])
  ).rows[0];
  assert.equal(taskRow.status, "completed");
  assert.equal(taskRow.summary.unresolved, 0);

  // Re-running create_person with same sourceMappingKey must reject to prevent duplicates:
  await assert.rejects(
    () => executeResolutionFile(db, { ...payload, decisions: [payload.decisions[0]] }, { apply: true, writeEnabled: true }),
    /SourceReference already mapped/,
  );
});

test("#105 BusinessWriter updates existing legacy Membership in-place and persists PersonalBest.competitionName in Postgres", async () => {
  // Seed a legacy cmr-style origin membership (2024-2028, endState='unknown') on u for p
  await pool.query(
    `INSERT INTO public."Membership"
     (id,"personId","organizationId",type,"startYear","endYear","startDate","endDate","startDateBasis","endDateBasis","endState","updatedAt")
     VALUES('cmr-legacy-mem','p','u','origin',2024,2028,'2024-04-01','2028-03-31','inferred','inferred','unknown',now())`,
  );
  const input = manifest("hygiene-apply-105", "apply");
  input.batches = input.batches.slice(0, 1);
  input.batches[0].rows[0].pbs = [{ discipline: "m10000", mark: "28:05.00" }];
  input.batches[0].rows[0].memberships = [
    {
      organizationKey: "u",
      type: "enrolled",
      startYear: 2024,
      endYear: 2028,
      startDate: "2024-04-01",
      endDate: "2028-03-31",
      endState: "ongoing",
    },
  ] as unknown as typeof input.batches[0]["rows"][0]["memberships"];
  const taskId = await db.submit(input, store);
  const report = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: async () => {
      throw new Error("clean deterministic batch should not call LLM");
    },
  }).run(taskId);
  assert.equal(report?.status, "completed");

  const mems = (
    await pool.query(
      `SELECT id, type, "startYear", "endYear", "endState" FROM public."Membership" WHERE "personId"='p' AND "organizationId"='u'`,
    )
  ).rows;
  assert.equal(mems.length, 1, "must update legacy membership in-place instead of inserting duplicate gov_* row");
  assert.equal(mems[0].id, "cmr-legacy-mem");
  assert.equal(mems[0].type, "enrolled");
  assert.equal(mems[0].endState, "ongoing");

  const pb = (
    await pool.query(
      `SELECT mark, "competitionName", "achievedOn" FROM public."PersonalBest" WHERE "personId"='p' AND discipline='m10000'`,
    )
  ).rows[0];
  assert.ok(pb);
  assert.equal(pb.mark, "28:05.00");
  assert.equal(
    pb.competitionName,
    "試験駅伝",
    "PersonalBest.competitionName must be populated from Competition.nameJa",
  );
});

test("#137 marathon PB from single race result updates only when faster and never creates from scratch unless isDeclaredPb is true", async () => {
  // Case 1: No existing marathon PB + single race result (isDeclaredPb omitted/false) -> must NOT create PB
  const input1 = manifest("marathon-pb-skip-create-137", "apply");
  input1.batches = input1.batches.slice(0, 1);
  input1.batches[0].rows[0].pbs = [{ discipline: "marathon", mark: "2:25:10" }];
  const taskId1 = await db.submit(input1, store);
  const report1 = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: async () => {
      throw new Error("clean deterministic batch should not call LLM");
    },
  }).run(taskId1);
  assert.equal(report1?.status, "completed");
  const after1 = (
    await pool.query(
      `SELECT mark FROM public."PersonalBest" WHERE "personId"='p' AND discipline='marathon'`,
    )
  ).rows;
  assert.equal(after1.length, 0, "single-race marathon result must not create PB when none exists");

  // Case 2: No existing marathon PB + explicit PB declaration (isDeclaredPb: true) -> MUST create PB
  const input2 = manifest("marathon-pb-declared-create-137", "apply");
  input2.batches = input2.batches.slice(0, 1);
  input2.batches[0].rows[0].pbs = [
    { discipline: "marathon", mark: "2:10:00", isDeclaredPb: true },
  ] as unknown as typeof input2.batches[0]["rows"][0]["pbs"];
  const taskId2 = await db.submit(input2, store);
  const report2 = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: async () => {
      throw new Error("clean deterministic batch should not call LLM");
    },
  }).run(taskId2);
  assert.equal(report2?.status, "completed");
  const after2 = (
    await pool.query(
      `SELECT mark, "markMillis" FROM public."PersonalBest" WHERE "personId"='p' AND discipline='marathon'`,
    )
  ).rows;
  assert.equal(after2.length, 1);
  assert.equal(after2[0].mark, "2:10:00");

  // Case 3: Existing marathon PB (2:10:00) + faster single race result (2:07:30, isDeclaredPb omitted) -> MUST update PB
  const input3 = manifest("marathon-pb-faster-update-137", "apply");
  input3.batches = input3.batches.slice(0, 1);
  input3.batches[0].rows[0].pbs = [{ discipline: "marathon", mark: "2:07:30" }];
  const taskId3 = await db.submit(input3, store);
  const report3 = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: async () => {
      throw new Error("clean deterministic batch should not call LLM");
    },
  }).run(taskId3);
  assert.equal(report3?.status, "completed");
  const after3 = (
    await pool.query(
      `SELECT mark, "markMillis" FROM public."PersonalBest" WHERE "personId"='p' AND discipline='marathon'`,
    )
  ).rows;
  assert.equal(after3.length, 1);
  assert.equal(after3[0].mark, "2:07:30");

  // Case 4: ten_mile follows the exact same guard (no create without isDeclaredPb, create with isDeclaredPb, update when faster)
  const tm1 = manifest("ten-mile-pb-skip-create", "apply");
  tm1.batches = tm1.batches.slice(0, 1);
  tm1.batches[0].rows[0].pbs = [{ discipline: "ten_mile", mark: "47:30" }];
  const tmTask1 = await db.submit(tm1, store);
  const tmRep1 = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: async () => {
      throw new Error("clean deterministic batch should not call LLM");
    },
  }).run(tmTask1);
  assert.equal(tmRep1?.status, "completed");
  const tmAfter1 = (
    await pool.query(
      `SELECT mark FROM public."PersonalBest" WHERE "personId"='p' AND discipline='ten_mile'`,
    )
  ).rows;
  assert.equal(tmAfter1.length, 0, "single-race ten_mile result must not create PB when none exists");

  const tm2 = manifest("ten-mile-pb-declared-create", "apply");
  tm2.batches = tm2.batches.slice(0, 1);
  tm2.batches[0].rows[0].pbs = [
    { discipline: "ten_mile", mark: "46:10", isDeclaredPb: true },
  ] as unknown as typeof tm2.batches[0]["rows"][0]["pbs"];
  const tmTask2 = await db.submit(tm2, store);
  const tmRep2 = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: async () => {
      throw new Error("clean deterministic batch should not call LLM");
    },
  }).run(tmTask2);
  assert.equal(tmRep2?.status, "completed");
  const tmAfter2 = (
    await pool.query(
      `SELECT mark FROM public."PersonalBest" WHERE "personId"='p' AND discipline='ten_mile'`,
    )
  ).rows;
  assert.equal(tmAfter2.length, 1);
  assert.equal(tmAfter2[0].mark, "46:10");

  const tm3 = manifest("ten-mile-pb-faster-update", "apply");
  tm3.batches = tm3.batches.slice(0, 1);
  tm3.batches[0].rows[0].pbs = [{ discipline: "ten_mile", mark: "45:55" }];
  const tmTask3 = await db.submit(tm3, store);
  const tmRep3 = await new EventRunner(db, store, saver, {
    writeEnabled: true,
    researcher: async () => {
      throw new Error("clean deterministic batch should not call LLM");
    },
  }).run(tmTask3);
  assert.equal(tmRep3?.status, "completed");
  const tmAfter3 = (
    await pool.query(
      `SELECT mark FROM public."PersonalBest" WHERE "personId"='p' AND discipline='ten_mile'`,
    )
  ).rows;
  assert.equal(tmAfter3.length, 1);
  assert.equal(tmAfter3[0].mark, "45:55");
});
