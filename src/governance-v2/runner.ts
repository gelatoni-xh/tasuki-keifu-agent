import { DEFAULT_RESEARCH_CONCURRENCY } from "./config.js";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { journalResearch } from "./research-journal.js";
import { NORMALIZATION_POLICY_VERSION } from "./normalization.js";
import { withBusinessResearchContext } from "./research-context.js";
import { buildBatchGraph, buildMembershipGraph, buildPersonFactsGraph, type BatchGraphState } from "./graph.js";
import {
  GovernanceDB,
  LeaseLostError,
  StalePlanError,
  type Task,
  type Batch,
} from "./database.js";
import {
  createResearcher,
  type ResearchConfig,
  type Researcher,
} from "./research.js";
import { emptyMetrics, type Plan, type Resolution } from "./contracts.js";
import type { PayloadStore } from "./storage.js";
import { BusinessWriter } from "./writer.js";
import { buildMembershipOnlyPlan, buildPersonFactsOnlyPlan, buildPlan } from "./agents.js";
import { normalizeName, normalizeOrganizationName } from "./rules.js";
import { enqueueReport, needsAttention, type Report } from "./notifications.js";
import type { GovernanceTracer } from "./tracing.js";

export type RunnerOptions = {
  writeEnabled: boolean;
  research?: ResearchConfig;
  researcher?: Researcher;
  maxAttempts?: number;
  failAfterNode?: string;
  afterCommit?: () => Promise<void>;
  beforeApply?: () => Promise<void>;
  inputCostPerMillionUsd?: number;
  outputCostPerMillionUsd?: number;
  tracer?: GovernanceTracer;
  codeCommitSha?: string;
  researchConcurrency?: number;
};
function resolveCodeCommitSha(override?: string): string | null {
  const value = (override ?? process.env.GOVERNANCE_GIT_SHA ?? "").trim();
  return value && value !== "unknown" ? value : null;
}
function resolveMappedPeople(
  input: import("./contracts.js").BatchInput,
  context: import("./contracts.js").Context,
  fallbackByRow?: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    input.rows
      .map((row) => {
        const sourceKey = row.sourceKey ?? `${input.raceSlug}:${row.key}`;
        const mapped = context.sourceMappings.find(
          (m) => m.entityType === "person" && m.sourceKey === sourceKey,
        )?.personId;
        const matches = context.people.filter(
          (p) => normalizeName(p.displayNameJa) === normalizeName(row.name),
        );
        return [
          row.key,
          mapped ?? (matches.length === 1 ? matches[0].id : undefined) ?? fallbackByRow?.[row.key],
        ];
      })
      .filter(([, id]) => !!id) as Array<[string, string]>,
  );
}
export class EventRunner {
  constructor(
    readonly db: GovernanceDB,
    readonly store: PayloadStore,
    readonly saver: PostgresSaver,
    readonly options: RunnerOptions,
  ) {}
  async run(taskId?: string) {
    // 只有持有数据库租约的 worker 才能推进任务；失去租约后禁止提交结果。
    const task = await this.db.claim(taskId, 120, this.options.writeEnabled);
    if (!task && taskId && !this.options.writeEnabled) {
      const blocked = await this.db.pool.query(
        `SELECT id FROM governance."EventImportTask" WHERE id=$1 AND mode='apply' AND status IN ('queued', 'running')`, [taskId],
      );
      if (blocked.rowCount) throw new Error("GOVERNANCE_WRITE_ENABLED is false; apply task remains queued until writes are enabled");
    }
    if (!task) return null;
    let leaseError: unknown;
    const timer = setInterval(() => {
      this.db.heartbeat(task).catch((e) => {
        leaseError = e;
      });
    }, 20000);
    timer.unref();
    try {
      for (const batch of await this.db.batches(task.id)) {
        if (["completed", "completed_with_unresolved"].includes(batch.status)) {
          await this.finalizeCommittedBatch(task, batch.id);
          continue;
        }
        if (leaseError) throw leaseError;
        await this.runBatch(task, batch);
      }
      return await this.finish(task);
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      await this.db.fenced(task, async (c) => {
        const message =
          error instanceof Error ? error.message : "unknown_execution_error";
        await c.query(
          'UPDATE governance."GovernanceBatch" SET status=\'failed\',"updatedAt"=clock_timestamp() WHERE "eventTaskId"=$1 AND status=\'running\'',
          [task.id],
        );
        await c.query(
          'UPDATE governance."EventImportTask" SET status=\'failed\',"errorMessage"=$2,"completedAt"=clock_timestamp(),"leaseToken"=NULL,"leaseUntil"=NULL WHERE id=$1',
          [task.id, message],
        );
        const report = await this.summary(task, "failed", message, c);
        await c.query(
          'UPDATE governance."EventImportTask" SET summary=$2 WHERE id=$1',
          [task.id, report],
        );
        await enqueueReport(
          c,
          { taskId: task.id },
          "event_summary",
          `event:${task.id}:failed:${report.completedBatches}`,
          report,
        );
        const batch = (
          await c.query(
            'SELECT id,"recordCount" FROM governance."GovernanceBatch" WHERE "eventTaskId"=$1 AND status=\'failed\' ORDER BY sequence LIMIT 1',
            [task.id],
          )
        ).rows[0];
        if (batch)
          await enqueueReport(
            c,
            { batchId: batch.id },
            "batch_alert",
            `batch:${batch.id}:failure`,
            {
              taskId: task.id,
              batchId: batch.id,
              mode: task.mode,
              reason: message,
              summary: {
                plannedRows: Number(batch.recordCount ?? 0),
                importedRows: 0,
                repairs: 0,
                plannedRepairs: 0,
                unresolved: 0,
              },
            },
          );
      });
      throw error;
    } finally {
      clearInterval(timer);
      await this.options.tracer?.flush();
    }
  }
  private async runBatch(task: Task, batch: Batch) {
    // 按赛事 sequence 串行执行，保证后续 batch 看到前面已提交的业务现状。
    await this.db.fenced(task, (c) =>
      c.query(
        'UPDATE governance."GovernanceBatch" SET status=\'running\',"updatedAt"=clock_timestamp() WHERE id=$1',
        [batch.id],
      ),
    );
    const payloadGzip = await this.db.batchPayloadGzip(batch.id);
    const input = await this.store.get(batch.rawPayloadRef, batch.payloadHash, payloadGzip);
    let fresh = false;
    for (let n = 0; n < (this.options.maxAttempts ?? 3); n++) {
      const attempt = await this.db.attempt(task, batch, fresh);
      const commitSha = resolveCodeCommitSha(this.options.codeCommitSha);
      if (commitSha) {
        await this.db.fenced(task, (c) =>
          c.query(
            "UPDATE governance.\"BatchAttempt\" SET metrics=COALESCE(metrics,'{}'::jsonb)||jsonb_build_object('codeCommitSha',$2::text) WHERE id=$1",
            [attempt.id, commitSha],
          ),
        );
      }
      const trace = this.options.tracer?.startAttempt({
        taskId: task.id, batchId: batch.id, attemptId: attempt.id,
        graphThreadId: attempt.graphThreadId, mode: task.mode,
        agentMode: task.inputManifest.agentMode ?? "full",
      }, input);
      const instrumentResearch = (researcher: Researcher) => trace ? trace.research(researcher) : researcher;
      const research = journalResearch(this.db, task, attempt.id, {
        policy: NORMALIZATION_POLICY_VERSION, model: this.options.research?.model,
        endpoint: this.options.research?.baseUrl,
      }, instrumentResearch(withBusinessResearchContext(
        this.db,
        this.options.researcher ??
          createResearcher({
            ...this.options.research,
            timeoutMs: this.options.research?.timeoutMs ?? 25000,
            inputCostPerMillionUsd: this.options.inputCostPerMillionUsd ?? this.options.research?.inputCostPerMillionUsd,
            outputCostPerMillionUsd: this.options.outputCostPerMillionUsd ?? this.options.research?.outputCostPerMillionUsd,
          }),
      )));
      const isMembershipOnly = task.inputManifest.agentMode === "membership_only";
      let cachedContext: import("./contracts.js").Context | undefined;
      const loadContext = async () =>
        (cachedContext ??= await this.db.loadContext(task, input, isMembershipOnly));
      const graphDeps = {
        loadContext,
        research,
        researchConcurrency: this.options.researchConcurrency ?? DEFAULT_RESEARCH_CONCURRENCY,
        checkpointer: this.saver,
        failAfter: this.options.failAfterNode,
        onNode: async (name: string) => {
          await this.db.fenced(task, (c) =>
            c.query(
              "UPDATE governance.\"BatchAttempt\" SET metrics=COALESCE(metrics,'{}'::jsonb)||jsonb_build_object('currentNode',$2::text) WHERE id=$1",
              [attempt.id, name],
            ),
          );
        },
      };
      const graph = isMembershipOnly
        ? buildMembershipGraph({ ...graphDeps, resolveOrganizations: true })
        : task.inputManifest.agentMode === "person_facts_only"
          ? buildPersonFactsGraph(graphDeps)
          : buildBatchGraph(graphDeps);
      const callbacks = this.options.tracer?.graphCallbacks();
      const config = {
        configurable: { thread_id: attempt.graphThreadId },
        metadata: { taskId: task.id, batchId: batch.id, attemptId: attempt.id },
        ...(callbacks?.length ? { callbacks } : {}),
        recursionLimit: 100,
      };
      const invokeGraph = (payload: unknown) =>
        trace
          ? trace.withGraphContext(() => graph.invoke(payload as never, config))
          : graph.invoke(payload as never, config);
      try {
        // 有完整 checkpoint 时恢复已有状态；只有新 attempt 才提供初始输入。
        const snapshot = await graph.getState(config);
        let plan: Plan;
        if (snapshot.values?.plan && !snapshot.next.length) {
          // 重新执行纯计划装配，使旧 checkpoint 应用当前存储契约；不重跑模型判断。
          const state = snapshot.values as BatchGraphState;
          plan = state.resolution && state.membership && state.facts
            ? buildPlan(batch.id, input, state.context ?? (await loadContext()), state.resolution, state.membership, state.facts, task.mode)
            : state.plan;
        }
        else if (isMembershipOnly) {
          const context = await loadContext();
          const organizationMap = Object.fromEntries(input.organizations.map(o => {
            const sourceKey = o.sourceKey ?? `org:${normalizeName(o.name)}`;
            const mapped = context.sourceMappings.find(m => m.sourceId === input.sourceId && m.entityType === "organization" && m.sourceKey === sourceKey)?.organizationId;
            const fallback = context.organizations.filter(c => (o.type === "unknown" || c.type === "unknown" || c.type === o.type) &&
              [c.nameJa, ...(c.aliases ?? [])].some(name => normalizeOrganizationName(name) === normalizeOrganizationName(o.name)));
            return [o.key, mapped ?? (fallback.length === 1 ? fallback[0].id : undefined)];
          }).filter(([, id]) => !!id) as Array<[string, string]>);
          const currentRaceMap = await this.db.currentRacePersonMap(input);
          const personMap = resolveMappedPeople(input, context, currentRaceMap);
          // Legacy race payloads often mark every source organization as unknown.
          // Membership-only reruns must use the already normalized business type.
          const membershipInput = {
            ...input,
            organizations: input.organizations.map(org => ({
              ...org,
              type: context.organizations.find(o => o.id === organizationMap[org.key])?.type ?? org.type,
            })),
          };
          const resolution: Resolution = { organizationMap, personMap, findings: [], changes: [], metrics: emptyMetrics() };
          const result = await invokeGraph(snapshot.values?.batchId ? null : {
            batchId: batch.id, input: membershipInput, resolution, mode: task.mode,
          });
          plan = await buildMembershipOnlyPlan(batch.id, result.input, result.context ?? context, result.resolution, task.mode, research, result.membership);
        } else if (task.inputManifest.agentMode === "person_facts_only") {
          const context = await loadContext();
          const personMap = resolveMappedPeople(input, context);
          const identityFindings = input.rows.filter(row => !personMap[row.key]).map(row => ({
            key: `person_facts_identity:${row.key}`,
            code: "identity_unresolved",
            subjectRef: row.key,
            severity: "serious" as const,
            status: "unresolved" as const,
            reason: context.people.some(p => normalizeName(p.displayNameJa) === normalizeName(row.name))
              ? `姓名“${row.name}”对应多个既有选手，缺少稳定来源映射，个人事实暂不写入。`
              : `姓名“${row.name}”没有稳定来源映射或唯一规范姓名匹配，个人事实暂不写入。`,
            evidence: [{ sourceId: input.sourceId, sourceKey: row.sourceKey ?? `${input.raceSlug}:${row.key}`, url: row.sourceUrl }],
          }));
          const resolution: Resolution = { organizationMap: {}, personMap, findings: [], changes: [], metrics: emptyMetrics() };
          const result = await invokeGraph(snapshot.values?.facts ? null : {
            batchId: batch.id, input, resolution, mode: task.mode,
          });
          plan = buildPersonFactsOnlyPlan(batch.id, input, context, resolution, task.mode, result.facts, identityFindings);
        } else {
          const result = await invokeGraph(
            snapshot.values?.batchId ? null : { batchId: batch.id, input, mode: task.mode },
          );
          plan = result.plan;
        }
        await this.db.savePlan(task, attempt.id, plan);
        // 计划先落库，再进入 writer；失败时仍有可审阅和可重试的计划。
        await this.options.beforeApply?.();
        await new BusinessWriter(this.db, this.options.writeEnabled).apply(
          task,
          plan,
        );
        await this.options.afterCommit?.();
        await this.db.fenced(task, async (c) => {
          await c.query(
            'UPDATE governance."BatchAttempt" SET status=\'succeeded\',"endedAt"=clock_timestamp() WHERE id=$1',
            [attempt.id],
          );
          if (needsAttention(plan.findings))
            await enqueueReport(
              c,
              { batchId: batch.id },
              "batch_alert",
              `batch:${batch.id}:unresolved`,
              {
                taskId: task.id,
                batchId: batch.id,
                mode: task.mode,
                summary: plan.summary,
                unresolved: plan.findings
                  .filter((f) => f.status === "unresolved")
                  .map((f) => ({
                    subjectRef: f.subjectRef,
                    reason: f.reason,
                    code: f.code,
                  })),
              },
            );
        });
        await this.cleanupSucceededCheckpoint(attempt.graphThreadId);
        trace?.end("succeeded", {
          llmCalls: plan.agents.reduce((n, a) => n + a.metrics.llmCalls, 0),
          networkCalls: plan.agents.reduce((n, a) => n + a.metrics.networkCalls, 0),
          inputTokens: plan.agents.reduce((n, a) => n + a.metrics.inputTokens, 0),
          outputTokens: plan.agents.reduce((n, a) => n + a.metrics.outputTokens, 0),
        }, plan);
        return;
      } catch (error) {
        trace?.end("failed");
        if (error instanceof LeaseLostError) throw error;
        await this.db.fenced(task, async (c) => {
          await c.query(
            'UPDATE governance."BatchAttempt" SET status=\'failed\',"endedAt"=clock_timestamp(),"errorMessage"=$2 WHERE id=$1',
            [
              attempt.id,
              error instanceof Error ? error.message : "unknown_error",
            ],
          );
        });
        // 已提交 batch 只能补收尾，不能因进程崩溃再次规划或重复写业务。
        const done = (
          await this.db.pool.query(
            'SELECT status FROM governance."GovernanceBatch" WHERE id=$1',
            [batch.id],
          )
        ).rows[0];
        if (["completed", "completed_with_unresolved"].includes(done.status))
          throw error;
        fresh = error instanceof StalePlanError;
        if (fresh)
          await this.db.fenced(task, (c) =>
            c.query(
              "UPDATE governance.\"GovernanceChange\" SET status='superseded' WHERE \"batchId\"=$1 AND status='planned'",
              [batch.id],
            ),
          );
        if (n + 1 >= (this.options.maxAttempts ?? 3)) throw error;
      }
    }
  }
  private async cleanupSucceededCheckpoint(threadId: string) {
    // 批次已成功落库后断点不再需要恢复，立即释放 governance_checkpoint 存储；
    // 失败或运行中的断点保持原样用于重试与崩溃恢复。
    try {
      await this.saver.deleteThread(threadId);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: "governance_checkpoint_delete_failed",
          threadId,
          error: error instanceof Error ? error.message : "unknown_error",
        }),
      );
    }
  }
  private async finalizeCommittedBatch(task: Task, batchId: string) {
    const threadId = await this.db.fenced(task, async (c) => {
      const updated = (
        await c.query(
          'UPDATE governance."BatchAttempt" SET status=\'succeeded\',"endedAt"=COALESCE("endedAt",clock_timestamp()) WHERE "batchId"=$1 AND "attemptNo"=(SELECT MAX("attemptNo") FROM governance."BatchAttempt" WHERE "batchId"=$1) RETURNING "graphThreadId"',
          [batchId],
        )
      ).rows[0];
      const findings = (
        await c.query(
          'SELECT reason,"subjectRef","findingCode" AS code FROM governance."GovernanceFinding" WHERE "batchId"=$1 AND "resolutionStatus"=\'unresolved\' AND severity=\'serious\'',
          [batchId],
        )
      ).rows;
      if (findings.length)
        await enqueueReport(
          c,
          { batchId },
          "batch_alert",
          `batch:${batchId}:unresolved`,
          { taskId: task.id, batchId, unresolved: findings },
        );
      return updated?.graphThreadId as string | undefined;
    });
    if (threadId) await this.cleanupSucceededCheckpoint(threadId);
  }
  private async summary(
    task: Task,
    status: string,
    error?: string,
    queryable: Pick<import("pg").Pool, "query"> = this.db.pool,
  ): Promise<Report> {
    const taskRow = (
      await queryable.query(
        'SELECT "createdAt","completedAt" FROM governance."EventImportTask" WHERE id=$1',
        [task.id],
      )
    ).rows[0];
    const batches = (
      await queryable.query(
        'SELECT status,summary,"recordCount" FROM governance."GovernanceBatch" WHERE "eventTaskId"=$1',
        [task.id],
      )
    ).rows;
    const findings = (
      await queryable.query(
        'SELECT f.reason,f."subjectRef",f."findingCode" AS code FROM governance."GovernanceFinding" f JOIN governance."GovernanceBatch" b ON b.id=f."batchId" WHERE b."eventTaskId"=$1 AND f."resolutionStatus"=\'unresolved\'',
        [task.id],
      )
    ).rows;
    const findingCounts = (
      await queryable.query(
        `SELECT f."resolutionStatus",count(*)::int AS count
         FROM governance."GovernanceFinding" f
         JOIN governance."GovernanceBatch" b ON b.id=f."batchId"
         WHERE b."eventTaskId"=$1 GROUP BY f."resolutionStatus"`,
        [task.id],
      )
    ).rows;
    const attemptStats = (
      await queryable.query(
        `SELECT count(*)::int AS "attemptCount",
                count(*) FILTER (WHERE ba."attemptNo">1)::int AS "retryCount",
                COALESCE(sum(GREATEST(0,extract(epoch FROM (COALESCE(ba."endedAt",clock_timestamp())-ba."startedAt"))*1000)),0)::bigint AS "attemptDurationMs",
                COALESCE(sum(GREATEST(0,extract(epoch FROM (COALESCE(ba."endedAt",clock_timestamp())-ba."startedAt"))*1000)) FILTER (WHERE ba."attemptNo">1),0)::bigint AS "retryDurationMs",
                min(ba."startedAt") AS "firstAttemptAt"
         FROM governance."BatchAttempt" ba
         JOIN governance."GovernanceBatch" gb ON gb.id=ba."batchId"
         WHERE gb."eventTaskId"=$1`,
        [task.id],
      )
    ).rows[0];
    const done = batches.filter((b) =>
      ["completed", "completed_with_unresolved"].includes(b.status),
    );
    const sum = (key: string) =>
      done.reduce((n, b) => n + Number(b.summary?.[key] ?? 0), 0);
    const executions = (
      await queryable.query(
        `SELECT ae.metrics,ae."batchAttemptId"
         FROM governance."AgentExecution" ae
         JOIN governance."BatchAttempt" ba ON ba.id=ae."batchAttemptId"
         JOIN governance."GovernanceBatch" gb ON gb.id=ba."batchId"
         WHERE gb."eventTaskId"=$1`,
        [task.id],
      )
    ).rows;
    const failedAttempts = (
      await queryable.query(
        `SELECT ba.id,ba.metrics
         FROM governance."BatchAttempt" ba
         JOIN governance."GovernanceBatch" gb ON gb.id=ba."batchId"
         WHERE gb."eventTaskId"=$1 AND ba.status='failed'`,
        [task.id],
      )
    ).rows;
    const observability = {
      llmRetryCount: 0, llmRetryExhaustedCount: 0, costKnown: true, llmCalls: 0, networkCalls: 0,
      ruleDecisions: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0,
      llmModels: [] as string[], agentExecutions: 0, agentDurationMs: 0,
      modelUsage: new Map<string, { calls: number; inputTokens: number; outputTokens: number }>(),
    };
    const addMetrics = (metrics: Record<string, unknown>) => {
      observability.llmCalls += Number(metrics.llmCalls ?? 0);
      observability.networkCalls += Number(metrics.networkCalls ?? 0);
      observability.ruleDecisions += Number(metrics.ruleDecisions ?? 0);
      observability.inputTokens += Number(metrics.inputTokens ?? 0);
      observability.outputTokens += Number(metrics.outputTokens ?? 0);
      observability.estimatedCostUsd += Number(metrics.estimatedCostUsd ?? 0);
      if (Number(metrics.llmCalls ?? 0) > 0 && metrics.costKnown !== true) observability.costKnown = false;
      for (const model of Array.isArray(metrics.llmModels) ? metrics.llmModels : [])
        if (typeof model === "string" && !observability.llmModels.includes(model)) observability.llmModels.push(model);
    };
    const addResearchCalls = (metrics: Record<string, unknown>) => {
      for (const call of Array.isArray(metrics.researchCalls) ? metrics.researchCalls : []) {
        if (!call || typeof call !== "object") continue;
        const item = call as Record<string, unknown>;
        if (typeof item.model !== "string") continue;
        if (Number(item.attemptNo ?? 1) > 1) observability.llmRetryCount++;
        if (item.retryExhausted === true) observability.llmRetryExhaustedCount++;
        const usage = observability.modelUsage.get(item.model) ?? { calls: 0, inputTokens: 0, outputTokens: 0 };
        usage.calls++;
        usage.inputTokens += Number(item.inputTokens ?? 0);
        usage.outputTokens += Number(item.outputTokens ?? 0);
        observability.modelUsage.set(item.model, usage);
      }
    };
    for (const row of executions) {
      const metrics = (row.metrics ?? {}) as Record<string, unknown>;
      addMetrics(metrics);
      addResearchCalls(metrics);
      observability.agentExecutions++;
      observability.agentDurationMs += Number(metrics.durationMs ?? 0);
    }
    for (const row of failedAttempts) {
      const metrics = (row.metrics ?? {}) as Record<string, unknown>;
      const journal = metrics.modelJournal;
      if (!journal || typeof journal !== "object") continue;
      const accounted = new Set(executions
        .filter((execution) => execution.batchAttemptId === row.id)
        .flatMap((execution) => execution.metrics?.accountedCallIds ?? []));
      for (const [callId, entry] of Object.entries(journal as Record<string, unknown>)) {
        if (accounted.has(callId)) continue;
        if (!entry || typeof entry !== "object") continue;
        const entryMetrics = (entry as { metrics?: unknown }).metrics;
        if (entryMetrics && typeof entryMetrics === "object") {
          const m = entryMetrics as Record<string, unknown>;
          addMetrics(m);
          addResearchCalls(m);
        }
      }
    }
    const createdAt = taskRow?.createdAt ? new Date(taskRow.createdAt).getTime() : 0;
    const completedAt = taskRow?.completedAt ? new Date(taskRow.completedAt).getTime() : 0;
    return {
      taskId: task.id,
      mode: task.mode,
      status,
      importedRows: sum("importedRows"),
      plannedRows: sum("plannedRows"),
      changes: sum("changes"),
      repairs: sum("repairs"),
      plannedRepairs: sum("plannedRepairs"),
      unresolved: findings.length,
      completedBatches: done.length,
      totalBatches: batches.length,
      failedBatches: batches.filter((b) => b.status === "failed").length,
      failedRows: batches.filter((b) => b.status === "failed").reduce((n, b) => n + Number(b.recordCount ?? 0), 0),
      unresolvedDetails: findings,
      observability: {
        codeCommitSha: resolveCodeCommitSha(this.options.codeCommitSha),
        llmCalls: observability.llmCalls,
        llmRetryCount: observability.llmRetryCount,
        llmRetryExhaustedCount: observability.llmRetryExhaustedCount,
        networkCalls: observability.networkCalls,
        ruleDecisions: observability.ruleDecisions,
        inputTokens: observability.inputTokens,
        outputTokens: observability.outputTokens,
        estimatedCostUsd: observability.costKnown ? observability.estimatedCostUsd : null,
        costKnown: observability.costKnown,
        llmModels: observability.llmModels,
        agentExecutions: observability.agentExecutions,
        agentDurationMs: observability.agentDurationMs,
        modelUsage: [...observability.modelUsage.entries()].map(([model, usage]) => ({ model, ...usage })),
        eventDurationMs: createdAt && completedAt ? completedAt - createdAt : null,
        queueWaitMs:
          createdAt && attemptStats?.firstAttemptAt
            ? Math.max(0, new Date(attemptStats.firstAttemptAt).getTime() - createdAt)
            : null,
        attemptCount: Number(attemptStats?.attemptCount ?? 0),
        retryCount: Number(attemptStats?.retryCount ?? 0),
        attemptDurationMs: Number(attemptStats?.attemptDurationMs ?? 0),
        retryDurationMs: Number(attemptStats?.retryDurationMs ?? 0),
        resolved: findingCounts
          .filter((f) => f.resolutionStatus === "resolved")
          .reduce((n, f) => n + Number(f.count), 0),
        unresolvedFindings: findingCounts
          .filter((f) => f.resolutionStatus === "unresolved")
          .reduce((n, f) => n + Number(f.count), 0),
        costPerImportedRowUsd:
          sum("importedRows") > 0 && observability.costKnown
            ? observability.estimatedCostUsd / sum("importedRows")
            : null,
        costPerPlannedRowUsd:
          sum("plannedRows") > 0 && observability.costKnown
            ? observability.estimatedCostUsd / sum("plannedRows")
            : null,
      },
      error,
    };
  }
  private async finish(task: Task) {
    return this.db.fenced(task, async (c) => {
      const unresolved = (
        await c.query(
          'SELECT 1 FROM governance."GovernanceFinding" f JOIN governance."GovernanceBatch" b ON b.id=f."batchId" WHERE b."eventTaskId"=$1 AND f."resolutionStatus"=\'unresolved\' LIMIT 1',
          [task.id],
        )
      ).rowCount;
      const status = unresolved ? "completed_with_unresolved" : "completed";
      await c.query(
        'UPDATE governance."EventImportTask" SET status=$2,"completedAt"=clock_timestamp(),"updatedAt"=clock_timestamp() WHERE id=$1',
        [task.id, status],
      );
      const report = await this.summary(task, status, undefined, c);
      await enqueueReport(
        c,
        { taskId: task.id },
        "event_summary",
        `event:${task.id}:completed`,
        report,
      );
      await c.query(
        'UPDATE governance."EventImportTask" SET summary=$2,"leaseToken"=NULL,"leaseUntil"=NULL WHERE id=$1',
        [task.id, report],
      );
      return report;
    });
  }
}
