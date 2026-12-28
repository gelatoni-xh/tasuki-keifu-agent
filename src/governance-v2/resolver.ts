import { buildReadablePersonSlug, resolveAvailablePersonSlug } from "./person-slug.js";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { evidenceSchema, RULE_VERSION } from "./contracts.js";
import type { GovernanceDB } from "./database.js";
import {
  isDnsRow,
  isUnsafeJuniorHighSchoolAlias,
  markMillis,
  normalizeName,
  normalizePersonDisplayNameJa,
  pickStrongerBasis,
  pickStrongerEndState,
  stableId,
} from "./rules.js";
import { mergeEntities } from "./writer.js";

const findingRefSchema = z.object({
  batchId: z.string().uuid(),
  findingKey: z.string().min(1),
});

const personProfilePatchSchema = z
  .object({
    displayNameKana: z.string().min(1).optional(),
    displayNameRoman: z.string().min(1).optional(),
    displayNameZh: z.string().min(1).optional(),
    displayNameEn: z.string().min(1).optional(),
    birthDate: z.iso.date().optional(),
    hometown: z.string().min(1).optional(),
    registeredPrefecture: z.string().min(1).optional(),
  })
  .strict();

const mergePersonDecisionSchema = z
  .object({
    kind: z.literal("merge_person"),
    canonicalId: z.string().min(1),
    duplicateId: z.string().min(1),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    profilePatch: personProfilePatchSchema.optional(),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict();

const mergeOrganizationDecisionSchema = z
  .object({
    kind: z.literal("merge_organization"),
    canonicalId: z.string().min(1),
    duplicateId: z.string().min(1),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict();

const bindRaceResultPersonDecisionSchema = z
  .object({
    kind: z.literal("bind_race_result_person"),
    personId: z.string().min(1),
    raceResultId: z.string().min(1).optional(),
    raceId: z.string().min(1).optional(),
    sourceId: z.string().min(1).optional(),
    organizationId: z.string().min(1).nullable().optional(),
    organizationNameSnapshot: z.string().min(1).nullable().optional(),
    row: z
      .object({
        key: z.string().min(1),
        mark: z.string().optional(),
        rank: z.number().int().positive().optional(),
        teamRank: z.number().int().positive().optional(),
        grade: z.number().int().min(1).max(6).optional(),
        notes: z.string().optional(),
        sourceKey: z.string().optional(),
        sourceUrl: z.url().optional(),
      })
      .strict()
      .optional(),
    addNameVariant: z.string().min(1).optional(),
    sourceMappingKey: z.string().min(1).optional(),
    sourceMappingType: z
      .enum(["person", "governance_person_observation"])
      .default("person"),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).default([]),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict()
  .refine(
    (d) => Boolean(d.raceResultId || (d.raceId && d.sourceId && d.row)),
    "bind_race_result_person requires either raceResultId or (raceId, sourceId, row)",
  );

const bindRaceResultOrganizationDecisionSchema = z
  .object({
    kind: z.literal("bind_race_result_organization"),
    raceResultIds: z.array(z.string().min(1)).min(1),
    organizationId: z.string().min(1),
    clearSnapshot: z.boolean().default(true),
    addNameVariant: z.string().min(1).optional(),
    sourceId: z.string().min(1).optional(),
    sourceMappingKey: z.string().min(1).optional(),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).default([]),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict();

const dedupeMembershipDecisionSchema = z
  .object({
    kind: z.literal("dedupe_membership"),
    canonicalMembershipId: z.string().min(1),
    duplicateMembershipId: z.string().min(1),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).default([]),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict()
  .refine(
    (d) => d.canonicalMembershipId !== d.duplicateMembershipId,
    "dedupe_membership requires distinct canonicalMembershipId and duplicateMembershipId",
  );

const createPersonDecisionSchema = z
  .object({
    kind: z.literal("create_person"),
    displayNameJa: z.string().min(1),
    displayNameKana: z.string().min(1).optional(),
    displayNameRoman: z.string().min(1).optional(),
    displayNameZh: z.string().min(1).optional(),
    displayNameEn: z.string().min(1).optional(),
    birthDate: z.iso.date().optional(),
    hometown: z.string().min(1).optional(),
    registeredPrefecture: z.string().min(1).optional(),
    addNameVariants: z.array(z.string().min(1)).default([]),
    sourceId: z.string().min(1).optional(),
    sourceMappingKey: z.string().min(1).optional(),
    sourceMappingType: z
      .enum(["person", "governance_person_observation"])
      .default("person"),
    sourceUrl: z.url().optional(),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict()
  .refine(
    (d) => !d.sourceMappingKey || Boolean(d.sourceId),
    "create_person with sourceMappingKey requires sourceId",
  );

const updatePersonDecisionSchema = z
  .object({
    kind: z.literal("update_person"),
    personId: z.string().min(1),
    displayNameJa: z.string().min(1).optional(),
    displayNameKana: z.string().min(1).optional(),
    displayNameRoman: z.string().min(1).optional(),
    displayNameZh: z.string().min(1).optional(),
    displayNameEn: z.string().min(1).optional(),
    birthDate: z.iso.date().optional(),
    hometown: z.string().min(1).optional(),
    registeredPrefecture: z.string().min(1).optional(),
    addNameVariants: z.array(z.string().min(1)).default([]),
    sourceId: z.string().min(1).optional(),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict()
  .refine(
    (d) =>
      d.displayNameJa !== undefined ||
      d.displayNameKana !== undefined ||
      d.displayNameRoman !== undefined ||
      d.displayNameZh !== undefined ||
      d.displayNameEn !== undefined ||
      d.birthDate !== undefined ||
      d.hometown !== undefined ||
      d.registeredPrefecture !== undefined ||
      d.addNameVariants.length > 0,
    "update_person requires at least one field to update",
  );

const organizationTypeEnum = z.enum([
  "unknown",
  "junior_high_school",
  "high_school",
  "university",
  "prefecture_representative",
  "student_union_select",
  "corporate_team",
  "company",
  "club",
  "organizer",
]);

const updateOrganizationDecisionSchema = z
  .object({
    kind: z.literal("update_organization"),
    organizationId: z.string().min(1),
    type: organizationTypeEnum.optional(),
    isActive: z.boolean().optional(),
    dissolvedAt: z.iso.date().nullable().optional(),
    websiteUrl: z.string().url().nullable().optional(),
    status: z.enum(["verified", "pending", "conflicting", "missing"]).optional(),
    notes: z.string().nullable().optional(),
    sourceId: z.string().min(1).optional(),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict()
  .refine(
    (d) =>
      d.type !== undefined ||
      d.isActive !== undefined ||
      d.dissolvedAt !== undefined ||
      d.websiteUrl !== undefined ||
      d.status !== undefined ||
      d.notes !== undefined,
    "update_organization requires at least one field to update",
  );

const unbindRaceResultOrganizationDecisionSchema = z
  .object({
    kind: z.literal("unbind_race_result_organization"),
    raceResultIds: z.array(z.string().min(1)).min(1),
    snapshotName: z.string().min(1).optional(),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict();

const deleteOrganizationDecisionSchema = z
  .object({
    kind: z.literal("delete_organization"),
    organizationId: z.string().min(1),
    clearPersonalBestOrganizationRef: z.boolean().default(false),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict();

const updateMembershipDecisionSchema = z
  .object({
    kind: z.literal("update_membership"),
    membershipId: z.string().min(1),
    type: z.enum(["origin", "enrolled", "affiliated", "graduated", "staff"]).optional(),
    role: z.enum(["athlete", "coach", "staff"]).optional(),
    startDate: z.iso.date().nullable().optional(),
    endDate: z.iso.date().nullable().optional(),
    startYear: z.number().int().min(1800).max(2200).nullable().optional(),
    endYear: z.number().int().min(1800).max(2200).nullable().optional(),
    startDateBasis: z.enum(["unknown", "source", "inferred"]).optional(),
    endDateBasis: z.enum(["unknown", "source", "inferred"]).optional(),
    endState: z.enum(["unknown", "ongoing", "ended"]).optional(),
    exclusivityGroup: z.enum(["employment", "team_registration"]).nullable().optional(),
    status: z.enum(["verified", "pending", "conflicting", "missing"]).optional(),
    notes: z.string().nullable().optional(),
    sourceId: z.string().min(1).optional(),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict()
  .refine(
    (d) =>
      d.type !== undefined ||
      d.role !== undefined ||
      d.startDate !== undefined ||
      d.endDate !== undefined ||
      d.startYear !== undefined ||
      d.endYear !== undefined ||
      d.startDateBasis !== undefined ||
      d.endDateBasis !== undefined ||
      d.endState !== undefined ||
      d.exclusivityGroup !== undefined ||
      d.status !== undefined ||
      d.notes !== undefined ||
      d.sourceId !== undefined,
    "update_membership requires at least one field to update",
  );

const createMembershipDecisionSchema = z
  .object({
    kind: z.literal("create_membership"),
    personId: z.string().min(1),
    organizationId: z.string().min(1),
    type: z.enum(["origin", "enrolled", "affiliated", "graduated", "staff"]),
    role: z.enum(["athlete", "coach", "staff"]).default("athlete"),
    startDate: z.iso.date().nullable().optional(),
    endDate: z.iso.date().nullable().optional(),
    startYear: z.number().int().min(1800).max(2200).nullable().optional(),
    endYear: z.number().int().min(1800).max(2200).nullable().optional(),
    startDateBasis: z.enum(["unknown", "source", "inferred"]).default("unknown"),
    endDateBasis: z.enum(["unknown", "source", "inferred"]).default("unknown"),
    endState: z.enum(["unknown", "ongoing", "ended"]).default("unknown"),
    exclusivityGroup: z.enum(["employment", "team_registration"]).nullable().optional(),
    status: z.enum(["verified", "pending", "conflicting", "missing"]).default("pending"),
    notes: z.string().nullable().optional(),
    sourceId: z.string().min(1).optional(),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict();

const deleteMembershipDecisionSchema = z
  .object({
    kind: z.literal("delete_membership"),
    membershipId: z.string().min(1),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict();

const reassignPersonalBestDecisionSchema = z
  .object({
    kind: z.literal("reassign_personal_best"),
    personalBestId: z.string().min(1),
    personId: z.string().min(1),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).min(1),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
  })
  .strict();

const resolveFindingDecisionSchema = z
  .object({
    kind: z.literal("resolve_finding"),
    findingIds: z.array(z.string().uuid()).default([]),
    findingKeys: z.array(findingRefSchema).default([]),
    resolutionStatus: z.enum(["resolved", "informational", "ignored"]).default("resolved"),
    reason: z.string().min(1),
    evidence: z.array(evidenceSchema).default([]),
  })
  .strict()
  .refine(
    (d) => d.findingIds.length > 0 || d.findingKeys.length > 0,
    "resolve_finding requires at least one findingId or findingKey",
  );

export const resolutionDecisionSchema = z.discriminatedUnion("kind", [
  createPersonDecisionSchema,
  updatePersonDecisionSchema,
  updateOrganizationDecisionSchema,
  deleteOrganizationDecisionSchema,
  createMembershipDecisionSchema,
  updateMembershipDecisionSchema,
  deleteMembershipDecisionSchema,
  reassignPersonalBestDecisionSchema,
  mergePersonDecisionSchema,
  mergeOrganizationDecisionSchema,
  bindRaceResultPersonDecisionSchema,
  bindRaceResultOrganizationDecisionSchema,
  unbindRaceResultOrganizationDecisionSchema,
  dedupeMembershipDecisionSchema,
  resolveFindingDecisionSchema,
]);

export const resolutionFileSchema = z
  .object({
    version: z.literal("governance-resolution/1"),
    actorId: z.string().min(1).default("governance-resolve-cli"),
    reasonNote: z.string().optional(),
    decisions: z.array(resolutionDecisionSchema).min(1),
  })
  .strict();

export type ResolutionFile = z.infer<typeof resolutionFileSchema>;
export type ResolutionDecision = z.infer<typeof resolutionDecisionSchema>;

export type ResolutionExecutionSummary = {
  mode: "dry_run" | "apply";
  decisionsProcessed: number;
  operations: Array<{
    index: number;
    kind: ResolutionDecision["kind"];
    auditId: string;
    details: Record<string, unknown>;
  }>;
  resolvedFindingCount: number;
  refreshedBatchIds: string[];
  refreshedTaskIds: string[];
  cacheScopesInvalidated: string[];
};

const DRY_RUN_ROLLBACK = Symbol("DRY_RUN_ROLLBACK");

type ExistingMembershipRow = {
  id: string;
  personId: string;
  organizationId: string;
  type: string;
  role: string;
  startDate: Date | string | null;
  endDate: Date | string | null;
  startYear: number | null;
  endYear: number | null;
  startDateBasis: string;
  endDateBasis: string;
  endState: string;
  exclusivityGroup: string | null;
  status: string;
  notes: string | null;
  sourceId: string | null;
};

type CreateMembershipDecision = z.infer<typeof createMembershipDecisionSchema>;
type UpdateMembershipDecision = z.infer<typeof updateMembershipDecisionSchema>;

function toIsoDateOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value).trim();
  return s ? s.slice(0, 10) : null;
}

export function computeMembershipCreate(decision: CreateMembershipDecision) {
  const startDate = decision.startDate ?? null;
  const endDate = decision.endDate ?? null;
  const startYear =
    decision.startYear !== undefined
      ? decision.startYear
      : startDate
        ? Number(startDate.slice(0, 4))
        : null;
  const endYear =
    decision.endYear !== undefined
      ? decision.endYear
      : endDate
        ? Number(endDate.slice(0, 4))
        : null;

  if (startDate && startYear !== null && Number(startDate.slice(0, 4)) !== startYear) {
    throw new Error(
      `New Membership (${decision.personId}/${decision.organizationId}): startDate (${startDate}) mismatches startYear (${startYear})`,
    );
  }
  if (endDate && endYear !== null && Number(endDate.slice(0, 4)) !== endYear) {
    throw new Error(
      `New Membership (${decision.personId}/${decision.organizationId}): endDate (${endDate}) mismatches endYear (${endYear})`,
    );
  }
  if (startDate && endDate && startDate > endDate) {
    throw new Error(
      `New Membership (${decision.personId}/${decision.organizationId}): startDate (${startDate}) > endDate (${endDate})`,
    );
  }
  if (startYear !== null && endYear !== null && startYear > endYear) {
    throw new Error(
      `New Membership (${decision.personId}/${decision.organizationId}): startYear (${startYear}) > endYear (${endYear})`,
    );
  }
  if (startDate === null && startYear === null && decision.startDateBasis !== "unknown") {
    throw new Error(
      `New Membership (${decision.personId}/${decision.organizationId}): startDateBasis (${decision.startDateBasis}) requires startDate or startYear`,
    );
  }
  if (endDate === null && endYear === null && decision.endDateBasis !== "unknown") {
    throw new Error(
      `New Membership (${decision.personId}/${decision.organizationId}): endDateBasis (${decision.endDateBasis}) requires endDate or endYear`,
    );
  }

  return {
    type: decision.type,
    role: decision.role,
    startDate,
    endDate,
    startYear,
    endYear,
    startDateBasis: decision.startDateBasis,
    endDateBasis: decision.endDateBasis,
    endState: decision.endState,
    exclusivityGroup: decision.exclusivityGroup ?? null,
    status: decision.status,
    notes: decision.notes ?? null,
    sourceId: decision.sourceId ?? null,
  };
}

export function computeMembershipUpdate(
  existing: ExistingMembershipRow,
  decision: UpdateMembershipDecision,
) {
  const currentStartDate = toIsoDateOrNull(existing.startDate);
  const currentEndDate = toIsoDateOrNull(existing.endDate);
  const nextStartDate =
    decision.startDate !== undefined ? decision.startDate : currentStartDate;
  const nextEndDate =
    decision.endDate !== undefined ? decision.endDate : currentEndDate;

  let nextStartYear: number | null;
  if (decision.startYear !== undefined) {
    nextStartYear = decision.startYear;
  } else if (decision.startDate !== undefined) {
    nextStartYear = decision.startDate ? Number(decision.startDate.slice(0, 4)) : existing.startYear;
  } else if (nextStartDate && existing.startYear === null) {
    nextStartYear = Number(nextStartDate.slice(0, 4));
  } else {
    nextStartYear = existing.startYear;
  }

  let nextEndYear: number | null;
  if (decision.endYear !== undefined) {
    nextEndYear = decision.endYear;
  } else if (decision.endDate !== undefined) {
    nextEndYear = decision.endDate ? Number(decision.endDate.slice(0, 4)) : existing.endYear;
  } else if (nextEndDate && existing.endYear === null) {
    nextEndYear = Number(nextEndDate.slice(0, 4));
  } else {
    nextEndYear = existing.endYear;
  }

  const nextStartBasis = decision.startDateBasis ?? existing.startDateBasis;
  const nextEndBasis = decision.endDateBasis ?? existing.endDateBasis;
  const nextEndState = decision.endState ?? existing.endState;
  const nextType = decision.type ?? existing.type;
  const nextRole = decision.role ?? existing.role;
  const nextExclusivityGroup =
    decision.exclusivityGroup !== undefined
      ? decision.exclusivityGroup
      : existing.exclusivityGroup;
  const nextStatus = decision.status ?? existing.status;
  const nextNotes = decision.notes !== undefined ? decision.notes : existing.notes;
  const nextSourceId = decision.sourceId ?? existing.sourceId;

  if (nextStartDate && nextStartYear !== null && Number(nextStartDate.slice(0, 4)) !== nextStartYear) {
    throw new Error(
      `Membership ${existing.id}: startDate (${nextStartDate}) mismatches startYear (${nextStartYear})`,
    );
  }
  if (nextEndDate && nextEndYear !== null && Number(nextEndDate.slice(0, 4)) !== nextEndYear) {
    throw new Error(
      `Membership ${existing.id}: endDate (${nextEndDate}) mismatches endYear (${nextEndYear})`,
    );
  }
  if (nextStartDate && nextEndDate && nextStartDate > nextEndDate) {
    throw new Error(
      `Membership ${existing.id}: startDate (${nextStartDate}) > endDate (${nextEndDate})`,
    );
  }
  if (nextStartYear !== null && nextEndYear !== null && nextStartYear > nextEndYear) {
    throw new Error(
      `Membership ${existing.id}: startYear (${nextStartYear}) > endYear (${nextEndYear})`,
    );
  }
  if (nextStartDate === null && nextStartYear === null && nextStartBasis !== "unknown") {
    throw new Error(
      `Membership ${existing.id}: startDateBasis (${nextStartBasis}) requires startDate or startYear`,
    );
  }
  if (nextEndDate === null && nextEndYear === null && nextEndBasis !== "unknown") {
    throw new Error(
      `Membership ${existing.id}: endDateBasis (${nextEndBasis}) requires endDate or endYear`,
    );
  }

  return {
    type: nextType,
    role: nextRole,
    startDate: nextStartDate,
    endDate: nextEndDate,
    startYear: nextStartYear,
    endYear: nextEndYear,
    startDateBasis: nextStartBasis,
    endDateBasis: nextEndBasis,
    endState: nextEndState,
    exclusivityGroup: nextExclusivityGroup,
    status: nextStatus,
    notes: nextNotes,
    sourceId: nextSourceId,
  };
}

export type ExistingOrganizationRow = {
  id: string;
  type: string;
  isActive: boolean;
  dissolvedAt: Date | string | null;
  websiteUrl: string | null;
  status: string;
  notes: string | null;
};

type UpdateOrganizationDecision = z.infer<typeof updateOrganizationDecisionSchema>;

export function computeOrganizationUpdate(
  existing: ExistingOrganizationRow,
  decision: UpdateOrganizationDecision,
) {
  const nextType = decision.type ?? existing.type;
  const nextIsActive = decision.isActive ?? existing.isActive;
  const nextDissolvedAt =
    decision.dissolvedAt !== undefined
      ? decision.dissolvedAt
      : toIsoDateOrNull(existing.dissolvedAt);
  const nextWebsiteUrl =
    decision.websiteUrl !== undefined ? decision.websiteUrl : existing.websiteUrl;
  const nextStatus = decision.status ?? existing.status;
  const nextNotes = decision.notes !== undefined ? decision.notes : existing.notes;

  if (nextIsActive && nextDissolvedAt !== null) {
    throw new Error(
      `Organization ${existing.id}: active organization cannot have dissolvedAt (${nextDissolvedAt}); set isActive=false or clear dissolvedAt`,
    );
  }

  return {
    type: nextType,
    isActive: nextIsActive,
    dissolvedAt: nextDissolvedAt,
    websiteUrl: nextWebsiteUrl,
    status: nextStatus,
    notes: nextNotes,
  };
}

async function markFindingsResolved(
  c: PoolClient,
  input: {
    findingIds: string[];
    findingKeys: Array<{ batchId: string; findingKey: string }>;
    resolutionStatus: "resolved" | "informational" | "ignored";
    reason: string;
    evidence: Array<Record<string, unknown>>;
    actorId: string;
  },
): Promise<{ resolvedIds: string[]; batchIds: string[] }> {
  const resolvedIds = new Set<string>();
  const batchIds = new Set<string>();
  // Postgres finding_status CHECK permits ('resolved','unresolved','informational').
  const dbStatus =
    input.resolutionStatus === "ignored" ? "informational" : input.resolutionStatus;
  const patch = {
    manualResolution: {
      status: input.resolutionStatus,
      reason: input.reason,
      actorId: input.actorId,
      resolvedAt: new Date().toISOString(),
      evidence: input.evidence,
    },
  };

  if (input.findingIds.length) {
    const res = await c.query(
      `UPDATE governance."GovernanceFinding"
       SET "resolutionStatus"=$2,
           reason=CASE WHEN strpos(reason,$3)>0 THEN reason ELSE reason || '；人工复核确认：' || $3 END,
           "detailsAndEvidence"=COALESCE("detailsAndEvidence",'{}'::jsonb)||$4::jsonb
       WHERE id=ANY($1::uuid[]) AND "resolutionStatus"='unresolved'
       RETURNING id,"batchId"`,
      [input.findingIds, dbStatus, input.reason, JSON.stringify(patch)],
    );
    for (const row of res.rows) {
      resolvedIds.add(row.id);
      batchIds.add(row.batchId);
    }
  }

  for (const ref of input.findingKeys) {
    const res = await c.query(
      `UPDATE governance."GovernanceFinding"
       SET "resolutionStatus"=$3,
           reason=CASE WHEN strpos(reason,$4)>0 THEN reason ELSE reason || '；人工复核确认：' || $4 END,
           "detailsAndEvidence"=COALESCE("detailsAndEvidence",'{}'::jsonb)||$5::jsonb
       WHERE "batchId"=$1::uuid AND "findingKey"=$2 AND "resolutionStatus"='unresolved'
       RETURNING id,"batchId"`,
      [ref.batchId, ref.findingKey, dbStatus, input.reason, JSON.stringify(patch)],
    );
    for (const row of res.rows) {
      resolvedIds.add(row.id);
      batchIds.add(row.batchId);
    }
  }

  return { resolvedIds: [...resolvedIds], batchIds: [...batchIds] };
}

async function refreshGovernanceSummaries(
  c: PoolClient,
  batchIds: string[],
): Promise<{ refreshedBatchIds: string[]; refreshedTaskIds: string[] }> {
  if (!batchIds.length) {
    return { refreshedBatchIds: [], refreshedTaskIds: [] };
  }
  const taskIds = new Set<string>();
  for (const batchId of batchIds) {
    const remaining = (
      await c.query(
        `SELECT COUNT(*)::int AS n FROM governance."GovernanceFinding"
         WHERE "batchId"=$1::uuid AND "resolutionStatus"='unresolved'`,
        [batchId],
      )
    ).rows[0]?.n ?? 0;
    const updated = await c.query(
      `UPDATE governance."GovernanceBatch"
       SET status=CASE WHEN status IN ('completed','completed_with_unresolved')
                       THEN (CASE WHEN $2=0 THEN 'completed' ELSE 'completed_with_unresolved' END)
                       ELSE status END,
           summary=CASE WHEN summary IS NOT NULL
                        THEN jsonb_set(summary,'{unresolved}',to_jsonb($2::int),true)
                        ELSE summary END,
           "updatedAt"=clock_timestamp()
       WHERE id=$1::uuid
       RETURNING "eventTaskId"`,
      [batchId, remaining],
    );
    if (updated.rows[0]?.eventTaskId) {
      taskIds.add(updated.rows[0].eventTaskId);
    }
  }

  for (const taskId of taskIds) {
    const remainingRows = (
      await c.query(
        `SELECT f."findingCode" AS code, f.reason, f."subjectRef" AS "subjectRef"
         FROM governance."GovernanceFinding" f
         JOIN governance."GovernanceBatch" b ON b.id=f."batchId"
         WHERE b."eventTaskId"=$1::uuid AND f."resolutionStatus"='unresolved'
         ORDER BY f."subjectRef", f."findingCode"`,
        [taskId],
      )
    ).rows;
    const count = remainingRows.length;
    await c.query(
      `UPDATE governance."EventImportTask"
       SET status=CASE WHEN status IN ('completed','completed_with_unresolved')
                       THEN (CASE WHEN $2=0 THEN 'completed' ELSE 'completed_with_unresolved' END)
                       ELSE status END,
           summary=CASE WHEN summary IS NOT NULL THEN
             jsonb_set(
               jsonb_set(
                 jsonb_set(summary,'{unresolved}',to_jsonb($2::int),true),
                 '{unresolvedDetails}',$3::jsonb,true
               ),
               '{observability,unresolvedFindings}',to_jsonb($2::int),true
             )
             ELSE summary END,
           "updatedAt"=clock_timestamp()
       WHERE id=$1::uuid`,
      [taskId, count, JSON.stringify(remainingRows)],
    );
  }

  return { refreshedBatchIds: [...batchIds], refreshedTaskIds: [...taskIds] };
}

async function writeAudit(
  c: PoolClient,
  input: {
    entityType: string;
    entityId: string;
    action: "create" | "update" | "delete" | "verify" | "merge" | "split";
    reasonType: "entity_merge" | "source_correction" | "verification_update";
    reasonNote: string;
    actorId: string;
    oldValue?: unknown;
    newValue?: unknown;
    sourceId?: string | null;
    metadata?: Record<string, unknown>;
  },
) {
  const id = randomUUID();
  await c.query(
    `INSERT INTO public."AuditLog"
     (id,"entityType","entityId",action,"oldValue","newValue","reasonType","reasonNote","sourceId","actorType","actorId",metadata)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'admin',$10,$11)`,
    [
      id,
      input.entityType,
      input.entityId,
      input.action,
      input.oldValue !== undefined ? JSON.stringify(input.oldValue) : null,
      input.newValue !== undefined ? JSON.stringify(input.newValue) : null,
      input.reasonType,
      input.reasonNote,
      input.sourceId ?? null,
      input.actorId,
      {
        source: "governance-resolve-cli",
        ruleVersion: RULE_VERSION,
        ...(input.metadata ?? {}),
      },
    ],
  );
  return id;
}

export async function executeResolutionFile(
  db: GovernanceDB,
  raw: unknown,
  options: { apply: boolean; writeEnabled: boolean },
): Promise<ResolutionExecutionSummary> {
  const file = resolutionFileSchema.parse(raw);
  if (options.apply && !options.writeEnabled) {
    throw new Error("GOVERNANCE_WRITE_ENABLED=true is required for resolve --apply");
  }

  let result: ResolutionExecutionSummary | undefined;
  try {
    await db.transaction(async (c) => {
      const operations: ResolutionExecutionSummary["operations"] = [];
      const touchedBatchIds = new Set<string>();
      let resolvedFindingCount = 0;
      let businessMutated = false;
      let membershipUpdated = false;
      let organizationUpdated = false;

      for (const [index, decision] of file.decisions.entries()) {
        let auditId: string;
        let details: Record<string, unknown> = {};

        switch (decision.kind) {
          case "create_person": {
            const displayNameJa = normalizePersonDisplayNameJa(decision.displayNameJa);
            const displayNameJaSearch = normalizeName(displayNameJa);
            if (decision.sourceMappingKey && decision.sourceId) {
              const existingRef = (
                await c.query(
                  `SELECT "personId" FROM public."SourceReference"
                   WHERE "sourceId"=$1 AND "sourceEntityType"=$2 AND "sourceEntityKey"=$3 FOR UPDATE`,
                  [decision.sourceId, decision.sourceMappingType, decision.sourceMappingKey],
                )
              ).rows[0];
              if (existingRef?.personId) {
                throw new Error(
                  `SourceReference already mapped to person ${existingRef.personId}: ${decision.sourceId}:${decision.sourceMappingKey}`,
                );
              }
            }
            const personId =
              decision.sourceId && decision.sourceMappingKey
                ? stableId(decision.sourceId, "person", decision.sourceMappingKey)
                : stableId(
                    "manual_person",
                    displayNameJaSearch,
                    decision.birthDate ?? "",
                    decision.displayNameKana ?? "",
                    decision.displayNameRoman ?? "",
                    decision.reason,
                  );
            const existingPerson = (
              await c.query('SELECT id,"displayNameJa" FROM public."Person" WHERE id=$1 FOR UPDATE', [
                personId,
              ])
            ).rows[0];
            if (existingPerson) {
              throw new Error(
                `Person already exists for create_person target ID ${personId} (${existingPerson.displayNameJa})`,
              );
            }
            const baseSlug = buildReadablePersonSlug(decision.displayNameRoman) ?? `person-${personId}`;
            const slug = await resolveAvailablePersonSlug(c, baseSlug);
            await c.query(
              `INSERT INTO public."Person"
               (id,slug,"displayNameJa","displayNameJaSearch","displayNameKana","displayNameRoman","displayNameZh","displayNameEn","birthDate",hometown,"registeredPrefecture","updatedAt")
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,clock_timestamp())`,
              [
                personId,
                slug,
                displayNameJa,
                displayNameJaSearch,
                decision.displayNameKana ?? null,
                decision.displayNameRoman ?? null,
                decision.displayNameZh ?? null,
                decision.displayNameEn ?? null,
                decision.birthDate ?? null,
                decision.hometown ?? null,
                decision.registeredPrefecture ?? null,
              ],
            );
            for (const rawVariant of decision.addNameVariants) {
              const aliasValue = normalizePersonDisplayNameJa(rawVariant);
              await c.query(
                `INSERT INTO public."NameVariant" (id,value,type,"personId","sourceId","updatedAt")
                 VALUES($1,$2,'media',$3,$4,clock_timestamp()) ON CONFLICT(id) DO NOTHING`,
                [
                  stableId("alias", "person", personId, normalizeName(aliasValue)),
                  aliasValue,
                  personId,
                  decision.sourceId ?? null,
                ],
              );
            }
            if (decision.sourceMappingKey && decision.sourceId) {
              await c.query(
                `INSERT INTO public."SourceReference" (id,"sourceId","sourceEntityType","sourceEntityKey","personId","sourceUrl","updatedAt")
                 VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())
                 ON CONFLICT("sourceId","sourceEntityType","sourceEntityKey") DO UPDATE
                 SET "personId"=EXCLUDED."personId","sourceUrl"=COALESCE(EXCLUDED."sourceUrl",public."SourceReference"."sourceUrl"),"updatedAt"=clock_timestamp()`,
                [
                  stableId(decision.sourceId, decision.sourceMappingType, decision.sourceMappingKey),
                  decision.sourceId,
                  decision.sourceMappingType,
                  decision.sourceMappingKey,
                  personId,
                  decision.sourceUrl ?? null,
                ],
              );
            }
            businessMutated = true;
            details = {
              personId,
              slug,
              displayNameJa,
              sourceMappingKey: decision.sourceMappingKey ?? null,
            };
            auditId = await writeAudit(c, {
              entityType: "Person",
              entityId: personId,
              action: "create",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              newValue: {
                ...details,
                displayNameKana: decision.displayNameKana ?? null,
                displayNameRoman: decision.displayNameRoman ?? null,
                birthDate: decision.birthDate ?? null,
                registeredPrefecture: decision.registeredPrefecture ?? null,
              },
              sourceId: decision.sourceId ?? null,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "update_person": {
            const existing = (
              await c.query('SELECT * FROM public."Person" WHERE id=$1 FOR UPDATE', [
                decision.personId,
              ])
            ).rows[0];
            if (!existing) {
              throw new Error(`Person not found: ${decision.personId}`);
            }
            const updates: Record<string, unknown> = {};
            if (decision.displayNameJa !== undefined) {
              const normalizedJa = normalizePersonDisplayNameJa(decision.displayNameJa);
              updates.displayNameJa = normalizedJa;
              updates.displayNameJaSearch = normalizeName(normalizedJa);
            }
            for (const field of [
              "displayNameKana",
              "displayNameRoman",
              "displayNameZh",
              "displayNameEn",
              "birthDate",
              "hometown",
              "registeredPrefecture",
            ] as const) {
              if (decision[field] !== undefined) {
                updates[field] = decision[field];
              }
            }
            const entries = Object.entries(updates);
            if (entries.length > 0) {
              const sets = entries.map(([field], i) => `"${field}"=$${i + 2}`).join(", ");
              await c.query(
                `UPDATE public."Person" SET ${sets}, "updatedAt"=clock_timestamp() WHERE id=$1`,
                [decision.personId, ...entries.map(([, v]) => v)],
              );
            }
            for (const rawVariant of decision.addNameVariants) {
              const aliasValue = normalizePersonDisplayNameJa(rawVariant);
              await c.query(
                `INSERT INTO public."NameVariant" (id,value,type,"personId","sourceId","updatedAt")
                 VALUES($1,$2,'media',$3,$4,clock_timestamp()) ON CONFLICT(id) DO NOTHING`,
                [
                  stableId("alias", "person", decision.personId, normalizeName(aliasValue)),
                  aliasValue,
                  decision.personId,
                  decision.sourceId ?? null,
                ],
              );
            }
            await c.query('DELETE FROM public."PlayerRelationCache" WHERE "personId"=$1', [
              decision.personId,
            ]);
            businessMutated = true;
            details = {
              personId: decision.personId,
              updates,
              addNameVariants: decision.addNameVariants,
            };
            auditId = await writeAudit(c, {
              entityType: "Person",
              entityId: decision.personId,
              action: "update",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: {
                displayNameJa: existing.displayNameJa,
                displayNameJaSearch: existing.displayNameJaSearch,
                displayNameKana: existing.displayNameKana,
                displayNameRoman: existing.displayNameRoman,
                birthDate: existing.birthDate,
                hometown: existing.hometown,
                registeredPrefecture: existing.registeredPrefecture,
              },
              newValue: updates,
              sourceId: decision.sourceId ?? null,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "merge_person": {
            const merged = await mergeEntities(c, {
              kind: "merge_person",
              canonicalId: decision.canonicalId,
              duplicateId: decision.duplicateId,
              evidence: decision.evidence,
            });
            if (decision.profilePatch) {
              const entries = Object.entries(decision.profilePatch).filter(
                ([, v]) => v !== undefined,
              );
              for (const [field, value] of entries) {
                await c.query(
                  `UPDATE public."Person" SET "${field}"=$2,"updatedAt"=clock_timestamp() WHERE id=$1`,
                  [decision.canonicalId, value],
                );
              }
            }
            businessMutated = true;
            details = {
              canonicalId: decision.canonicalId,
              duplicateId: decision.duplicateId,
              movedCounts: merged.movedCounts,
              deduplicatedMemberships: merged.deduplicatedMemberships,
            };
            auditId = await writeAudit(c, {
              entityType: "Person",
              entityId: decision.canonicalId,
              action: "merge",
              reasonType: "entity_merge",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: { duplicate: merged.duplicate },
              newValue: details,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "update_organization": {
            const existing = (
              await c.query('SELECT * FROM public."Organization" WHERE id=$1 FOR UPDATE', [
                decision.organizationId,
              ])
            ).rows[0] as ExistingOrganizationRow | undefined;
            if (!existing) {
              throw new Error(`Organization not found: ${decision.organizationId}`);
            }
            const next = computeOrganizationUpdate(existing, decision);
            await c.query(
              `UPDATE public."Organization"
               SET type=$2,
                   "isActive"=$3,
                   "dissolvedAt"=$4,
                   "websiteUrl"=$5,
                   status=$6,
                   notes=$7,
                   "updatedAt"=clock_timestamp()
               WHERE id=$1`,
              [
                decision.organizationId,
                next.type,
                next.isActive,
                next.dissolvedAt,
                next.websiteUrl,
                next.status,
                next.notes,
              ],
            );
            businessMutated = true;
            organizationUpdated = true;
            details = {
              organizationId: decision.organizationId,
              type: next.type,
              isActive: next.isActive,
              dissolvedAt: next.dissolvedAt,
              websiteUrl: next.websiteUrl,
              status: next.status,
              notes: next.notes,
            };
            auditId = await writeAudit(c, {
              entityType: "Organization",
              entityId: decision.organizationId,
              action: "update",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: {
                type: existing.type,
                isActive: existing.isActive,
                dissolvedAt: toIsoDateOrNull(existing.dissolvedAt),
                websiteUrl: existing.websiteUrl,
                status: existing.status,
                notes: existing.notes,
              },
              newValue: next,
              sourceId: decision.sourceId ?? null,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "delete_organization": {
            const existing = (
              await c.query('SELECT * FROM public."Organization" WHERE id=$1 FOR UPDATE', [
                decision.organizationId,
              ])
            ).rows[0];
            if (!existing) {
              throw new Error(`Organization not found: ${decision.organizationId}`);
            }
            const [msCount, rrCount, tcrCount, pbCount] = await Promise.all([
              c
                .query(
                  'SELECT COUNT(*)::int AS n FROM public."Membership" WHERE "organizationId"=$1',
                  [decision.organizationId],
                )
                .then((r) => r.rows[0]?.n ?? 0),
              c
                .query(
                  'SELECT COUNT(*)::int AS n FROM public."RaceResult" WHERE "organizationId"=$1',
                  [decision.organizationId],
                )
                .then((r) => r.rows[0]?.n ?? 0),
              c
                .query(
                  'SELECT COUNT(*)::int AS n FROM public."TeamCompetitionResult" WHERE "organizationId"=$1',
                  [decision.organizationId],
                )
                .then((r) => r.rows[0]?.n ?? 0),
              c
                .query(
                  'SELECT COUNT(*)::int AS n FROM public."PersonalBest" WHERE "organizationId"=$1',
                  [decision.organizationId],
                )
                .then((r) => r.rows[0]?.n ?? 0),
            ]);
            if (msCount > 0 || rrCount > 0 || tcrCount > 0) {
              throw new Error(
                `Cannot delete Organization ${decision.organizationId} (${existing.nameJa}): still referenced by memberships=${msCount}, raceResults=${rrCount}, teamCompetitionResults=${tcrCount}`,
              );
            }
            let clearedPersonalBestCount = 0;
            if (pbCount > 0) {
              if (!decision.clearPersonalBestOrganizationRef) {
                throw new Error(
                  `Cannot delete Organization ${decision.organizationId} (${existing.nameJa}): still referenced by personalBests=${pbCount} (set clearPersonalBestOrganizationRef=true to unlink)`,
                );
              }
              const pbUpdated = await c.query(
                'UPDATE public."PersonalBest" SET "organizationId"=NULL, "updatedAt"=clock_timestamp() WHERE "organizationId"=$1 RETURNING "personId"',
                [decision.organizationId],
              );
              clearedPersonalBestCount = pbUpdated.rowCount ?? 0;
              const affectedPbPersonIds = [...new Set(pbUpdated.rows.map((r) => r.personId))];
              if (affectedPbPersonIds.length > 0) {
                await c.query(
                  'DELETE FROM public."PlayerRelationCache" WHERE "personId"=ANY($1::text[])',
                  [affectedPbPersonIds],
                );
                await c.query(
                  'UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=ANY($1::text[])',
                  [affectedPbPersonIds],
                );
              }
            }
            await c.query('DELETE FROM public."Organization" WHERE id=$1', [
              decision.organizationId,
            ]);
            businessMutated = true;
            organizationUpdated = true;
            details = {
              deletedOrganizationId: decision.organizationId,
              nameJa: existing.nameJa,
              type: existing.type,
              clearedPersonalBestCount,
            };
            auditId = await writeAudit(c, {
              entityType: "Organization",
              entityId: decision.organizationId,
              action: "delete",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: existing,
              metadata: {
                clearedPersonalBestCount,
                evidence: decision.evidence,
                reasonNote: file.reasonNote,
              },
            });
            break;
          }
          case "merge_organization": {
            const merged = await mergeEntities(c, {
              kind: "merge_organization",
              canonicalId: decision.canonicalId,
              duplicateId: decision.duplicateId,
              evidence: decision.evidence,
            });
            businessMutated = true;
            organizationUpdated = true;
            details = {
              canonicalId: decision.canonicalId,
              duplicateId: decision.duplicateId,
              movedCounts: merged.movedCounts,
              deduplicatedMemberships: merged.deduplicatedMemberships,
            };
            auditId = await writeAudit(c, {
              entityType: "Organization",
              entityId: decision.canonicalId,
              action: "merge",
              reasonType: "entity_merge",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: { duplicate: merged.duplicate },
              newValue: details,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "bind_race_result_person": {
            const person = (
              await c.query('SELECT id,"displayNameJa" FROM public."Person" WHERE id=$1 FOR UPDATE', [
                decision.personId,
              ])
            ).rows[0];
            if (!person) {
              throw new Error(`Person not found: ${decision.personId}`);
            }
            let raceResultId = decision.raceResultId;
            let before: unknown = null;
            if (raceResultId) {
              before = (
                await c.query('SELECT * FROM public."RaceResult" WHERE id=$1 FOR UPDATE', [
                  raceResultId,
                ])
              ).rows[0];
              if (!before) {
                throw new Error(`RaceResult not found: ${raceResultId}`);
              }
              await c.query(
                `UPDATE public."RaceResult"
                 SET "personId"=$2,
                     "organizationId"=COALESCE($3,"organizationId"),
                     "organizationNameSnapshot"=CASE WHEN $3 IS NOT NULL THEN NULL ELSE COALESCE($4,"organizationNameSnapshot") END,
                     "updatedAt"=clock_timestamp()
                 WHERE id=$1`,
                [
                  raceResultId,
                  decision.personId,
                  decision.organizationId ?? null,
                  decision.organizationNameSnapshot ?? null,
                ],
              );
            } else {
              const row = decision.row!;
              raceResultId = stableId("result", decision.sourceId!, decision.raceId!, row.key);
              const isStarter =
                !isDnsRow(row) &&
                ((!!row.mark && markMillis(row.mark) !== null) ||
                  /\b(?:DNF|DQ)\b/u.test(row.notes ?? ""));
              await c.query(
                `INSERT INTO public."RaceResult"
                 (id,"personId","raceId","organizationId","organizationNameSnapshot",mark,"markMillis",rank,"teamRank","gradeAtRace",notes,"sourceId","isEntry","isStarter","updatedAt")
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,$13,clock_timestamp())
                 ON CONFLICT(id) DO UPDATE SET
                   "personId"=EXCLUDED."personId",
                   "organizationId"=EXCLUDED."organizationId",
                   "organizationNameSnapshot"=EXCLUDED."organizationNameSnapshot",
                   mark=EXCLUDED.mark,
                   "markMillis"=EXCLUDED."markMillis",
                   rank=EXCLUDED.rank,
                   "teamRank"=EXCLUDED."teamRank",
                   "gradeAtRace"=EXCLUDED."gradeAtRace",
                   notes=EXCLUDED.notes,
                   "isStarter"=EXCLUDED."isStarter",
                   "updatedAt"=clock_timestamp()`,
                [
                  raceResultId,
                  decision.personId,
                  decision.raceId!,
                  decision.organizationId ?? null,
                  decision.organizationId ? null : (decision.organizationNameSnapshot ?? null),
                  row.mark ?? null,
                  row.mark ? markMillis(row.mark) : null,
                  row.rank ?? null,
                  row.teamRank ?? null,
                  row.grade ?? null,
                  row.notes ?? null,
                  decision.sourceId!,
                  isStarter,
                ],
              );
            }
            if (decision.addNameVariant) {
              const aliasValue = normalizePersonDisplayNameJa(decision.addNameVariant);
              await c.query(
                `INSERT INTO public."NameVariant" (id,value,type,"personId","sourceId","updatedAt")
                 VALUES($1,$2,'media',$3,$4,clock_timestamp()) ON CONFLICT(id) DO NOTHING`,
                [
                  stableId("alias", "person", decision.personId, normalizeName(aliasValue)),
                  aliasValue,
                  decision.personId,
                  decision.sourceId ?? null,
                ],
              );
            }
            if (decision.sourceMappingKey && decision.sourceId) {
              await c.query(
                `INSERT INTO public."SourceReference" (id,"sourceId","sourceEntityType","sourceEntityKey","personId","sourceUrl","updatedAt")
                 VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())
                 ON CONFLICT("sourceId","sourceEntityType","sourceEntityKey") DO UPDATE
                 SET "personId"=EXCLUDED."personId","sourceUrl"=COALESCE(EXCLUDED."sourceUrl",public."SourceReference"."sourceUrl"),"updatedAt"=clock_timestamp()`,
                [
                  stableId(decision.sourceId, decision.sourceMappingType, decision.sourceMappingKey),
                  decision.sourceId,
                  decision.sourceMappingType,
                  decision.sourceMappingKey,
                  decision.personId,
                  decision.row?.sourceUrl ?? null,
                ],
              );
            }
            await c.query('DELETE FROM public."PlayerRelationCache" WHERE "personId"=$1', [
              decision.personId,
            ]);
            await c.query('UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=$1', [
              decision.personId,
            ]);
            businessMutated = true;
            details = {
              raceResultId,
              personId: decision.personId,
              organizationId: decision.organizationId ?? null,
            };
            auditId = await writeAudit(c, {
              entityType: "RaceResult",
              entityId: raceResultId,
              action: before ? "update" : "create",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: before,
              newValue: details,
              sourceId: decision.sourceId ?? null,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "bind_race_result_organization": {
            const org = (
              await c.query('SELECT id,"nameJa",type FROM public."Organization" WHERE id=$1 FOR UPDATE', [
                decision.organizationId,
              ])
            ).rows[0];
            if (!org) {
              throw new Error(`Organization not found: ${decision.organizationId}`);
            }
            const updated = await c.query(
              `UPDATE public."RaceResult"
               SET "organizationId"=$2,
                   "organizationNameSnapshot"=CASE WHEN $3 THEN NULL ELSE "organizationNameSnapshot" END,
                   "updatedAt"=clock_timestamp()
               WHERE id=ANY($1::text[])
               RETURNING id`,
              [decision.raceResultIds, decision.organizationId, decision.clearSnapshot],
            );
            if (updated.rowCount !== new Set(decision.raceResultIds).size) {
              throw new Error(
                `Some RaceResult IDs were not found (expected ${new Set(decision.raceResultIds).size}, updated ${updated.rowCount ?? 0})`,
              );
            }
            if (
              decision.addNameVariant &&
              !(org.type === "junior_high_school" && isUnsafeJuniorHighSchoolAlias(org.nameJa, decision.addNameVariant, org.type))
            ) {
              await c.query(
                `INSERT INTO public."NameVariant" (id,value,type,"organizationId","sourceId","updatedAt")
                 VALUES($1,$2,'media',$3,$4,clock_timestamp()) ON CONFLICT(id) DO NOTHING`,
                [
                  stableId("alias", "organization", decision.organizationId, normalizeName(decision.addNameVariant)),
                  decision.addNameVariant,
                  decision.organizationId,
                  decision.sourceId ?? null,
                ],
              );
            }
            if (decision.sourceMappingKey && decision.sourceId) {
              await c.query(
                `INSERT INTO public."SourceReference" (id,"sourceId","sourceEntityType","sourceEntityKey","organizationId","updatedAt")
                 VALUES($1,$2,'organization',$3,$4,clock_timestamp())
                 ON CONFLICT("sourceId","sourceEntityType","sourceEntityKey") DO UPDATE
                 SET "organizationId"=EXCLUDED."organizationId","updatedAt"=clock_timestamp()`,
                [
                  stableId(decision.sourceId, "organization", decision.sourceMappingKey),
                  decision.sourceId,
                  decision.sourceMappingKey,
                  decision.organizationId,
                ],
              );
            }
            businessMutated = true;
            details = {
              organizationId: decision.organizationId,
              updatedRaceResultCount: updated.rowCount ?? 0,
            };
            auditId = await writeAudit(c, {
              entityType: "Organization",
              entityId: decision.organizationId,
              action: "update",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              newValue: details,
              sourceId: decision.sourceId ?? null,
              metadata: {
                raceResultIds: decision.raceResultIds,
                evidence: decision.evidence,
                reasonNote: file.reasonNote,
              },
            });
            break;
          }
          case "unbind_race_result_organization": {
            const uniqueIds = [...new Set(decision.raceResultIds)];
            const beforeRows = (
              await c.query(
                `SELECT rr.id, rr."personId", rr."organizationId", rr."organizationNameSnapshot", o."nameJa" AS "orgNameJa"
                 FROM public."RaceResult" rr
                 LEFT JOIN public."Organization" o ON o.id = rr."organizationId"
                 WHERE rr.id = ANY($1::text[])
                 ORDER BY rr.id
                 FOR UPDATE OF rr`,
                [uniqueIds],
              )
            ).rows;
            if (beforeRows.length !== uniqueIds.length) {
              throw new Error(
                `Some RaceResult IDs were not found (expected ${uniqueIds.length}, found ${beforeRows.length})`,
              );
            }
            const updated = await c.query(
              `UPDATE public."RaceResult" rr
               SET "organizationId"=NULL,
                   "organizationNameSnapshot"=COALESCE(
                     $2,
                     rr."organizationNameSnapshot",
                     (SELECT o."nameJa" FROM public."Organization" o WHERE o.id = rr."organizationId")
                   ),
                   "updatedAt"=clock_timestamp()
               WHERE rr.id=ANY($1::text[])
               RETURNING rr.id, rr."personId", rr."organizationNameSnapshot"`,
              [uniqueIds, decision.snapshotName ?? null],
            );
            const affectedPersonIds = [...new Set(beforeRows.map((r) => r.personId))];
            const previousOrgIds = [
              ...new Set(beforeRows.map((r) => r.organizationId).filter(Boolean)),
            ];
            if (affectedPersonIds.length > 0) {
              await c.query(
                'DELETE FROM public."PlayerRelationCache" WHERE "personId"=ANY($1::text[])',
                [affectedPersonIds],
              );
              await c.query(
                'UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=ANY($1::text[])',
                [affectedPersonIds],
              );
            }
            if (previousOrgIds.length > 0) {
              await c.query(
                'UPDATE public."Organization" SET "updatedAt"=clock_timestamp() WHERE id=ANY($1::text[])',
                [previousOrgIds],
              );
            }
            businessMutated = true;
            organizationUpdated = true;
            details = {
              unboundRaceResultCount: updated.rowCount ?? 0,
              previousOrganizationIds: previousOrgIds,
              snapshots: updated.rows.map((r) => ({
                id: r.id,
                organizationNameSnapshot: r.organizationNameSnapshot,
              })),
            };
            auditId = await writeAudit(c, {
              entityType: "RaceResult",
              entityId: uniqueIds[0],
              action: "update",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: beforeRows.map((r) => ({
                id: r.id,
                organizationId: r.organizationId,
                organizationNameSnapshot: r.organizationNameSnapshot,
              })),
              newValue: details,
              metadata: {
                raceResultIds: uniqueIds,
                evidence: decision.evidence,
                reasonNote: file.reasonNote,
              },
            });
            break;
          }
          case "dedupe_membership": {
            const locked = (
              await c.query(
                'SELECT * FROM public."Membership" WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',
                [[decision.canonicalMembershipId, decision.duplicateMembershipId]],
              )
            ).rows;
            const canonical = locked.find((r) => r.id === decision.canonicalMembershipId);
            const duplicate = locked.find((r) => r.id === decision.duplicateMembershipId);
            if (!canonical) {
              throw new Error(`Canonical Membership not found: ${decision.canonicalMembershipId}`);
            }
            if (!duplicate) {
              throw new Error(`Duplicate Membership not found: ${decision.duplicateMembershipId}`);
            }
            if (
              canonical.personId !== duplicate.personId ||
              canonical.organizationId !== duplicate.organizationId ||
              canonical.type !== duplicate.type ||
              (canonical.role ?? "athlete") !== (duplicate.role ?? "athlete")
            ) {
              throw new Error(
                `Membership mismatch for dedupe_membership: ${decision.canonicalMembershipId} vs ${decision.duplicateMembershipId}`,
              );
            }
            const mergedStartBasis = pickStrongerBasis(canonical.startDateBasis, duplicate.startDateBasis);
            const mergedEndBasis = pickStrongerBasis(canonical.endDateBasis, duplicate.endDateBasis);
            const mergedEndState = pickStrongerEndState(canonical.endState, duplicate.endState);
            const updated = (
              await c.query(
                `UPDATE public."Membership"
                 SET "startDate"=COALESCE("startDate",$2),
                     "endDate"=COALESCE("endDate",$3),
                     "startYear"=COALESCE("startYear",$4),
                     "endYear"=COALESCE("endYear",$5),
                     faculty=COALESCE(faculty,$6),
                     department=COALESCE(department,$7),
                     cohort=COALESCE(cohort,$8),
                     notes=COALESCE(notes,$9),
                     "exclusivityGroup"=COALESCE("exclusivityGroup",$10),
                     "sourceId"=COALESCE("sourceId",$11),
                     "startDateBasis"=$12,
                     "endDateBasis"=$13,
                     "endState"=$14,
                     "dateEvidence"=COALESCE("dateEvidence",'{}'::jsonb)||jsonb_build_object('deduplicatedMemberships',COALESCE("dateEvidence"->'deduplicatedMemberships','[]'::jsonb)||jsonb_build_array($15::jsonb)),
                     "updatedAt"=clock_timestamp()
                 WHERE id=$1
                 RETURNING *`,
                [
                  decision.canonicalMembershipId,
                  duplicate.startDate ?? null,
                  duplicate.endDate ?? null,
                  duplicate.startYear ?? null,
                  duplicate.endYear ?? null,
                  duplicate.faculty ?? null,
                  duplicate.department ?? null,
                  duplicate.cohort ?? null,
                  duplicate.notes ?? null,
                  duplicate.exclusivityGroup ?? null,
                  duplicate.sourceId ?? null,
                  mergedStartBasis,
                  mergedEndBasis,
                  mergedEndState,
                  JSON.stringify(duplicate),
                ],
              )
            ).rows[0];
            await c.query('DELETE FROM public."Membership" WHERE id=$1', [
              decision.duplicateMembershipId,
            ]);
            await c.query('DELETE FROM public."PlayerRelationCache" WHERE "personId"=$1', [
              canonical.personId,
            ]);
            await c.query('UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=$1', [
              canonical.personId,
            ]);
            businessMutated = true;
            details = {
              canonicalMembershipId: decision.canonicalMembershipId,
              deletedMembershipId: decision.duplicateMembershipId,
              personId: canonical.personId,
              organizationId: canonical.organizationId,
              startDateBasis: mergedStartBasis,
              endDateBasis: mergedEndBasis,
              endState: mergedEndState,
            };
            auditId = await writeAudit(c, {
              entityType: "Membership",
              entityId: decision.canonicalMembershipId,
              action: "merge",
              reasonType: "entity_merge",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: { canonical, duplicate },
              newValue: updated,
              sourceId: updated.sourceId ?? null,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "create_membership": {
            const person = (
              await c.query('SELECT id,"displayNameJa" FROM public."Person" WHERE id=$1 FOR UPDATE', [
                decision.personId,
              ])
            ).rows[0];
            if (!person) {
              throw new Error(`Person not found: ${decision.personId}`);
            }
            const org = (
              await c.query('SELECT id,"nameJa" FROM public."Organization" WHERE id=$1 FOR UPDATE', [
                decision.organizationId,
              ])
            ).rows[0];
            if (!org) {
              throw new Error(`Organization not found: ${decision.organizationId}`);
            }
            const next = computeMembershipCreate(decision);
            const duplicate = (
              await c.query(
                `SELECT id FROM public."Membership"
                 WHERE "personId"=$1 AND "organizationId"=$2 AND type=$3 AND role=$4
                 LIMIT 1 FOR UPDATE`,
                [decision.personId, decision.organizationId, next.type, next.role],
              )
            ).rows[0];
            if (duplicate) {
              throw new Error(
                `Membership already exists (${duplicate.id}) for personId=${decision.personId}, organizationId=${decision.organizationId}, type=${next.type}, role=${next.role}`,
              );
            }
            const membershipId = stableId(
              "manual_membership",
              decision.personId,
              decision.organizationId,
              next.type,
              next.role,
              String(next.startYear ?? ""),
              String(next.endYear ?? ""),
            );
            const manualCreation = {
              reason: decision.reason,
              actorId: file.actorId,
              createdAt: new Date().toISOString(),
              evidence: decision.evidence,
            };
            await c.query(
              `INSERT INTO public."Membership"
               (id,"personId","organizationId",type,role,"startDate","endDate","startYear","endYear","startDateBasis","endDateBasis","endState","exclusivityGroup",status,notes,"sourceId","dateEvidence","updatedAt")
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,clock_timestamp())`,
              [
                membershipId,
                decision.personId,
                decision.organizationId,
                next.type,
                next.role,
                next.startDate,
                next.endDate,
                next.startYear,
                next.endYear,
                next.startDateBasis,
                next.endDateBasis,
                next.endState,
                next.exclusivityGroup,
                next.status,
                next.notes,
                next.sourceId,
                JSON.stringify({ manualCreation }),
              ],
            );
            await c.query('DELETE FROM public."PlayerRelationCache" WHERE "personId"=$1', [
              decision.personId,
            ]);
            await c.query('UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=$1', [
              decision.personId,
            ]);
            await c.query('UPDATE public."Organization" SET "updatedAt"=clock_timestamp() WHERE id=$1', [
              decision.organizationId,
            ]);
            businessMutated = true;
            membershipUpdated = true;
            details = {
              membershipId,
              personId: decision.personId,
              organizationId: decision.organizationId,
              ...next,
            };
            auditId = await writeAudit(c, {
              entityType: "Membership",
              entityId: membershipId,
              action: "create",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              newValue: details,
              sourceId: next.sourceId ?? null,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "update_membership": {
            const existing = (
              await c.query(
                'SELECT * FROM public."Membership" WHERE id=$1 FOR UPDATE',
                [decision.membershipId],
              )
            ).rows[0] as ExistingMembershipRow | undefined;
            if (!existing) {
              throw new Error(`Membership not found: ${decision.membershipId}`);
            }
            const next = computeMembershipUpdate(existing, decision);
            const manualEvidence = {
              reason: decision.reason,
              actorId: file.actorId,
              updatedAt: new Date().toISOString(),
              evidence: decision.evidence,
            };
            const updated = (
              await c.query(
                `UPDATE public."Membership"
                 SET type=$2,
                     role=$3,
                     "startDate"=$4,
                     "endDate"=$5,
                     "startYear"=$6,
                     "endYear"=$7,
                     "startDateBasis"=$8,
                     "endDateBasis"=$9,
                     "endState"=$10,
                     "exclusivityGroup"=$11,
                     status=$12,
                     notes=$13,
                     "sourceId"=$14,
                     "dateEvidence"=COALESCE("dateEvidence",'{}'::jsonb)||jsonb_build_object(
                       'manualUpdates',
                       COALESCE("dateEvidence"->'manualUpdates','[]'::jsonb)||jsonb_build_array($15::jsonb)
                     ),
                     "updatedAt"=clock_timestamp()
                 WHERE id=$1
                 RETURNING *`,
                [
                  decision.membershipId,
                  next.type,
                  next.role,
                  next.startDate,
                  next.endDate,
                  next.startYear,
                  next.endYear,
                  next.startDateBasis,
                  next.endDateBasis,
                  next.endState,
                  next.exclusivityGroup,
                  next.status,
                  next.notes,
                  next.sourceId,
                  JSON.stringify(manualEvidence),
                ],
              )
            ).rows[0];
            await c.query('DELETE FROM public."PlayerRelationCache" WHERE "personId"=$1', [
              existing.personId,
            ]);
            await c.query('UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=$1', [
              existing.personId,
            ]);
            await c.query('UPDATE public."Organization" SET "updatedAt"=clock_timestamp() WHERE id=$1', [
              existing.organizationId,
            ]);
            businessMutated = true;
            membershipUpdated = true;
            details = {
              membershipId: decision.membershipId,
              personId: existing.personId,
              organizationId: existing.organizationId,
              ...next,
            };
            auditId = await writeAudit(c, {
              entityType: "Membership",
              entityId: decision.membershipId,
              action: "update",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: {
                type: existing.type,
                role: existing.role,
                startDate: toIsoDateOrNull(existing.startDate),
                endDate: toIsoDateOrNull(existing.endDate),
                startYear: existing.startYear,
                endYear: existing.endYear,
                startDateBasis: existing.startDateBasis,
                endDateBasis: existing.endDateBasis,
                endState: existing.endState,
                exclusivityGroup: existing.exclusivityGroup,
                status: existing.status,
                notes: existing.notes,
                sourceId: existing.sourceId,
              },
              newValue: next,
              sourceId: next.sourceId ?? null,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "delete_membership": {
            const existing = (
              await c.query(
                'SELECT * FROM public."Membership" WHERE id=$1 FOR UPDATE',
                [decision.membershipId],
              )
            ).rows[0] as ExistingMembershipRow | undefined;
            if (!existing) {
              throw new Error(`Membership not found: ${decision.membershipId}`);
            }
            const remainingRrs = (
              await c.query(
                'SELECT COUNT(*)::int AS n FROM public."RaceResult" WHERE "personId"=$1 AND "organizationId"=$2',
                [existing.personId, existing.organizationId],
              )
            ).rows[0]?.n ?? 0;
            if (remainingRrs > 0) {
              throw new Error(
                `Cannot delete Membership ${decision.membershipId}: ${remainingRrs} RaceResult(s) still reference personId=${existing.personId}, organizationId=${existing.organizationId}`,
              );
            }
            await c.query('DELETE FROM public."Membership" WHERE id=$1', [
              decision.membershipId,
            ]);
            await c.query('DELETE FROM public."PlayerRelationCache" WHERE "personId"=$1', [
              existing.personId,
            ]);
            await c.query('UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=$1', [
              existing.personId,
            ]);
            await c.query('UPDATE public."Organization" SET "updatedAt"=clock_timestamp() WHERE id=$1', [
              existing.organizationId,
            ]);
            businessMutated = true;
            membershipUpdated = true;
            details = {
              deletedMembershipId: decision.membershipId,
              personId: existing.personId,
              organizationId: existing.organizationId,
            };
            auditId = await writeAudit(c, {
              entityType: "Membership",
              entityId: decision.membershipId,
              action: "delete",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: existing,
              sourceId: existing.sourceId ?? null,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "reassign_personal_best": {
            const existing = (
              await c.query(
                'SELECT * FROM public."PersonalBest" WHERE id=$1 FOR UPDATE',
                [decision.personalBestId],
              )
            ).rows[0];
            if (!existing) {
              throw new Error(`PersonalBest not found: ${decision.personalBestId}`);
            }
            const targetPerson = (
              await c.query('SELECT id,"displayNameJa" FROM public."Person" WHERE id=$1 FOR UPDATE', [
                decision.personId,
              ])
            ).rows[0];
            if (!targetPerson) {
              throw new Error(`Person not found: ${decision.personId}`);
            }
            if (existing.personId === decision.personId) {
              throw new Error(
                `PersonalBest ${decision.personalBestId} is already assigned to personId=${decision.personId}`,
              );
            }
            const existingTargetPb = (
              await c.query(
                'SELECT id,mark FROM public."PersonalBest" WHERE "personId"=$1 AND discipline=$2 LIMIT 1 FOR UPDATE',
                [decision.personId, existing.discipline],
              )
            ).rows[0];
            if (existingTargetPb) {
              throw new Error(
                `Target person ${decision.personId} already has a PersonalBest (${existingTargetPb.id}: ${existingTargetPb.mark}) for discipline=${existing.discipline}`,
              );
            }
            await c.query(
              'UPDATE public."PersonalBest" SET "personId"=$2,"updatedAt"=clock_timestamp() WHERE id=$1',
              [decision.personalBestId, decision.personId],
            );
            await c.query('DELETE FROM public."PlayerRelationCache" WHERE "personId"=ANY($1::text[])', [
              [existing.personId, decision.personId],
            ]);
            await c.query('UPDATE public."Person" SET "updatedAt"=clock_timestamp() WHERE id=ANY($1::text[])', [
              [existing.personId, decision.personId],
            ]);
            businessMutated = true;
            details = {
              personalBestId: decision.personalBestId,
              fromPersonId: existing.personId,
              toPersonId: decision.personId,
              discipline: existing.discipline,
              mark: existing.mark,
            };
            auditId = await writeAudit(c, {
              entityType: "PersonalBest",
              entityId: decision.personalBestId,
              action: "update",
              reasonType: "source_correction",
              reasonNote: decision.reason,
              actorId: file.actorId,
              oldValue: {
                personId: existing.personId,
                discipline: existing.discipline,
                mark: existing.mark,
              },
              newValue: details,
              sourceId: existing.sourceId ?? null,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
          case "resolve_finding": {
            details = {
              resolutionStatus: decision.resolutionStatus,
              findingIds: decision.findingIds,
              findingKeys: decision.findingKeys,
            };
            auditId = await writeAudit(c, {
              entityType: "GovernanceFinding",
              entityId:
                decision.findingIds[0] ??
                `${decision.findingKeys[0].batchId}:${decision.findingKeys[0].findingKey}`,
              action: "verify",
              reasonType: "verification_update",
              reasonNote: decision.reason,
              actorId: file.actorId,
              newValue: details,
              metadata: { evidence: decision.evidence, reasonNote: file.reasonNote },
            });
            break;
          }
        }

        const marked = await markFindingsResolved(c, {
          findingIds: decision.findingIds,
          findingKeys: decision.findingKeys,
          resolutionStatus:
            decision.kind === "resolve_finding" ? decision.resolutionStatus : "resolved",
          reason: decision.reason,
          evidence: decision.evidence,
          actorId: file.actorId,
        });
        resolvedFindingCount += marked.resolvedIds.length;
        for (const bid of marked.batchIds) touchedBatchIds.add(bid);

        operations.push({
          index,
          kind: decision.kind,
          auditId,
          details: { ...details, resolvedFindingIds: marked.resolvedIds },
        });
      }

      const refreshed = await refreshGovernanceSummaries(c, [...touchedBatchIds]);
      const cacheScopesInvalidated: string[] = [];
      if (businessMutated) {
        const scopeSet = new Set<string>(["player-detail", "competition-detail"]);
        if (membershipUpdated) {
          scopeSet.add("organization-detail");
          scopeSet.add("organizations-list");
          scopeSet.add("player-relations");
          scopeSet.add("players-list");
        }
        if (organizationUpdated) {
          scopeSet.add("organization-detail");
          scopeSet.add("organizations-list");
          scopeSet.add("players-filter");
        }
        for (const scope of scopeSet) {
          await c.query(
            'INSERT INTO public."CacheInvalidation" (id,scope,version,"updatedAt") VALUES($1,$2,clock_timestamp(),clock_timestamp()) ON CONFLICT(scope) DO UPDATE SET version=clock_timestamp(),"updatedAt"=clock_timestamp()',
            [stableId("cache", scope), scope],
          );
          cacheScopesInvalidated.push(scope);
        }
      }

      result = {
        mode: options.apply ? "apply" : "dry_run",
        decisionsProcessed: file.decisions.length,
        operations,
        resolvedFindingCount,
        refreshedBatchIds: refreshed.refreshedBatchIds,
        refreshedTaskIds: refreshed.refreshedTaskIds,
        cacheScopesInvalidated,
      };

      if (!options.apply) {
        throw DRY_RUN_ROLLBACK;
      }
    });
  } catch (error) {
    if (error !== DRY_RUN_ROLLBACK) throw error;
  }

  return result!;
}
