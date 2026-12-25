import {
  buildReadablePersonSlug,
  isOpaquePersonSlug,
  recordFormerOrganizationSlug,
  recordFormerPersonSlug,
  resolveAvailablePersonSlug,
} from "./person-slug.js";
import { associationAsOf, canonicalAssociation, decideAssociation } from "./registration.js";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { RULE_VERSION, type Change, type Operation, type Plan } from "./contracts.js";
import { GovernanceDB, iso, StalePlanError, type Task } from "./database.js";
import {
  canFoldMembershipDuplicate,
  isSchoolAttendanceDuplicateType,
  isUnsafeJuniorHighSchoolAlias,
  markMillis,
  normalizeName,
  normalizePersonDisplayNameJa,
  pickStrongerBasis,
  pickStrongerEndState,
  planMembershipDeduplication,
  stableId,
  type MembershipDedupLike,
} from "./rules.js";

const tables = {
  person: "Person",
  organization: "Organization",
  membership: "Membership",
  pb: "PersonalBest",
} as const;
export class BusinessWriter {
  constructor(
    readonly db: GovernanceDB,
    readonly writeEnabled: boolean,
  ) {}
  async apply(
    task: Task,
    plan: Plan,
    beforeCommit?: (client: PoolClient) => Promise<void>,
  ) {
    // graph 只提出 Plan；所有业务副作用集中在 writer，便于统一做版本和事务检查。
    if (plan.mode !== task.mode) throw new Error("Plan/task mode mismatch");
    if (task.mode === "apply" && !this.writeEnabled)
      throw new Error("GOVERNANCE_WRITE_ENABLED=true is required for apply");
    await this.db.fenced(task, async (c) => {
      const batch = (
        await c.query(
          'SELECT status,"eventTaskId" FROM governance."GovernanceBatch" WHERE id=$1 FOR UPDATE',
          [plan.batchId],
        )
      ).rows[0];
      if (!batch || batch.eventTaskId !== task.id)
        throw new Error("Batch is not owned by task");
      if (["completed", "completed_with_unresolved"].includes(batch.status))
        return;
      if (task.mode === "apply") {
        // 按稳定顺序加锁，并在任何操作前一次性校验版本，避免死锁和半套旧计划。
        const expected = Object.assign(
          {},
          ...plan.changes.map((x) => x.expectedVersions),
        ) as Record<string, string>;
        for (const [ref, version] of Object.entries(expected).sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          const [type, id] = ref.split(":");
          const table = tables[type as keyof typeof tables];
          if (!table || !id) throw new Error("Invalid version reference");
          const r = (
            await c.query(
              `SELECT "updatedAt" FROM public."${table}" WHERE id=$1 FOR UPDATE`,
              [id],
            )
          ).rows[0];
          if (!r || iso(r.updatedAt) !== version) throw new StalePlanError(ref);
        }
        const planned = (
          await c.query(
            'SELECT "idempotencyKey","patchAndEvidence",status FROM governance."GovernanceChange" WHERE "batchId"=$1 FOR UPDATE',
            [plan.batchId],
          )
        ).rows;
        for (const change of plan.changes) {
          const stored = planned.find(
            (r) => r.idempotencyKey === change.idempotencyKey,
          );
          if (!stored) throw new Error("Unsaved change plan");
          if (stored.status === "applied") continue;
          if (stored.status !== "planned")
            throw new Error("Change is not executable");
          const result = await this.execute(c, plan, change);
          await c.query(
            'UPDATE governance."GovernanceChange" SET status=\'applied\',"businessAuditRef"=$2,"appliedAt"=clock_timestamp(),"patchAndEvidence"="patchAndEvidence"||jsonb_build_object(\'appliedDiff\',$3::jsonb) WHERE "idempotencyKey"=$1',
            [
              change.idempotencyKey,
              result.auditId,
              JSON.stringify(result.diff),
            ],
          );
        }
        for (const scope of ["player-detail", "competition-detail"])
          await c.query(
            'INSERT INTO public."CacheInvalidation" (id,scope,version,"updatedAt") VALUES($1,$2,clock_timestamp(),clock_timestamp()) ON CONFLICT(scope) DO UPDATE SET version=clock_timestamp(),"updatedAt"=clock_timestamp()',
            [stableId("cache", scope), scope],
          );
      }
      if (beforeCommit) await beforeCommit(c);
      // dry_run 也会记录治理结果，但只有 apply 才执行上面的业务变更。
      const status = plan.findings.some((f) => f.status === "unresolved")
        ? "completed_with_unresolved"
        : "completed";
      await c.query(
        'UPDATE governance."GovernanceBatch" SET status=$2,summary=$3,"completedAt"=clock_timestamp(),"updatedAt"=clock_timestamp() WHERE id=$1',
        [plan.batchId, status, plan.summary],
      );
    });
  }
  private async execute(
    c: PoolClient,
    plan: Plan,
    change: Change,
  ): Promise<{ auditId: string; diff: { before: unknown; after: unknown } }> {
    const op = change.operation;
    let entityType: string = op.kind,
      entityId = change.key;
    let before: unknown = null,
      after: unknown = op;
    switch (op.kind) {
      case "create_organization": {
        entityType = "Organization";
        entityId = op.entity.id;
        const existing = (
          await c.query('SELECT * FROM public."Organization" WHERE id=$1', [
            entityId,
          ])
        ).rows[0];
        if (existing) {
          if (
            normalizeName(existing.nameJa) !== normalizeName(op.entity.nameJa)
          )
            throw new StalePlanError(`organization:${entityId}`);
          break;
        }
        const collision = (
          await c.query('SELECT id FROM public."Organization" WHERE slug=$1', [
            op.entity.slug,
          ])
        ).rowCount;
        await c.query(
          'INSERT INTO public."Organization" (id,slug,"nameJa",type,"updatedAt") VALUES($1,$2,$3,$4,clock_timestamp())',
          [
            entityId,
            collision ? `${op.entity.slug}-${entityId}` : op.entity.slug,
            op.entity.nameJa,
            op.entity.type,
          ],
        );
        break;
      }
      case "create_person": {
        entityType = "Person";
        entityId = op.entity.id;
        const displayNameJa = normalizePersonDisplayNameJa(
          op.entity.displayNameJa,
        );
        const existing = (
          await c.query('SELECT * FROM public."Person" WHERE id=$1', [entityId])
        ).rows[0];
        if (existing) {
          if (
            normalizeName(existing.displayNameJa) !==
            normalizeName(displayNameJa)
          )
            throw new StalePlanError(`person:${entityId}`);
          break;
        }
        const preferredBaseSlug = isOpaquePersonSlug(op.entity.slug)
          ? (buildReadablePersonSlug(op.entity.displayNameRoman) ?? op.entity.slug)
          : op.entity.slug;
        const finalSlug = await resolveAvailablePersonSlug(c, preferredBaseSlug);
        await c.query(
          'INSERT INTO public."Person" (id,slug,"displayNameJa","displayNameJaSearch","displayNameKana","displayNameRoman","birthDate","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp())',
          [
            entityId,
            finalSlug,
            displayNameJa,
            normalizeName(displayNameJa),
            op.entity.displayNameKana ?? null,
            op.entity.displayNameRoman ?? null,
            op.entity.birthDate ?? null,
          ],
        );
        break;
      }
      case "source_mapping": {
        entityType = "SourceReference";
        entityId = stableId(plan.sourceId, op.entityType, op.sourceKey);
        const column =
          op.entityType === "organization" ? "organizationId" : "personId";
        const existing = (
          await c.query(
            'SELECT * FROM public."SourceReference" WHERE "sourceId"=$1 AND "sourceEntityType"=$2 AND "sourceEntityKey"=$3 FOR UPDATE',
            [plan.sourceId, op.entityType, op.sourceKey],
          )
        ).rows[0];
        if (existing && existing[column] !== op.targetId)
          throw new StalePlanError(`source_mapping:${op.sourceKey}`);
        await c.query(
          `INSERT INTO public."SourceReference" (id,"sourceId","sourceEntityType","sourceEntityKey","${column}","sourceUrl","updatedAt") VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()) ON CONFLICT("sourceId","sourceEntityType","sourceEntityKey") DO UPDATE SET "sourceUrl"=COALESCE(EXCLUDED."sourceUrl",public."SourceReference"."sourceUrl"),"updatedAt"=clock_timestamp()`,
          [
            entityId,
            plan.sourceId,
            op.entityType,
            op.sourceKey,
            op.targetId,
            op.sourceUrl ?? null,
          ],
        );
        break;
      }
      case "name_variant": {
        entityType = "NameVariant";
        entityId = stableId(
          "alias",
          op.entityType,
          op.targetId,
          normalizeName(op.value),
        );
        const column =
          op.entityType === "person" ? "personId" : "organizationId";
        await c.query(
          `INSERT INTO public."NameVariant" (id,value,type,"${column}","sourceId","updatedAt") VALUES($1,$2,'media',$3,$4,clock_timestamp()) ON CONFLICT(id) DO NOTHING`,
          [entityId, op.value, op.targetId, plan.sourceId],
        );
        break;
      }
      case "delete_membership": {
        entityType = "Membership";
        entityId = op.membershipId;
        before = (await c.query(
          'SELECT * FROM public."Membership" WHERE id=$1 FOR UPDATE', [op.membershipId],
        )).rows[0];
        const retained = (await c.query(
          'SELECT * FROM public."Membership" WHERE id=$1 FOR UPDATE', [op.retainedId],
        )).rows[0] as (Record<string, unknown> & MembershipDedupLike) | undefined;
        const duplicate = before as (Record<string, unknown> & MembershipDedupLike) | undefined;
        if (!duplicate || !retained || duplicate.personId !== op.personId ||
            duplicate.organizationId !== op.organizationId ||
            !canFoldMembershipDuplicate(retained, duplicate))
          throw new StalePlanError(`membership:${op.membershipId}`);
        // Preserve stronger metadata & both source footprints on the surviving record and in the audit.
        const mergedStartBasis = pickStrongerBasis(retained.startDateBasis, duplicate.startDateBasis);
        const mergedEndBasis = pickStrongerBasis(retained.endDateBasis, duplicate.endDateBasis);
        const mergedEndState = pickStrongerEndState(retained.endState, duplicate.endState);
        const mergedNotes = retained.notes ?? duplicate.notes ?? null;
        await c.query(
          `UPDATE public."Membership"
           SET "startDateBasis"=$3,
               "endDateBasis"=$4,
               "endState"=$5,
               notes=$6,
               "dateEvidence"=COALESCE("dateEvidence",'{}'::jsonb)||jsonb_build_object('deduplicatedMemberships',COALESCE("dateEvidence"->'deduplicatedMemberships','[]'::jsonb)||jsonb_build_array($2::jsonb)),
               "updatedAt"=clock_timestamp()
           WHERE id=$1`,
          [op.retainedId, JSON.stringify(duplicate), mergedStartBasis, mergedEndBasis, mergedEndState, mergedNotes],
        );
        await c.query('DELETE FROM public."Membership" WHERE id=$1', [op.membershipId]);
        break;
      }
      case "membership": {
        const m = op.membership;
        entityType = "Membership";
        entityId = m.id;
        let existingRow =
          (
            await c.query(
              'SELECT m.*, o.type AS "organizationType" FROM public."Membership" m LEFT JOIN public."Organization" o ON o.id=m."organizationId" WHERE m.id=$1 FOR UPDATE OF m',
              [m.id],
            )
          ).rows[0] ?? null;
        // Defensive transactional upsert: if m.id is new, check whether a foldable row
        // already exists for the same (personId, organizationId, role) so a new gov_* ID
        // never creates a duplicate alongside a legacy cmr* or origin row.
        if (!existingRow) {
          const sameRoleRows = (
            await c.query(
              `SELECT m.*, o.type AS "organizationType"
               FROM public."Membership" m
               LEFT JOIN public."Organization" o ON o.id = m."organizationId"
               WHERE m."personId"=$1 AND m."organizationId"=$2 AND COALESCE(m.role::text,'athlete')=$3
               ORDER BY m.id
               FOR UPDATE OF m`,
              [m.personId, m.organizationId, m.role ?? "athlete"],
            )
          ).rows;
          const incomingLike: MembershipDedupLike = {
            id: m.id,
            personId: m.personId,
            organizationId: m.organizationId,
            organizationType: m.organizationType,
            type: m.type,
            role: m.role ?? "athlete",
            faculty: m.faculty ?? null,
            department: m.department ?? null,
            cohort: m.cohort ?? null,
            exclusivityGroup: m.exclusivityGroup ?? null,
            startYear: m.startYear ?? (m.startDate ? Number(m.startDate.slice(0, 4)) : null),
            endYear: m.endYear ?? (m.endDate ? Number(m.endDate.slice(0, 4)) : null),
            startDate: m.startDate ?? null,
            endDate: m.endDate ?? null,
            startBasis: m.startBasis,
            endBasis: m.endBasis,
            endState: m.endState,
            evidence: m.evidence ?? null,
          };
          const foldable = sameRoleRows.filter((row) => {
            const candidate: MembershipDedupLike = {
              id: row.id,
              personId: row.personId,
              organizationId: row.organizationId,
              organizationType: row.organizationType ?? m.organizationType,
              type: row.type,
              role: row.role ?? "athlete",
              faculty: row.faculty ?? null,
              department: row.department ?? null,
              cohort: row.cohort ?? null,
              exclusivityGroup: row.exclusivityGroup ?? null,
              startYear: row.startYear ?? null,
              endYear: row.endYear ?? null,
              startDate: row.startDate ?? null,
              endDate: row.endDate ?? null,
              startDateBasis: row.startDateBasis,
              endDateBasis: row.endDateBasis,
              endState: row.endState,
              notes: row.notes ?? null,
              dateEvidence: row.dateEvidence ?? null,
            };
            return (
              canFoldMembershipDuplicate(incomingLike, candidate) ||
              canFoldMembershipDuplicate(candidate, incomingLike)
            );
          });
          if (foldable.length === 1) {
            existingRow = foldable[0];
            entityId = existingRow.id;
          }
        }
        before = existingRow;
        if (existingRow && existingRow.id !== m.id) {
          const mergedType =
            isSchoolAttendanceDuplicateType(existingRow.organizationType ?? m.organizationType, existingRow.type) &&
            isSchoolAttendanceDuplicateType(existingRow.organizationType ?? m.organizationType, m.type) &&
            (existingRow.type === "enrolled" || m.type === "enrolled")
              ? "enrolled"
              : existingRow.type;
          const incomingStartYear = m.startYear ?? (m.startDate ? Number(m.startDate.slice(0, 4)) : null);
          const incomingEndYear = m.endYear ?? (m.endDate ? Number(m.endDate.slice(0, 4)) : null);
          const mergedStartBasis = pickStrongerBasis(existingRow.startDateBasis, m.startBasis);
          const mergedEndBasis = pickStrongerBasis(existingRow.endDateBasis, m.endBasis);
          const mergedEndState = pickStrongerEndState(existingRow.endState, m.endState);
          await c.query(
            `UPDATE public."Membership"
             SET type=$2,
                 "startDate"=COALESCE($3, "startDate"),
                 "endDate"=COALESCE($4, "endDate"),
                 "startYear"=COALESCE($5, "startYear"),
                 "endYear"=COALESCE($6, "endYear"),
                 "startDateBasis"=$7,
                 "endDateBasis"=$8,
                 "endState"=$9,
                 "dateEvidence"=COALESCE("dateEvidence",'{}'::jsonb)||$10::jsonb,
                 "exclusivityGroup"=COALESCE($11, "exclusivityGroup"),
                 "updatedAt"=clock_timestamp()
             WHERE id=$1`,
            [
              entityId,
              mergedType,
              m.startDate ?? null,
              m.endDate ?? null,
              incomingStartYear,
              incomingEndYear,
              mergedStartBasis,
              mergedEndBasis,
              mergedEndState,
              JSON.stringify(m.evidence ?? {}),
              m.exclusivityGroup ?? null,
            ],
          );
        } else {
          await c.query(
            `INSERT INTO public."Membership" (id,"personId","organizationId",type,"startDate","endDate","startYear","endYear","startDateBasis","endDateBasis","endState","dateEvidence","sourceId","exclusivityGroup","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,clock_timestamp()) ON CONFLICT(id) DO UPDATE SET type=EXCLUDED.type,"startDate"=EXCLUDED."startDate","endDate"=EXCLUDED."endDate","startYear"=EXCLUDED."startYear","endYear"=EXCLUDED."endYear","startDateBasis"=EXCLUDED."startDateBasis","endDateBasis"=EXCLUDED."endDateBasis","endState"=EXCLUDED."endState","dateEvidence"=COALESCE("Membership"."dateEvidence",'{}'::jsonb)||EXCLUDED."dateEvidence","exclusivityGroup"=EXCLUDED."exclusivityGroup","updatedAt"=clock_timestamp()`,
            [
              m.id,
              m.personId,
              m.organizationId,
              m.type,
              m.startDate ?? null,
              m.endDate ?? null,
              m.startYear ?? (m.startDate ? Number(m.startDate.slice(0, 4)) : null),
              m.endYear ?? (m.endDate ? Number(m.endDate.slice(0, 4)) : null),
              m.startBasis,
              m.endBasis,
              m.endState,
              m.evidence ?? {},
              plan.sourceId,
              m.exclusivityGroup ?? null,
            ],
          );
        }
        await c.query(
          'UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=$1',
          [m.personId],
        );
        break;
      }
      case "person_fact": {
        entityType = "Person";
        entityId = op.personId;
        const field = op.field;
        const p = (
          await c.query(
            `SELECT "${field}" FROM public."Person" WHERE id=$1 FOR UPDATE`,
            [entityId],
          )
        ).rows[0];
        if (!p) throw new Error("Missing fact target");
        if (op.field === "registeredPrefecture") {
          // Recheck in the same transaction under the Person lock, including resumed/old plans.
          const refs = await c.query(`SELECT metadata->'registeredAssociation' AS evidence FROM public."SourceReference"
            WHERE "personId"=$1 AND metadata ? 'registeredAssociation'`, [entityId]);
          const source = (await c.query('SELECT reliability FROM public."Source" WHERE id=$1', [plan.sourceId])).rows[0];
          const decision = decideAssociation(p[field], op.value, op.asOf,
            refs.rows.map(r => r.evidence).filter(e => typeof e?.value === "string" && typeof e?.asOf === "string"), source?.reliability ?? 0);
          if (canonicalAssociation(op.value) !== op.value || decision.action !== "write")
            throw new StalePlanError(`person:${entityId}`);
          const key = `registered-association:${entityId}:${op.asOf}`;
          await c.query(`INSERT INTO public."SourceReference"
            (id,"sourceId","sourceEntityType","sourceEntityKey","personId",metadata,"updatedAt")
            VALUES($1,$2,'person_fact',$3,$4,$5,clock_timestamp())
            ON CONFLICT("sourceId","sourceEntityType","sourceEntityKey") DO UPDATE
            SET metadata=EXCLUDED.metadata,"updatedAt"=clock_timestamp()`,
            [stableId(plan.sourceId, "person_fact", key), plan.sourceId, key, entityId,
              { registeredAssociation: { value: op.value, asOf: op.asOf, dateBasis: "race_date_jst" } }]);
        } else if (p[field] && (field === "birthDate" ? iso(p[field])?.slice(0, 10) : p[field]) !== op.value) {
          throw new StalePlanError(`person:${entityId}`);
        }
        before = p;
        await c.query(
          `UPDATE public."Person" SET "${field}"=$2,"updatedAt"=clock_timestamp() WHERE id=$1`,
          [entityId, op.value],
        );
        break;
      }
      case "personal_best": {
        entityType = "PersonalBest";
        const pbs = (
          await c.query(
            'SELECT * FROM public."PersonalBest" WHERE "personId"=$1 AND discipline=$2 FOR UPDATE',
            [op.personId, op.discipline],
          )
        ).rows;
        const old = pbs.sort(
          (a, b) => (a.markMillis ?? Infinity) - (b.markMillis ?? Infinity),
        )[0];
        if (old && old.markMillis !== null && old.markMillis <= op.markMillis)
          throw new StalePlanError(`pb:${old.id}`);
        entityId = old?.id ?? stableId("pb", op.personId, op.discipline);
        before = old ?? null;
        await c.query(
          'INSERT INTO public."PersonalBest" (id,"personId",discipline,mark,"markMillis","sourceId","achievedOn","competitionName","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()) ON CONFLICT(id) DO UPDATE SET mark=EXCLUDED.mark,"markMillis"=EXCLUDED."markMillis","sourceId"=EXCLUDED."sourceId","achievedOn"=COALESCE(EXCLUDED."achievedOn",public."PersonalBest"."achievedOn"),"competitionName"=COALESCE(EXCLUDED."competitionName",public."PersonalBest"."competitionName"),"updatedAt"=clock_timestamp()',
          [
            entityId,
            op.personId,
            op.discipline,
            op.mark,
            op.markMillis,
            op.sourceId,
            op.achievedOn ?? null,
            op.competitionName ?? null,
          ],
        );
        await c.query(
          'UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=$1',
          [op.personId],
        );
        break;
      }
      case "race_result": {
        entityType = "RaceResult";
        entityId = stableId("result", plan.sourceId, plan.raceId, op.row.key);
        const exact = (
          await c.query(
            'SELECT * FROM public."RaceResult" WHERE id=$1 FOR UPDATE',
            [entityId],
          )
        ).rows[0];
        const old =
          exact ??
          (
            await c.query(
              'SELECT * FROM public."RaceResult" WHERE "raceId"=$1 AND "personId"=$2 AND "sourceId"=$3 FOR UPDATE',
              [plan.raceId, op.personId, plan.sourceId],
            )
          ).rows;
        if (Array.isArray(old) && old.length === 1) {
          entityId = old[0].id;
          before = old[0];
        } else before = Array.isArray(old) ? null : old;
        await c.query(
          `INSERT INTO public."RaceResult" (id,"personId","raceId","organizationId","organizationNameSnapshot",mark,"markMillis",rank,"teamRank","gradeAtRace",notes,"sourceId","isEntry","isStarter","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,$13,clock_timestamp()) ON CONFLICT(id) DO UPDATE SET "personId"=EXCLUDED."personId","organizationId"=EXCLUDED."organizationId","organizationNameSnapshot"=EXCLUDED."organizationNameSnapshot",mark=EXCLUDED.mark,"markMillis"=EXCLUDED."markMillis",rank=EXCLUDED.rank,"teamRank"=EXCLUDED."teamRank","gradeAtRace"=EXCLUDED."gradeAtRace",notes=EXCLUDED.notes,"sourceId"=EXCLUDED."sourceId","isStarter"=EXCLUDED."isStarter","updatedAt"=clock_timestamp()`,
          [
            entityId,
            op.personId,
            plan.raceId,
            op.organizationId ?? null,
            op.organizationNameSnapshot ?? null,
            op.row.mark ?? null,
            op.row.mark ? markMillis(op.row.mark) : null,
            op.row.rank ?? null,
            op.row.teamRank ?? null,
            op.row.grade ?? null,
            op.row.notes ?? null,
            plan.sourceId,
            !/\bDNS\b|欠/u.test(op.row.notes ?? "") &&
              ((!!op.row.mark && markMillis(op.row.mark) !== null) ||
                /\b(?:DNF|DQ)\b/u.test(op.row.notes ?? "")),
          ],
        );
        break;
      }
      case "team_result": {
        entityType = "TeamCompetitionResult";
        const t = op.team;
        const orgId = op.organizationId ?? null;
        const squadLabel = orgId ? (t.squadLabel?.trim() ?? "") : "";
        const snapshot = orgId ? null : (op.teamNameSnapshot?.trim() || null);
        if (!orgId && !snapshot) {
          throw new Error(`Team result requires organizationId or teamNameSnapshot: ${t.organizationKey}`);
        }
        const teamNotes =
          t.leg === undefined
            ? (t.notes ?? null)
            : t.notes && /\b(?:OP|DNF|DQ)\b|オープン|途中棄権|棄権|失格/u.test(t.notes)
              ? t.notes
              : null;
        if (orgId && squadLabel) {
          const legacyEmpty = await c.query(
            'SELECT id, "finalMark" FROM public."TeamCompetitionResult" WHERE "competitionEditionId"=$1 AND "organizationId"=$2 AND "squadLabel"=\'\' LIMIT 1',
            [plan.editionId, orgId],
          );
          const alreadyHasSquad = await c.query(
            'SELECT 1 FROM public."TeamCompetitionResult" WHERE "competitionEditionId"=$1 AND "organizationId"=$2 AND "squadLabel"=$3 LIMIT 1',
            [plan.editionId, orgId, squadLabel],
          );
          if (
            legacyEmpty.rows.length > 0 &&
            alreadyHasSquad.rows.length === 0 &&
            (squadLabel === "A" || (t.finalMark && legacyEmpty.rows[0].finalMark === t.finalMark))
          ) {
            await c.query(
              'UPDATE public."TeamCompetitionResult" SET "squadLabel"=$1, "updatedAt"=clock_timestamp() WHERE id=$2',
              [squadLabel, legacyEmpty.rows[0].id],
            );
          }
        }
        entityId = orgId
          ? squadLabel
            ? stableId("team", plan.editionId, orgId, squadLabel)
            : stableId("team", plan.editionId, orgId)
          : stableId("team-snapshot", plan.editionId, snapshot!);
        const r = orgId
          ? await c.query(
              'INSERT INTO public."TeamCompetitionResult" (id,"competitionEditionId","organizationId","squadLabel","teamNameSnapshot","finalRank","finalMark","finalMarkMillis",notes,"sourceId","updatedAt") VALUES($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,clock_timestamp()) ON CONFLICT("competitionEditionId","organizationId","squadLabel") WHERE "organizationId" IS NOT NULL DO UPDATE SET "finalRank"=COALESCE(EXCLUDED."finalRank",public."TeamCompetitionResult"."finalRank"),"finalMark"=COALESCE(EXCLUDED."finalMark",public."TeamCompetitionResult"."finalMark"),"finalMarkMillis"=COALESCE(EXCLUDED."finalMarkMillis",public."TeamCompetitionResult"."finalMarkMillis"),notes=COALESCE(EXCLUDED.notes,public."TeamCompetitionResult".notes),"updatedAt"=clock_timestamp() RETURNING id',
              [
                entityId,
                plan.editionId,
                orgId,
                squadLabel,
                t.finalRank ?? null,
                t.finalMark ?? null,
                t.finalMark ? markMillis(t.finalMark) : null,
                teamNotes,
                plan.sourceId,
              ],
            )
          : await c.query(
              'INSERT INTO public."TeamCompetitionResult" (id,"competitionEditionId","organizationId","squadLabel","teamNameSnapshot","finalRank","finalMark","finalMarkMillis",notes,"sourceId","updatedAt") VALUES($1,$2,NULL,\'\',$3,$4,$5,$6,$7,$8,clock_timestamp()) ON CONFLICT("competitionEditionId","teamNameSnapshot") WHERE "organizationId" IS NULL AND "teamNameSnapshot" IS NOT NULL DO UPDATE SET "finalRank"=COALESCE(EXCLUDED."finalRank",public."TeamCompetitionResult"."finalRank"),"finalMark"=COALESCE(EXCLUDED."finalMark",public."TeamCompetitionResult"."finalMark"),"finalMarkMillis"=COALESCE(EXCLUDED."finalMarkMillis",public."TeamCompetitionResult"."finalMarkMillis"),notes=COALESCE(EXCLUDED.notes,public."TeamCompetitionResult".notes),"updatedAt"=clock_timestamp() RETURNING id',
              [
                entityId,
                plan.editionId,
                snapshot,
                t.finalRank ?? null,
                t.finalMark ?? null,
                t.finalMark ? markMillis(t.finalMark) : null,
                teamNotes,
                plan.sourceId,
              ],
            );
        entityId = r.rows[0].id;
        // Qualifiers have overall team totals without ekiden legs.
        if (t.leg === undefined) break;
        await c.query(
          'INSERT INTO public."TeamCompetitionLegSnapshot" (id,"teamCompetitionResultId",leg,"cumulativeRank","cumulativeMark","cumulativeMarkMillis","gapFromLeader","gapFromLeaderMillis",notes,"sourceId","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()) ON CONFLICT("teamCompetitionResultId",leg) DO UPDATE SET "cumulativeRank"=EXCLUDED."cumulativeRank","cumulativeMark"=EXCLUDED."cumulativeMark","cumulativeMarkMillis"=EXCLUDED."cumulativeMarkMillis","gapFromLeader"=EXCLUDED."gapFromLeader","gapFromLeaderMillis"=EXCLUDED."gapFromLeaderMillis",notes=EXCLUDED.notes,"updatedAt"=clock_timestamp()',
          [
            stableId(entityId, String(t.leg)),
            entityId,
            t.leg,
            t.cumulativeRank ?? null,
            t.cumulativeMark ?? null,
            t.cumulativeMark ? markMillis(t.cumulativeMark) : null,
            t.gapFromLeader ?? null,
            t.gapFromLeader ? markMillis(t.gapFromLeader) : null,
            t.notes ?? null,
            plan.sourceId,
          ],
        );
        break;
      }
      case "merge_person":
      case "merge_organization": {
        before = await merge(c, op, {
          deduplicateMemberships: op.kind === "merge_organization",
        });
        entityType = op.kind === "merge_person" ? "Person" : "Organization";
        entityId = op.canonicalId;
        break;
      }
      case "split_person": {
        await split(c, op);
        entityType = "Person";
        entityId = op.fromPersonId;
        break;
      }
      default: {
        const neverOp: never = op;
        throw new Error(`Unsupported operation: ${String(neverOp)}`);
      }
    }
    const diff = businessDiff(op, before);
    const audit = randomUUID();
    await c.query(
      'INSERT INTO public."AuditLog" (id,"entityType","entityId",action,"oldValue","newValue","reasonType","reasonNote","sourceId","actorType","actorId","batchId",metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,\'system\',\'governance-v2\',$10,$11)',
      [
        audit,
        entityType,
        entityId,
        op.kind === "delete_membership"
          ? "delete"
          : op.kind.startsWith("merge_")
          ? "merge"
          : op.kind === "split_person"
            ? "split"
            : before
              ? "update"
              : "create",
        before ? JSON.stringify(before) : null,
        JSON.stringify(after),
        op.kind.startsWith("merge_")
          ? "entity_merge"
          : op.kind === "split_person"
            ? "entity_split"
            : "import",
        change.reason,
        plan.sourceId,
        plan.batchId,
        {
          idempotencyKey: change.idempotencyKey,
          evidence: change.evidence,
          ruleVersion: RULE_VERSION,
        },
      ],
    );
    return { auditId: audit, diff };
  }
}

