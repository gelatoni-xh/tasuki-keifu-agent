import { japanRaceDate } from "./registration.js";
import { randomUUID } from "node:crypto";
import { Pool, types, type PoolClient } from "pg";
import {
  basis,
  expectedOrganizationTypesForCompetition,
  fingerprint,
  hasForeignNameScript,
  isUnsafeJuniorHighSchoolAlias,
  createPersonRecallMatcher,
  KANJI_VARIANT_FROM,
  KANJI_VARIANT_TO,
  normalizeName,
  normalizeOrganizationName,
  normalizeSearchName,
  organizationAbbreviationLikePattern,
  stripOrganizationPrefixForRecall,
} from "./rules.js";
import {
  manifestSchema,
  RULE_VERSION,
  type Manifest,
  type Context,
  type BatchInput,
  type Plan,
  type Membership,
  type Org,
  type Person,
  type PB,
} from "./contracts.js";
import type { PayloadStore } from "./storage.js";

// Prisma's business timestamps are UTC stored as timestamp-without-time-zone.
// node-postgres otherwise interprets them in the machine's local timezone.
export function createGovernancePool(
  connectionString: string,
  applicationName = "tasuki-governance-v2",
) {
  return new Pool({
    connectionString,
    application_name: applicationName,
    max: 6,
    types: {
      getTypeParser(oid: number, format?: "text" | "binary") {
        if (oid === 1114 && format !== "binary")
          return (value: string) => new Date(value.replace(" ", "T") + "Z");
        return types.getTypeParser(oid, format);
      },
    },
  });
}
export type Task = {
  id: string;
  mode: Manifest["mode"];
  status: string;
  inputManifest: { version: string; eventEditionId: string; agentMode?: "full" | "membership_only" | "person_facts_only" };
  leaseToken: string;
  manifestHash: string;
};
export type Batch = {
  id: string;
  status: string;
  rawPayloadRef: string;
  payloadHash: string;
  sequence: number;
  hasPayloadGzip?: boolean;
};
export const iso = (v: unknown): string | undefined =>
  v == null ? undefined : new Date(v as string).toISOString();
const date = (v: unknown) => iso(v)?.slice(0, 10);
export class LeaseLostError extends Error {
  constructor() {
    super("Task lease expired or ownership changed");
  }
}
export class StalePlanError extends Error {
  constructor(ref: string) {
    super(`Business context changed: ${ref}`);
  }
}
export class GovernanceDB {
  constructor(
    readonly pool: Pool,
    readonly readPool: Pool = pool,
  ) {}

