# Subhub

Webhook-subscribed GitHub read-replica cache and drop-in REST API proxy built on **Cloudflare Workers**, **SQLite Durable Objects (Workers RPC only)**, **Drizzle ORM**, **Cloudflare Artifacts**, and **Cloudflare Basin Pipelines → R2 Iceberg**.

## Architecture

- **No global DOs, no D1** — strictly per-installation and per-repository SQLite Durable Objects managed with Drizzle ORM (`drizzle-orm/durable-sqlite`) and `drizzle-kit` migrations.
- **Workers RPC only** — no `fetch()` handlers on any Durable Object; internal Worker ↔ DO and DO ↔ DO calls use typed Workers RPC. The Worker entrypoint also extends `WorkerEntrypoint` for direct Service Binding RPC from other Workers.
- **Zero-upstream-latency reads** — hot reads verify scoped API keys (`sh_live_<installationId>_<secret>`) and `owner/repo → repoId` via a 30s edge cache and route straight to the target DO.
- **Write-through consistency** — mutations (`POST`/`PATCH`/`PUT`/`DELETE`) proxy upstream and eagerly upsert returned GitHub payloads into SQLite before responding.
- **Decentralized rate-limit pacing** — every upstream response, interactive or background, updates the calling object's view of `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After` and `403`/`429` refusals. Background sync pauses below a reserve of 500 requests, with per-object deterministic jitter, so interactive traffic keeps its headroom.
- **Batched Iceberg webhook archive** — verified webhooks stream into **Basin Pipelines** (`WEBHOOK_STREAM`), which batches and writes zstd Parquet files to an Apache Iceberg table in R2 via **Basin Catalog** (queryable with **Basin SQL** and replayable into DOs). Rare `>4.5 MB` GitHub payloads spill automatically to `WEBHOOK_OVERFLOW` (R2) with a pointer row in Iceberg.

### Background Sync

`RepoDO` and `RepoCiDO` each run the engine in [`src/sync/engine.ts`](src/sync/engine.ts) from their alarm. A pass walks an ordered list of phases ([`repo-phases.ts`](src/sync/repo-phases.ts), [`repo-ci-phases.ts`](src/sync/repo-ci-phases.ts)):

- **Resumable** — each page's rows and the cursor (`backfill_cursor_json`) commit in one transaction. An alarm makes at most 10 requests, then schedules the next.
- **Cheap to repeat** — a pass runs every 15 minutes. Pages are revalidated with `If-None-Match`, and issues, PRs and comments resume from the newest `updated_at` already seen, so an unchanged repo costs no quota.
- **Self-healing** — labels, releases, branches and tags missing from a complete listing are deleted. Deleted issues, PRs and comments are only removed by webhook.
- **Recent history only** for comments (90 days), reviews (the 100 most recently updated PRs), workflow runs (30 days, and at most the 1,000 GitHub returns) and check suites (`HEAD` plus 30 recent commits).
- **Tolerant** — resources the App may not read are reported as `skipped`; outages retry with exponential backoff.

`InstallationDO` queues starts and stops when the App is installed, suspended or uninstalled, or repos are added or removed, and delivers them in batches from its own alarm.

### Component Decomposition

| Component                | Key / Target                                      | Responsibilities                                                                                                                                            |
| :----------------------- | :------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `InstallationDO`         | `inst:<installationId>`                           | Installation metadata, `owner/repo → repoId` (+ rename aliases), org/teams/members, API keys, cached GitHub App installation token                          |
| `RepoDO`                 | `repo:<installationId>:<repoId>`                  | Repo metadata, issues, PRs, comments, reviews, labels, releases, refs, ETag fallback cache, webhook dedup, alarm-driven backfill & ETag reconciler          |
| `RepoCiDO`               | `ci:<installationId>:<repoId>`                    | High-churn CI telemetry (`check_suites`, `check_runs`, `workflow_runs`, `workflow_jobs`, `commit_statuses`, `deployments`) + alarm-driven retention pruning |
| `ARTIFACTS`              | `inst-<installationId>-repo-<repoId>`             | Native Cloudflare Git storage for `/contents`, `/git/trees`, `/git/blobs`, and `/commits` (with automatic ETag fallback)                                    |
| `WEBHOOK_STREAM` (Basin) | `subhub.github_webhooks_v1` (R2 Iceberg table)    | Managed batched Parquet/Iceberg webhook log for Basin SQL querying, fixture export, and chronological replay                                                |
| `WEBHOOK_OVERFLOW` (R2)  | `overflow/<instId>/<YYYY>/<MM>/<DD>/<delId>.json` | Overflow storage only for rare `>4.5 MB` GitHub webhooks (Basin `send()` limit is 5 MB; GitHub max is 25 MB)                                                |