export async function deduplicateEntityMemberships(
  c: PoolClient,
  column: "personId" | "organizationId",
  entityId: string,
): Promise<Array<{ deletedId: string; retainedId: string }>> {
  const rows = (
    await c.query(
      `SELECT * FROM public."Membership" WHERE "${column}"=$1 ORDER BY "createdAt" ASC, id ASC FOR UPDATE`,
      [entityId],
    )
  ).rows as Array<Record<string, unknown> & MembershipDedupLike>;
  const removed: Array<{ deletedId: string; retainedId: string }> = [];
  for (const { keep, duplicates } of planMembershipDeduplication(rows)) {
    const retainedId = String(keep.id);
    let mergedStartBasis = keep.startDateBasis;
    let mergedEndBasis = keep.endDateBasis;
    let mergedEndState = keep.endState;
    let mergedNotes = keep.notes ?? null;
    for (const duplicate of duplicates) {
      const deletedId = String(duplicate.id);
      mergedStartBasis = pickStrongerBasis(mergedStartBasis, duplicate.startDateBasis);
      mergedEndBasis = pickStrongerBasis(mergedEndBasis, duplicate.endDateBasis);
      mergedEndState = pickStrongerEndState(mergedEndState, duplicate.endState);
      mergedNotes = mergedNotes ?? duplicate.notes ?? null;
      await c.query(
        `UPDATE public."Membership"
         SET "startDateBasis"=$3,
             "endDateBasis"=$4,
             "endState"=$5,
             notes=$6,
             "dateEvidence"=COALESCE("dateEvidence",'{}'::jsonb)||jsonb_build_object('deduplicatedMemberships',COALESCE("dateEvidence"->'deduplicatedMemberships','[]'::jsonb)||jsonb_build_array($2::jsonb)),
             "updatedAt"=clock_timestamp()
         WHERE id=$1`,
        [retainedId, JSON.stringify(duplicate), mergedStartBasis, mergedEndBasis, mergedEndState, mergedNotes],
      );
      await c.query('DELETE FROM public."Membership" WHERE id=$1', [deletedId]);
      removed.push({ deletedId, retainedId });
    }
  }
  return removed;
}