  async currentRacePersonMap(input: BatchInput): Promise<Record<string, string>> {
    const c = await this.readPool.connect();
    try {
      const rows = (await c.query(
        `SELECT rr."personId", rr.rank, rr.mark, rr."isStarter"
         FROM public."RaceResult" rr JOIN public."Race" r ON r.id=rr."raceId"
         WHERE r.slug=$1 AND rr."sourceId"=$2`,
        [input.raceSlug, input.sourceId],
      )).rows;
      const out: Record<string, string> = {};
      for (const row of input.rows) {
        const matches = rows.filter((x) =>
          String(x.rank ?? "") === String(row.rank ?? "") &&
          String(x.mark ?? "") === String(row.mark ?? ""),
        );
        if (matches.length === 1 && matches[0].personId) out[row.key] = matches[0].personId;
      }
      return out;
    } finally { c.release(); }
  }
  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const result = await fn(c);
      await c.query("COMMIT");
      return result;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }
  async fenced<T>(task: Task, fn: (c: PoolClient) => Promise<T>) {
    // 所有会改变任务状态的操作都先锁定并验证 leaseToken，防止旧 worker 越权提交。
    return this.transaction(async (c) => {
      const result = await c.query(
        'SELECT id FROM governance."EventImportTask" WHERE id=$1 AND "leaseToken"=$2 AND "leaseUntil">clock_timestamp() AND status=\'running\' FOR UPDATE',
        [task.id, task.leaseToken],
      );
      if (!result.rowCount) throw new LeaseLostError();
      return fn(c);
    });
  }
  async validateManifestTargets(raw: unknown) {
    const manifest = manifestSchema.parse(raw);
    const edition = (
      await this.readPool.query(
        'SELECT id FROM public."CompetitionEdition" WHERE id=$1',
        [manifest.eventEditionId],
      )
    ).rows[0];
    if (!edition) {
      throw new Error(
        `Submit pre-flight failed: CompetitionEdition not found: ${manifest.eventEditionId}`,
      );
    }

    const raceSlugs = [...new Set(manifest.batches.map((b) => b.raceSlug))];
    const existingRaces = new Set(
      (
        await this.readPool.query(
          'SELECT slug FROM public."Race" WHERE "competitionEditionId"=$1 AND slug = ANY($2::text[])',
          [manifest.eventEditionId, raceSlugs],
        )
      ).rows.map((r: { slug: string }) => r.slug),
    );
    const missingRaces = raceSlugs.filter((s) => !existingRaces.has(s));
    if (missingRaces.length) {
      throw new Error(
        `Submit pre-flight failed: Race(s) missing or not in CompetitionEdition ${manifest.eventEditionId}: ${missingRaces.join(", ")}`,
      );
    }

    const sourceIds = [
      ...new Set(
        manifest.batches
          .flatMap((b) => [
            b.sourceId,
            ...b.rows.flatMap((r) => (r.pbs ?? []).map((pb) => pb.sourceId)),
          ])
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    if (sourceIds.length) {
      const existingSources = new Set(
        (
          await this.readPool.query(
            'SELECT id FROM public."Source" WHERE id = ANY($1::text[])',
            [sourceIds],
          )
        ).rows.map((r: { id: string }) => r.id),
      );
      const missingSources = sourceIds.filter((s) => !existingSources.has(s));
      if (missingSources.length) {
        throw new Error(
          `Submit pre-flight failed: Source(s) not found: ${missingSources.join(", ")}`,
        );
      }
    }
  }
  async submit(raw: unknown, store: PayloadStore) {
    const manifest = manifestSchema.parse(raw),
      hash = fingerprint(manifest);
    const refs = await Promise.all(manifest.batches.map((b) => store.put(b)));
    return this.transaction(async (c) => {
      // SQL 只保存精简 manifest 和对象引用；完整输入留在带 hash 校验的 payload 存储中。
      const compact = {
        version: manifest.version,
        eventEditionId: manifest.eventEditionId,
        batchCount: manifest.batches.length,
        agentMode: manifest.agentMode,
      };
      const ins = await c.query(
        'INSERT INTO governance."EventImportTask" (id,"requestKey","manifestHash",mode,"inputManifest") VALUES($1,$2,$3,$4,$5) ON CONFLICT("requestKey") DO NOTHING RETURNING id',
        [randomUUID(), manifest.requestKey, hash, manifest.mode, compact],
      );
      const task = (
        await c.query(
          'SELECT id,"manifestHash" FROM governance."EventImportTask" WHERE "requestKey"=$1 FOR UPDATE',
          [manifest.requestKey],
        )
      ).rows[0];
      if (task.manifestHash !== hash)
        throw new Error("requestKey was already used for different input/mode");
      if (ins.rowCount)
        for (const [i, b] of manifest.batches.entries()) {
          await c.query(
            'INSERT INTO governance."GovernanceBatch" (id,"eventTaskId","unitType","unitKey",sequence,"rawPayloadRef","payloadHash","payloadBytes","payloadGzip","recordCount") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
            [
              randomUUID(),
              task.id,
              b.unitType,
              b.unitKey,
              b.sequence,
              refs[i].ref,
              refs[i].hash,
              refs[i].bytes,
              refs[i].gzip ?? null,
              b.rows.length,
            ],
          );
        }
      return task.id as string;
    });
  }
  async claim(taskId?: string, leaseSeconds = 120, allowApply = true): Promise<Task | null> {
    // SKIP LOCKED 允许多个 worker 找任务，同时避免领取同一个任务。
    return this.transaction(async (c) => {
      const row = (
        await c.query(
          'SELECT * FROM governance."EventImportTask" WHERE ($1::uuid IS NULL OR id=$1) AND (status=\'queued\' OR (status=\'running\' AND "leaseUntil"<clock_timestamp())) AND "nextRunAt"<=clock_timestamp() AND ($2::boolean OR mode <> \'apply\') ORDER BY "createdAt" FOR UPDATE SKIP LOCKED LIMIT 1',
          [taskId ?? null, allowApply],
        )
      ).rows[0];
      if (!row) return null;
      const token = randomUUID();
      await c.query(
        'UPDATE governance."EventImportTask" SET status=\'running\',"leaseToken"=$2,"leaseUntil"=clock_timestamp()+$3*interval \'1 second\',"heartbeatAt"=clock_timestamp(),"updatedAt"=clock_timestamp() WHERE id=$1',
        [row.id, token, leaseSeconds],
      );
      return { ...row, leaseToken: token } as Task;
    });
  }
  async heartbeat(task: Task, seconds = 120) {
    // heartbeat 只有在旧租约仍有效时才成功，避免过期 worker 继续执行。
    const r = await this.pool.query(
      'UPDATE governance."EventImportTask" SET "heartbeatAt"=clock_timestamp(),"leaseUntil"=clock_timestamp()+$3*interval \'1 second\' WHERE id=$1 AND "leaseToken"=$2 AND status=\'running\' AND "leaseUntil">clock_timestamp()',
      [task.id, task.leaseToken, seconds],
    );
    if (!r.rowCount) throw new LeaseLostError();
  }
  async batches(taskId: string): Promise<Batch[]> {
    return (
      await this.pool.query(
        'SELECT id,"eventTaskId","unitType","unitKey",sequence,"rawPayloadRef","payloadHash","payloadBytes","recordCount",status,summary,"createdAt","updatedAt","completedAt",("payloadGzip" IS NOT NULL) AS "hasPayloadGzip" FROM governance."GovernanceBatch" WHERE "eventTaskId"=$1 ORDER BY sequence',
        [taskId],
      )
    ).rows;
  }
  async batchPayloadGzip(batchId: string): Promise<Buffer | null> {
    const row = (
      await this.pool.query(
        'SELECT "payloadGzip" FROM governance."GovernanceBatch" WHERE id=$1',
        [batchId],
      )
    ).rows[0];
    return row?.payloadGzip ?? null;
  }
  async attempt(task: Task, batch: Batch, fresh = false) {
    // 普通重试复用 graph thread；stale plan 等需要重新规划时才创建新 attempt。
    return this.fenced(task, async (c) => {
      const old = (
        await c.query(
          'SELECT * FROM governance."BatchAttempt" WHERE "batchId"=$1 ORDER BY "attemptNo" DESC LIMIT 1',
          [batch.id],
        )
      ).rows[0];
      if (old && !fresh && ["running", "failed"].includes(old.status)) {
        await c.query(
          'UPDATE governance."BatchAttempt" SET status=\'running\',"endedAt"=NULL WHERE id=$1',
          [old.id],
        );
        return old as { id: string; graphThreadId: string; attemptNo: number };
      }
      if (old)
        await c.query(
          "UPDATE governance.\"BatchAttempt\" SET status='superseded' WHERE id=$1 AND status<>'succeeded'",
          [old.id],
        );
      const id = randomUUID(),
        thread = randomUUID(),
        n = (old?.attemptNo ?? 0) + 1;
      await c.query(
        'INSERT INTO governance."BatchAttempt" (id,"batchId","attemptNo","graphThreadId","inputFingerprint") VALUES($1,$2,$3,$4,$5)',
        [id, batch.id, n, thread, batch.payloadHash],
      );
      await c.query(
        'UPDATE governance."GovernanceBatch" SET status=\'running\',"updatedAt"=clock_timestamp() WHERE id=$1',
        [batch.id],
      );
      return { id, graphThreadId: thread, attemptNo: n };
    });
  }
  async savePlan(task: Task, attemptId: string, plan: Plan) {
    // 计划、finding 和 change 必须在同一受租约保护的事务中落库。
    await this.fenced(task, async (c) => {
      const executionIds: Record<string, string> = {};
      await c.query(
        'UPDATE governance."GovernanceChange" SET status=\'superseded\' WHERE "batchId"=$1 AND status=\'planned\' AND NOT ("idempotencyKey"=ANY($2::text[]))',
        [plan.batchId, plan.changes.map((change) => change.idempotencyKey)],
      );
      for (const a of plan.agents) {
        const r = await c.query(
          'INSERT INTO governance."AgentExecution" (id,"batchAttemptId","agentKey","agentVersion",status,"resultSummary",metrics,"endedAt") VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()) ON CONFLICT("batchAttemptId","agentKey","executionNo") DO UPDATE SET status=EXCLUDED.status,"resultSummary"=EXCLUDED."resultSummary",metrics=EXCLUDED.metrics,"endedAt"=EXCLUDED."endedAt" RETURNING id',
          [
            randomUUID(),
            attemptId,
            a.agentKey,
            RULE_VERSION,
            a.skipped ? "skipped" : "succeeded",
            { findings: a.findings.length, changes: a.changes.length },
            a.metrics,
          ],
        );
        executionIds[a.agentKey] = r.rows[0].id;
      }
      await c.query(
        'DELETE FROM governance."GovernanceFinding" WHERE "batchId"=$1 AND NOT ("findingKey"=ANY($2::text[]))',
        [plan.batchId, plan.findings.map((f) => f.key)],
      );
      const findingAgent = (code: string) =>
        code === "membership_organization_unresolved"
          ? executionIds.membership_organizations ?? executionIds.membership
          : code.startsWith("membership")
            ? executionIds.membership
            : code.startsWith("person_fact") || code === "insufficient_evidence"
              ? executionIds.person_facts ?? executionIds.normalization
              : executionIds.normalization;
      for (const f of plan.findings)
        await c.query(
          'INSERT INTO governance."GovernanceFinding" (id,"batchId","findingKey","findingCode","subjectRef",severity,"resolutionStatus",reason,"detailsAndEvidence","agentExecutionId") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT("batchId","findingKey") DO UPDATE SET "resolutionStatus"=EXCLUDED."resolutionStatus",reason=EXCLUDED.reason,"detailsAndEvidence"=EXCLUDED."detailsAndEvidence","agentExecutionId"=EXCLUDED."agentExecutionId"',
          [
            randomUUID(),
            plan.batchId,
            f.key,
            f.code,
            f.subjectRef,
            f.severity,
            f.status,
            f.reason,
            { evidence: f.evidence },
            findingAgent(f.code) ?? null,
          ],
        );
      for (const change of plan.changes)
        await c.query(
          'INSERT INTO governance."GovernanceChange" (id,"batchId","proposedByExecutionId","changeKey","idempotencyKey",operation,"entityRef","patchAndEvidence",revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8,(SELECT COALESCE(MAX(revision),0)+1 FROM governance."GovernanceChange" WHERE "batchId"=$2 AND "changeKey"=$4)) ON CONFLICT("idempotencyKey") DO UPDATE SET "patchAndEvidence"=EXCLUDED."patchAndEvidence",status=\'planned\' WHERE governance."GovernanceChange".status IN (\'planned\',\'superseded\')',
          [
            randomUUID(),
            plan.batchId,
            executionIds[change.agentKey] ?? null,
            change.key,
            change.idempotencyKey,
            change.operation.kind,
            change.key,
            change,
          ],
        );
    });
  }
  async retry(taskId: string) {
    const r = await this.pool.query(
      'UPDATE governance."EventImportTask" SET status=\'queued\',"leaseToken"=NULL,"leaseUntil"=NULL,"completedAt"=NULL,"errorMessage"=NULL WHERE id=$1 AND status=\'failed\' RETURNING id',
      [taskId],
    );
    if (!r.rowCount) throw new Error("Only a failed task can be retried");
  }
  async loadContext(task: Task, input: BatchInput, membershipOrganizations = false): Promise<Context> {
    const c = await this.readPool.connect();
    try {
      const race = (
        await c.query(
          `SELECT r.*, c.slug AS "competitionSlug", c."nameJa" AS "competitionName"
           FROM public."Race" r
           LEFT JOIN public."CompetitionEdition" ce ON ce.id = r."competitionEditionId"
           LEFT JOIN public."Competition" c ON c.id = ce."competitionId"
           WHERE r.slug=$1`,
          [input.raceSlug],
        )
      ).rows[0];
      if (
        !race ||
        race.competitionEditionId !== task.inputManifest.eventEditionId
      )
        throw new Error("Race missing or not in requested event edition");
      const sources = (
        await c.query(
          'SELECT id,reliability FROM public."Source" WHERE id=ANY($1::text[])',
          [
            [
              ...new Set([
                input.sourceId,
                ...input.rows.flatMap((r) =>
                  r.pbs.map((p) => p.sourceId).filter(Boolean),
                ),
              ]),
            ],
          ],
        )
      ).rows;
      const source = sources.find((s) => s.id === input.sourceId);
      if (!source) throw new Error("Missing import source");
      const sourceMappings = (
        await c.query(
          'SELECT "sourceId","sourceEntityType" AS "entityType","sourceEntityKey" AS "sourceKey","personId","organizationId" FROM public."SourceReference" WHERE "sourceId"=$1 AND "sourceEntityKey"=ANY($2::text[])',
          [
            input.sourceId,
            [
              ...input.rows.map(
                (r) => r.sourceKey ?? `${input.raceSlug}:${r.key}`,
              ),
              ...input.organizations.map(
                (o) => o.sourceKey ?? `org:${normalizeName(o.name)}`,
              ),
            ],
          ],
        )
      ).rows;
      const sqlNormName = (expr: string) =>
        `translate(lower(regexp_replace(normalize(${expr},NFKC),'[[:space:]・･]','','g')),$3,$4)`;
      const names = input.rows
        .flatMap((r) =>
          [r.name, r.kana, r.roman].filter((n): n is string => !!n),
        )
        .map(normalizeSearchName);
      const kanjiNames = input.rows
        .map((r) => normalizeSearchName(r.name))
        .filter((n) => /^[\p{Script=Han}々ヶ]+$/u.test(n) && [...n].length >= 3);
      const kanjiPrefixes = [...new Set(kanjiNames.map((n) => [...n].slice(0, 2).join("")))];
      const kanjiSuffixes = [...new Set(kanjiNames.map((n) => [...n].slice(-2).join("")))];
      const hasForeignRow = input.rows.some((r) =>
        [r.name, r.kana, r.roman].some((v) => !!v && hasForeignNameScript(v) && !/[\p{Script=Han}]/u.test(v)),
      );
      const peopleRows = (
        await c.query(
          `SELECT p.*, COALESCE((SELECT array_agg(n.value) FROM public."NameVariant" n WHERE n."personId"=p.id AND COALESCE(n.language,'')<>'slug'),'{}') AS aliases FROM public."Person" p
        WHERE ${sqlNormName('p."displayNameJa"')}=ANY($1::text[])
        OR ${sqlNormName('COALESCE(p."displayNameKana",\'\')')}=ANY($1::text[]) OR ${sqlNormName('COALESCE(p."displayNameRoman",\'\')')}=ANY($1::text[]) OR ${sqlNormName('COALESCE(p."displayNameEn",\'\')')}=ANY($1::text[])
        OR p.id=ANY($2::text[])
        OR EXISTS(SELECT 1 FROM public."NameVariant" n WHERE n."personId"=p.id AND COALESCE(n.language,'')<>'slug' AND ${sqlNormName("n.value")}=ANY($1::text[]))
        OR (cardinality($5::text[])>0 AND char_length(${sqlNormName('p."displayNameJa"')})>=3 AND (LEFT(${sqlNormName('p."displayNameJa"')},2)=ANY($5::text[]) OR RIGHT(${sqlNormName('p."displayNameJa"')},2)=ANY($6::text[])))`,
          [
            names,
            sourceMappings.map((m) => m.personId).filter(Boolean),
            KANJI_VARIANT_FROM,
            KANJI_VARIANT_TO,
            kanjiPrefixes,
            kanjiSuffixes,
          ],
        )
      ).rows;
      if (hasForeignRow) {
        const existingIds = new Set(peopleRows.map((p) => p.id));
        const foreignRows = (
          await c.query(
            `SELECT p.*, COALESCE((SELECT array_agg(n.value) FROM public."NameVariant" n WHERE n."personId"=p.id AND COALESCE(n.language,'')<>'slug'),'{}') AS aliases
             FROM public."Person" p
             WHERE p."displayNameJa" ~ '[A-Za-zァ-ヶー]'
                OR COALESCE(p."displayNameEn",'') <> ''
                OR EXISTS(SELECT 1 FROM public."NameVariant" n WHERE n."personId"=p.id AND COALESCE(n.language,'')<>'slug' AND n.value ~ '[A-Za-zァ-ヶー]')
             ORDER BY p."updatedAt" DESC
             LIMIT 500`,
          )
        ).rows;
        for (const row of foreignRows) {
          if (!existingIds.has(row.id)) {
            peopleRows.push(row);
            existingIds.add(row.id);
          }
        }
      }
      const mappedPersonIds = new Set(
        sourceMappings
          .map((m) => m.personId)
          .filter((id): id is string => !!id),
      );
      const matchesPersonRecall = createPersonRecallMatcher(input.rows);
      const people: Person[] = peopleRows
        .map((p) => ({
          ...p,
          aliases: [
            ...p.aliases,
            ...[p.displayNameKana, p.displayNameRoman, p.displayNameEn].filter(Boolean),
          ],
          updatedAt: iso(p.updatedAt),
          birthDate: date(p.birthDate),
        }))
        .filter((p) => mappedPersonIds.has(p.id) || matchesPersonRecall(p));
      // Only explicitly recorded association evidence can date the existing value.
      // A profile update, source access time, or unrelated race result is not evidence.
      const associationRefs = (await c.query(`SELECT "personId","sourceId",metadata->'registeredAssociation' AS evidence
        FROM public."SourceReference" WHERE "personId"=ANY($1::text[]) AND metadata ? 'registeredAssociation'`,
        [people.map(p => p.id)])).rows;
      for (const person of people) person.registeredAssociationEvidence = associationRefs
        .filter(r => r.personId === person.id && typeof r.evidence?.value === "string" && typeof r.evidence?.asOf === "string")
        .map(r => ({ value: r.evidence.value, asOf: r.evidence.asOf, sourceId: r.sourceId }));
      const membershipsRows = (
        await c.query(
          'SELECT m.*,o.type AS "organizationType" FROM public."Membership" m JOIN public."Organization" o ON o.id=m."organizationId" WHERE m."personId"=ANY($1::text[])',
          [people.map((p) => p.id)],
        )
      ).rows;
      const memberships: Membership[] = membershipsRows.map((m) => ({
        id: m.id,
        personId: m.personId,
        organizationId: m.organizationId,
        type: m.type,
        organizationType: m.organizationType,
        role: m.role,
        faculty: m.faculty ?? undefined, department: m.department ?? undefined, cohort: m.cohort ?? undefined,
        startYear: m.startYear ?? undefined,
        endYear: m.endYear ?? undefined,
        startDate: date(m.startDate),
        endDate: date(m.endDate),
        startBasis: basis(m.startDateBasis),
        endBasis: basis(m.endDateBasis),
        updatedAt: iso(m.updatedAt),
        evidence: m.dateEvidence ?? {},
        endState: m.endState ?? "unknown",
        exclusivityGroup: m.exclusivityGroup ?? undefined,
      }));
      // Bounded per candidate, with a truncation sentinel kept visible in context.
      const historicalResults = (await c.query(`SELECT h.* FROM public."Person" p
        CROSS JOIN LATERAL (SELECT rr.id,rr."personId",rr."organizationId",o."nameJa" AS "organizationName",
          rr."raceId",r.slug AS "raceSlug",r.name AS "raceName",r."startsAt" AS "raceDate",
          rr.mark,rr.notes,rr."isStarter",rr."sourceId"
          FROM public."RaceResult" rr JOIN public."Race" r ON r.id=rr."raceId"
          LEFT JOIN public."Organization" o ON o.id=rr."organizationId"
          WHERE rr."personId"=p.id AND rr."raceId"<>$2
          ORDER BY r."startsAt" DESC NULLS LAST,rr.id LIMIT 11) h
        WHERE p.id=ANY($1::text[])`, [people.map(p => p.id), race.id])).rows
        .map(r => ({ ...r, raceDate: date(r.raceDate) }));
      const historicalReferences = (await c.query(`SELECT h.* FROM public."Person" p
        CROSS JOIN LATERAL (SELECT sr.id,sr."personId",sr."sourceId",sr."sourceEntityKey" AS "sourceKey",
          sr."sourceEntityType" AS "entityType",sr."sourceUrl"
          FROM public."SourceReference" sr WHERE sr."personId"=p.id
          ORDER BY sr.id LIMIT 11) h WHERE p.id=ANY($1::text[])`, [people.map(p => p.id)])).rows;
      const sqlOrgNorm = (expr: string) =>
        `replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(translate(lower(regexp_replace(normalize(${expr},NFKC),'[[:space:]・･]','','g')),$8,$9),'高等学校$','高'),'高校$','高'),'中学校$','中'),'中学$','中'),'大学$','大'),'付属','附属')`;
      const orgNames = [
        ...new Set(
          input.organizations.flatMap((o) => {
            const raw = normalizeOrganizationName(o.name);
            const stripped = normalizeOrganizationName(stripOrganizationPrefixForRecall(o.name));
            return stripped && stripped !== raw ? [raw, stripped] : [raw];
          }),
        ),
      ];
      const orgRawNames = input.organizations.map((o) => normalizeName(o.name));
      const orgAbbrPatterns = [
        ...new Set(
          input.organizations
            .map((o) => organizationAbbreviationLikePattern(o.name, o.type))
            .filter((p): p is string => !!p),
        ),
      ];
      const orgPrefixes = [
        ...new Set(
          input.organizations.flatMap((o) => {
            const p1 = o.name.normalize("NFKC").slice(0, 2);
            const p2 = stripOrganizationPrefixForRecall(o.name).slice(0, 2);
            return p2 && p2 !== p1 ? [p1, p2] : [p1];
          }),
        ),
      ];
      const orgRows = (
        await c.query(
          `SELECT o.*, COALESCE((SELECT array_agg(n.value) FROM public."NameVariant" n WHERE n."organizationId"=o.id AND COALESCE(n.language,'')<>'slug'),'{}') AS aliases FROM public."Organization" o WHERE ${sqlOrgNorm('o."nameJa"')}=ANY($1::text[]) OR ${sqlOrgNorm('COALESCE(o."shortName",\'\')')}=ANY($1::text[]) OR LEFT(normalize(o."nameJa",NFKC),2)=ANY($3::text[]) OR o.slug=ANY($4::text[]) OR o.id=ANY($2::text[]) OR EXISTS(SELECT 1 FROM public."NameVariant" n WHERE n."organizationId"=o.id AND COALESCE(n.language,'')<>'slug' AND (${sqlOrgNorm("n.value")}=ANY($1::text[]) OR LEFT(normalize(n.value,NFKC),2)=ANY($3::text[])))
          OR (o.type IN ('university','high_school') AND cardinality($7::text[]) > 0 AND (${sqlOrgNorm('o."nameJa"')} LIKE ANY($7::text[]) OR EXISTS(SELECT 1 FROM public."NameVariant" n WHERE n."organizationId"=o.id AND COALESCE(n.language,'')<>'slug' AND ${sqlOrgNorm("n.value")} LIKE ANY($7::text[]))))
          OR ($5::boolean AND EXISTS(SELECT 1 FROM unnest($6::text[]) label
            WHERE length(label)>=2 AND (strpos(lower(regexp_replace(normalize(o."nameJa",NFKC),'[[:space:]・･]','','g')),label)>0
              OR EXISTS(SELECT 1 FROM public."NameVariant" n WHERE n."organizationId"=o.id AND COALESCE(n.language,'')<>'slug'
                AND strpos(lower(regexp_replace(normalize(n.value,NFKC),'[[:space:]・･]','','g')),label)>0))))`,
          [
            orgNames,
            [
              ...memberships.map((m) => m.organizationId),
              ...historicalResults.map(r => r.organizationId).filter(Boolean),
              ...sourceMappings.map((m) => m.organizationId).filter(Boolean),
            ],
            orgPrefixes,
            input.organizations.map((o) => o.slug).filter(Boolean),
            membershipOrganizations,
            orgRawNames,
            orgAbbrPatterns,
            KANJI_VARIANT_FROM,
            KANJI_VARIANT_TO,
          ],
        )
      ).rows;
      const organizations: Org[] = orgRows.map((o) => {
        const rawAliases: string[] = [...(o.aliases ?? []), ...(o.shortName ? [o.shortName] : [])];
        const safeAliases =
          o.type === "junior_high_school"
            ? rawAliases.filter((alias) => !isUnsafeJuniorHighSchoolAlias(o.nameJa, alias, o.type))
            : rawAliases;
        return {
          ...o,
          updatedAt: iso(o.updatedAt),
          aliases: safeAliases,
        };
      });
      const pbs: PB[] = (
        await c.query(
          'SELECT p.*,COALESCE(s.reliability,0) AS reliability FROM public."PersonalBest" p LEFT JOIN public."Source" s ON s.id=p."sourceId" WHERE p."personId"=ANY($1::text[])',
          [people.map((p) => p.id)],
        )
      ).rows.map((p) => ({ ...p, updatedAt: iso(p.updatedAt) }));
      const expectedOrganizationTypes = expectedOrganizationTypesForCompetition(
        race.competitionSlug ?? undefined,
        race.competitionName ?? undefined,
        input.raceSlug,
      );
      return {
        raceId: race.id,
        raceDate: date(race.startsAt),
        associationSourceDate: japanRaceDate(race.startsAt),
        editionId: race.competitionEditionId,
        ...(race.competitionSlug ? { competitionSlug: race.competitionSlug } : {}),
        ...(race.competitionName ? { competitionName: race.competitionName } : {}),
        ...(expectedOrganizationTypes ? { expectedOrganizationTypes } : {}),
        source,
        sources,
        people,
        organizations,
        memberships,
        pbs,
        sourceMappings,
        historicalResults,
        historicalReferences,
      };
    } finally {
      c.release();
    }
  }
}

export async function cleanupExpiredCheckpoints(
  pool: Pool,
  saver: { deleteThread(threadId: string): Promise<void> },
  retentionDays = 0,
  failedRetentionDays?: number,
): Promise<{ deletedThreads: number; retentionDays: number; failedRetentionDays?: number }> {
  const days = Math.max(0, Math.floor(retentionDays));
  const failedDays =
    failedRetentionDays !== undefined && Number.isFinite(failedRetentionDays) && failedRetentionDays > 0
      ? Math.floor(failedRetentionDays)
      : undefined;
  // Clean succeeded/superseded threads (immediately when days=0, or past TTL),
  // orphan checkpoint threads without any BatchAttempt, and optionally long-abandoned failed tasks.
  // Active running/queued tasks and recent failed tasks are always preserved for recovery.
  const succeeded = (
    await pool.query(
      `SELECT DISTINCT a."graphThreadId" AS thread_id
       FROM governance."BatchAttempt" a
       JOIN governance."GovernanceBatch" b ON b.id = a."batchId"
       JOIN governance."EventImportTask" t ON t.id = b."eventTaskId"
       WHERE a.status IN ('succeeded', 'superseded')
         AND EXISTS (
           SELECT 1 FROM governance_checkpoint.checkpoints cp
           WHERE cp.thread_id = a."graphThreadId"
         )
         AND (
           $1 = 0
           OR (t.status IN ('completed', 'completed_with_unresolved') AND t."completedAt" < now() - $1 * interval '1 day')
           OR (b.status IN ('completed', 'completed_with_unresolved') AND b."completedAt" < now() - $1 * interval '1 day')
           OR (a.status = 'superseded' AND a."endedAt" < now() - $1 * interval '1 day')
         )`,
      [days],
    )
  ).rows;
  const orphans = (
    await pool.query(
      `SELECT DISTINCT cp.thread_id
       FROM governance_checkpoint.checkpoints cp
       WHERE NOT EXISTS (
         SELECT 1 FROM governance."BatchAttempt" a
         WHERE a."graphThreadId" = cp.thread_id
       )`,
    )
  ).rows;
  const expiredFailed = failedDays
    ? (
        await pool.query(
          `SELECT DISTINCT a."graphThreadId" AS thread_id
           FROM governance."BatchAttempt" a
           JOIN governance."GovernanceBatch" b ON b.id = a."batchId"
           JOIN governance."EventImportTask" t ON t.id = b."eventTaskId"
           WHERE t.status = 'failed'
             AND b.status = 'failed'
             AND COALESCE(t."completedAt", t."updatedAt", a."endedAt", a."startedAt") < now() - $1 * interval '1 day'
             AND EXISTS (
               SELECT 1 FROM governance_checkpoint.checkpoints cp
               WHERE cp.thread_id = a."graphThreadId"
             )`,
          [failedDays],
        )
      ).rows
    : [];
  const threadIds = [...new Set([...succeeded, ...orphans, ...expiredFailed].map((r) => r.thread_id as string))];
  for (const threadId of threadIds) await saver.deleteThread(threadId);
  return {
    deletedThreads: threadIds.length,
    retentionDays: days,
    ...(failedDays !== undefined ? { failedRetentionDays: failedDays } : {}),
  };
}
