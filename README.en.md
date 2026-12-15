# tasuki-keifu-agent

[![中文](https://img.shields.io/badge/阅读中文-README.md-555?style=flat-square)](README.md) [![English](https://img.shields.io/badge/Read%20English-README.en.md-1677ff?style=flat-square)](README.en.md) [![日本語](https://img.shields.io/badge/日本語で読む-README.ja.md-555?style=flat-square)](README.ja.md)

`tasuki-keifu-agent` is the internal data-governance service for `tasuki-keifu`. Its current workflow is event- and unit-driven: existing event data is submitted and governed one leg, heat, or group at a time. The production entry point is the event governance runner in `src/governance-v2/cli.ts`.

## Governance Workflow

1. The competition, edition, Race records, and Source must already exist in the main site database. This service does not create event shells or call the legacy race-import writer.
2. A task contains one or more explicit batches. Each batch specifies `unitType` (`leg`, `heat`, or `group`), `unitKey`, `sequence`, `raceSlug`, and source data.
3. Deterministic rules handle explainable normalization and matching first (`unknown` organizations first look up a unique matching formal organization by exact normalized name/alias before falling back to race-result snapshots); zero-dispute rule-only batches bypass `normalization_cross_check` LLM calls. Remaining identity questions go through lightweight whole-batch normalization (with automatic bounded-concurrency chunking for large batches plus recall-only foreign-name Katakana↔Latin and single-kanji typo matching), followed by gated research with bounded per-request retries and bounded concurrency (`GOVERNANCE_RESEARCH_CONCURRENCY`, default `4`, max `8`). A cross-check reviews organization and person decisions whenever organization uncertainty, lightweight matches, warnings, or deterministic conflicts exist, while skipping redundant cross-check LLM calls on clean-org unresolved/distinct-only triage chunks without affecting downstream deep research. If independent organization evidence changes a mapping, only affected people are reassessed once; the graph does not loop. DNS stays a result status (not proof of starting) and follows the same governance path as regular rows.
4. Batches run sequentially within an event task. Serious unresolved findings are retained with their evidence and can trigger an alert; they are never silently converted into confirmed identities. Other unresolved findings do not block valid rows from being processed.
5. `dry_run` creates a plan and report without writing business tables. After reviewing the plan, submit an `apply` task with a new `requestKey`. Apply uses separate read/write database connections and controlled transactions.

See [`docs/governance-v2.md`](docs/governance-v2.md) for the input contract, recovery behavior, deployment requirements, and rollback procedure.

## Observability and Notifications

Tasks, batches, agent executions, model calls, governance changes, and unresolved evidence are stored in the main site's `governance` schema. Observability includes queue wait, execution and retry duration, model and call counts, input/output tokens, web queries, estimated cost, and resolved/unresolved and planned-change outcomes. Cost estimates require configured model pricing.

An independent mail worker sends durable queued notifications. Event summaries include the event name in the subject; alerts include the event and leg/group identifier. Failed delivery is retried, and a stable Message-ID helps identify duplicate messages.

## Local Development

```bash
npm ci
npm run typecheck
npm run test:governance
GOVERNANCE_MAIN_REPO=/path/to/tasuki-keifu bash scripts/test-governance-integration.sh
```

The integration script starts a disposable local PostgreSQL instance, applies the site's full migration chain, runs the tests, and removes the database. It never connects to production. Local PostgreSQL tools (`initdb`, `pg_ctl`, and `createdb`) are required.

Set these variables before running the governance CLI:

- `GOVERNANCE_DATABASE_URL`: runtime connection to the main site database with the `governance` schema.
- `GOVERNANCE_READ_DATABASE_URL`: read-only connection; apply mode requires a separate connection.
- `GOVERNANCE_PAYLOAD_DIR`: optional fallback directory for legacy batches whose `GovernanceBatch.payloadGzip` is `NULL`. New submissions store gzipped raw batch payloads directly in PostgreSQL (`payloadGzip`) without file transfer.
- `GOVERNANCE_WRITE_ENABLED`: set `true` in the server’s `.env.governance` for apply writes, or `false` to pause apply tasks while allowing dry runs. Deployments preserve and verify this setting.
- `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `GOVERNANCE_RESEARCH_MODEL`: optional explicit research-model configuration. Rules still run without a model; serious questions requiring research remain unresolved.
- `GOVERNANCE_RESEARCH_TIMEOUT_MS`: per-request research timeout (logical research requests are unbounded per batch, with up to 3 attempts per request).
- `GOVERNANCE_RESEARCH_CONCURRENCY`: bounded concurrency for per-entity web research and multi-chunk batch stages (organization verification, person deep research, membership conflict research, chunked light/cross-check/adjudication); default `4`, max `8`.
- `GOVERNANCE_MAIL_ENABLED`, `MAIL_CONFIG`: explicit mail-worker switch and SMTP/Resend configuration.

See [`deploy/governance-v2.env.example`](deploy/governance-v2.env.example) for the environment template. Never commit credentials or copy production connection strings into a development environment.

## Event Task Commands

```bash
node --import tsx src/governance-v2/cli.ts adapt eventspec.json > manifest.json
node --import tsx src/governance-v2/cli.ts submit manifest.json
node --import tsx src/governance-v2/cli.ts run TASK_UUID
node --import tsx src/governance-v2/cli.ts status TASK_UUID
node --import tsx src/governance-v2/cli.ts worker
node --import tsx src/governance-v2/cli.ts retry TASK_UUID
node --import tsx src/governance-v2/cli.ts resolve decisions.json           # dry-run rollback validation by default
node --import tsx src/governance-v2/cli.ts resolve decisions.json --apply   # requires GOVERNANCE_WRITE_ENABLED=true
```

`adapt` converts an existing `RaceImportPayload` into a validated manifest and does not write data. Start with `dry_run` and review its plan and report. Submit `apply` only after the plan, database access, and write switch have been reviewed. Inspect a failed task before explicitly retrying it. Later batches stop when an earlier batch fails. `resolve` replays human-reviewed resolution decisions transactionally (`merge_person`, `merge_organization`, `bind_race_result_person`, `bind_race_result_organization`, `resolve_finding`), automatically deduplicating exact `Membership` rows, writing `AuditLog`, refreshing `GovernanceFinding`/batch/task summaries, and invalidating site caches.

Mail operations:

```bash
node --import tsx src/governance-v2/cli.ts health
node --import tsx src/governance-v2/cli.ts deliver
node --import tsx src/governance-v2/cli.ts mail-worker
```

The operations manual documents checkpoint initialization, database permissions, Compose resource limits, and rollback. Production runs should be scheduled and observed group by group by the event owner; these local examples do not authorize running a real event.