export async function mergeEntities(
  c: PoolClient,
  op: Extract<Operation, { kind: "merge_person" | "merge_organization" }>,
  options: { deduplicateMemberships?: boolean } = { deduplicateMemberships: true },
) {
  return merge(c, op, options);
}

async function merge(
  c: PoolClient,
  op: Extract<Operation, { kind: "merge_person" | "merge_organization" }>,
  options: { deduplicateMemberships?: boolean } = {},
) {
  if (!op.evidence.length || op.canonicalId === op.duplicateId)
    throw new Error("Merge requires evidence and distinct targets");
  const person = op.kind === "merge_person",
    table = person ? "Person" : "Organization",
    column = person ? "personId" : "organizationId";
  const entities = (
    await c.query(
      `SELECT * FROM public."${table}" WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE`,
      [[op.canonicalId, op.duplicateId]],
    )
  ).rows;
  if (entities.length !== 2)
    throw new StalePlanError(
      `${person ? "person" : "organization"}:${op.duplicateId}`,
    );
  const duplicate = entities.find((e) => e.id === op.duplicateId)!;
  // Preserve all reference rows; never delete a profile with unmoved associations.
  if (person) {
    const collisions = (
      await c.query(
        'SELECT 1 FROM public."RaceResult" a JOIN public."RaceResult" b ON a."raceId"=b."raceId" WHERE a."personId"=$1 AND b."personId"=$2 LIMIT 1',
        [op.canonicalId, op.duplicateId],
      )
    ).rowCount;
    if (collisions)
      throw new Error(
        "Merge plan must resolve overlapping race records explicitly",
      );
  } else {
    const collisions = (
      await c.query(
        'SELECT 1 FROM public."TeamCompetitionResult" a JOIN public."TeamCompetitionResult" b ON a."competitionEditionId"=b."competitionEditionId" AND a."squadLabel"=b."squadLabel" WHERE a."organizationId"=$1 AND b."organizationId"=$2 LIMIT 1',
        [op.canonicalId, op.duplicateId],
      )
    ).rowCount;
    if (collisions)
      throw new Error("Organization merge has team result collision");
  }
  if (person) {
    const canonical = entities.find(e => e.id === op.canonicalId)!;
    const a = canonical.registeredPrefecture, b = duplicate.registeredPrefecture;
    if (a && b && canonicalAssociation(a) !== canonicalAssociation(b)) {
      const refs = (await c.query(`SELECT "personId",metadata->'registeredAssociation' AS evidence
        FROM public."SourceReference" WHERE "personId"=ANY($1::text[]) AND metadata ? 'registeredAssociation'`,
        [[op.canonicalId, op.duplicateId]])).rows;
      const evidence = (id: string) => refs.filter(r => r.personId === id)
        .map(r => r.evidence).filter(e => typeof e?.value === "string" && typeof e?.asOf === "string");
      const ad = associationAsOf(a, evidence(op.canonicalId)), bd = associationAsOf(b, evidence(op.duplicateId));
      if (!ad || !bd || ad === bd) throw new Error("Merge has conflicting undated or same-date registered associations");
      if (bd > ad) await c.query('UPDATE public."Person" SET "registeredPrefecture"=$2 WHERE id=$1', [op.canonicalId, canonicalAssociation(b)]);
    }
  }
  const move = person
    ? [
        "Membership",
        "RaceResult",
        "PersonalBest",
        "SourceReference",
        "NameVariant",
      ]
    : [
        "Membership",
        "RaceResult",
        "SourceReference",
        "NameVariant",
        "TeamCompetitionResult",
        "PersonalBest",
      ];
  const movedCounts: Record<string, number> = {};
  for (const t of move)
    movedCounts[t] =
      (
        await c.query(
          `UPDATE public."${t}" SET "${column}"=$1,"updatedAt"=clock_timestamp() WHERE "${column}"=$2`,
          [op.canonicalId, op.duplicateId],
        )
      ).rowCount ?? 0;
  const canonical = entities.find((e) => e.id === op.canonicalId);
  const profileFields = person
    ? [
        "displayNameKana",
        "displayNameRoman",
        "displayNameZh",
        "displayNameEn",
        "birthDate",
        "hometown",
        "registeredPrefecture",
        "nationality",
        "heightCm",
        "weightKg",
      ]
    : [
        "nameKana",
        "nameRoman",
        "nameZh",
        "nameEn",
        "shortName",
        "location",
        "prefecture",
        "websiteUrl",
      ];
  for (const field of profileFields) {
    if (
      !person &&
      field === "shortName" &&
      canonical?.type === "junior_high_school" &&
      typeof duplicate.shortName === "string" &&
      isUnsafeJuniorHighSchoolAlias(canonical.nameJa, duplicate.shortName, canonical.type)
    ) {
      continue;
    }
    await c.query(
      `UPDATE public."${table}" canonical SET "${field}"=COALESCE(canonical."${field}",duplicate."${field}") FROM public."${table}" duplicate WHERE canonical.id=$1 AND duplicate.id=$2`,
      [op.canonicalId, op.duplicateId],
    );
  }
  const name = person ? duplicate.displayNameJa : duplicate.nameJa;
  const skipFormerTextAlias =
    !person &&
    canonical?.type === "junior_high_school" &&
    typeof name === "string" &&
    isUnsafeJuniorHighSchoolAlias(canonical.nameJa, name, canonical.type);
  if (!skipFormerTextAlias) {
    await c.query(
      `INSERT INTO public."NameVariant" (id,value,type,"${column}","updatedAt") VALUES($1,$2,'former',$3,clock_timestamp())`,
      [randomUUID(), name, op.canonicalId],
    );
  }
  if (person && duplicate.slug) {
    await recordFormerPersonSlug(c, op.canonicalId, duplicate.slug);
  } else if (!person && duplicate.slug) {
    await recordFormerOrganizationSlug(c, op.canonicalId, duplicate.slug);
  }
  if (person)
    await c.query(
      'DELETE FROM public."PlayerRelationCache" WHERE "personId"=ANY($1::text[])',
      [[op.canonicalId, op.duplicateId]],
    );
  const deduplicatedMemberships = options.deduplicateMemberships
    ? await deduplicateEntityMemberships(c, column, op.canonicalId)
    : [];
  const deduplicatedPersonalBests = person
    ? await deduplicatePersonPersonalBests(c, op.canonicalId)
    : 0;
  await c.query(`DELETE FROM public."${table}" WHERE id=$1`, [op.duplicateId]);
  await c.query(
    `UPDATE public."${table}" SET "updatedAt"=clock_timestamp() WHERE id=$1`,
    [op.canonicalId],
  );
  return {
    canonical: entities.find((e) => e.id === op.canonicalId),
    duplicate,
    movedCounts,
    deduplicatedMemberships: deduplicatedMemberships.length,
    deduplicatedPersonalBests,
  };
}
async function deduplicatePersonPersonalBests(
  c: PoolClient,
  personId: string,
) {
  const res = await c.query(
    `WITH ranked AS (
       SELECT id,
              row_number() OVER (
                PARTITION BY "personId", discipline
                ORDER BY "markMillis" ASC NULLS LAST,
                         ("achievedOn" IS NOT NULL) DESC,
                         ("competitionName" IS NOT NULL) DESC,
                         "createdAt" ASC,
                         id ASC
              ) AS rn
       FROM public."PersonalBest"
       WHERE "personId"=$1
     )
     DELETE FROM public."PersonalBest"
     WHERE id IN (SELECT id FROM ranked WHERE rn > 1)`,
    [personId],
  );
  return res.rowCount ?? 0;
}
async function split(
  c: PoolClient,
  op: Extract<Operation, { kind: "split_person" }>,
) {
  if (
    !op.evidence.length ||
    op.target.id === op.fromPersonId ||
    (!op.raceResultIds.length && !op.membershipIds.length)
  )
    throw new Error("Split requires evidence and explicit associations");
  const from = (
    await c.query('SELECT id FROM public."Person" WHERE id=$1 FOR UPDATE', [
      op.fromPersonId,
    ])
  ).rowCount;
  if (!from) throw new StalePlanError(`person:${op.fromPersonId}`);
  const displayNameJa = normalizePersonDisplayNameJa(op.target.displayNameJa);
  const splitBaseSlug = isOpaquePersonSlug(op.target.slug)
    ? (buildReadablePersonSlug(op.target.displayNameRoman) ?? op.target.slug)
    : op.target.slug;
  const splitSlug = await resolveAvailablePersonSlug(c, splitBaseSlug);
  await c.query(
    'INSERT INTO public."Person" (id,slug,"displayNameJa","displayNameJaSearch","displayNameKana","displayNameRoman","birthDate","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp())',
    [
      op.target.id,
      splitSlug,
      displayNameJa,
      normalizeName(displayNameJa),
      op.target.displayNameKana ?? null,
      op.target.displayNameRoman ?? null,
      op.target.birthDate ?? null,
    ],
  );
  for (const [table, ids] of [
    ["RaceResult", op.raceResultIds],
    ["Membership", op.membershipIds],
    ["SourceReference", op.sourceReferenceIds],
  ] as const) {
    if (!ids.length) continue;
    const r = await c.query(
      `UPDATE public."${table}" SET "personId"=$1,"updatedAt"=clock_timestamp() WHERE id=ANY($2::text[]) AND "personId"=$3`,
      [op.target.id, ids, op.fromPersonId],
    );
    if (r.rowCount !== new Set(ids).size)
      throw new StalePlanError(`split:${table}`);
  }
  await c.query(
    'DELETE FROM public."PlayerRelationCache" WHERE "personId"=$1',
    [op.fromPersonId],
  );
  await c.query(
    'UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=$1',
    [op.fromPersonId],
  );
}

