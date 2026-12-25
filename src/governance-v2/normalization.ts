// 修改归一化阶段、候选门槛或核查规则时，主动提醒用户评估观测页三语图例与悬浮说明。
// 阶段性实验不必每次同步；待发布版本确定后再按实际 diff 核对。
import type { BatchInput, Context, Membership, Metrics, Org, Person, PersonRow, Resolution } from "./contracts.js";
import { emptyMetrics } from "./contracts.js";
import { normalizeOrganizations, normalizePeople } from "./agents.js";
import type { Researcher, ResearchOutcome, ResearchRequest } from "./research.js";
import { batchAnswerSchema, crossAnswerSchema } from "./research.js";
import {
  buildCrossCheckInput,
  compactHistoricalReferenceForLlm,
  compactHistoricalResultForLlm,
  compactMembershipForLlm,
  compactOrganizationForLlm,
  compactPersonForLlm,
  compactRowForLlm,
} from "./cross-check-input.js";
import {
  hasPrefectureConflict,
  isBareJuniorHighSchoolName,
  isDistinctJuniorHighSchoolConflict,
  isDistinctUniversityBranchConflict,
  isExactPersonDisplayNameMatch,
  isFormalOrganizationType,
  isOrganizationAbbreviationRecallMatch,
  isUnsafeJuniorHighSchoolAlias,
  normalizeName,
  normalizeOrganizationName,
  safeOrganizationAliases,
} from "./rules.js";
import { DEFAULT_RESEARCH_CONCURRENCY, mapWithConcurrency } from "./config.js";

export const NORMALIZATION_POLICY_VERSION = "whole-group-cross-check/11";
export const MAX_BATCH_LLM_ITEMS = 15;
export const MAX_BATCH_LLM_BYTES = 70_000;
export const MAX_CROSS_CHECK_ROWS = 60;
export const MAX_CROSS_CHECK_BYTES = 240_000;

export type ChunkLimits = {
  maxItems?: number;
  maxBytes?: number;
  maxRows?: number;
};

export function shouldSkipNormalizationCrossCheck(
  input: BatchInput,
  state: NormalizationState,
  resolution: Resolution,
): boolean {
  if (!input.rows.length && !input.organizations.length) return true;
  if (Object.keys(state.requests).length > 0) return false;
  if (resolution.findings.some((f) => f.status === "unresolved")) return false;
  if (resolution.findings.some((f) => f.code === "organization_duplicate_candidates")) return false;
  if (resolution.metrics.normalizationWarnings?.length) return false;
  const personIds = Object.values(resolution.personMap);
  if (new Set(personIds).size !== personIds.length) return false;
  if (
    resolution.changes.some((c) =>
      ["merge_person", "merge_organization", "split_person", "create_organization"].includes(
        c.operation.kind,
      ),
    )
  )
    return false;
  return true;
}

