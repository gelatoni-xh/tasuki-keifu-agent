import { DEFAULT_RESEARCH_CONCURRENCY } from "./config.js";
import { emptyMetrics, type BatchInput, type Context, type Resolution } from "./contracts.js";
import { initialNormalization, lightBatch, projectNormalization, researchOrganizations } from "./normalization.js";
import { isMembershipOrganizationType } from "./rules.js";
import type { Researcher } from "./research.js";

// Standalone prerequisites only: do not reassess people, run cross-checks, or merge organizations.
// Source names and historical membership are evidence, never a name-similarity authorization.
export async function resolveMembershipOrganizations(
  batchId: string, input: BatchInput, context: Context, existing: Resolution, research: Researcher, concurrency = DEFAULT_RESEARCH_CONCURRENCY,
): Promise<Resolution> {
  const needed = new Set(input.rows.filter(row => existing.personMap[row.key]).flatMap(row => [
    ...row.memberships.map(hint => hint.organizationKey), ...(row.organizationKey ? [row.organizationKey] : []),
  ]));
  const organizations = input.organizations.filter(org => needed.has(org.key) &&
    !existing.organizationMap[org.key] && isMembershipOrganizationType(org.type));
  if (!organizations.length) return existing;
  const scopedInput = { ...input, organizations, rows: [], teams: [] };
  // Person-specific records cannot be used to prove that two schools are identical.
  const orgContext = { ...context, memberships: [], historicalReferences: [], historicalResults: [] };
  let state = initialNormalization();
  const metrics = structuredClone(existing.metrics ?? emptyMetrics());
  const project = () => projectNormalization(batchId, scopedInput, orgContext, state, metrics, false, true);
  let projected = await project();
  state = await lightBatch("organization", state, projected, orgContext, research, undefined, concurrency);
  projected = await project();
  state.pendingOrganizationKeys = Object.values(state.requests).filter(request => {
    const verdict = state.decisions[`organization_identity:${request.subjectRef}`]?.answer?.verdict;
    return verdict !== "match" && verdict !== "distinct";
  }).map(request => request.subjectRef);
  state = await researchOrganizations(scopedInput, orgContext, state, projected, research, concurrency);
  projected = await project();

  const rejected = new Set<string>();
  for (const org of organizations) {
    const decision = state.decisions[`organization_identity:${org.key}`];
    const requested = !!state.requests[`organization_identity:${org.key}`];
    const verdict = decision?.answer?.verdict;
    const creates = projected.changes.some(c => c.operation.kind === "create_organization" &&
      c.operation.entity.id === projected.organizationMap[org.key]);
    // Unknown organizations may be represented by the reliable source's original name.
    // An unresolved candidate comparison must not silently become a new duplicate school.
    if ((requested && verdict !== "match" && verdict !== "distinct") ||
        (creates && context.source.reliability < 3)) rejected.add(org.key);
  }
  const rejectedIds = new Set([...rejected].map(key => projected.organizationMap[key]));
  const findings = projected.findings.filter(f => f.status !== "unresolved" ||
    !organizations.some(org => org.key === f.subjectRef));
  for (const key of rejected) findings.push({
    key: `membership_organization:${key}`, subjectRef: key, code: "membership_organization_unresolved",
    severity: "serious", status: "unresolved",
    reason: "来源组织尚未可靠确认；保留候选及研究依据，暂不创建组织或写入相关 Membership。",
    evidence: state.decisions[`organization_identity:${key}`]?.evidence ?? [{ sourceId: input.sourceId }],
  });
  const changes = projected.changes.filter(change => {
    const op = change.operation;
    if (op.kind === "create_organization") return !rejectedIds.has(op.entity.id);
    if (op.kind === "source_mapping" || op.kind === "name_variant") return !rejectedIds.has(op.targetId);
    return false;
  });
  const organizationMap = { ...existing.organizationMap };
  for (const [key, id] of Object.entries(projected.organizationMap)) if (!rejected.has(key)) organizationMap[key] = id;
  metrics.membershipOrganizations = {
    considered: organizations.length,
    matched: organizations.filter(org => !rejected.has(org.key) && context.organizations.some(c => c.id === organizationMap[org.key])).length,
    created: changes.filter(c => c.operation.kind === "create_organization").length,
    unresolved: rejected.size,
  };
  return { organizationMap, personMap: existing.personMap,
    findings: [...existing.findings, ...findings], changes: [...existing.changes, ...changes], metrics };
}