function businessDiff(
  op: Operation,
  before: unknown,
): { before: unknown; after: unknown } {
  let after: Record<string, unknown>;
  switch (op.kind) {
    case "delete_membership":
      after = { deleted: true, retainedId: op.retainedId };
      break;
    case "membership":
      after = {
        startYear: op.membership.startYear ?? (op.membership.startDate ? Number(op.membership.startDate.slice(0, 4)) : null),
        endYear: op.membership.endYear ?? (op.membership.endDate ? Number(op.membership.endDate.slice(0, 4)) : null),
        startDate: op.membership.startDate ?? null,
        endDate: op.membership.endDate ?? null,
        startDateBasis: op.membership.startBasis,
        endDateBasis: op.membership.endBasis,
        endState: op.membership.endState,
      };
      break;
    case "personal_best":
      after = {
        discipline: op.discipline,
        mark: op.mark,
        markMillis: op.markMillis,
        sourceId: op.sourceId,
      };
      break;
    case "person_fact":
      after = { [op.field]: op.value };
      break;
    case "race_result":
      after = {
        mark: op.row.mark ?? null,
        rank: op.row.rank ?? null,
        gradeAtRace: op.row.grade ?? null,
      };
      break;
    case "create_person":
      after = { displayNameJa: op.entity.displayNameJa };
      break;
    case "create_organization":
      after = { nameJa: op.entity.nameJa, type: op.entity.type };
      break;
    case "merge_person":
    case "merge_organization":
      after = { canonicalId: op.canonicalId, duplicateId: op.duplicateId };
      break;
    case "split_person":
      after = {
        fromPersonId: op.fromPersonId,
        targetId: op.target.id,
        movedRaceResults: op.raceResultIds.length,
        movedMemberships: op.membershipIds.length,
      };
      break;
    case "name_variant":
      after = { value: op.value };
      break;
    case "team_result":
      after = {
        organizationId: op.organizationId ?? null,
        squadLabel: op.organizationId ? (op.team.squadLabel?.trim() ?? "") : "",
        teamNameSnapshot: op.teamNameSnapshot ?? null,
        finalRank: op.team.finalRank ?? null,
        finalMark: op.team.finalMark ?? null,
        cumulativeMark: op.team.cumulativeMark ?? null,
      };
      break;
    case "source_mapping":
      after = { targetId: op.targetId };
      break;
  }
  const original =
    before && typeof before === "object"
      ? (before as Record<string, unknown>)
      : null;
  return {
    before: original
      ? Object.fromEntries(
          Object.keys(after).map((k) => [k, original[k] ?? null]),
        )
      : null,
    after,
  };
}
