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

| Component                | Key / Target                                      | Responsibilities                                                                                                                                                    |
| :----------------------- | :------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `InstallationDO`         | `inst:<installationId>`                           | Installation metadata, `owner/repo → repoId` (+ rename aliases), org/teams/members, API keys, cached GitHub App installation token                                  |
| `RepoDO`                 | `repo:<installationId>:<repoId>`                  | Repo metadata, issues, PRs, comments, reviews, labels, releases, refs, ETag fallback cache, webhook dedup, alarm-driven backfill, ETag reconciler & Git mirror sync |
| `RepoCiDO`               | `ci:<installationId>:<repoId>`                    | High-churn CI telemetry (`check_suites`, `check_runs`, `workflow_runs`, `workflow_jobs`, `commit_statuses`, `deployments`) + alarm-driven retention pruning         |
| `ARTIFACTS`              | `inst-<installationId>-repo-<repoId>`             | Native Cloudflare Git storage for `/contents`, `/git/trees`, `/git/blobs`, and `/commits` (see [Git Mirroring](#git-mirroring))                                     |
| `WEBHOOK_STREAM` (Basin) | `subhub.github_webhooks_v1` (R2 Iceberg table)    | Managed batched Parquet/Iceberg webhook log for Basin SQL querying, fixture export, and chronological replay                                                        |
| `WEBHOOK_OVERFLOW` (R2)  | `overflow/<instId>/<YYYY>/<MM>/<DD>/<delId>.json` | Overflow storage only for rare `>4.5 MB` GitHub webhooks (Basin `send()` limit is 5 MB; GitHub max is 25 MB)                                                        |

## Git Mirroring

Each repository is mirrored into Artifacts when the GitHub App is installed, on every `push`, and on demand (`mirror-git` below). Mirrors are deleted when a repository leaves the installation. The App needs **Contents: read** to mirror private repositories.

- **Seeding** — `ARTIFACTS.import()` copies public repositories. It accepts neither credentials nor private repositories, copies only the default branch, and cannot refresh an existing repo.
- **Relay** — everything else (private repositories, other branches, tags, every update) streams from GitHub's `git-upload-pack` straight into the mirror's `git-receive-pack`, holding only the objects the mirror lacks. Packs are never buffered or parsed.
- **Freshness** — branch and tag names are resolved to a SHA in `RepoDO`, and Artifacts is only ever read by SHA. A mirror that is absent, importing, or behind a push therefore misses, and the request falls back to the ETag cache.
- **State** — `RepoDO`'s `git_mirror` table holds the status, last synced SHA, retries (exponential backoff), and last error. The `status` endpoint shows it as `repo.gitMirror`.

`x-subhub-cache: ARTIFACTS` marks a response served from the mirror. These requests always go to GitHub, because the mirror cannot reproduce its answer:

- `/contents` for directories, symlinks, submodules, and files over 1 MB
- `/git/trees?recursive=…`
- `/commits` with `path`, `author`, `committer`, `since`, or `until`, or once a merge commit appears (Artifacts lists first parents only)
- any `Accept` other than plain JSON

Mirrored commits have `author: null` and `committer: null` (no GitHub account is known), and mirrored tree entries omit `size`.

**Limit:** Artifacts accepts at most 64 MiB and 50,000 objects per push. A private repository whose first sync exceeds that gets status `too_large` and keeps using the ETag cache; `mirror-git` retries it.

## Basin Setup (One-Time Provisioning)

Schema and pipeline SQL are versioned in [`basin/webhooks.schema.json`](basin/webhooks.schema.json) and [`basin/pipeline.sql`](basin/pipeline.sql) (Basin streams/sinks/pipelines are immutable; bump `_v2` when evolving).

```bash
# 1. Create the R2 buckets and enable Basin Catalog on the Iceberg bucket
cf r2 buckets create --name subhub-webhooks-iceberg
cf r2 buckets create --name subhub-webhooks-overflow
cf basin-catalog enable subhub-webhooks-iceberg

# 2. Provision the structured stream (Worker binding only, no public HTTP ingest), Iceberg sink, and pipeline
cf pipelines streams create --name subhub_webhooks_stream_v1 --format-type json \
  --http-enabled=false --worker-binding-enabled \
  --schema-fields "$(jq -c .fields basin/webhooks.schema.json)"

cf pipelines sinks create --name subhub_webhooks_iceberg_v1 --type r2_data_catalog \
  --format-type parquet --format-compression zstd \
  --sink-config-account-id "$CLOUDFLARE_ACCOUNT_ID" \
  --sink-config-bucket subhub-webhooks-iceberg \
  --sink-config-namespace subhub \
  --sink-config-table-name github_webhooks_v1 \
  --sink-config-rolling-policy-interval-seconds 300 \
  --sink-config-token "$BASIN_SINK_TOKEN"

cf pipelines create --name subhub_webhooks_pipeline_v1 --sql="$(cat basin/pipeline.sql)"

# 3. Copy the stream ID into `cloudflare.config.ts` (`WEBHOOK_STREAM.streamId`)
cf pipelines streams list
```

Both Basin tokens are account API tokens (`cf accounts tokens create`) whose R2 storage access covers only `subhub-webhooks-iceberg`:

| Token                   | Used by                         | Account permissions   | Bucket permissions                                            |
| :---------------------- | :------------------------------ | :-------------------- | :------------------------------------------------------------ |
| `subhub-basin-sink`     | Basin sink (`BASIN_SINK_TOKEN`) | R2 Data Catalog Write | R2 Data Catalog Write, R2 Storage Write, R2 Bucket Item Write |
| `subhub-basin-sql-read` | Worker (`BASIN_SQL_TOKEN`)      | none                  | R2 SQL Read, R2 Data Catalog Read, R2 Bucket Item Read        |

Sink creation fails with error 1012 if the sink token has catalog access only on the bucket.

## GitHub App and Deployment

[`github/app-manifest.json`](github/app-manifest.json) defines the GitHub App: webhook URL, read-only permissions, and subscribed events. Register it with GitHub's [App manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest), which returns the App ID, private key, and webhook secret. GitHub sends its first `ping` before that secret can be deployed, so it fails with 401; redeliver it after deploying. Proxied writes (`POST`/`PATCH`/`PUT`/`DELETE`) need the matching permissions raised to `write`.

`cf deploy` requires every secret in `cloudflare.config.ts` on the first deploy. Pass them as JSON; later deploys keep secrets that the file leaves out:

```bash
cf deploy --secrets-file secrets.json
```

## Development

```bash
cp .dev.vars.example .dev.vars
pnpm install
pnpm run db:generate   # regenerate Drizzle SQLite DO migrations after schema changes
pnpm run typecheck     # generate cf Worker types + TypeScript check
pnpm test              # run Workers runtime + SQLite DO tests (needs Git >= 2.32 for local Artifacts)
pnpm run dev           # run locally with `cf dev`
pnpm run build         # build with `cf build`
```

## CI and Deploys

`.github/workflows/ci.yml` runs check, test and build on every pull request and on `main`. When they pass on `main`, it deploys to <https://subhub.semistrict.com>.

- `CLOUDFLARE_API_TOKEN` (secret) and `CLOUDFLARE_ACCOUNT_ID` (variable) belong to the `production` environment, which only `main` can use.
- The Worker's own secrets are not in CI; a deploy leaves them as they are.
- Active Durable Objects switch to the new code at once, so the new Worker never calls RPC methods that old objects lack.

## Endpoints

- `POST /webhooks/github` — GitHub App webhook receiver (HMAC-SHA256 verified, streamed to Basin Pipelines, idempotent by `X-GitHub-Delivery`)
- `GET/POST/PATCH/PUT/DELETE /repos/:owner/:repo/...` — Drop-in GitHub REST API (`GITHUB_API_URL=https://<your-subhub-host>`)
- `GET /installation/repositories`, `/orgs/:org/repos`, `/orgs/:org/teams`, `/orgs/:org/members`
- `GET /_subhub/health`
- `POST/GET/DELETE /_subhub/installations/:id/keys` — Mint, list, and revoke scoped `sh_live_...` API keys
- `POST /_subhub/installations/:id/repos/:owner/:repo/sync` — Start or hasten `RepoDO` + `RepoCiDO` backfill/reconciliation
- `POST /_subhub/installations/:id/repos/:owner/:repo/mirror-git` — Sync the Artifacts Git mirror now, resetting any backoff
- `GET /_subhub/installations/:id/repos/:owner/:repo/status` — Inspect `RepoDO` + `RepoCiDO` SQLite counts, sync status, per-phase progress, rate-limit pause, next alarm, and Git mirror state
- `GET /_subhub/webhooks` — Query archived Iceberg webhooks via Basin SQL (`installationId`, `repoId`, `repo`, `event`, `deliveryId`, `sinceMs`, `untilMs`, `includeBody`, `limit`)
- `POST /_subhub/webhooks/replay` — Replay archived webhooks chronologically from Basin SQL (or inline `records` fixtures) through DO RPC ingestion (`force?: boolean`)
