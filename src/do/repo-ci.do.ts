import { DurableObject } from "cloudflare:workers";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import repoCiMigrations from "../../drizzle/repo-ci/migrations.js";
import { RepoCiRows } from "../db/repo-ci.rows.ts";
import * as schema from "../db/repo-ci.schema.ts";
import { type AnyRecord, asNumber, asRecord, asString } from "../lib/json.ts";
import { SyncEngine } from "../sync/engine.ts";
import { repoCiPhases } from "../sync/repo-ci-phases.ts";
import { RepoUpstream, type SyncStateStore } from "../sync/repo-upstream.ts";
import type { InstalledRepo, RepoCiStatusSnapshot, WebhookAck } from "../types.ts";

const CI_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Check runs and jobs carry no `updated_at`, so spot an out-of-order `queued`/`in_progress` event
 * by its attempt having started no later than the stored one finished.
 */
function predatesCompletion(
	incoming: AnyRecord,
	stored: { completedAt: string | null } | undefined,
): boolean {
	const startedAt = asString(incoming.started_at);
	return Boolean(
		stored?.completedAt &&
		!asString(incoming.completed_at) &&
		startedAt &&
		startedAt <= stored.completedAt,
	);
}

export class RepoCiDO extends DurableObject<Env> {
	private readonly db: DrizzleSqliteDODatabase<typeof schema>;
	private readonly rows: RepoCiRows;
	private readonly sync: SyncEngine;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.db = drizzle(ctx.storage, { schema });
		void ctx.blockConcurrencyWhile(async () => {
			await migrate(this.db, repoCiMigrations);
		});
		this.rows = new RepoCiRows(this.db);