export function chunkBatchRequests(
  requests: ResearchRequest[],
  ctx: Context,
  limits: ChunkLimits = {},
): ResearchRequest[][] {
  const maxItems = Math.max(1, limits.maxItems ?? MAX_BATCH_LLM_ITEMS);
  const maxBytes = Math.max(4_096, limits.maxBytes ?? MAX_BATCH_LLM_BYTES);
  const preparedItems = itemsFor(requests, ctx);
  const chunks: ResearchRequest[][] = [];
  let current: ResearchRequest[] = [];
  let currentBytes = 0;
  for (let i = 0; i < requests.length; i++) {
    const r = requests[i];
    const itemBytes = Buffer.byteLength(JSON.stringify(preparedItems[i]), "utf8");
    if (current.length > 0 && (current.length >= maxItems || currentBytes + itemBytes > maxBytes)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(r);
    currentBytes += itemBytes;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function chunkCrossCheckBatchInputs(
  input: BatchInput,
  ctx: Context,
  state: NormalizationState,
  resolution: Resolution,
  limits: ChunkLimits = {},
): BatchInput[] {
  const maxRows = Math.max(1, limits.maxRows ?? MAX_CROSS_CHECK_ROWS);
  const maxBytes = Math.max(4_096, limits.maxBytes ?? MAX_CROSS_CHECK_BYTES);
  const recallCache = new Map<string, Context["people"]>();
  const fullContext = buildCrossCheckInput(input, ctx, state, resolution, recallCache);
  if (
    input.rows.length <= maxRows &&
    Buffer.byteLength(JSON.stringify(fullContext), "utf8") <= maxBytes
  ) {
    return [input];
  }
  // Group rows by organizationKey so all rows of the same organization stay together.
  const groups: Array<{ orgKeys: Set<string>; rows: BatchInput["rows"] }> = [];
  const byOrg = new Map<string, BatchInput["rows"]>();
  const ungrouped: BatchInput["rows"] = [];
  for (const row of input.rows) {
    if (row.organizationKey) {
      const list = byOrg.get(row.organizationKey) ?? [];
      list.push(row);
      byOrg.set(row.organizationKey, list);
    } else {
      ungrouped.push(row);
    }
  }
  for (const [orgKey, rows] of byOrg) {
    if (rows.length <= maxRows) {
      groups.push({ orgKeys: new Set([orgKey]), rows });
    } else {
      for (let i = 0; i < rows.length; i += maxRows) {
        groups.push({ orgKeys: new Set([orgKey]), rows: rows.slice(i, i + maxRows) });
      }
    }
  }
  for (let i = 0; i < ungrouped.length; i += maxRows) {
    groups.push({ orgKeys: new Set(), rows: ungrouped.slice(i, i + maxRows) });
  }
  const unusedOrgs = input.organizations.filter((o) => !byOrg.has(o.key));

  const chunks: BatchInput[] = [];
  let accRows: BatchInput["rows"] = [];
  let accOrgKeys = new Set<string>();
  const makeChunk = (rows: BatchInput["rows"], orgKeys: Set<string>, includeUnused: boolean): BatchInput => ({
    ...input,
    rows,
    organizations: input.organizations.filter(
      (o) => orgKeys.has(o.key) || (includeUnused && unusedOrgs.some((u) => u.key === o.key)),
    ),
  });
  for (const group of groups) {
    const candidateRows = [...accRows, ...group.rows];
    const candidateOrgKeys = new Set([...accOrgKeys, ...group.orgKeys]);
    if (accRows.length > 0 && candidateRows.length > maxRows) {
      chunks.push(makeChunk(accRows, accOrgKeys, chunks.length === 0));
      accRows = [...group.rows];
      accOrgKeys = new Set(group.orgKeys);
      continue;
    }
    const candidateInput = makeChunk(candidateRows, candidateOrgKeys, chunks.length === 0);
    const candidateBytes = Buffer.byteLength(
      JSON.stringify(buildCrossCheckInput(candidateInput, ctx, state, resolution, recallCache)),
      "utf8",
    );
    if (accRows.length > 0 && candidateBytes > maxBytes) {
      chunks.push(makeChunk(accRows, accOrgKeys, chunks.length === 0));
      accRows = [...group.rows];
      accOrgKeys = new Set(group.orgKeys);
    } else {
      accRows = candidateRows;
      accOrgKeys = candidateOrgKeys;
    }
  }
  if (accRows.length || !chunks.length) {
    chunks.push(makeChunk(accRows, accOrgKeys, chunks.length === 0));
  }
  return chunks;
}
// 归一化分阶段执行：先用规则缩小范围，再让模型处理少量仍不确定的候选。
const PERSON_TRIAGE_QUESTION = "人物候选逐个分流，personAssessments必须覆盖每个allowedId一次，给出nameRelation、samePersonPlausibility(low/medium/high)和可解释reason；等级是调查优先级而非统计概率。同读音在日本常见，只是召回线索；同汉字同读音需重点核对身份，不能只凭姓名确认。同读音但汉字差异大且无其他同人线索，可以低可能性排除；只差一个同音字、相近字或可能OCR/导入误录（如吉田悠騎/吉田悠基），需解释具体差异，不能仅凭大众姓氏或匹配字数确认同人。结合所属时间、生日、来源和履历评估，所属不同本身不能排除转校。同名同读音、同校且学年和时间线相容的独立赛事记录可综合支持同人，无需强制生日或注册号；须排除明确矛盾和有竞争力的同名候选，缺少足够证据仍保留unresolved，较晚的赛事也可作线索，不得倒推没有依据的学年。同人证据充分才match；所有候选均可解释排除才distinct；存在中高可能性候选但不足以确认时unresolved，交重型调查。低可能性但仍缺排除依据可unresolved，不必为了确定而联网。不得虚构OCR原图、学年或外部证据。";
export type NormalizationState = {
  requests: Record<string, ResearchRequest>;
  decisions: Record<string, ResearchOutcome>;
  organizationOverrides: Record<string, string>;
  issues: NonNullable<ResearchOutcome["crossAnswer"]>["issues"];
  affectedPersonKeys: string[];
  crossCheckEvidenceRefs?: string[];
  pendingOrganizationKeys?: string[];
  confirmedOrganizationKeys?: string[];
  ruleMatches?: NonNullable<Metrics["normalizationRuleMatches"]>;
};
export const initialNormalization = (): NormalizationState => ({
  requests: {}, decisions: {}, organizationOverrides: {}, issues: [], affectedPersonKeys: [],
});
const keyOf = (r: ResearchRequest) => `${r.kind}:${r.subjectRef}`;
const clone = <T>(v: T): T => structuredClone(v);

// Re-project a plan from immutable input and accepted decisions. Provisional creates,
// aliases and references are replaced together, never patched onto an old plan.
export async function projectNormalization(batchId: string, input: BatchInput, ctx: Context,
  state: NormalizationState, metrics: Metrics, people: boolean, recallContains = false): Promise<Resolution> {
  const replay: Researcher = async (r) => {
    state.requests[keyOf(r)] = r;
    if (r.kind === "person_identity" && input.rows.some(row => row.key === r.subjectRef &&
        state.pendingOrganizationKeys?.includes(row.organizationKey ?? "")))
      return { stopReason: "organization_dependency_unresolved", evidence: [] };
    return state.decisions[keyOf(r)] ?? { stopReason: "pending_normalization", evidence: [] };
  };
  const orgs = await normalizeOrganizations(batchId, input, ctx, replay, true, state.organizationOverrides,
    new Set([...(state.pendingOrganizationKeys ?? []), ...Object.entries(state.decisions).filter(([key, d]) => key.startsWith("organization_identity:") && d.answer?.verdict === "distinct").map(([key]) => key.slice("organization_identity:".length))]), recallContains);
  const forceReview = new Set([...input.rows.filter(row => state.pendingOrganizationKeys?.includes(row.organizationKey ?? "")).map(row => row.key), ...state.issues.filter(i => ["unresolved", "research"].includes(i.suggestedAction) || i.issueType === "circular_evidence").flatMap(i => i.personKeys)]);
  const result = people ? await normalizePeople(batchId, input, ctx, orgs, replay, true, forceReview) : orgs;
  metrics.durationMs += result.metrics.durationMs;
  for (const change of result.changes) {
    const op = change.operation;
    if (op.kind !== "source_mapping" && op.kind !== "name_variant") continue;
    const decision = Object.values(state.decisions).find(d => d.answer?.verdict === "match" && d.answer.targetId === op.targetId);
    if (decision?.answer) { change.reason += `；${decision.answer.reason}`; change.evidence = decision.evidence; }
  }
  if (people) metrics.normalizationRuleMatches = result.metrics.normalizationRuleMatches;
  result.metrics = metrics;
  result.metrics.normalizationPolicyVersion = NORMALIZATION_POLICY_VERSION;
  return result;
}

const MAX_SINGLE_RESEARCH_CHARS = 22_000;
export const DEEP_PERSON_RESEARCH_MAX_CHARS = 14_000;

function compactRequestContextForLlm(r: ResearchRequest): unknown {
  if (!r.context || typeof r.context !== "object" || Array.isArray(r.context)) return r.context;
  const ctx = r.context as Record<string, unknown>;
  if (r.kind === "person_identity") {
    const out: Record<string, unknown> = { ...ctx };
    if (ctx.row && typeof ctx.row === "object" && "key" in ctx.row && "memberships" in ctx.row) {
      out.row = compactRowForLlm(ctx.row as PersonRow);
    }
    if (ctx.affiliation && typeof ctx.affiliation === "object") {
      const aff = ctx.affiliation as Record<string, unknown>;
      out.affiliation = {
        ...aff,
        ...(aff.canonical && typeof aff.canonical === "object" && "nameJa" in aff.canonical
          ? { canonical: compactOrganizationForLlm(aff.canonical as Org) }
          : {}),
      };
    }
    if (Array.isArray(ctx.candidates)) {
      out.candidates = ctx.candidates.map((c) =>
        c && typeof c === "object" && "displayNameJa" in c ? compactPersonForLlm(c as Person) : c,
      );
    }
    if (Array.isArray(ctx.memberships)) {
      out.memberships = ctx.memberships.map((m) =>
        m && typeof m === "object" && "personId" in m && "organizationId" in m
          ? compactMembershipForLlm(m as Membership)
          : m,
      );
    }
    return out;
  }
  if (r.kind === "organization_identity") {
    const out: Record<string, unknown> = { ...ctx };
    if (Array.isArray(ctx.candidates)) {
      out.candidates = ctx.candidates.map((o) =>
        o && typeof o === "object" && "nameJa" in o ? compactOrganizationForLlm(o as Org) : o,
      );
    }
    return out;
  }
  return r.context;
}

export function boundPersonResearchRequest(
  request: ResearchRequest,
  maxChars = MAX_SINGLE_RESEARCH_CHARS,
): ResearchRequest {
  const compacted: ResearchRequest = {
    ...request,
    context: compactRequestContextForLlm(request),
  };
  if (JSON.stringify(compacted).length <= maxChars) return compacted;
  if (!compacted.context || typeof compacted.context !== "object" || Array.isArray(compacted.context)) {
    return compacted;
  }
  const ctx = compacted.context as {
    row?: { name?: string; kana?: string; roman?: string; birthDate?: string };
    affiliation?: { organizationId?: string };
    candidates?: Array<{
      id: string;
      displayNameJa?: string;
      displayNameKana?: string;
      displayNameRoman?: string;
      birthDate?: string;
      aliases?: string[];
    }>;
    memberships?: Array<{ personId: string; organizationId?: string }>;
    lightAssessment?: {
      reason?: string;
      assessments?: Array<{ candidateId: string; samePersonPlausibility?: "low" | "medium" | "high" }>;
    };
    [key: string]: unknown;
  };
  const candidates = ctx.candidates ?? [];
  if (candidates.length <= 1) return compacted;
  const memberships = ctx.memberships ?? [];
  const assessments = ctx.lightAssessment?.assessments ?? [];
  const plausibilityById = new Map(assessments.map((a) => [a.candidateId, a.samePersonPlausibility]));
  const rowName = ctx.row?.name ? normalizeName(ctx.row.name) : "";
  const rowKana = ctx.row?.kana ? normalizeName(ctx.row.kana) : "";
  const rowRoman = ctx.row?.roman ? normalizeName(ctx.row.roman) : "";
  const rowBirth = ctx.row?.birthDate;
  const targetOrgId = ctx.affiliation?.organizationId;
  const membershipsByPerson = new Map<string, Array<{ personId: string; organizationId?: string }>>();
  for (const m of memberships) {
    const list = membershipsByPerson.get(m.personId) ?? [];
    list.push(m);
    membershipsByPerson.set(m.personId, list);
  }
  const score = (c: (typeof candidates)[number]) => {
    let s = 0;
    const p = plausibilityById.get(c.id);
    if (p === "high") s += 1000;
    else if (p === "medium") s += 500;
    else if (p === undefined) s += 200;
    if (rowBirth && c.birthDate) {
      s += rowBirth === c.birthDate ? 300 : 400; // Keep explicit birth conflicts visible.
    }
    if (rowName && c.displayNameJa && normalizeName(c.displayNameJa) === rowName) s += 150;
    if (rowKana && c.displayNameKana && normalizeName(c.displayNameKana) === rowKana) s += 80;
    if (rowRoman && c.displayNameRoman && normalizeName(c.displayNameRoman) === rowRoman) s += 80;
    const personMems = membershipsByPerson.get(c.id) ?? [];
    if (targetOrgId && personMems.some((m) => m.organizationId === targetOrgId)) s += 120;
    if (personMems.length) s += 20;
    return s;
  };
  const ranked = candidates
    .map((c, idx) => ({ c, idx, score: score(c) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((x) => x.c);

  const buildPruned = (count: number): ResearchRequest => {
    const kept = ranked.slice(0, count);
    const keptIds = new Set(kept.map((c) => c.id));
    const omitted = ranked.slice(count);
    const omittedCount = omitted.length;
    const allOmittedRatedLow =
      assessments.length > 0 &&
      omitted.every((c) => plausibilityById.get(c.id) === "low");
    const truncationNote = allOmittedRatedLow
      ? ` 注意：原候选共${ranked.length}名，已保留全部高/中相关候选（其余${omittedCount}名已在轻量层评估为低相关不同姓名）；只需核查所列候选，若均排除可正常判定distinct。`
      : ` 注意：原候选共${ranked.length}名，已按相关度保留前${kept.length}名高优先级候选；未命中可返回unresolved，切勿仅因未列出全部低相关候选而误判distinct。`;
    return {
      ...compacted,
      allowedIds: kept.map((c) => c.id),
      question: compacted.question + truncationNote,
      context: {
        ...ctx,
        candidates: kept,
        memberships: memberships.filter((m) => keptIds.has(m.personId)),
        ...(ctx.lightAssessment
          ? {
              lightAssessment: {
                ...ctx.lightAssessment,
                assessments: assessments.filter((a) => keptIds.has(a.candidateId)),
              },
            }
          : {}),
        candidateTruncation: {
          totalCandidates: ranked.length,
          includedCandidates: kept.length,
          omittedLowPriorityCount: omittedCount,
          ...(allOmittedRatedLow ? { allOmittedRatedLow: true } : {}),
        },
      },
    };
  };

  let lo = 1;
  let hi = ranked.length - 1;
  let best: ResearchRequest | undefined;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidateReq = buildPruned(mid);
    if (JSON.stringify(candidateReq).length <= maxChars) {
      best = candidateReq;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best ?? buildPruned(1);
}

export function boundOrganizationResearchRequest(
  request: ResearchRequest,
  maxChars = MAX_SINGLE_RESEARCH_CHARS,
): ResearchRequest {
  const compacted: ResearchRequest = {
    ...request,
    context: compactRequestContextForLlm(request),
  };
  if (JSON.stringify(compacted).length <= maxChars) return compacted;
  if (!compacted.context || typeof compacted.context !== "object" || Array.isArray(compacted.context)) {
    return compacted;
  }
  const ctx = compacted.context as {
    organization?: { name?: string; type?: string };
    candidates?: Array<{ id: string; nameJa?: string; type?: string; aliases?: string[] }>;
    [key: string]: unknown;
  };
  const candidates = ctx.candidates ?? [];
  if (candidates.length <= 1) return compacted;
  const orgName = ctx.organization?.name ? normalizeOrganizationName(ctx.organization.name) : "";
  const ranked = candidates
    .map((c, idx) => {
      let s = 0;
      if (orgName && c.nameJa && normalizeOrganizationName(c.nameJa) === orgName) s += 500;
      if (orgName && (c.aliases ?? []).some((a) => normalizeOrganizationName(a) === orgName)) s += 300;
      if (ctx.organization?.type && c.type === ctx.organization.type) s += 100;
      return { c, idx, score: s };
    })
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((x) => x.c);

  const buildPruned = (count: number): ResearchRequest => {
    const kept = ranked.slice(0, count);
    return {
      ...compacted,
      allowedIds: kept.map((c) => c.id),
      context: {
        ...ctx,
        candidates: kept,
        candidateTruncation: {
          totalCandidates: ranked.length,
          includedCandidates: kept.length,
          omittedLowPriorityCount: ranked.length - kept.length,
        },
      },
    };
  };

  let lo = 1;
  let hi = ranked.length - 1;
  let best: ResearchRequest | undefined;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidateReq = buildPruned(mid);
    if (JSON.stringify(candidateReq).length <= maxChars) {
      best = candidateReq;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best ?? buildPruned(1);
}

function indexByPersonId<T extends { personId: string }>(items: readonly T[] | undefined): Map<string, T[]> {
  const map = new Map<string, T[]>();
  if (!items?.length) return map;
  for (const item of items) {
    const list = map.get(item.personId);
    if (list) list.push(item);
    else map.set(item.personId, [item]);
  }
  return map;
}

function itemsFor(requests: ResearchRequest[], ctx: Context) {
  const needsPersonHistory = requests.some(r => r.kind === "person_identity");
  const resultsByPerson = needsPersonHistory ? indexByPersonId(ctx.historicalResults) : undefined;
  const refsByPerson = needsPersonHistory ? indexByPersonId(ctx.historicalReferences) : undefined;
  const membershipsByPerson = needsPersonHistory ? indexByPersonId(ctx.memberships) : undefined;

  return requests.map(r => {
    const baseEvidence = [{ key: `source:${r.subjectRef}`, kind: "source", value: r.providedEvidence ?? [] }];
    if (r.kind !== "person_identity") {
      return {
        itemKey: keyOf(r),
        allowedIds: r.allowedIds,
        context: compactRequestContextForLlm(r),
        evidence: baseEvidence,
        historyLimitPerPerson: 10,
        historyMayBeTruncated: false,
      };
    }
    const uniqueIds = [...new Set(r.allowedIds)];
    const historicalResults = uniqueIds.flatMap(id => resultsByPerson?.get(id) ?? []);
    const historicalRefs = uniqueIds.flatMap(id => refsByPerson?.get(id) ?? []);
    const memberships = uniqueIds.flatMap(id => membershipsByPerson?.get(id) ?? []);
    return {
      itemKey: keyOf(r),
      allowedIds: r.allowedIds,
      context: compactRequestContextForLlm(r),
      // Catalog keys are record IDs scoped to the item; the final sentinel exposes truncation.
      evidence: [
        ...baseEvidence,
        ...historicalResults.map(h => ({ key: `result:${h.id}`, kind: "historical_result", value: compactHistoricalResultForLlm(h, true) })),
        ...historicalRefs.map(h => ({ key: `reference:${h.id}`, kind: "source_reference", value: compactHistoricalReferenceForLlm(h) })),
        ...memberships.map(m => ({ key: `membership:${m.id}`, kind: "membership", value: compactMembershipForLlm(m) })),
      ],
      historyLimitPerPerson: 10,
      historyMayBeTruncated: uniqueIds.some(
        id => (resultsByPerson?.get(id)?.length ?? 0) > 10 || (refsByPerson?.get(id)?.length ?? 0) > 10,
      ),
    };
  });
}
function stage(metrics: Metrics, name: string, inputCount: number, resolvedCount: number, started: number) {
  metrics.durationMs += Date.now() - started;
  (metrics.normalizationStages ??= []).push({ stage: name, inputCount, resolvedCount, remainingCount: Math.max(0, inputCount - resolvedCount), durationMs: Date.now() - started });
}
function requireBatch(outcome: ResearchOutcome, requests: ResearchRequest[], ctx: Context, metrics?: Metrics) {
  if (!outcome.batchAnswer) {
    if (["research_budget_exhausted", "research_not_configured"].includes(outcome.stopReason ?? "")) return [];
    throw new Error(`Normalization model failure: ${outcome.stopReason ?? "missing_batch_answer"}`);
  }
  const answer = batchAnswerSchema.parse(outcome.batchAnswer);
  const scopes = itemsFor(requests, ctx);
  const seen = new Set<string>();
  for (const item of answer.items) {
    const scope = scopes.find(s => s.itemKey === item.itemKey);
    if (item.verdict !== "match" && item.targetId !== null) {
      if (metrics) {
        metrics.normalizationWarnings ??= [];
        metrics.normalizationWarnings.push({
          itemKey: item.itemKey,
          code: "ignored_target_for_non_match",
          ignoredTargetId: item.targetId,
        });
      }
      item.targetId = null;
    }
    if (!scope || seen.has(item.itemKey) ||
      (item.verdict === "match" ? !item.targetId || !scope.allowedIds.includes(item.targetId) : item.targetId !== null) ||
      item.evidenceRefs.some(ref => !scope.evidence.some(e => e.key === ref)) ||
      (item.verdict === "distinct" && !item.evidenceRefs.length))
      throw new Error("Invalid normalization batch scope/evidence");
    if (item.personAssessments && (item.personAssessments.length !== scope.allowedIds.length ||
        new Set(item.personAssessments.map(a => a.candidateId)).size !== scope.allowedIds.length ||
        item.personAssessments.some(a => !scope.allowedIds.includes(a.candidateId)) ||
        (item.verdict === "distinct" && item.personAssessments.some(a => a.samePersonPlausibility !== "low"))))
      throw new Error("Invalid normalization batch person assessment scope/verdict");
    if (item.verdict === "match") {
      const request = requests.find(r => keyOf(r) === item.itemKey)!;
      const context = request.context as { row?: { birthDate?: string }; candidates?: Array<{ id: string; birthDate?: string }> };
      const candidate = context.candidates?.find(c => c.id === item.targetId);
      if (context.row?.birthDate && candidate?.birthDate && context.row.birthDate !== candidate.birthDate)
        throw new Error("Normalization match contradicts explicit birth date");
      if (request.kind === "person_identity" &&
          !item.evidenceRefs.some(ref =>
            ctx.historicalResults?.some(h => ref === `result:${h.id}` && h.personId === item.targetId) ||
            ctx.memberships.some(m => ref === `membership:${m.id}` && m.personId === item.targetId) ||
            ctx.historicalReferences?.some(h => ref === `reference:${h.id}` && h.personId === item.targetId)) &&
          !(context.row?.birthDate && candidate?.birthDate === context.row.birthDate)) {
        const reason = "模型匹配未引用该候选人的独立身份依据，保留待复核；原结论不授权匹配。";
        (metrics && (metrics.normalizationWarnings ??= []))?.push({
          itemKey: item.itemKey, code: "person_match_missing_independent_evidence",
          ignoredTargetId: item.targetId!, evidenceRefs: [...item.evidenceRefs], reason: item.reason,
        });
        item.verdict = "unresolved";
        item.targetId = null;
        item.reason = `${reason} 原因：${item.reason}`;
      } else if (request.kind === "organization_identity") {
        const reqCtx = request.context as {
          input?: { name?: string; type?: string };
          associatedPrefectures?: string[];
        };
        const inputOrg = reqCtx.input;
        const targetOrg = ctx.organizations.find(o => o.id === item.targetId);
        if (inputOrg?.name && targetOrg && isDistinctUniversityBranchConflict(inputOrg.name, targetOrg.nameJa, targetOrg.type)) {
          (metrics && (metrics.normalizationWarnings ??= []))?.push({
            itemKey: item.itemKey,
            code: "organization_branch_conflict",
            ignoredTargetId: item.targetId!,
            reason: item.reason,
          });
          item.verdict = "distinct";
          item.targetId = null;
          item.reason = `跨地方学连大学分校区/独立学部队与候选主校区或异分校冲突，保持独立组织；原结论：${item.reason}`;
        } else if (
          inputOrg?.name &&
          targetOrg &&
          isDistinctJuniorHighSchoolConflict(inputOrg.name, targetOrg.nameJa, targetOrg.type)
        ) {
          (metrics && (metrics.normalizationWarnings ??= []))?.push({
            itemKey: item.itemKey,
            code: "organization_jhs_municipality_conflict",
            ignoredTargetId: item.targetId!,
            reason: item.reason,
          });
          item.verdict = "distinct";
          item.targetId = null;
          item.reason = `不同自治体前缀的同名中学校冲突，保持独立组织；原结论：${item.reason}`;
        } else if (
          inputOrg?.name &&
          targetOrg &&
          targetOrg.type === "junior_high_school" &&
          (isBareJuniorHighSchoolName(inputOrg.name) ||
            isUnsafeJuniorHighSchoolAlias(targetOrg.nameJa, inputOrg.name, targetOrg.type)) &&
          hasPrefectureConflict(reqCtx.associatedPrefectures ?? [], targetOrg.prefecture)
        ) {
          (metrics && (metrics.normalizationWarnings ??= []))?.push({
            itemKey: item.itemKey,
            code: "organization_jhs_prefecture_conflict",
            ignoredTargetId: item.targetId!,
            reason: item.reason,
          });
          item.verdict = "distinct";
          item.targetId = null;
          item.reason = `裸中学名所属都道府县与候选存量中学冲突，保持独立组织；原结论：${item.reason}`;
        } else if (!item.evidenceRefs.length) {
          (metrics && (metrics.normalizationWarnings ??= []))?.push({ itemKey: item.itemKey,
            code: "organization_match_missing_evidence", ignoredTargetId: item.targetId! });
          item.verdict = "unresolved"; item.targetId = null;
          item.reason = `缺少组织独立证据，保留待复核；${item.reason}`;
        }
      } else if (!item.evidenceRefs.length && request.kind !== "person_identity") {
        (metrics && (metrics.normalizationWarnings ??= []))?.push({ itemKey: item.itemKey,
          code: "organization_match_missing_evidence", ignoredTargetId: item.targetId! });
        item.verdict = "unresolved"; item.targetId = null;
        item.reason = `缺少组织独立证据，保留待复核；${item.reason}`;
      }
    }
    seen.add(item.itemKey);
  }
  if (seen.size !== requests.length) throw new Error("Incomplete normalization batch response");
  return answer.items;
}
function saveItems(state: NormalizationState, requests: ResearchRequest[], items: ReturnType<typeof requireBatch>) {
  for (const item of items) {
    const r = requests.find(r => keyOf(r) === item.itemKey)!;
    state.decisions[item.itemKey] = { answer: {
      verdict: item.verdict, targetId: item.targetId, duplicateIds: [], reason: item.reason,
      evidence: [], corrections: [], split: null,
    }, ...(item.personAssessments ? { personAssessments: item.personAssessments } : {}), evidence: [
      ...(r.providedEvidence ?? []),
      ...item.evidenceRefs.map(sourceKey => ({ sourceKey })),
    ] };
  }
}
export async function lightBatch(domain: "organization" | "person", state: NormalizationState,
  resolution: Resolution, ctx: Context, research: Researcher, limits?: ChunkLimits, concurrency = 1): Promise<NormalizationState> {
  // light 阶段只处理当前批次候选，不直接授权 merge/split 等高风险操作。
  const next = clone(state), metrics = resolution.metrics, started = Date.now();
  const requests = Object.values(next.requests).filter(r => r.kind === `${domain}_identity`);
  if (requests.length) {
    const chunks = chunkBatchRequests(requests, ctx, limits);
    const outcomes = await mapWithConcurrency(chunks, concurrency, async (chunk, chunkIdx) =>
      research({ kind: "normalization_light",
        subjectRef: chunks.length > 1 ? `${domain}#${chunkIdx + 1}/${chunks.length}` : domain,
        question: "整组全量 unresolved，一次逐项判断。仅基于证据匹配普通变体/身份；日本高校与大学的常见简称（如〇〇大一/二/三、〇〇商/工/農、創大/駒大高、県名・前缀、私立前缀、高校/高后缀及鷗/鴎、澤/沢异体字）可判定为同一学校变体，但市立与県立、不同地区同名校、不同自治体前缀的同名中学（如吉田町立吉田中学校与嬉野市立吉田中学校、川崎市立川中島中学校与長野市立川中島中学校）、以及跨地方学连独立注册参赛的大学分校区/独立学部队（如東海大学九州、東海大学札幌、日本大学工学部、近畿大学工学部、東京農業大学北海道オホーツク、放送大学関西、北里大学獣医学部）与主校区仍须严格区分（判distinct）；无自治体前缀的裸中学名（如河南中、高田中、吉田中、南中）在缺少同都道府县/自治体证据时不得归入带自治体前缀的存量中学；同名或同所属本身不足以确认同人；person match必须引用属于targetId的result/reference/membership独立证据（显式生日一致除外），不能只引用本次source；DNS报名可作为身份依据但不代表出场；不同出生日期不可match；不合并拆分。" + (domain === "person" ? PERSON_TRIAGE_QUESTION : ""),
        context: { items: itemsFor(chunk, ctx) }, allowedIds: [], allowNetwork: false,
      }, metrics),
    );
    const allItems: ReturnType<typeof requireBatch> = [];
    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
      const chunk = chunks[chunkIdx];
      const items = requireBatch(outcomes[chunkIdx], chunk, ctx, metrics);
      saveItems(next, chunk, items);
      allItems.push(...items);
    }
    if (domain === "person") metrics.personIdentityTriage = allItems.map(i => ({ subjectRef: requests.find(r => keyOf(r) === i.itemKey)!.subjectRef,
      stage: "person_light_batch", verdict: i.verdict, assessments: i.personAssessments ?? [] }));
    stage(metrics, `${domain}_light_batch`, requests.length, allItems.filter(i => i.verdict !== "unresolved").length, started);
  } else stage(metrics, `${domain}_light_batch`, 0, 0, started);
  return next;
}
export function chunkNeedsCrossCheck(
  chunkInput: BatchInput,
  context: ReturnType<typeof buildCrossCheckInput>,
  resolution: Resolution,
  ctx?: Context,
  duplicatePersonIds?: ReadonlySet<string>,
  state?: NormalizationState,
): boolean {
  if (context.validationWarnings.length > 0) return true;
  const handledUnmatchedRowKeys = new Set<string>();
  for (const item of context.items) {
    if (item.itemKey.startsWith("organization_identity:")) return true;
    if (item.verdict === "match" || item.verdict === "pending") return true;
    if (item.itemKey.startsWith("person_identity:") && (item.verdict === "unresolved" || item.verdict === "distinct")) {
      handledUnmatchedRowKeys.add(item.itemKey.slice("person_identity:".length));
    }
  }
  const rowKeys = new Set(chunkInput.rows.map((r) => r.key));
  const orgKeys = new Set(chunkInput.organizations.map((o) => o.key));
  if (
    resolution.findings.some(
      (f) =>
        (f.status === "unresolved" || f.code === "organization_duplicate_candidates") &&
        orgKeys.has(f.subjectRef),
    )
  ) {
    return true;
  }
  if (
    resolution.changes.some(
      (c) =>
        ["merge_person", "merge_organization", "split_person", "create_organization"].includes(
          c.operation.kind,
        ) &&
        (rowKeys.has(c.key) ||
          orgKeys.has(c.key) ||
          orgKeys.has(c.key.replace(/^org:/, "")) ||
          rowKeys.has(c.key.replace(/^person:/, ""))),
    )
  ) {
    return true;
  }
  const orgById = ctx ? new Map(ctx.organizations.map((o) => [o.id, o])) : undefined;
  for (const org of context.organizations) {
    if (!org.provisionalOrganizationId && isFormalOrganizationType(org.type)) return true;
    if (ctx) {
      const normName = normalizeOrganizationName(org.name);
      const mapped = org.provisionalOrganizationId ? orgById?.get(org.provisionalOrganizationId) : undefined;
      const normMapped = mapped ? normalizeOrganizationName(mapped.nameJa) : "";
      const hasExactNameCollision = ctx.organizations.some(
        (o) =>
          o.id !== org.provisionalOrganizationId &&
          [o.nameJa, ...(o.aliases ?? [])].some((n) => {
            const norm = normalizeOrganizationName(n);
            return !!norm && (norm === normName || (!!normMapped && norm === normMapped));
          }),
      );
      if (hasExactNameCollision) return true;
    }
  }
  const seenPersons = new Set<string>();
  const personById = ctx ? new Map(ctx.people.map((p) => [p.id, p])) : undefined;
  const rawRowByKey = new Map(chunkInput.rows.map((r) => [r.key, r]));
  const rawOrgByKey = new Map(chunkInput.organizations.map((o) => [o.key, o]));
  for (const row of context.rows) {
    if (!row.provisionalPersonId) {
      if (!handledUnmatchedRowKeys.has(row.key)) return true;
      continue;
    }
    if (duplicatePersonIds?.has(row.provisionalPersonId) || seenPersons.has(row.provisionalPersonId)) {
      return true;
    }
    seenPersons.add(row.provisionalPersonId);
    if (ctx) {
      const rawRow = rawRowByKey.get(row.key);
      if (!rawRow) continue;
      const mappedPerson = personById?.get(row.provisionalPersonId);
      if (rawRow.birthDate && mappedPerson?.birthDate && rawRow.birthDate !== mappedPerson.birthDate) {
        return true;
      }
      const inRequests =
        !!state?.requests[`person_identity:${row.key}`] ||
        context.items.some((i) => i.itemKey === `person_identity:${row.key}`);
      if (
        !inRequests &&
        ctx.people.some((p) => p.id !== row.provisionalPersonId && isExactPersonDisplayNameMatch(rawRow, p))
      ) {
        return true;
      }
      if (ctx.raceDate && rawRow.organizationKey) {
        const mappedOrgId = resolution.organizationMap[rawRow.organizationKey];
        const sourceOrg = rawOrgByKey.get(rawRow.organizationKey);
        const nameOrgId = sourceOrg
          ? ctx.organizations.find((o) => normalizeName(o.nameJa) === normalizeName(sourceOrg.name))?.id
          : undefined;
        if (
          ctx.memberships.some(
            (m) =>
              m.personId === row.provisionalPersonId &&
              ((!!mappedOrgId && m.organizationId === mappedOrgId) ||
                (!!nameOrgId && m.organizationId === nameOrgId)) &&
              m.endBasis === "source" &&
              !!m.endDate &&
              m.endDate < ctx.raceDate!,
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export async function crossCheck(input: BatchInput, ctx: Context, state: NormalizationState,
  resolution: Resolution, research: Researcher, limits?: ChunkLimits, concurrency = 1): Promise<NormalizationState> {
  // cross-check 只发现批次内部不一致，结果还要经过 validate 和后续裁决。
  const next = clone(state), started = Date.now();
  next.ruleMatches = clone(resolution.metrics.normalizationRuleMatches ?? []);
  if (!input.rows.length && !input.organizations.length) {
    stage(resolution.metrics, "normalization_cross_check", 0, 0, started); return next;
  }
  const personCounts = new Map<string, number>();
  for (const row of input.rows) {
    const pid = resolution.personMap[row.key];
    if (pid) personCounts.set(pid, (personCounts.get(pid) ?? 0) + 1);
  }
  const duplicatePersonIds = new Set(
    [...personCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id),
  );
  const chunks = chunkCrossCheckBatchInputs(input, ctx, state, resolution, limits);
  const allRefs = new Set<string>();
  const activeChunks: Array<{ chunkIdx: number; context: ReturnType<typeof buildCrossCheckInput> }> = [];
  for (const [chunkIdx, chunkInput] of chunks.entries()) {
    const context = buildCrossCheckInput(chunkInput, ctx, state, resolution);
    for (const e of context.catalog.evidence) allRefs.add(e.key);
    if (!chunkNeedsCrossCheck(chunkInput, context, resolution, ctx, duplicatePersonIds, state)) continue;
    activeChunks.push({ chunkIdx, context });
  }
  const outcomes = await mapWithConcurrency(activeChunks, concurrency, async ({ chunkIdx, context }) =>
    research({ kind: "normalization_cross_check",
      subjectRef: chunks.length > 1 ? `${input.raceSlug}#${chunkIdx + 1}/${chunks.length}` : input.raceSlug,
      question: "检查全组暂定组织与人物结论的矛盾/循环证据。rows/organizations保留全组来源事实；candidateIds及暂定ID引用共享catalog，items是已有判断摘要，不是独立证据。仅引用catalog.evidence中的key。历史仅为已加载子集，注意截断标记；DNS不是出场，普通赛与NCG不可混淆，学校名称不能自动推出年级或Membership。只提出问题，不作合并拆分。组织问题引用source:组织key，人物列出该组织的来源行key。personKeys只能填写rows[].key（例如1766），绝不能填写provisionalPersonId或candidateIds；每个问题只涉及一个organizationKey，该问题的人物行必须属于该组织，跨组织问题拆开。candidateIds是宽松召回集合，不是已确认映射；gov暂定ID和无候选的新来源档案是正常流程，不能仅凭候选宽泛、无catalog匹配或当前DNS保留独立档案就报身份冲突。没有实质矛盾返回issues空数组。",
      context, allowedIds: [], allowNetwork: false,
    }, resolution.metrics),
  );
  const seenIssueKeys = new Set<string>();
  const collectedIssues: NonNullable<ResearchOutcome["crossAnswer"]>["issues"] = [];
  for (const outcome of outcomes) {
    if (!outcome.crossAnswer) {
      if (!["research_budget_exhausted", "research_not_configured"].includes(outcome.stopReason ?? ""))
        throw new Error(`Cross-check model failure: ${outcome.stopReason ?? "missing_cross_answer"}`);
    } else {
      for (const issue of crossAnswerSchema.parse(outcome.crossAnswer).issues) {
        if (!seenIssueKeys.has(issue.issueKey)) {
          seenIssueKeys.add(issue.issueKey);
          collectedIssues.push(issue);
        }
      }
    }
  }
  next.crossCheckEvidenceRefs = [...allRefs];
  next.issues = collectedIssues;
  const flagged = new Set(next.issues.filter(i => i.suggestedAction !== "keep").flatMap(i => i.personKeys));
  stage(resolution.metrics, "normalization_cross_check", input.rows.length, input.rows.length - flagged.size, started);
  return next;
}
export function validateCrossCheck(input: BatchInput, state: NormalizationState, ctx?: Context): NormalizationState {
  const next = clone(state);
  const seen = new Set<string>();
  const refs = new Set(state.crossCheckEvidenceRefs ?? [
    ...input.organizations.map(o => `source:${o.key}`),
    ...Object.values(state.requests).map(r => `source:${r.subjectRef}`),
    ...(ctx?.historicalResults ?? []).map(h => `result:${h.id}`),
    ...(ctx?.historicalReferences ?? []).map(h => `reference:${h.id}`),
    ...input.rows.map(r => `source:${r.key}`),
    ...(ctx?.memberships ?? []).map(m => `membership:${m.id}`),
  ]);
  for (const issue of next.issues) {
    if (seen.has(issue.issueKey) || !input.organizations.some(o => o.key === issue.organizationKey) ||
      issue.personKeys.some(k => !input.rows.some(r => r.key === k && r.organizationKey === issue.organizationKey)) ||
      !issue.evidenceRefs.length || issue.evidenceRefs.some(ref => !refs.has(ref)))
      throw new Error("Cross-check returned unsupported issue scope/evidence");
    const personIds = new Set(issue.personKeys.flatMap(k =>
      state.requests[`person_identity:${k}`]?.allowedIds ?? []));
    const related = new Set([`source:${issue.organizationKey}`, ...issue.personKeys.map(k => `source:${k}`),
      ...(ctx?.historicalResults ?? []).filter(h => personIds.has(h.personId)).map(h => `result:${h.id}`),
      ...(ctx?.historicalReferences ?? []).filter(h => personIds.has(h.personId)).map(h => `reference:${h.id}`),
      ...(ctx?.memberships ?? []).filter(m => personIds.has(m.personId)).map(m => `membership:${m.id}`)]);
    issue.evidenceRefs = issue.evidenceRefs.filter(ref => related.has(ref));
    if (!issue.evidenceRefs.length) {
      issue.reason = `缺少与本问题相关的证据；${issue.reason}`;
      issue.suggestedAction = "unresolved";
    }
    if (issue.issueType !== "organization_variant" && issue.personKeys.length &&
        ["unresolved", "research"].includes(issue.suggestedAction)) {
      const contradicted = issue.personKeys.some(key => {
        const row = input.rows.find(r => r.key === key)!;
        const targetId = next.ruleMatches?.find(match => match.subjectRef === key)?.targetId ??
          next.decisions[`person_identity:${key}`]?.answer?.targetId;
        if (!targetId) return false;
        const target = ctx?.people.find(p => p.id === targetId);
        const birthConflict = !!(row.birthDate && target?.birthDate && row.birthDate !== target.birthDate);
        const sameRaceDuplicate = input.rows.some(other => other.key !== key &&
          (next.ruleMatches?.some(match => match.subjectRef === other.key && match.targetId === targetId) ||
            next.decisions[`person_identity:${other.key}`]?.answer?.targetId === targetId) &&
          other.organizationKey === row.organizationKey);
        const sourceOrg = input.organizations.find(o => o.key === row.organizationKey);
        const organizationId = ctx?.organizations.find(o => sourceOrg &&
          normalizeName(o.nameJa) === normalizeName(sourceOrg.name))?.id;
        const sourcedTimelineConflict = !!(ctx?.raceDate && organizationId && issue.evidenceRefs.some(ref => {
          if (!ref.startsWith("membership:")) return false;
          const m = ctx.memberships.find(value => `membership:${value.id}` === ref);
          return !!m && m.personId === targetId && m.organizationId === organizationId &&
            m.endBasis === "source" && !!m.endDate && m.endDate < ctx.raceDate!;
        }));
        return birthConflict || sameRaceDuplicate || sourcedTimelineConflict;
      });
      if (!contradicted) issue.suggestedAction = "keep";
    }
    seen.add(issue.issueKey);
    if (["unresolved", "research"].includes(issue.suggestedAction)) {
      for (const personKey of issue.personKeys) {
        const key = `person_identity:${personKey}`;
        if (next.requests[key]) next.decisions[key] = { ...next.decisions[key], answer: {
          verdict: "unresolved", targetId: null, duplicateIds: [], reason: issue.reason,
          evidence: [], corrections: [], split: null,
        }, evidence: [] };
      }
    }
  }
  return next;
}
export async function adjudicate(input: BatchInput, ctx: Context, state: NormalizationState,
  resolution: Resolution, research: Researcher, limits?: ChunkLimits, concurrency = 1): Promise<NormalizationState> {
  // 组织裁决使用独立组织证据，不能用暂定的人物同一结论反向证明组织相同。
  const next = clone(state), started = Date.now();
  const orgKeys = [...new Set(state.issues.filter(i => i.suggestedAction === "review_organization").map(i => i.organizationKey))];
  const requests: ResearchRequest[] = orgKeys.map(key => {
    const org = input.organizations.find(o => o.key === key)!;
    const saved = state.requests[`organization_identity:${key}`];
    const savedPrefs = (saved?.context as { associatedPrefectures?: string[] } | undefined)?.associatedPrefectures ?? [];
    // Independent organization-only evidence. No tentative person assignments are supplied.
    const candidates = ctx.organizations.filter(o =>
      (org.type === "unknown" || o.type === "unknown" || o.type === org.type) &&
      !isDistinctUniversityBranchConflict(org.name, o.nameJa, o.type) &&
      !isDistinctJuniorHighSchoolConflict(org.name, o.nameJa, o.type) &&
      !(
        o.type === "junior_high_school" &&
        (isBareJuniorHighSchoolName(org.name) || isUnsafeJuniorHighSchoolAlias(o.nameJa, org.name, o.type)) &&
        hasPrefectureConflict(savedPrefs, o.prefecture)
      ) &&
      [o.nameJa, ...safeOrganizationAliases(o)].some(n =>
        normalizeName(n).slice(0, 2) === normalizeName(org.name).slice(0, 2) ||
        isOrganizationAbbreviationRecallMatch(org.name, n, o.type)));
    return { kind: "organization_identity", subjectRef: key, question: "组织独立证据裁决",
      context: { input: org, candidates, ...(savedPrefs.length ? { associatedPrefectures: savedPrefs } : {}) },
      allowedIds: candidates.map(o => o.id),
      providedEvidence: [{ sourceId: input.sourceId, sourceKey: org.sourceKey ?? key }] };
  });
  if (requests.length) {
    const orgOnlyCtx = { ...ctx, memberships: [], historicalResults: [], historicalReferences: [] };
    const chunks = chunkBatchRequests(requests, orgOnlyCtx, limits);
    const outcomes = await mapWithConcurrency(chunks, concurrency, async (chunk, chunkIdx) =>
      research({ kind: "organization_adjudication",
        subjectRef: chunks.length > 1 ? `${input.raceSlug}#${chunkIdx + 1}/${chunks.length}` : input.raceSlug,
        question: "一次组织补充裁决。仅根据组织名称及独立来源确认普通变体；不同自治体前缀的同名中学以及跨地方学连独立参赛的大学分校区或独立学部队（如東海大学九州、東海大学札幌、日本大学工学部、近畿大学工学部、東京農業大学北海道オホーツク、放送大学関西、北里大学獣医学部）须判distinct，不得并入主校区或异自治体中学；无自治体前缀的裸中学名缺少同地区证据不得归并到带自治体前缀的存量中学；不能使用选手同人判断作为组织相同的证据；不足则unresolved。",
        context: { items: itemsFor(chunk, orgOnlyCtx) }, allowedIds: [], allowNetwork: false,
      }, resolution.metrics),
    );
    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
      const chunk = chunks[chunkIdx];
      const items = requireBatch(outcomes[chunkIdx], chunk, orgOnlyCtx, resolution.metrics);
      saveItems(next, chunk, items);
      for (const request of chunk) next.requests[keyOf(request)] = request;
      for (const item of items) {
        const r = chunk.find(r => keyOf(r) === item.itemKey)!;
        if (item.verdict === "match" && item.targetId && resolution.organizationMap[r.subjectRef] !== item.targetId)
          next.organizationOverrides[r.subjectRef] = item.targetId;
      }
    }
  }
  next.confirmedOrganizationKeys = [...new Set([...(next.confirmedOrganizationKeys ?? []), ...requests.filter(r =>
    ["match", "distinct"].includes(next.decisions[keyOf(r)]?.answer?.verdict ?? "")).map(r => r.subjectRef)])];
  next.pendingOrganizationKeys = [...new Set([
    ...Object.values(next.requests).filter(r => r.kind === "organization_identity" &&
      !["match", "distinct"].includes(next.decisions[keyOf(r)]?.answer?.verdict ?? "")).map(r => r.subjectRef),
    ...next.issues.filter(i => (i.suggestedAction === "review_organization" || i.issueType.startsWith("organization")) && i.suggestedAction !== "keep" &&
      !next.confirmedOrganizationKeys?.includes(i.organizationKey)).map(i => i.organizationKey),
  ])];
  const changed = Object.keys(next.organizationOverrides).filter(k => resolution.organizationMap[k] !== next.organizationOverrides[k]);
  next.affectedPersonKeys = input.rows.filter(r => r.organizationKey && (changed.includes(r.organizationKey) || next.pendingOrganizationKeys?.includes(r.organizationKey))).map(r => r.key);
  for (const personKey of next.affectedPersonKeys) {
    delete next.decisions[`person_identity:${personKey}`];
    delete next.requests[`person_identity:${personKey}`];
  }
  stage(resolution.metrics, "organization_adjudication", requests.length, changed.length, started);
  return next;
}
// One entity per request with bounded concurrency, before the single bounded person reassessment. No back edge.
export async function researchOrganizations(input: BatchInput, ctx: Context, state: NormalizationState,
  resolution: Resolution, research: Researcher, concurrency = DEFAULT_RESEARCH_CONCURRENCY): Promise<NormalizationState> {
  const next = clone(state), started = Date.now();
  const keys = state.pendingOrganizationKeys ?? [];
  const entries = keys.map(key => {
    const org = input.organizations.find(o => o.key === key)!;
    const saved = state.requests[`organization_identity:${key}`];
    const savedPrefs = (saved?.context as { associatedPrefectures?: string[] } | undefined)?.associatedPrefectures ?? [];
    const candidates = ctx.organizations.filter(o =>
      saved?.allowedIds.includes(o.id) &&
      !isDistinctUniversityBranchConflict(org.name, o.nameJa, o.type) &&
      !isDistinctJuniorHighSchoolConflict(org.name, o.nameJa, o.type) &&
      !(
        o.type === "junior_high_school" &&
        (isBareJuniorHighSchoolName(org.name) || isUnsafeJuniorHighSchoolAlias(o.nameJa, org.name, o.type)) &&
        hasPrefectureConflict(savedPrefs, o.prefecture)
      ));
    const request: ResearchRequest = boundOrganizationResearchRequest({
      kind: "organization_identity", subjectRef: key, allowNetwork: true,
      question: "联网核验单个来源组织的真实身份及其与候选组织的关系。优先学校/组织官网、赛事官方名录。充分使用已有aliases；旧称、更名、新体制须查官方沿革、继承关系；仅同集团、名称近似或共同选手不足以确认同队。中学校须严格核对自治体与都道府县：不同自治体前缀的同名中学必须判distinct，无自治体前缀的裸中学名在未确认同一自治体与都道府县时不得归并到带自治体前缀的存量中学。大学以地方学连独立注册参赛队为粒度：即使学校法人合并或同属一所大学，跨地方学连的分校区或独立学部队（如東海大学九州、東海大学札幌、日本大学工学部、近畿大学工学部、東京農業大学北海道オホーツク、放送大学関西、北里大学獣医学部）仍属独立参赛组织，必须判distinct，不得按法人并入主校区。即使发现存量重复档案也只判断本次映射，交独立维护，不在主图合并。结合赛事日期，引用搜索工具返回的URL和支持结论的原文。不可用暂定选手同人结论证明组织相同。只能match已有候选ID、distinct或unresolved；不得合并、拆分、编造ID或推断Membership。无可靠证据则unresolved。",
      context: { organization: org, candidates, ...(savedPrefs.length ? { associatedPrefectures: savedPrefs } : {}), event: { raceSlug: input.raceSlug, raceDate: ctx.raceDate },
        conflicts: state.issues.filter(i => i.organizationKey === key).map(i => ({ issueType: i.issueType, reason: i.reason })) },
      allowedIds: candidates.map(o => o.id),
    });
    return { key, saved, candidates, request };
  });
  const outcomes = await mapWithConcurrency(entries, concurrency, async ({ request }) =>
    research(request, resolution.metrics),
  );
  let count = 0, resolved = 0;
  for (let i = 0; i < entries.length; i++) {
    const { key, saved, candidates, request } = entries[i];
    const outcome = outcomes[i];
    count++;
    (resolution.metrics.organizationResearch ??= []).push({ subjectRef: key, candidateCount: candidates.length,
      eligibility: state.issues.some(issue => issue.organizationKey === key && issue.suggestedAction !== "keep") ? "cross_check_conflict" : "unresolved_light",
      result: outcome.answer?.verdict ?? outcome.stopReason ?? "missing_answer" });
    if (!outcome.answer && !["research_budget_exhausted", "research_not_configured", "research_scope_too_large", "identity_footprint_too_large", "research_has_no_verified_source_reference"].includes(outcome.stopReason ?? ""))
      throw new Error(`Organization research model failure: ${outcome.stopReason ?? "missing_answer"}`);
    if (outcome.answer && !["match", "distinct", "unresolved"].includes(outcome.answer.verdict))
      throw new Error("Organization research cannot authorize merge/split");
    if (outcome.answer?.verdict === "match" && (!outcome.answer.targetId || !request.allowedIds.includes(outcome.answer.targetId)))
      throw new Error("Organization research returned foreign target");
    if (outcome.answer && outcome.answer.verdict !== "unresolved" && !outcome.evidence.some(e => e.url && e.quote))
      throw new Error("Organization research missing URL/quote evidence");
    next.requests[`organization_identity:${key}`] = saved ?? request;
    next.decisions[`organization_identity:${key}`] = outcome;
    if (outcome.answer && ["match", "distinct"].includes(outcome.answer.verdict)) {
      resolved++;
      next.pendingOrganizationKeys = next.pendingOrganizationKeys?.filter(k => k !== key);
      (next.confirmedOrganizationKeys ??= []).push(key);
      if (outcome.answer.verdict === "match") next.organizationOverrides[key] = outcome.answer.targetId!;
      const affected = input.rows.filter(row => row.organizationKey === key).map(row => row.key);
      next.affectedPersonKeys = [...new Set([...next.affectedPersonKeys, ...affected])];
      for (const personKey of affected) {
        delete next.decisions[`person_identity:${personKey}`];
        delete next.requests[`person_identity:${personKey}`];
      }
    }
  }
  stage(resolution.metrics, "organization_network_research", count, resolved, started);
  return next;
}
export async function reassess(input: BatchInput, ctx: Context, state: NormalizationState,
  resolution: Resolution, research: Researcher, limits?: ChunkLimits, concurrency = 1): Promise<NormalizationState> {
  // 组织归一化可能改变人物关联，因此只重评受影响人物，避免重复处理整批输入。
  const next = clone(state), started = Date.now();
  const requests = Object.values(state.requests).filter(r => r.kind === "person_identity" && state.affectedPersonKeys.includes(r.subjectRef) && !input.rows.some(row => row.key === r.subjectRef && state.pendingOrganizationKeys?.includes(row.organizationKey ?? "")));
  if (requests.length) {
    const chunks = chunkBatchRequests(requests, ctx, limits);
    const outcomes = await mapWithConcurrency(chunks, concurrency, async (chunk, chunkIdx) =>
      research({ kind: "normalization_light",
        subjectRef: chunks.length > 1 ? `affected_person_reassessment#${chunkIdx + 1}/${chunks.length}` : "affected_person_reassessment",
        question: "组织已由独立证据修正，只重评受影响选手一次；仍不能仅同名同所属确认同人。" + PERSON_TRIAGE_QUESTION,
        context: { items: itemsFor(chunk, ctx), organizationMap: resolution.organizationMap }, allowedIds: [], allowNetwork: false,
      }, resolution.metrics),
    );
    const allItems: ReturnType<typeof requireBatch> = [];
    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
      const chunk = chunks[chunkIdx];
      const items = requireBatch(outcomes[chunkIdx], chunk, ctx, resolution.metrics);
      saveItems(next, chunk, items);
      allItems.push(...items);
    }
    (resolution.metrics.personIdentityTriage ??= []).push(...allItems.map(i => ({ subjectRef: requests.find(r => keyOf(r) === i.itemKey)!.subjectRef,
      stage: "affected_person_reassessment", verdict: i.verdict, assessments: i.personAssessments ?? [] })));
    stage(resolution.metrics, "affected_person_reassessment", requests.length, allItems.filter(i => i.verdict !== "unresolved").length, started);
  } else stage(resolution.metrics, "affected_person_reassessment", 0, 0, started);
  return next;
}
export async function deepResearch(state: NormalizationState, resolution: Resolution, research: Researcher, concurrency = DEFAULT_RESEARCH_CONCURRENCY): Promise<NormalizationState> {
  const next = clone(state), started = Date.now();
  const eligibleEntries: Array<{ r: ResearchRequest; decision: ResearchOutcome | undefined; request: ResearchRequest }> = [];
  for (const r of Object.values(state.requests)) {
    if (r.kind !== "person_identity" || state.pendingOrganizationKeys?.length &&
        (r.context as { affiliation?: { source?: { key?: string } } }).affiliation?.source?.key &&
        state.pendingOrganizationKeys.includes((r.context as { affiliation: { source: { key: string } } }).affiliation.source.key)) continue;
    const decision = state.decisions[keyOf(r)];
    const answer = decision?.answer;
    // Network research stays restricted to actual competing identities, not empty profiles.
    if (answer && answer.verdict !== "unresolved") continue;
    const candidates = (r.context as { candidates?: unknown[] }).candidates ?? [];
    const context = r.context as { row?: { birthDate?: string }; candidates?: Array<{ birthDate?: string }> };
    const birthConflict = context.row?.birthDate && context.candidates?.some(c => c.birthDate && c.birthDate !== context.row!.birthDate);
    const plausible = decision?.personAssessments?.filter(a => a.samePersonPlausibility !== "low") ?? [];
    const crossConflict = state.issues.some(i => i.personKeys.includes(r.subjectRef) &&
      (["research", "unresolved"].includes(i.suggestedAction) || i.issueType === "circular_evidence"));
    // New light decisions use explained identity plausibility, not candidate count.
    // Historical decisions without assessments retain the former eligibility guard.
    const eligible = !!birthConflict || crossConflict || (decision?.personAssessments
      ? plausible.length > 0 : candidates.length >= 2);
    (resolution.metrics.personResearchRouting ??= []).push({ subjectRef: r.subjectRef, eligible,
      reason: birthConflict ? "birth_conflict" : crossConflict ? "cross_check_conflict" : decision?.personAssessments
        ? plausible.length ? "plausible_identity" : "low_identity_plausibility" : "legacy_candidate_count",
      candidateIds: plausible.map(a => a.candidateId) });
    if (!eligible) continue;
    const rawContext = r.context as {
      row?: { birthDate?: string };
      candidates?: Array<{ id: string; birthDate?: string }>;
      memberships?: Array<{ personId: string }>;
      [key: string]: unknown;
    };
    const allCandidates = rawContext.candidates ?? [];
    const assessments = decision?.personAssessments ?? [];
    const focusIds = new Set<string>();
    if (!crossConflict && assessments.length > 0 && allCandidates.length > 1) {
      for (const a of assessments) {
        if (a.samePersonPlausibility !== "low") focusIds.add(a.candidateId);
      }
      if (rawContext.row?.birthDate) {
        for (const c of allCandidates) {
          if (c.birthDate && c.birthDate !== rawContext.row.birthDate) {
            focusIds.add(c.id);
          }
        }
      }
    }
    const canDropLowCandidates =
      focusIds.size > 0 && focusIds.size < allCandidates.length;
    const scopedCandidates = canDropLowCandidates
      ? allCandidates.filter((c) => focusIds.has(c.id))
      : allCandidates;
    const scopedIds = new Set(scopedCandidates.map((c) => c.id));
    const droppedLowCount = allCandidates.length - scopedCandidates.length;
    const scopedContext: Record<string, unknown> = {
      ...rawContext,
      candidates: scopedCandidates,
      ...(Array.isArray(rawContext.memberships)
        ? {
            memberships: canDropLowCandidates
              ? rawContext.memberships.filter((m) => scopedIds.has(m.personId))
              : rawContext.memberships,
          }
        : {}),
      lightAssessment: {
        reason: answer?.reason,
        assessments: canDropLowCandidates
          ? assessments.filter((a) => scopedIds.has(a.candidateId))
          : assessments,
      },
      ...(canDropLowCandidates
        ? {
            candidateTruncation: {
              totalCandidates: allCandidates.length,
              includedCandidates: scopedCandidates.length,
              omittedLowPriorityCount: droppedLowCount,
              allOmittedRatedLow: true,
            },
          }
        : {}),
    };
    const deepQuestion =
      r.question +
      " 核查轻量层指出的具体同人疑点（包括同音异字、可能OCR/误录）；lightAssessment只是待验证假设，不是独立证据。根据可靠来源确认同人、不同人或仍待确认，不得仅凭姓名相似或轻量等级下结论。若独立官方来源分别证实来源选手与存量候选具有不同的正式汉字姓名且所属学校/学段时间线互不相容（例如同期分别在大学与高中就读），即使缺少出生日期字段，也应判定为 distinct，不必因无生日字段而维持 unresolved。" +
      (canDropLowCandidates
        ? ` 注意：原候选共${allCandidates.length}名，已保留全部高/中相关候选（其余${droppedLowCount}名已在轻量层评估为低相关不同姓名）；只需核查所列候选，若均排除可正常判定distinct。`
        : "");
    eligibleEntries.push({
      r,
      decision,
      request: boundPersonResearchRequest(
        {
          ...r,
          allowedIds: canDropLowCandidates
            ? r.allowedIds.filter((id) => scopedIds.has(id))
            : r.allowedIds,
          question: deepQuestion,
          context: scopedContext,
          allowNetwork: true,
        },
        DEEP_PERSON_RESEARCH_MAX_CHARS,
      ),
    });
  }
  const outcomes = await mapWithConcurrency(eligibleEntries, concurrency, async ({ request }) =>
    research(request, resolution.metrics),
  );
  let count = 0, resolved = 0;
  for (let i = 0; i < eligibleEntries.length; i++) {
    const { r, decision } = eligibleEntries[i];
    const outcome = outcomes[i];
    if (!outcome.answer && !["research_budget_exhausted", "research_not_configured", "research_scope_too_large", "identity_footprint_too_large", "research_has_no_verified_source_reference"].includes(outcome.stopReason ?? ""))
      throw new Error(`Deep research model failure: ${outcome.stopReason ?? "missing_answer"}`);
    next.decisions[keyOf(r)] = { ...outcome, ...(decision?.personAssessments ? { personAssessments: decision.personAssessments } : {}) }; count++;
    if (outcome.answer && outcome.answer.verdict !== "unresolved") resolved++;
  }
  stage(resolution.metrics, "normalization_deep_research", count, resolved, started);
  return next;
}

export function finalizeNormalization(input: BatchInput, state: NormalizationState, resolution: Resolution): Resolution {
  const result = clone(resolution);
  if (!result.metrics.normalizationStages?.some((s) => s.stage === "normalization_cross_check")) {
    (result.metrics.normalizationStages ??= []).push({
      stage: "normalization_cross_check",
      inputCount: input.rows.length,
      resolvedCount: input.rows.length,
      remainingCount: 0,
      durationMs: 0,
    });
  }
  result.metrics.normalizationDnsSkipped = [];
  result.metrics.normalizationSummary = {
    crossCheckIssues: state.issues.length,
    organizationCorrections: Object.keys(state.organizationOverrides).length,
    affectedPeople: new Set(state.affectedPersonKeys).size,
    reassessedPeople: resolution.metrics.normalizationStages?.find(s => s.stage === "affected_person_reassessment")?.inputCount ?? 0,
    affectedPeopleResolved: state.affectedPersonKeys.filter(k => !result.findings.some(f => f.subjectRef === k && f.status === "unresolved")).length,
  };
  for (const issue of state.issues) {
    if (issue.suggestedAction === "keep") continue;
    const corrected = !!state.organizationOverrides[issue.organizationKey] || !!state.confirmedOrganizationKeys?.includes(issue.organizationKey);
    const peopleResolved = issue.personKeys.every(k => !result.findings.some(f => f.subjectRef === k && f.status === "unresolved"));
    result.findings.push({ key: `cross:${issue.issueKey}`, code: issue.issueType,
      subjectRef: issue.organizationKey, severity: "serious",
      status: corrected && peopleResolved ? "resolved" : "unresolved",
      reason: issue.reason, evidence: issue.evidenceRefs.map(sourceKey => ({ sourceId: input.sourceId, sourceKey })),
    });
  }
  return result;
}
