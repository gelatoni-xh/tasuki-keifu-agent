import type { GovernanceDB } from "./database.js";
import type { Researcher, ResearchRequest } from "./research.js";

const MAX_ENRICHED_RESEARCH_CHARS = 23_500;

function compactRow<T extends Record<string, unknown>>(row: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v !== null && v !== undefined && v !== "") out[k] = v;
  }
  return out;
}

function boundEnrichedResearchRequest(
  request: ResearchRequest,
  footprints: {
    raceResults: Array<Record<string, unknown>>;
    sourceReferences: Array<Record<string, unknown>>;
    memberships: Array<Record<string, unknown>>;
  },
  maxChars = MAX_ENRICHED_RESEARCH_CHARS,
): ResearchRequest {
  const compactFootprints = {
    raceResults: footprints.raceResults.map(compactRow),
    sourceReferences: footprints.sourceReferences.map(compactRow),
    memberships: footprints.memberships.map(compactRow),
  };
  const full: ResearchRequest = {
    ...request,
    context: {
      original: request.context,
      footprints: compactFootprints,
    },
  };
  if (JSON.stringify(full).length <= maxChars) return full;

  const entityRank = new Map(request.allowedIds.map((id, idx) => [id, idx]));
  const ownerOf = (row: Record<string, unknown>) =>
    String(row.entityId ?? row.personId ?? "");
  const sortByEntityPriority = (rows: Array<Record<string, unknown>>) =>
    [...rows].sort(
      (a, b) =>
        (entityRank.get(ownerOf(a)) ?? Number.MAX_SAFE_INTEGER) -
        (entityRank.get(ownerOf(b)) ?? Number.MAX_SAFE_INTEGER),
    );
  const sortedResults = sortByEntityPriority(compactFootprints.raceResults);
  const sortedRefs = sortByEntityPriority(compactFootprints.sourceReferences);
  const sortedMemberships = sortByEntityPriority(compactFootprints.memberships);

  const capPerEntity = (
    rows: Array<Record<string, unknown>>,
    limitPerEntity: number,
  ) => {
    const counts = new Map<string, number>();
    const kept: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      const owner = ownerOf(row);
      const seen = counts.get(owner) ?? 0;
      if (seen >= limitPerEntity) continue;
      counts.set(owner, seen + 1);
      kept.push(row);
    }
    return kept;
  };

  const build = (perEntityLimit: number): ResearchRequest => ({
    ...request,
    context: {
      original: request.context,
      footprints: {
        raceResults: capPerEntity(sortedResults, perEntityLimit),
        sourceReferences: capPerEntity(sortedRefs, perEntityLimit),
        memberships: capPerEntity(sortedMemberships, perEntityLimit),
        truncated: true,
        totals: {
          raceResults: sortedResults.length,
          sourceReferences: sortedRefs.length,
          memberships: sortedMemberships.length,
        },
      },
    },
  });

  for (const limit of [12, 8, 5, 3, 2, 1]) {
    const candidate = build(limit);
    if (JSON.stringify(candidate).length <= maxChars) return candidate;
  }

  return {
    ...request,
    context: {
      original: request.context,
      footprints: {
        raceResults: [],
        sourceReferences: [],
        memberships: [],
        truncated: true,
        totals: {
          raceResults: sortedResults.length,
          sourceReferences: sortedRefs.length,
          memberships: sortedMemberships.length,
        },
      },
    },
  };
}

// Only fetch identity footprints when deterministic matching identified a serious ambiguity.
export function withBusinessResearchContext(
  db: GovernanceDB,
  research: Researcher,
): Researcher {
  return async (request, metrics) => {
    // Organization verification needs compact identity context, not a full merge footprint.
    if (request.kind !== "person_identity" || request.allowNetwork === false)
      return research(request, metrics);
    const results = (
      await db.readPool.query(
        'SELECT id,"personId" AS "entityId","raceId","organizationId","organizationNameSnapshot","gradeAtRace" FROM public."RaceResult" WHERE "personId"=ANY($1::text[]) ORDER BY "raceId" LIMIT 101',
        [request.allowedIds],
      )
    ).rows;
    const refs = (
      await db.readPool.query(
        'SELECT id,"personId" AS "entityId","sourceId","sourceEntityType","sourceEntityKey" FROM public."SourceReference" WHERE "personId"=ANY($1::text[]) LIMIT 101',
        [request.allowedIds],
      )
    ).rows;
    if (results.length > 100 || refs.length > 100) {
      metrics.stoppedReasons.push("identity_footprint_too_large");
      return { stopReason: "identity_footprint_too_large", evidence: [] };
    }
    const memberships = (
      await db.readPool.query(
        'SELECT id,"personId","organizationId",type,"startDate","endDate" FROM public."Membership" WHERE "personId"=ANY($1::text[]) LIMIT 101',
        [request.allowedIds],
      )
    ).rows;
    if (memberships.length > 100) {
      metrics.stoppedReasons.push("identity_footprint_too_large");
      return { stopReason: "identity_footprint_too_large", evidence: [] };
    }
    const enriched = boundEnrichedResearchRequest(request, {
      raceResults: results,
      sourceReferences: refs,
      memberships,
    });
    const result = await research(enriched, metrics);
    const answer = result.answer;
    if (!answer) return result;
    if (answer.verdict === "split") {
      const s = answer.split;
      const subset = (
        ids: string[],
        records: Array<{ id: string; [key: string]: unknown }>,
      ) =>
        ids.every((id) =>
          records.some(
            (r) =>
              r.id === id && (r.entityId ?? r.personId) === s?.fromPersonId,
          ),
        );
      if (
        !s ||
        !request.allowedIds.includes(s.fromPersonId) ||
        !subset(s.raceResultIds, results) ||
        !subset(s.membershipIds, memberships) ||
        !subset(s.sourceReferenceIds, refs) ||
        (!s.raceResultIds.length && !s.membershipIds.length)
      )
        return {
          stopReason: "split_associations_not_supported_by_context",
          evidence: result.evidence,
        };
    }
    if (answer.verdict === "merge" && answer.targetId) {
      const mergeIds = new Set([answer.targetId, ...answer.duplicateIds]);
      const raceOwners = new Map<string, string>();
      const collision = results.some((r) => {
        if (!mergeIds.has(r.entityId)) return false;
        const owner = raceOwners.get(r.raceId);
        if (owner && owner !== r.entityId) return true;
        raceOwners.set(r.raceId, r.entityId);
        return false;
      });
      if (collision)
        return {
          stopReason: "merge_requires_resolving_overlapping_results",
          evidence: result.evidence,
        };
    }
    return result;
  };
}