		const state: SyncStateStore = {
			read: () => this.readState() ?? null,
			patch: (values) => this.patchState(values),
		};
		const jitterKey = ctx.id.toString();
		this.sync = new SyncEngine(
			ctx.storage,
			this.db,
			state,
			new RepoUpstream(env.GITHUB_API_ORIGIN, state, jitterKey),
			repoCiPhases(this.rows, CI_RETENTION_MS),
			jitterKey,
		);
	}

	private readState(): typeof schema.ciState.$inferSelect | undefined {
		return this.db.select().from(schema.ciState).where(eq(schema.ciState.id, 1)).get();
	}

	private patchState(values: Partial<typeof schema.ciState.$inferInsert>): void {
		this.db
			.update(schema.ciState)
			.set({ ...values, updatedAt: Date.now() })
			.where(eq(schema.ciState.id, 1))
			.run();
	}

	private ensureCiState(installationId: number, repoId: number, fullName: string): void {
		const now = Date.now();
		this.db
			.insert(schema.ciState)
			.values({
				id: 1,
				installationId,
				repoId,
				fullName: fullName.toLowerCase(),
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: schema.ciState.id,
				set: {
					fullName: fullName.toLowerCase(),
					updatedAt: now,
				},
			})
			.run();
	}

	async ingestWebhook(deliveryId: string, event: string, payloadJson: string): Promise<WebhookAck> {
		const payload = asRecord(JSON.parse(payloadJson));
		if (!payload) {
			return { accepted: false, duplicate: false, event };
		}
		const action = asString(payload.action) ?? undefined;
		const existing = this.db
			.select({ deliveryId: schema.ciWebhookDeliveries.deliveryId })
			.from(schema.ciWebhookDeliveries)
			.where(eq(schema.ciWebhookDeliveries.deliveryId, deliveryId))
			.get();

		if (existing) {
			return { accepted: true, duplicate: true, event, action };
		}

		const now = Date.now();
		const nowIso = new Date(now).toISOString();
		this.db.insert(schema.ciWebhookDeliveries).values({ deliveryId, event, receivedAt: now }).run();

		const repoObj = asRecord(payload.repository);
		const installationId = asNumber(asRecord(payload.installation)?.id);
		const repoId = asNumber(repoObj?.id);
		const fullName = asString(repoObj?.full_name);
		if (installationId !== null && repoId !== null && fullName) {
			this.ensureCiState(installationId, repoId, fullName);
			this.patchState({ lastWebhookAt: now });
		}

		if (event === "check_suite") {
			const suite = asRecord(payload.check_suite);
			if (suite) {
				this.rows.upsertCheckSuite(suite);
			}
		} else if (event === "check_run") {
			const run = asRecord(payload.check_run);
			const checkRunId = asNumber(run?.id);
			const headSha = asString(run?.head_sha);
			const stored =
				checkRunId !== null
					? this.db
							.select({ completedAt: schema.checkRuns.completedAt })
							.from(schema.checkRuns)
							.where(eq(schema.checkRuns.checkRunId, checkRunId))
							.get()
					: undefined;
			if (run && checkRunId !== null && headSha && !predatesCompletion(run, stored)) {
				const suite = asRecord(run.check_suite);
				this.db
					.insert(schema.checkRuns)
					.values({
						checkRunId,
						checkSuiteId: asNumber(suite?.id),
						headSha,
						name: asString(run.name) ?? "check",
						status: asString(run.status) ?? "queued",
						conclusion: asString(run.conclusion),
						startedAt: asString(run.started_at),
						completedAt: asString(run.completed_at),
						updatedAt: asString(run.completed_at) ?? asString(run.started_at) ?? nowIso,
						payloadJson: JSON.stringify(run),
					})
					.onConflictDoUpdate({
						target: schema.checkRuns.checkRunId,
						set: {
							status: asString(run.status) ?? "queued",
							conclusion: asString(run.conclusion),
							startedAt: asString(run.started_at),
							completedAt: asString(run.completed_at),
							updatedAt: asString(run.completed_at) ?? asString(run.started_at) ?? nowIso,
							payloadJson: JSON.stringify(run),
						},
					})
					.run();
			}
		} else if (event === "workflow_run") {
			const run = asRecord(payload.workflow_run);
			if (run) {
				this.rows.upsertWorkflowRun(run);
			}
		} else if (event === "workflow_job") {
			const job = asRecord(payload.workflow_job);
			const jobId = asNumber(job?.id);
			const runId = asNumber(job?.run_id);
			const stored =
				jobId !== null
					? this.db
							.select({ completedAt: schema.workflowJobs.completedAt })
							.from(schema.workflowJobs)
							.where(eq(schema.workflowJobs.jobId, jobId))
							.get()
					: undefined;
			if (job && jobId !== null && runId !== null && !predatesCompletion(job, stored)) {
				this.db
					.insert(schema.workflowJobs)
					.values({
						jobId,
						runId,
						headSha: asString(job.head_sha),
						name: asString(job.name) ?? "job",
						status: asString(job.status) ?? "queued",
						conclusion: asString(job.conclusion),
						startedAt: asString(job.started_at),
						completedAt: asString(job.completed_at),
						updatedAt: asString(job.completed_at) ?? asString(job.started_at) ?? nowIso,
						payloadJson: JSON.stringify(job),
					})
					.onConflictDoUpdate({
						target: schema.workflowJobs.jobId,
						set: {
							status: asString(job.status) ?? "queued",
							conclusion: asString(job.conclusion),
							startedAt: asString(job.started_at),
							completedAt: asString(job.completed_at),
							updatedAt: asString(job.completed_at) ?? asString(job.started_at) ?? nowIso,
							payloadJson: JSON.stringify(job),
						},
					})
					.run();
			}
		} else if (event === "status") {
			const statusId = asNumber(payload.id);
			const sha = asString(payload.sha);
			const context = asString(payload.context);
			const state = asString(payload.state);
			if (statusId !== null && sha && context && state) {
				this.db
					.insert(schema.commitStatuses)
					.values({
						statusId,
						sha,
						context,
						state,
						createdAt: asString(payload.created_at) ?? nowIso,
						updatedAt: asString(payload.updated_at) ?? nowIso,
						payloadJson: JSON.stringify(payload),
					})
					.onConflictDoUpdate({
						target: schema.commitStatuses.statusId,
						set: {
							state,
							updatedAt: asString(payload.updated_at) ?? nowIso,
							payloadJson: JSON.stringify(payload),
						},
					})
					.run();
			}
		} else if (event === "deployment" || event === "deployment_status") {
			const dep = asRecord(payload.deployment);
			const depStatus = asRecord(payload.deployment_status);
			const deploymentId = asNumber(dep?.id);
			const sha = asString(dep?.sha);
			const ref = asString(dep?.ref);
			const environment = asString(dep?.environment);
			if (dep && deploymentId !== null && sha && ref && environment) {
				this.db
					.insert(schema.deployments)
					.values({
						deploymentId,
						sha,
						ref,
						environment,
						latestState: asString(depStatus?.state),
						createdAt: asString(dep.created_at) ?? nowIso,
						updatedAt: asString(depStatus?.updated_at) ?? asString(dep.updated_at) ?? nowIso,
						payloadJson: JSON.stringify(dep),
					})
					.onConflictDoUpdate({
						target: schema.deployments.deploymentId,
						set: {
							// A late or redelivered `deployment` event carries no status; keep the known one
							...(depStatus ? { latestState: asString(depStatus.state) } : {}),
							updatedAt: asString(depStatus?.updated_at) ?? asString(dep.updated_at) ?? nowIso,
							payloadJson: JSON.stringify(dep),
						},
					})
					.run();
			}
		}

		const existingAlarm = await this.ctx.storage.getAlarm();
		if (existingAlarm === null) {
			await this.ctx.storage.setAlarm(now + PRUNE_INTERVAL_MS);
		}

		return { accepted: true, duplicate: false, event, action };
	}

	async listCheckRunsForRef(
		headSha: string,
		opts: { checkName?: string; status?: string; offset: number; limit: number },
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const conditions = [eq(schema.checkRuns.headSha, headSha)];
		if (opts.checkName) {
			conditions.push(eq(schema.checkRuns.name, opts.checkName));
		}
		if (opts.status) {
			conditions.push(eq(schema.checkRuns.status, opts.status));
		}
		const rows = this.db
			.select()
			.from(schema.checkRuns)
			.where(and(...conditions))
			.orderBy(desc(schema.checkRuns.updatedAt))
			.all();

		const page = rows.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: rows.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async getCheckRunJson(checkRunId: number): Promise<string | null> {
		const row = this.db
			.select({ payloadJson: schema.checkRuns.payloadJson })
			.from(schema.checkRuns)
			.where(eq(schema.checkRuns.checkRunId, checkRunId))
			.get();
		return row?.payloadJson ?? null;
	}

	async listCheckSuitesForRef(
		headSha: string,
		opts: { offset: number; limit: number },
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const rows = this.db
			.select()
			.from(schema.checkSuites)
			.where(eq(schema.checkSuites.headSha, headSha))
			.orderBy(desc(schema.checkSuites.updatedAt))
			.all();
		const page = rows.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: rows.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async listWorkflowRuns(opts: {
		branch?: string;
		event?: string;
		status?: string;
		headSha?: string;
		offset: number;
		limit: number;
	}): Promise<{ totalCount: number; itemsJson: string[] }> {
		const rows = this.db
			.select()
			.from(schema.workflowRuns)
			.orderBy(desc(schema.workflowRuns.createdAt))
			.all();

		const filtered = rows.filter((r) => {
			if (opts.branch && r.headBranch !== opts.branch) return false;
			if (opts.event && r.event !== opts.event) return false;
			if (opts.status && r.status !== opts.status && r.conclusion !== opts.status) return false;
			if (opts.headSha && r.headSha !== opts.headSha) return false;
			return true;
		});

		const page = filtered.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: filtered.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async getWorkflowRunJson(runId: number): Promise<string | null> {
		const row = this.db
			.select({ payloadJson: schema.workflowRuns.payloadJson })
			.from(schema.workflowRuns)
			.where(eq(schema.workflowRuns.runId, runId))
			.get();
		return row?.payloadJson ?? null;
	}

	async listWorkflowJobs(
		runId: number,
		opts: { offset: number; limit: number },
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const rows = this.db
			.select()
			.from(schema.workflowJobs)
			.where(eq(schema.workflowJobs.runId, runId))
			.orderBy(desc(schema.workflowJobs.startedAt))
			.all();
		const page = rows.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: rows.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async getCombinedStatusJson(sha: string): Promise<string> {
		const rows = this.db
			.select()
			.from(schema.commitStatuses)
			.where(eq(schema.commitStatuses.sha, sha))
			// Statuses posted within one second share a timestamp; the higher ID is the later one
			.orderBy(desc(schema.commitStatuses.updatedAt), desc(schema.commitStatuses.statusId))
			.all();

		const latestByContext = new Map<string, (typeof rows)[number]>();
		for (const row of rows) {
			if (!latestByContext.has(row.context)) {
				latestByContext.set(row.context, row);
			}
		}

		const latest = [...latestByContext.values()];
		let combinedState = "pending";
		if (latest.some((s) => s.state === "failure" || s.state === "error")) {
			combinedState = "failure";
		} else if (latest.length > 0 && latest.every((s) => s.state === "success")) {
			combinedState = "success";
		}

		return `{"state":${JSON.stringify(combinedState)},"sha":${JSON.stringify(sha)},"total_count":${latest.length},"statuses":[${latest.map((r) => r.payloadJson).join(",")}]}`;
	}

	async listDeployments(opts: {
		environment?: string;
		ref?: string;
		sha?: string;
		offset: number;
		limit: number;
	}): Promise<{ totalCount: number; itemsJson: string[] }> {
		const rows = this.db
			.select()
			.from(schema.deployments)
			.orderBy(desc(schema.deployments.createdAt))
			.all();

		const filtered = rows.filter((r) => {
			if (opts.environment && r.environment !== opts.environment) return false;
			if (opts.ref && r.ref !== opts.ref) return false;
			if (opts.sha && r.sha !== opts.sha) return false;
			return true;
		});

		const page = filtered.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: filtered.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async getStatus(): Promise<RepoCiStatusSnapshot | null> {
		const state = this.readState();
		if (!state) {
			return null;
		}
		const countOf = (table: SQLiteTable): number =>
			this.db
				.select({ c: sql<number>`count(*)` })
				.from(table)
				.get()?.c ?? 0;

		return {
			installationId: state.installationId,
			repoId: state.repoId,
			fullName: state.fullName,
			lastWebhookAt: state.lastWebhookAt,
			lastPrunedAt: state.lastPrunedAt,
			backfillStatus: state.backfillStatus,
			backfill: this.sync.progress(),
			lastReconciledAt: state.lastReconciledAt,
			nextAlarmAt: await this.ctx.storage.getAlarm(),
			rateLimitRemaining: state.rateLimitRemaining,
			rateLimitResetAt: state.rateLimitResetAt,
			rateLimitPausedUntil: state.rateLimitPausedUntil,
			counts: {
				checkSuites: countOf(schema.checkSuites),
				checkRuns: countOf(schema.checkRuns),
				workflowRuns: countOf(schema.workflowRuns),
				workflowJobs: countOf(schema.workflowJobs),
				commitStatuses: countOf(schema.commitStatuses),
				deployments: countOf(schema.deployments),
			},
		};
	}

	/** Starts, resumes or hastens background sync of recent CI history; idempotent. */
	async startSync(identity: InstalledRepo, delayMs = 1_000): Promise<{ scheduledAt: number }> {
		this.ensureCiState(identity.installationId, identity.repoId, identity.fullName);
		this.sync.requestRun();
		const scheduledAt = Date.now() + Math.max(0, delayMs);
		await this.ctx.storage.setAlarm(scheduledAt);
		return { scheduledAt };
	}

	/** Ends background sync when the App loses access; retention pruning carries on. */
	async stopSync(): Promise<void> {
		this.sync.stop();
		await this.ctx.storage.setAlarm(Date.now() + PRUNE_INTERVAL_MS);
	}

	/** Retention pruning and background sync share the object's single alarm. */
	async alarm(): Promise<void> {
		const now = Date.now();
		let nextPrune = (this.readState()?.lastPrunedAt ?? 0) + PRUNE_INTERVAL_MS;
		if (nextPrune <= now) {
			this.prune(now);
			nextPrune = now + PRUNE_INTERVAL_MS;
		}
		const nextSync = await this.sync.tick();
		await this.ctx.storage.setAlarm(Math.min(nextPrune, nextSync ?? nextPrune));
	}

	private prune(now: number): void {
		const cutoffIso = new Date(now - CI_RETENTION_MS).toISOString();

		this.db.delete(schema.checkRuns).where(lt(schema.checkRuns.updatedAt, cutoffIso)).run();
		this.db.delete(schema.checkSuites).where(lt(schema.checkSuites.updatedAt, cutoffIso)).run();
		this.db.delete(schema.workflowJobs).where(lt(schema.workflowJobs.updatedAt, cutoffIso)).run();
		this.db.delete(schema.workflowRuns).where(lt(schema.workflowRuns.updatedAt, cutoffIso)).run();
		this.db
			.delete(schema.commitStatuses)
			.where(lt(schema.commitStatuses.updatedAt, cutoffIso))
			.run();
		this.db.delete(schema.deployments).where(lt(schema.deployments.updatedAt, cutoffIso)).run();
		this.db
			.delete(schema.ciWebhookDeliveries)
			.where(lt(schema.ciWebhookDeliveries.receivedAt, now - CI_RETENTION_MS))
			.run();

		this.patchState({ lastPrunedAt: now });
	}
}
