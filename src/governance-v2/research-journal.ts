import type { GovernanceDB, Task } from "./database.js";
import { emptyMetrics, type Metrics } from "./contracts.js";
import type { Researcher, ResearchOutcome } from "./research.js";
import { fingerprint } from "./rules.js";

type Entry = { outcome: ResearchOutcome; metrics: Metrics };

const TERMINAL_STOP_REASONS = new Set([
  "research_budget_exhausted",
  "research_not_configured",
  "research_has_no_verified_source_reference",
  "research_scope_too_large",
  "identity_footprint_too_large",
]);

export function isTransientResearchFailure(outcome: ResearchOutcome): boolean {
  if (outcome.answer || outcome.batchAnswer || outcome.crossAnswer) return false;
  const reason = outcome.stopReason ?? "";
  if (!reason || TERMINAL_STOP_REASONS.has(reason)) return false;
  return (
    reason === "research_timeout" ||
    /^research_http_(408|409|429|5\d\d)$/.test(reason) ||
    reason === "research_unusable_response" ||
    reason === "research_response_incomplete"
  );
}

// Persist each completed response before the graph node can publish its state.
// Transient upstream/transport failures are never cached as terminal hits so
// explicit task retries always re-execute failed calls cleanly.
export function journalResearch(db: GovernanceDB, task: Task, attemptId: string,
  policy: unknown, research: Researcher): Researcher {
  return async (request, metrics) => {
    // journal 覆盖“模型已返回但 graph checkpoint 尚未提交”的崩溃窗口。
    // Hash the JSON wire representation so Date values from PostgreSQL and
    // their checkpoint-restored ISO strings identify the same model request.
    const callId = fingerprint(JSON.parse(JSON.stringify({ request, policy })));
    const cached = await db.fenced(task, async c => (await c.query(
      `SELECT metrics->'modelJournal'->$2 AS entry FROM governance."BatchAttempt" WHERE id=$1`,
      [attemptId, callId],
    )).rows[0]?.entry as Entry | undefined);
    let entry = cached;
    if (
      !entry ||
      isTransientResearchFailure(entry.outcome) ||
      (!entry.outcome.retryExhausted &&
        !entry.outcome.answer &&
        !entry.outcome.batchAnswer &&
        !entry.outcome.crossAnswer &&
        !TERMINAL_STOP_REASONS.has(entry.outcome.stopReason ?? ""))
    ) {
      const usage = emptyMetrics();
      const outcome = await research(request, usage);
      if (cached) {
        if (cached.metrics.llmCalls && cached.metrics.costKnown !== true) usage.costKnown = false;
        for (const key of ["llmCalls", "networkCalls", "inputTokens", "outputTokens", "estimatedCostUsd"] as const)
          usage[key] += cached.metrics[key];
        usage.llmModels = [...new Set([...usage.llmModels, ...cached.metrics.llmModels])];
        usage.stoppedReasons.unshift(...cached.metrics.stoppedReasons);
        usage.researchCalls = [...cached.metrics.researchCalls ?? [], ...usage.researchCalls ?? []];
      }
      entry = { outcome, metrics: usage };
      if (!isTransientResearchFailure(outcome)) {
        await db.fenced(task, c => c.query(
          `UPDATE governance."BatchAttempt" SET metrics=jsonb_set(COALESCE(metrics,'{}'::jsonb),
            '{modelJournal}',COALESCE(metrics->'modelJournal','{}'::jsonb)||jsonb_build_object($2::text,$3::jsonb)) WHERE id=$1`,
          [attemptId, callId, JSON.stringify(entry)],
        ));
      }
    }
    if (!(metrics.accountedCallIds ??= []).includes(callId)) {
      // 恢复路径可能多次读取同一结果，但本次 execution 指标只累计一次。
      metrics.accountedCallIds.push(callId);
      for (const key of ["llmCalls", "networkCalls", "inputTokens", "outputTokens", "estimatedCostUsd"] as const)
        metrics[key] += entry.metrics[key];
      if (entry.metrics.llmCalls && entry.metrics.costKnown !== true) metrics.costKnown = false;
      else if (metrics.costKnown !== false) metrics.costKnown = true;
      metrics.llmModels = [...new Set([...metrics.llmModels, ...entry.metrics.llmModels])];
      metrics.stoppedReasons.push(...entry.metrics.stoppedReasons);
      (metrics.researchCalls ??= []).push(...(entry.metrics.researchCalls ?? []).map(c => ({ ...c,
        callId, stage: request.subjectRef,
        itemCount: (request.context as { items?: unknown[] })?.items?.length ?? 1,
      })));
    }
    return structuredClone(entry.outcome);
  };
}
