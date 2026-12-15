import { DEFAULT_RESEARCH_CONCURRENCY } from "./config.js";
import { resolveMembershipOrganizations } from "./membership-organizations.js";
// 修改节点、连线或路由时，主动提醒用户核对主站观测页的三语 Graph 图例。
// 阶段性改动可暂缓同步；先确认计划发布的流程版本，再更新公开图并核对实际 diff。
import {
  Annotation,
  END,
  START,
  StateGraph,
  type BaseCheckpointSaver,
} from "@langchain/langgraph";
import {
  emptyMetrics,
  type AgentResult,
  type BatchInput,
  type Context,
  type Manifest,
  type Plan,
  type Resolution,
} from "./contracts.js";
import {
  buildPlan,
  prepareMembershipContext, deduplicateMemberships, resolveMembershipRules,
  inferMembershipTimeline, collectMembershipConflicts,
  researchMembershipConflicts, validateMembershipDecisions, finalizeMemberships,
  type MembershipWork,
  verifyFacts,
} from "./agents.js";
import { isMembershipOrganizationType } from "./rules.js";
import { initialNormalization, projectNormalization, lightBatch, crossCheck,
  validateCrossCheck, finalizeNormalization, adjudicate, researchOrganizations, reassess, deepResearch,
  shouldSkipNormalizationCrossCheck, type NormalizationState } from "./normalization.js";
import type { Researcher } from "./research.js";

const State = Annotation.Root({
  batchId: Annotation<string>(),
  input: Annotation<BatchInput>(),
  // Optional fallback only for legacy checkpoints and direct unit-test invocations;
  // production runs keep read-only Context in closure memory instead of checkpoint blobs.
  context: Annotation<Context | undefined>(),
  mode: Annotation<Manifest["mode"]>(),
  resolution: Annotation<Resolution>(),
  normalization: Annotation<NormalizationState>(),
  membership: Annotation<AgentResult>(),
  membershipWork: Annotation<MembershipWork>(),
  facts: Annotation<AgentResult>(),
  plan: Annotation<Plan>(),
});
// 图状态只描述一个 batch 的治理过程；任务租约、审计和业务事务由 runner/database/writer 负责。
export type BatchGraphState = typeof State.State;
export const graphNodeNames = [
  "load_batch_context",
  "organization_rules", "organization_light_batch", "person_rules", "person_light_batch",
  "prepare_cross_check", "normalization_cross_check", "validate_cross_check", "organization_adjudication",
  "organization_network_research", "affected_person_reassessment", "normalization_deep_research", "finalize_normalization",
  "govern_membership",
  "resolve_membership_organizations",
  "prepare_membership_context", "membership_deduplication", "membership_rules",
  "membership_timeline", "collect_membership_conflicts",
  "membership_deep_research", "validate_membership_decisions", "finalize_membership",
  "verify_person_facts",
  "compare_person_facts", "collect_person_fact_conflicts", "validate_person_fact_decisions",
  "aggregate_governance_result",
] as const;
export function route_cross_check(
  s: BatchGraphState,
): "normalization_cross_check" | "finalize_normalization" {
  return shouldSkipNormalizationCrossCheck(s.input, s.normalization, s.resolution)
    ? "finalize_normalization"
    : "normalization_cross_check";
}
export function route_membership_agent(
  s: BatchGraphState,
  contextOverride?: Context,
): "govern_membership" | "verify_person_facts" | "aggregate_governance_result" {
  const ctx = contextOverride ?? s.context;
  if (!ctx) throw new Error("Graph context is unavailable for membership routing");
  return s.input.rows.some((r) => r.memberships.length ||
    (r.organizationKey && isMembershipOrganizationType(
      (s.resolution.organizationMap[r.organizationKey]
        ? ctx.organizations.find(c => c.id === s.resolution.organizationMap[r.organizationKey!])?.type
        : undefined) ?? s.input.organizations.find(o => o.key === r.organizationKey)?.type,
    ))) ||
    ctx.memberships.some((m) =>
      Object.values(s.resolution.personMap).includes(m.personId),
    )
    ? "govern_membership"
    : route_person_facts_agent(s);
}
export function route_person_facts_agent(
  s: BatchGraphState,
): "verify_person_facts" | "aggregate_governance_result" {
  return s.input.rows.some((r) => r.birthDate || r.hometown || r.registeredPrefecture || r.pbs.length)
    ? "verify_person_facts"
    : "aggregate_governance_result";
}
function wrapNode(deps: { onNode?: (name: string) => Promise<void>; failAfter?: string }) {
  return <T>(name: string, fn: (state: BatchGraphState) => T | Promise<T>) => async (state: BatchGraphState) => {
    await deps.onNode?.(name);
    const value = await fn(state);
    if (deps.failAfter === name) throw new Error(`Injected interruption at ${name}`);
    return value;
  };
}

