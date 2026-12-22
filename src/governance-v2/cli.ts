import "dotenv/config";
import path from "node:path";
import { adaptRacePayload } from "./legacy-adapter.js";
import { manifestSchema } from "./contracts.js";
import {
  DEFAULT_RESEARCH_CONCURRENCY,
  MAX_RESEARCH_CONCURRENCY,
  positiveInteger,
  nonNegativeInteger,
  nonNegative,
} from "./config.js";
import { readFile } from "node:fs/promises";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import {
  cleanupExpiredCheckpoints,
  createGovernancePool,
  GovernanceDB,
} from "./database.js";
import { DirectoryPayloadStore, InlinePayloadStore } from "./storage.js";
import { EventRunner } from "./runner.js";
import { executeResolutionFile } from "./resolver.js";
import { createGovernanceTracer, disableAutomaticGraphTracing } from "./tracing.js";
import {
  createMailTransport,
  deliverNotifications,
  parseMailConfig,
} from "./notifications.js";

async function main() {
  const [command, arg] = process.argv.slice(2);
  if (command === "adapt") {
    if (!arg) throw new Error("adapt requires an event spec JSON file");
    const spec = JSON.parse(await readFile(arg, "utf8"));
    const batches = await Promise.all(
      spec.batches.map(
        async (b: {
          unitType: "leg" | "heat" | "group";
          unitKey: string;
          sequence: number;
          payloadFile: string;
        }) =>
          adaptRacePayload(
            JSON.parse(
              await readFile(
                path.resolve(path.dirname(arg), b.payloadFile),
                "utf8",
              ),
            ),
            {
              unitType: b.unitType,
              unitKey: b.unitKey,
              sequence: b.sequence,
            },
          ),
      ),
    );
    console.log(
      JSON.stringify(manifestSchema.parse({ ...spec, batches }), null, 2),
    );
    return;
  }
  const url = process.env.GOVERNANCE_DATABASE_URL;
  if (!url)
    throw new Error(
      "GOVERNANCE_DATABASE_URL must point to the main business database with governance schema",
    );
  const pool = createGovernancePool(url);
  const saver = new PostgresSaver(pool, undefined, {
    schema: "governance_checkpoint",
  });
  const readPool = process.env.GOVERNANCE_READ_DATABASE_URL
    ? createGovernancePool(
        process.env.GOVERNANCE_READ_DATABASE_URL,
        "tasuki-governance-v2-readonly",
      )
    : pool;
  const db = new GovernanceDB(pool, readPool);
  try {
    // CLI 只负责装配依赖和选择运行模式；治理判断集中在 graph/agents/normalization。
    if (command === "health") {
      const state = (
        await pool.query(
          `SELECT to_regclass('governance."EventImportTask"') IS NOT NULL AS governance_ready,
                  to_regclass('governance_checkpoint.checkpoints') IS NOT NULL AS checkpoint_ready`,
        )
      ).rows[0];
      if (!state?.governance_ready || !state?.checkpoint_ready)
        throw new Error("governance schemas are not ready");
      console.log("ready");
      return;
    }
    if (command === "setup-checkpoints") {
      // 建表是一次性的管理操作，运行 worker 的 runtime 角色不应拥有 DDL 权限。
      await saver.setup();
      console.log("Checkpoint schema ready");
      return;
    }
    if (command === "cleanup-checkpoints") {
      const days = nonNegativeInteger(
        process.env.GOVERNANCE_CHECKPOINT_RETENTION_DAYS,
        0,
        365,
      );
      const failedDays = positiveInteger(
        process.env.GOVERNANCE_FAILED_CHECKPOINT_RETENTION_DAYS,
        14,
        365,
      );
      const result = await cleanupExpiredCheckpoints(pool, saver, days, failedDays);
      console.log(JSON.stringify(result));
      return;
    }
    if (command === "status") {
      if (!arg) throw new Error("status requires task ID");
      const task = (
        await pool.query(
          'SELECT id,status,mode,summary,"errorMessage" FROM governance."EventImportTask" WHERE id=$1',
          [arg],
        )
      ).rows[0];
      console.log(
        JSON.stringify({ task, batches: await db.batches(arg) }, null, 2),
      );
      return;
    }
    if (command === "retry") {
      if (!arg) throw new Error("retry requires task ID");
      await db.retry(arg);
      console.log(arg);
      return;
    }
    if (command === "deliver" || command === "mail-worker") {
      if (process.env.GOVERNANCE_MAIL_ENABLED !== "true")
        throw new Error("Real delivery requires GOVERNANCE_MAIL_ENABLED=true");
      const transport = createMailTransport(parseMailConfig());
      let stopped = false;
      process.once("SIGTERM", () => {
        stopped = true;
      });
      process.once("SIGINT", () => {
        stopped = true;
      });
      try {
        do {
          const sent = await deliverNotifications(pool, (msg) =>
            transport(msg),
          );
          if (sent) console.log(JSON.stringify({ sent }));
          if (command === "deliver") break;
          if (!stopped)
            await new Promise((resolve) => setTimeout(resolve, 5000));
        } while (!stopped);
      } finally {
        // Nodemailer closes idle connections when the process exits.
      }
      return;
    }
    if (command === "resolve") {
      if (!arg) throw new Error("resolve requires a decisions JSON file");
      const apply = process.argv.slice(4).includes("--apply");
      const raw = JSON.parse(await readFile(arg, "utf8"));
      const summary = await executeResolutionFile(db, raw, {
        apply,
        writeEnabled: process.env.GOVERNANCE_WRITE_ENABLED === "true",
      });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    const directory = process.env.GOVERNANCE_PAYLOAD_DIR;
    const store = directory
      ? new DirectoryPayloadStore(directory)
      : new InlinePayloadStore();
    if (command === "submit") {
      if (!arg) throw new Error("submit requires manifest file");
      const rawManifest = JSON.parse(await readFile(arg, "utf8"));
      await db.validateManifestTargets(rawManifest);
      console.log(await db.submit(rawManifest, store));
      return;
    }
    if (command === "run" || command === "work-once" || command === "worker") {
      let tracer: ReturnType<typeof createGovernanceTracer>;
      try { tracer = createGovernanceTracer(); }
      catch { console.warn("governance LangSmith tracing disabled: initialization failed"); }
      // Graph 使用显式回调；关闭环境变量触发的默认 tracer，避免额外长时间重试。
      disableAutomaticGraphTracing();
      if (
        process.env.GOVERNANCE_WRITE_ENABLED === "true" &&
        !process.env.GOVERNANCE_READ_DATABASE_URL
      )
        throw new Error(
          "Apply CLI requires a separate GOVERNANCE_READ_DATABASE_URL",
        );
      const researchTimeoutMs = positiveInteger(
        process.env.GOVERNANCE_RESEARCH_TIMEOUT_MS,
        25000,
        600000,
      );
      const researchConcurrency = positiveInteger(
        process.env.GOVERNANCE_RESEARCH_CONCURRENCY,
        DEFAULT_RESEARCH_CONCURRENCY,
        MAX_RESEARCH_CONCURRENCY,
      );
      const checkpointRetentionDays = nonNegativeInteger(
        process.env.GOVERNANCE_CHECKPOINT_RETENTION_DAYS,
        0,
        365,
      );
      const failedCheckpointRetentionDays = positiveInteger(
        process.env.GOVERNANCE_FAILED_CHECKPOINT_RETENTION_DAYS,
        14,
        365,
      );
      const checkpointCleanupIntervalMs = positiveInteger(
        process.env.GOVERNANCE_CHECKPOINT_CLEANUP_INTERVAL_MS,
        24 * 60 * 60 * 1000,
        7 * 24 * 60 * 60 * 1000,
      );
      if (command === "worker")
        console.info(JSON.stringify({
          event: "governance_worker_config",
          researchTimeoutMs,
          researchConcurrency,
          checkpointRetentionDays,
          failedCheckpointRetentionDays,
          checkpointCleanupIntervalMs,
          logicalRequestBudget: "unlimited",
          maxResearchAttempts: 3,
          researchModel: process.env.GOVERNANCE_RESEARCH_MODEL ?? null,
          fallbackConfigured: Boolean(process.env.OPENAI_FALLBACK_API_KEY),
          fallbackModel: process.env.GOVERNANCE_RESEARCH_FALLBACK_MODEL ?? process.env.GOVERNANCE_RESEARCH_MODEL ?? null,
        }));
      const inputCostPerMillionUsd = nonNegative(process.env.GOVERNANCE_INPUT_COST_PER_MILLION_USD);
      const outputCostPerMillionUsd = nonNegative(process.env.GOVERNANCE_OUTPUT_COST_PER_MILLION_USD);
      const runner = new EventRunner(db, store, saver, {
        tracer,
        writeEnabled: process.env.GOVERNANCE_WRITE_ENABLED === "true",
        researchConcurrency,
        research: {
          apiKey: process.env.OPENAI_API_KEY,
          baseUrl: process.env.OPENAI_BASE_URL,
          model: process.env.GOVERNANCE_RESEARCH_MODEL,
          fallbackApiKey: process.env.OPENAI_FALLBACK_API_KEY,
          fallbackBaseUrl: process.env.OPENAI_FALLBACK_BASE_URL,
          fallbackModel: process.env.GOVERNANCE_RESEARCH_FALLBACK_MODEL,
          timeoutMs: researchTimeoutMs,
          inputCostPerMillionUsd,
          outputCostPerMillionUsd,
        },
        inputCostPerMillionUsd,
        outputCostPerMillionUsd,
      });
      if (command === "worker" && !runner.options.writeEnabled)
        console.warn("GOVERNANCE_WRITE_ENABLED is false; apply tasks remain queued until writes are enabled");
      if (command !== "worker") {
        console.log(JSON.stringify(await runner.run(arg), null, 2));
        return;
      }
      let stopped = false;
      process.once("SIGTERM", () => {
        stopped = true;
      });
      process.once("SIGINT", () => {
        stopped = true;
      });
      let lastCheckpointCleanupAt = 0;
      while (!stopped) {
        let processed = false;
        try {
          const report = await runner.run();
          if (report) {
            processed = true;
            console.log(JSON.stringify(report));
          }
        } catch {
          console.error(
            "Task failed; persisted for inspection and explicit retry.",
          );
        }
        if (
          !stopped &&
          !processed &&
          Date.now() - lastCheckpointCleanupAt >= checkpointCleanupIntervalMs
        ) {
          lastCheckpointCleanupAt = Date.now();
          try {
            const cleaned = await cleanupExpiredCheckpoints(
              pool,
              saver,
              checkpointRetentionDays,
              failedCheckpointRetentionDays,
            );
            if (cleaned.deletedThreads > 0) {
              console.info(
                JSON.stringify({
                  event: "governance_checkpoint_cleanup",
                  ...cleaned,
                }),
              );
            }
          } catch (error) {
            console.warn(
              JSON.stringify({
                event: "governance_checkpoint_cleanup_failed",
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        }
        if (!stopped) await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      return;
    }
    throw new Error(
      "Usage: tsx src/governance-v2/cli.ts health | setup-checkpoints | cleanup-checkpoints | adapt <eventspec.json> | submit <manifest.json> | run [task-id] | work-once | worker | status <id> | retry <id> | resolve <decisions.json> [--apply] | deliver | mail-worker",
    );
  } finally {
    if (readPool !== pool) await readPool.end();
    await pool.end();
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : "governance_failed");
  process.exitCode = 1;
});