## Basin Setup (One-Time Provisioning)

Schema and pipeline SQL are versioned in [`basin/webhooks.schema.json`](basin/webhooks.schema.json) and [`basin/pipeline.sql`](basin/pipeline.sql) (Basin streams/sinks/pipelines are immutable; bump `_v2` when evolving).

```bash
# 1. Create the R2 buckets and enable Basin Catalog on the Iceberg bucket
cf r2 buckets create subhub-webhooks-iceberg
cf r2 buckets create subhub-webhooks-overflow
npx wrangler basin catalog enable subhub-webhooks-iceberg

# 2. Provision the structured stream, Iceberg sink, and pipeline
npx wrangler basin pipelines streams create subhub_webhooks_stream_v1 \
  --schema-file basin/webhooks.schema.json

npx wrangler basin pipelines sinks create subhub_webhooks_iceberg_v1 \
  --type basin-catalog \
  --bucket subhub-webhooks-iceberg \
  --namespace subhub \
  --table github_webhooks_v1 \
  --catalog-token "$BASIN_CATALOG_TOKEN" \
  --compression zstd \
  --roll-interval 300

npx wrangler basin pipelines create subhub_webhooks_pipeline_v1 \
  --sql "$(cat basin/pipeline.sql)"

# 3. Copy the created stream ID into `cloudflare.config.ts` (`WEBHOOK_STREAM.streamId`)
npx wrangler basin pipelines streams list
```

## Development

```bash
cp .dev.vars.example .dev.vars
pnpm install
pnpm run db:generate   # regenerate Drizzle SQLite DO migrations after schema changes
pnpm run typecheck     # generate cf Worker types + TypeScript check
pnpm test              # run Workers runtime + SQLite DO tests
pnpm run dev           # run locally with `cf dev`
pnpm run build         # build with `cf build`
```

## Endpoints

- `POST /webhooks/github` — GitHub App webhook receiver (HMAC-SHA256 verified, streamed to Basin Pipelines, idempotent by `X-GitHub-Delivery`)
- `GET/POST/PATCH/PUT/DELETE /repos/:owner/:repo/...` — Drop-in GitHub REST API (`GITHUB_API_URL=https://<your-subhub-host>`)
- `GET /installation/repositories`, `/orgs/:org/repos`, `/orgs/:org/teams`, `/orgs/:org/members`
- `GET /_subhub/health`
- `POST/GET/DELETE /_subhub/installations/:id/keys` — Mint, list, and revoke scoped `sh_live_...` API keys
- `POST /_subhub/installations/:id/repos/:owner/:repo/sync` — Start or hasten `RepoDO` + `RepoCiDO` backfill/reconciliation
- `GET /_subhub/installations/:id/repos/:owner/:repo/status` — Inspect `RepoDO` + `RepoCiDO` SQLite counts, sync status, per-phase progress, rate-limit pause and next alarm
- `GET /_subhub/webhooks` — Query archived Iceberg webhooks via Basin SQL (`installationId`, `repoId`, `repo`, `event`, `deliveryId`, `sinceMs`, `untilMs`, `includeBody`, `limit`)
- `POST /_subhub/webhooks/replay` — Replay archived webhooks chronologically from Basin SQL (or inline `records` fixtures) through DO RPC ingestion (`force?: boolean`)