function createContextAccessor(loadContext?: () => Promise<Context>) {
  let cached: Context | undefined;
  return {
    async get(state?: BatchGraphState): Promise<Context> {
      if (cached) return cached;
      if (state?.context) {
        cached = state.context;
        return cached;
      }
      if (!loadContext) throw new Error("Graph context is unavailable");
      cached = await loadContext();
      return cached;
    },
    peek(state?: BatchGraphState): Context | undefined {
      return cached ?? state?.context;
    },
  };
}

export function buildMembershipGraph(deps: {
  loadContext?: () => Promise<Context>;
  resolveOrganizations?: boolean;
  research: Researcher;
  researchConcurrency?: number;
  checkpointer?: BaseCheckpointSaver;
  onNode?: (name: string) => Promise<void>;
  failAfter?: string;
}) {
  const node = wrapNode(deps);
  const ctxAccess = createContextAccessor(deps.loadContext);
  const concurrency = deps.researchConcurrency ?? DEFAULT_RESEARCH_CONCURRENCY;
  return new StateGraph(State)
    .addNode("resolve_membership_organizations", node("resolve_membership_organizations", async s => ({
      resolution: await resolveMembershipOrganizations(s.batchId, s.input, await ctxAccess.get(s), s.resolution, deps.research, concurrency),
    })))
    .addNode("prepare_membership_context", node("prepare_membership_context", async s => ({
      membershipWork: prepareMembershipContext(s.input, await ctxAccess.get(s), s.resolution),
    })))
    .addNode("membership_deduplication", node("membership_deduplication", s => ({
      membershipWork: deduplicateMemberships(s.batchId, s.membershipWork),
    })))
    .addNode("membership_rules", node("membership_rules", async s => ({
      membershipWork: resolveMembershipRules(s.batchId, s.input, await ctxAccess.get(s), s.resolution, s.membershipWork),
    })))
    .addNode("membership_timeline", node("membership_timeline", async s => ({
      membershipWork: inferMembershipTimeline(s.membershipWork, await ctxAccess.get(s)),
    })))
    .addNode("collect_membership_conflicts", node("collect_membership_conflicts", s => ({
      membershipWork: collectMembershipConflicts(s.membershipWork),
    })))
    .addNode("membership_deep_research", node("membership_deep_research", async s => ({
      membershipWork: await researchMembershipConflicts(s.input, await ctxAccess.get(s), s.resolution, s.membershipWork, deps.research, concurrency),
    })))
    .addNode("validate_membership_decisions", node("validate_membership_decisions", s => ({
      membershipWork: validateMembershipDecisions(s.membershipWork),
    })))
    .addNode("finalize_membership", node("finalize_membership", async s => ({
      membership: finalizeMemberships(s.batchId, await ctxAccess.get(s), s.membershipWork),
    })))
    .addConditionalEdges(START, () => deps.resolveOrganizations ? "resolve_membership_organizations" : "prepare_membership_context", ["resolve_membership_organizations", "prepare_membership_context"])
    .addEdge("resolve_membership_organizations", "prepare_membership_context")
    .addEdge("prepare_membership_context", "membership_deduplication")
    .addEdge("membership_deduplication", "membership_rules")
    .addEdge("membership_rules", "membership_timeline")
    .addEdge("membership_timeline", "collect_membership_conflicts")
    .addConditionalEdges("collect_membership_conflicts", s => s.membershipWork.groups.length
      ? "membership_deep_research" : "finalize_membership", ["membership_deep_research", "finalize_membership"])
    .addEdge("membership_deep_research", "validate_membership_decisions")
    .addEdge("validate_membership_decisions", "finalize_membership")
    .addEdge("finalize_membership", END)
    .compile({ name: "membership_governance_graph", checkpointer: deps.checkpointer });
}
export function buildBatchGraph(deps: {
  loadContext: () => Promise<Context>;
  research: Researcher;
  researchConcurrency?: number;
  checkpointer?: BaseCheckpointSaver;
  onNode?: (name: string) => Promise<void>;
  failAfter?: string;
}) {
  // 统一包装节点，保证进度记录和测试中断都发生在同一入口。
  const node = wrapNode(deps);
  const ctxAccess = createContextAccessor(deps.loadContext);
  const sharedLoadContext = () => ctxAccess.get();
  const concurrency = deps.researchConcurrency ?? DEFAULT_RESEARCH_CONCURRENCY;
  const membershipGraph = buildMembershipGraph({
    ...deps,
    loadContext: sharedLoadContext,
    researchConcurrency: concurrency,
    checkpointer: undefined,
  });
  const factsGraph = buildPersonFactsGraph({
    ...deps,
    loadContext: sharedLoadContext,
    checkpointer: undefined,
  });
  // 个人事实图保持轻量：规则先筛选 PB/事实候选，冲突研究节点后续只接收
  // 明确的事实冲突，不复制归一化图的多层实体研究。
  const skipped = (agentKey: string): AgentResult => ({
    agentKey,
    skipped: true,
    findings: [],
    changes: [],
    metrics: emptyMetrics(),
  });
  // 归一化先于履历和事实治理，后续判断使用的是已投影的实体映射。
  return new StateGraph(State)
    .addNode(
      "load_batch_context",
      node("load_batch_context", async (s) => {
        // Warm read-only Context in closure memory instead of serializing ~145 KB into every checkpoint.
        await ctxAccess.get(s);
        return {
          membership: skipped("membership"),
          facts: skipped("person_facts"),
          normalization: initialNormalization(),
        };
      }),
    )
    .addNode("organization_rules", node("organization_rules", async s => {
      const normalization = structuredClone(s.normalization), metrics = emptyMetrics();
      const resolution = await projectNormalization(s.batchId, s.input, await ctxAccess.get(s), normalization, metrics, false);
      metrics.ruleDecisions += s.input.organizations.length;
      return { normalization, resolution };
    }))
    .addNode("organization_light_batch", node("organization_light_batch", async s => {
      const ctx = await ctxAccess.get(s);
      const metrics = structuredClone(s.resolution.metrics), base = { ...s.resolution, metrics };
      const normalization = await lightBatch("organization", s.normalization, base, ctx, deps.research, undefined, concurrency);
      return { normalization, resolution: await projectNormalization(s.batchId, s.input, ctx, normalization, metrics, false) };
    }))
    .addNode("person_rules", node("person_rules", async s => {
      const normalization = structuredClone(s.normalization), metrics = structuredClone(s.resolution.metrics);
      const resolution = await projectNormalization(s.batchId, s.input, await ctxAccess.get(s), normalization, metrics, true);
      metrics.ruleDecisions += s.input.rows.length;
      return { normalization, resolution };
    }))
    .addNode("person_light_batch", node("person_light_batch", async s => {
      const ctx = await ctxAccess.get(s);
      const metrics = structuredClone(s.resolution.metrics), base = { ...s.resolution, metrics };
      const normalization = await lightBatch("person", s.normalization, base, ctx, deps.research, undefined, concurrency);
      return { normalization, resolution: await projectNormalization(s.batchId, s.input, ctx, normalization, metrics, true) };
    }))
    .addNode("prepare_cross_check", node("prepare_cross_check", s => ({ normalization: structuredClone(s.normalization) })))
    .addNode("normalization_cross_check", node("normalization_cross_check", async s => {
      const resolution = structuredClone(s.resolution);
      return { resolution, normalization: await crossCheck(s.input, await ctxAccess.get(s), s.normalization, resolution, deps.research, undefined, concurrency) };
    }))
    .addNode("validate_cross_check", node("validate_cross_check", async s => ({ normalization: validateCrossCheck(s.input, s.normalization, await ctxAccess.get(s)) })))
    .addNode("organization_adjudication", node("organization_adjudication", async s => {
      const ctx = await ctxAccess.get(s);
      const metrics = structuredClone(s.resolution.metrics), base = { ...s.resolution, metrics };
      const normalization = await adjudicate(s.input, ctx, s.normalization, base, deps.research, undefined, concurrency);
      return { normalization, resolution: await projectNormalization(s.batchId, s.input, ctx, normalization, metrics, true) };
    }))
    .addNode("organization_network_research", node("organization_network_research", async s => {
      const ctx = await ctxAccess.get(s);
      const metrics = structuredClone(s.resolution.metrics), base = { ...s.resolution, metrics };
      const normalization = await researchOrganizations(s.input, ctx, s.normalization, base, deps.research, concurrency);
      return { normalization, resolution: await projectNormalization(s.batchId, s.input, ctx, normalization, metrics, true) };
    }))
    .addNode("affected_person_reassessment", node("affected_person_reassessment", async s => {
      const ctx = await ctxAccess.get(s);
      const metrics = structuredClone(s.resolution.metrics), base = { ...s.resolution, metrics };
      const normalization = await reassess(s.input, ctx, s.normalization, base, deps.research, undefined, concurrency);
      return { normalization, resolution: await projectNormalization(s.batchId, s.input, ctx, normalization, metrics, true) };
    }))
    .addNode("normalization_deep_research", node("normalization_deep_research", async s => {
      const ctx = await ctxAccess.get(s);
      const metrics = structuredClone(s.resolution.metrics), base = { ...s.resolution, metrics };
      const normalization = await deepResearch(s.normalization, base, deps.research, concurrency);
      return { normalization, resolution: await projectNormalization(s.batchId, s.input, ctx, normalization, metrics, true) };
    }))
    .addNode("finalize_normalization", node("finalize_normalization", async s => {
      // Ensure cached Context is hydrated even if execution resumed directly here.
      await ctxAccess.get(s);
      return { resolution: finalizeNormalization(s.input, s.normalization, s.resolution) };
    }))
    .addNode("govern_membership", membershipGraph)
    .addNode("verify_person_facts", factsGraph)
    .addNode(
      "aggregate_governance_result",
      node("aggregate_governance_result", async (s) => ({
        plan: buildPlan(
          s.batchId,
          s.input,
          await ctxAccess.get(s),
          s.resolution,
          s.membership,
          s.facts,
          s.mode,
        ),
      })),
    )
    .addEdge(START, "load_batch_context")
    .addEdge("load_batch_context", "organization_rules")
    .addEdge("organization_rules", "organization_light_batch")
    .addEdge("organization_light_batch", "person_rules")
    .addEdge("person_rules", "person_light_batch")
    .addEdge("person_light_batch", "prepare_cross_check")
    .addConditionalEdges("prepare_cross_check", route_cross_check, [
      "normalization_cross_check",
      "finalize_normalization",
    ])
    .addEdge("normalization_cross_check", "validate_cross_check")
    .addEdge("validate_cross_check", "organization_adjudication")
    .addEdge("organization_adjudication", "organization_network_research")
    .addEdge("organization_network_research", "affected_person_reassessment")
    .addEdge("affected_person_reassessment", "normalization_deep_research")
    .addEdge("normalization_deep_research", "finalize_normalization")
    .addConditionalEdges("finalize_normalization", (s) => route_membership_agent(s, ctxAccess.peek(s)), [
      "govern_membership",
      "verify_person_facts",
      "aggregate_governance_result",
    ])
    .addConditionalEdges("govern_membership", route_person_facts_agent, [
      "verify_person_facts",
      "aggregate_governance_result",
    ])
    .addEdge("verify_person_facts", "aggregate_governance_result")
    .addEdge("aggregate_governance_result", END)
    .compile({
      name: "governance_batch_graph",
      checkpointer: deps.checkpointer,
    });
}

export function buildPersonFactsGraph(deps: {
  loadContext?: () => Promise<Context>;
  checkpointer?: BaseCheckpointSaver;
  onNode?: (name: string) => Promise<void>;
  failAfter?: string;
}) {
  const node = wrapNode(deps);
  const ctxAccess = createContextAccessor(deps.loadContext);
  return new StateGraph(State)
    .addNode("compare_person_facts", node("compare_person_facts", async s => ({
      facts: verifyFacts(s.batchId, s.input, await ctxAccess.get(s), s.resolution),
    })))
    .addNode("collect_person_fact_conflicts", node("collect_person_fact_conflicts", s => ({ facts: s.facts })))
    .addNode("validate_person_fact_decisions", node("validate_person_fact_decisions", s => ({ facts: s.facts })))
    .addEdge(START, "compare_person_facts")
    .addEdge("compare_person_facts", "collect_person_fact_conflicts")
    .addEdge("collect_person_fact_conflicts", "validate_person_fact_decisions")
    .addEdge("validate_person_fact_decisions", END)
    .compile({ name: "person_facts_graph", checkpointer: deps.checkpointer });
}
