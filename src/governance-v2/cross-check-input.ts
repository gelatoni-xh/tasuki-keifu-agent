import type {
  BatchInput,
  Context,
  Membership,
  Org,
  Person,
  PersonRow,
  Resolution,
} from "./contracts.js";

type HistoricalResult = NonNullable<Context["historicalResults"]>[number];
type HistoricalReference = NonNullable<Context["historicalReferences"]>[number];
import type { NormalizationState } from "./normalization.js";
import {
  isDistinctJuniorHighSchoolConflict,
  isExactPersonDisplayNameMatch,
  isFormalOrganizationType,
  isOrganizationAbbreviationRecallMatch,
  isUnsafeJuniorHighSchoolAlias,
  createPeopleRecallFinder,
  normalizeName,
  normalizeOrganizationName,
  safeOrganizationAliases,
} from "./rules.js";

const MAX_FOCUS_HISTORICAL_RESULTS_PER_PERSON = 6;
const MAX_FOCUS_HISTORICAL_REFERENCES_PER_PERSON = 3;

function dedupeAliases(values: Array<string | null | undefined>, exclude: Array<string | null | undefined>): string[] {
  const skip = new Set(exclude.filter((v): v is string => !!v).map((v) => v.trim()));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const v = raw?.trim();
    if (!v || skip.has(v) || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

export function compactPersonForLlm(person: Person) {
  const aliases = dedupeAliases(person.aliases ?? [], [
    person.displayNameJa,
    person.displayNameKana,
    person.displayNameRoman,
  ]);
  return {
    id: person.id,
    displayNameJa: person.displayNameJa,
    ...(person.displayNameKana ? { displayNameKana: person.displayNameKana } : {}),
    ...(person.displayNameRoman ? { displayNameRoman: person.displayNameRoman } : {}),
    ...(person.birthDate ? { birthDate: person.birthDate } : {}),
    ...(person.hometown ? { hometown: person.hometown } : {}),
    ...(person.registeredPrefecture ? { registeredPrefecture: person.registeredPrefecture } : {}),
    ...(aliases.length ? { aliases } : {}),
  };
}

export function compactOrganizationForLlm(org: Org) {
  const aliases = dedupeAliases(safeOrganizationAliases(org), [org.nameJa]);
  return {
    id: org.id,
    nameJa: org.nameJa,
    type: org.type,
    ...(org.prefecture ? { prefecture: org.prefecture } : {}),
    ...(aliases.length ? { aliases } : {}),
  };
}

export function compactMembershipForLlm(membership: Membership) {
  return {
    id: membership.id,
    personId: membership.personId,
    organizationId: membership.organizationId,
    organizationType: membership.organizationType,
    type: membership.type,
    ...(membership.startYear != null ? { startYear: membership.startYear } : {}),
    ...(membership.endYear != null ? { endYear: membership.endYear } : {}),
    ...(membership.startDate ? { startDate: membership.startDate } : {}),
    ...(membership.endDate ? { endDate: membership.endDate } : {}),
    startBasis: membership.startBasis,
    endBasis: membership.endBasis,
    endState: membership.endState,
    ...(membership.exclusivityGroup ? { exclusivityGroup: membership.exclusivityGroup } : {}),
  };
}

export function compactHistoricalResultForLlm(result: HistoricalResult, includeOrganizationName = false) {
  return {
    id: result.id,
    personId: result.personId,
    ...(result.organizationId ? { organizationId: result.organizationId } : {}),
    ...((includeOrganizationName || !result.organizationId) && result.organizationName
      ? { organizationName: result.organizationName }
      : {}),
    raceSlug: result.raceSlug,
    ...(result.raceDate ? { raceDate: result.raceDate } : {}),
    ...(result.isStarter !== undefined ? { isStarter: result.isStarter } : {}),
    ...(result.sourceId ? { sourceId: result.sourceId } : {}),
  };
}

export function compactHistoricalReferenceForLlm(ref: HistoricalReference) {
  return {
    id: ref.id,
    personId: ref.personId,
    sourceId: ref.sourceId,
    sourceKey: ref.sourceKey,
    ...(ref.sourceUrl ? { sourceUrl: ref.sourceUrl } : {}),
  };
}

export function compactRowForLlm(row: PersonRow) {
  const memberships = row.memberships.map((m) => ({
    organizationKey: m.organizationKey,
    type: m.type,
    ...(m.exclusivityGroup ? { exclusivityGroup: m.exclusivityGroup } : {}),
    ...(m.grade !== undefined ? { grade: m.grade } : {}),
    ...(m.startYear !== undefined ? { startYear: m.startYear } : {}),
    ...(m.endYear !== undefined ? { endYear: m.endYear } : {}),
    ...(m.startDate ? { startDate: m.startDate } : {}),
    ...(m.endDate ? { endDate: m.endDate } : {}),
    ...(m.endState !== "unknown" ? { endState: m.endState } : {}),
  }));
  return {
    key: row.key,
    ...(row.sourceKey ? { sourceKey: row.sourceKey } : {}),
    name: row.name,
    ...(row.kana ? { kana: row.kana } : {}),
    ...(row.roman ? { roman: row.roman } : {}),
    ...(row.birthDate ? { birthDate: row.birthDate } : {}),
    ...(row.organizationKey ? { organizationKey: row.organizationKey } : {}),
    ...(row.grade !== undefined ? { grade: row.grade } : {}),
    ...(row.hometown ? { hometown: row.hometown } : {}),
    ...(row.registeredPrefecture ? { registeredPrefecture: row.registeredPrefecture } : {}),
    ...(row.notes !== undefined ? { notes: row.notes } : {}),
    ...(memberships.length ? { memberships } : {}),
  };
}

function selectFocusReferences(
  refs: HistoricalReference[],
  citedKeys: Set<string>,
  limit: number,
): HistoricalReference[] {
  if (refs.length <= limit) return refs;
  const picked: HistoricalReference[] = [];
  const pickedIds = new Set<string>();
  const addRef = (ref: HistoricalReference) => {
    if (pickedIds.has(ref.id)) return;
    pickedIds.add(ref.id);
    picked.push(ref);
  };
  for (const ref of refs) {
    if (citedKeys.has(`reference:${ref.id}`)) addRef(ref);
  }
  const seenSources = new Set(picked.map((r) => r.sourceId));
  // Prefer references with sourceUrl and distinct sources first.
  const ordered = [...refs].sort((a, b) => Number(!!b.sourceUrl) - Number(!!a.sourceUrl));
  for (const ref of ordered) {
    if (picked.length >= limit) break;
    if (!seenSources.has(ref.sourceId)) {
      seenSources.add(ref.sourceId);
      addRef(ref);
    }
  }
  for (const ref of ordered) {
    if (picked.length >= limit) break;
    addRef(ref);
  }
  return picked;
}

// Relevance is recall, never an identity verdict: retain conflicting same-name
// people and every candidate already considered by the normalization stages.
// Scope all catalog collections to `input.rows` / `input.organizations` so
// chunked cross-check calls never duplicate the full batch catalog per chunk.
export function buildCrossCheckInput(input: BatchInput, ctx: Context,
  state: NormalizationState, resolution: Resolution,
  recallCache?: Map<string, Context["people"]>) {
  const rowKeys = new Set(input.rows.map(r => r.key));
  const orgKeys = new Set(input.organizations.map(o => o.key));
  const requests = Object.values(state.requests).filter(r =>
    r.kind === "organization_identity"
      ? orgKeys.has(r.subjectRef)
      : rowKeys.has(r.subjectRef),
  );
  const requestKeys = new Set(requests.map(r => `${r.kind}:${r.subjectRef}`));
  const provisionalPersonIds = new Set(
    input.rows
      .map(r => resolution.personMap[r.key])
      .filter((id): id is string => !!id),
  );
  const peopleIds = new Set(provisionalPersonIds);
  const organizationIds = new Set(
    input.organizations
      .map(o => resolution.organizationMap[o.key])
      .filter((id): id is string => !!id),
  );
  const focusPeopleIds = new Set<string>();
  const contestedOrgKeys = new Set<string>(
    resolution.findings
      .filter(f => f.code === "organization_duplicate_candidates" || f.status === "unresolved")
      .map(f => f.subjectRef)
      .filter(ref => orgKeys.has(ref)),
  );
  for (const change of resolution.changes) {
    if (change.operation.kind === "create_organization" && orgKeys.has(change.key.replace(/^org:/, ""))) {
      contestedOrgKeys.add(change.key.replace(/^org:/, ""));
    }
  }

  const items = requests.map(r => {
    const ids = r.kind === "organization_identity" ? organizationIds : peopleIds;
    r.allowedIds.forEach(id => {
      ids.add(id);
      if (r.kind === "person_identity") focusPeopleIds.add(id);
    });
    if (r.kind === "organization_identity") contestedOrgKeys.add(r.subjectRef);
    const d = state.decisions[`${r.kind}:${r.subjectRef}`];
    if (d?.answer?.targetId) {
      ids.add(d.answer.targetId);
      if (r.kind === "person_identity") focusPeopleIds.add(d.answer.targetId);
    }
    return { itemKey: `${r.kind}:${r.subjectRef}`, candidateIds: [...new Set(r.allowedIds)],
      verdict: d?.answer?.verdict ?? "pending", targetId: d?.answer?.targetId ?? null,
      reason: d?.answer?.reason, personAssessments: d?.personAssessments,
      evidence: d?.evidence ?? [], stopReason: d?.stopReason };
  });

  const validationWarnings = (resolution.metrics.normalizationWarnings ?? []).filter(w => {
    if (requestKeys.has(w.itemKey) || rowKeys.has(w.itemKey) || orgKeys.has(w.itemKey)) return true;
    if (w.itemKey.startsWith("person_identity:")) return rowKeys.has(w.itemKey.slice("person_identity:".length));
    if (w.itemKey.startsWith("organization_identity:")) return orgKeys.has(w.itemKey.slice("organization_identity:".length));
    return false;
  });
  const warningSubjects = new Set<string>();
  for (const w of validationWarnings) {
    warningSubjects.add(w.itemKey);
    if (w.itemKey.startsWith("person_identity:")) warningSubjects.add(w.itemKey.slice("person_identity:".length));
    if (w.itemKey.startsWith("organization_identity:")) {
      const k = w.itemKey.slice("organization_identity:".length);
      warningSubjects.add(k);
      contestedOrgKeys.add(k);
    }
  }

  const organizations = input.organizations.map(org => {
    const name = normalizeName(org.name);
    const candidates = ctx.organizations.filter(o =>
      (org.type === "unknown" || o.type === "unknown" || o.type === org.type) &&
      !isDistinctJuniorHighSchoolConflict(org.name, o.nameJa, o.type) &&
      !(o.type === "junior_high_school" && isUnsafeJuniorHighSchoolAlias(o.nameJa, org.name, o.type)) &&
      ([o.nameJa, ...safeOrganizationAliases(o)].some(n =>
          normalizeOrganizationName(n) === normalizeOrganizationName(org.name) ||
          isOrganizationAbbreviationRecallMatch(org.name, n, o.type)) ||
        (!!org.slug && o.slug === org.slug) || (!!name && normalizeName(o.nameJa).startsWith(name.slice(0, 2)))));
    candidates.forEach(o => organizationIds.add(o.id));
    const provisionalOrganizationId = resolution.organizationMap[org.key];
    // Loose 2-char prefix recall (e.g. 日本大学 vs 日本体育大学, 中央大学 vs 中央学院大学)
    // does not make an already-resolved deterministic organization contested.
    // Snapshot-only organization types (club/company/unmatched unknown) intentionally omit provisionalOrganizationId.
    const normOrgName = normalizeOrganizationName(org.name);
    const mappedOrg = provisionalOrganizationId
      ? ctx.organizations.find(o => o.id === provisionalOrganizationId)
      : undefined;
    const normMappedName = mappedOrg ? normalizeOrganizationName(mappedOrg.nameJa) : "";
    const hasExactNameCollision = ctx.organizations.some(
      o =>
        o.id !== provisionalOrganizationId &&
        [o.nameJa, ...(o.aliases ?? [])].some(n => {
          const norm = normalizeOrganizationName(n);
          return !!norm && (norm === normOrgName || (!!normMappedName && norm === normMappedName));
        }),
    );
    if ((!provisionalOrganizationId && isFormalOrganizationType(org.type)) || hasExactNameCollision) {
      contestedOrgKeys.add(org.key);
    }
    return {
      key: org.key,
      name: org.name,
      ...(org.slug ? { slug: org.slug } : {}),
      type: org.type,
      ...(org.sourceKey ? { sourceKey: org.sourceKey } : {}),
      evidenceRef: `source:${org.key}`,
      provisionalOrganizationId,
      candidateIds: candidates.map(o => o.id),
    };
  });

  // Detect duplicate provisionalPersonIds within the batch so those rows always keep full history.
  const personCounts = new Map<string, number>();
  for (const row of input.rows) {
    const pid = resolution.personMap[row.key];
    if (pid) personCounts.set(pid, (personCounts.get(pid) ?? 0) + 1);
  }
  const personById = new Map(ctx.people.map((p) => [p.id, p]));
  const citedEvidenceKeys = new Set<string>();

  let findCandidates: ReturnType<typeof createPeopleRecallFinder<Context["people"][number]>> | undefined;
  const rows = input.rows.map(row => {
    let candidates = recallCache?.get(row.key);
    if (!candidates) {
      findCandidates ??= createPeopleRecallFinder(ctx.people);
      candidates = findCandidates(row);
      recallCache?.set(row.key, candidates);
    }
    candidates.forEach(p => peopleIds.add(p.id));
    const provisionalPersonId = resolution.personMap[row.key];
    const identityRule = resolution.metrics.normalizationRuleMatches?.find(m => m.subjectRef === row.key);
    for (const ref of identityRule?.evidenceRefs ?? []) citedEvidenceKeys.add(ref);
    const mappedPerson = provisionalPersonId ? personById.get(provisionalPersonId) : undefined;
    const birthConflict = !!(row.birthDate && mappedPerson?.birthDate && row.birthDate !== mappedPerson.birthDate);
    // Clean deterministic rule matches with only loose typo/homophone weaker candidates do not need
    // full historical results/references dumped for every unrelated candidate; exact same-name rivals still do.
    const hasCompetingStrictName =
      !!provisionalPersonId &&
      candidates.some(p => p.id !== provisionalPersonId && isExactPersonDisplayNameMatch(row, p));
    const isContested =
      requestKeys.has(`person_identity:${row.key}`) ||
      warningSubjects.has(row.key) ||
      hasCompetingStrictName ||
      !provisionalPersonId ||
      (!!provisionalPersonId && (personCounts.get(provisionalPersonId) ?? 0) > 1) ||
      birthConflict ||
      (!!row.organizationKey && contestedOrgKeys.has(row.organizationKey));
    if (isContested) {
      if (provisionalPersonId) focusPeopleIds.add(provisionalPersonId);
      candidates.forEach(p => focusPeopleIds.add(p.id));
    }
    return {
      ...compactRowForLlm(row),
      evidenceRef: `source:${row.key}`,
      provisionalPersonId,
      candidateIds: candidates.map(p => p.id),
      ...(identityRule ? { identityRule } : {}),
    };
  });

  const evidence = new Map<string, { key: string; kind: string; value: unknown }>();
  const add = (key: string, kind: string, value: unknown) => evidence.set(key, { key, kind, value });
  // Source facts live once in rows/organizations; evidence entries reference them.
  for (const org of input.organizations) add(`source:${org.key}`, "source", { organizationKey: org.key, sourceId: input.sourceId, ...(org.sourceKey ? { sourceKey: org.sourceKey } : {}) });
  for (const row of input.rows) add(`source:${row.key}`, "source", { rowKey: row.key, sourceId: input.sourceId, ...(row.sourceKey ? { sourceKey: row.sourceKey } : {}), ...(row.sourceUrl ? { url: row.sourceUrl } : {}) });
  for (const r of requests) {
    const key = `source:${r.subjectRef}`;
    const current = evidence.get(key);
    add(key, "source", { source: current?.value, providedEvidence: r.providedEvidence ?? [] });
  }
  // Only pull memberships/history/sourceMappings for mapped batch people and truly contested
  // focus candidates; weaker loose-typo candidates of clean rule-matched rows stay in catalog.people
  // so candidateIds resolve, without inflating evidence and schema enums.
  const evidencePeopleIds = new Set([...provisionalPersonIds, ...focusPeopleIds]);
  for (const m of ctx.memberships.filter(m => evidencePeopleIds.has(m.personId))) {
    organizationIds.add(m.organizationId);
    add(`membership:${m.id}`, "membership", compactMembershipForLlm(m));
  }

  // Group historical results/references per person so contested/focus people keep rich
  // history while clean single-candidate deterministic rows omit redundant history bloat.
  const resultsByPerson = new Map<string, HistoricalResult[]>();
  for (const h of ctx.historicalResults ?? []) {
    if (!evidencePeopleIds.has(h.personId)) continue;
    const list = resultsByPerson.get(h.personId) ?? [];
    list.push(h);
    resultsByPerson.set(h.personId, list);
  }
  const refsByPerson = new Map<string, HistoricalReference[]>();
  for (const h of ctx.historicalReferences ?? []) {
    if (!evidencePeopleIds.has(h.personId)) continue;
    const list = refsByPerson.get(h.personId) ?? [];
    list.push(h);
    refsByPerson.set(h.personId, list);
  }

  let historyOmittedForUncontestedCount = 0;
  for (const personId of evidencePeopleIds) {
    const personResults = resultsByPerson.get(personId) ?? [];
    const personRefs = refsByPerson.get(personId) ?? [];
    if (focusPeopleIds.has(personId)) {
      const keptResults = personResults.slice(0, MAX_FOCUS_HISTORICAL_RESULTS_PER_PERSON);
      const keptResultIds = new Set(keptResults.map(h => h.id));
      for (const h of personResults) {
        if (!keptResultIds.has(h.id) && citedEvidenceKeys.has(`result:${h.id}`)) keptResults.push(h);
      }
      for (const h of keptResults) {
        if (h.organizationId) organizationIds.add(h.organizationId);
        add(`result:${h.id}`, "historical_result", compactHistoricalResultForLlm(h));
      }
      for (const h of selectFocusReferences(personRefs, citedEvidenceKeys, MAX_FOCUS_HISTORICAL_REFERENCES_PER_PERSON)) {
        add(`reference:${h.id}`, "source_reference", compactHistoricalReferenceForLlm(h));
      }
    } else {
      let omittedAny = false;
      for (const h of personResults) {
        if (citedEvidenceKeys.has(`result:${h.id}`)) {
          if (h.organizationId) organizationIds.add(h.organizationId);
          add(`result:${h.id}`, "historical_result", compactHistoricalResultForLlm(h));
        } else {
          omittedAny = true;
        }
      }
      for (const h of personRefs) {
        if (citedEvidenceKeys.has(`reference:${h.id}`)) {
          add(`reference:${h.id}`, "source_reference", compactHistoricalReferenceForLlm(h));
        } else {
          omittedAny = true;
        }
      }
      if (omittedAny) historyOmittedForUncontestedCount++;
    }
  }

  const includedPeopleRaw = ctx.people.filter(p => peopleIds.has(p.id));
  const people = includedPeopleRaw.map(compactPersonForLlm);
  const catalogOrganizations = ctx.organizations
    .filter(o => organizationIds.has(o.id))
    .map(compactOrganizationForLlm);

  return {
    overview: { raceSlug: input.raceSlug, raceDate: ctx.raceDate, sourceId: input.sourceId,
      unitType: input.unitType, unitKey: input.unitKey, rowCount: rows.length, organizationCount: organizations.length,
      loadedPeopleCount: ctx.people.length, includedPeopleCount: people.length,
      loadedOrganizationCount: ctx.organizations.length, includedOrganizationCount: catalogOrganizations.length,
      historyScope: "Relevant compact records from loaded context; full history is included for contested/multi-candidate people while uncontested deterministic rows retain memberships and cited evidence.",
      historyLimitPerPerson: MAX_FOCUS_HISTORICAL_RESULTS_PER_PERSON,
      ...(historyOmittedForUncontestedCount > 0 ? { historyOmittedForUncontestedCount } : {}),
      historyMayBeTruncatedFor: includedPeopleRaw.filter(p =>
        evidencePeopleIds.has(p.id) && (
          (resultsByPerson.get(p.id)?.length ?? 0) > MAX_FOCUS_HISTORICAL_RESULTS_PER_PERSON ||
          (refsByPerson.get(p.id)?.length ?? 0) > (focusPeopleIds.has(p.id) ? MAX_FOCUS_HISTORICAL_REFERENCES_PER_PERSON : 10)
        ),
      ).map(p => p.id),
    },
    rows, organizations, items, validationWarnings,
    catalog: { people, organizations: catalogOrganizations, evidence: [...evidence.values()],
      sourceMappings: ctx.sourceMappings.filter(m => (m.personId && evidencePeopleIds.has(m.personId)) || (m.organizationId && organizationIds.has(m.organizationId))) },
  };
}
