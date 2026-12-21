import { eq } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import * as schema from "../db/repo.schema.ts";
import { type GitMirrorSyncResult, syncGitMirror } from "../lib/git-mirror-sync.ts";
import { type GitRefListing, type GitRemote, PackTooLargeError } from "../lib/git-protocol.ts";
import type { GitMirrorSnapshot } from "../types.ts";

const IMPORT_POLL_MS = 10_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;
const MAX_ATTEMPTS = 10;
/** A run that outlives this was lost (alarms are limited to 15 minutes), so it may start again. */
const RUN_LEASE_MS = 16 * 60_000;

type MirrorRow = typeof schema.gitMirror.$inferSelect;

/**
 * Durable state machine for one repository's Artifacts mirror.
 *
 * Callers record intent with `request` or `requestRemoval`, and the owning Durable Object calls
 * `run` from its alarm once `dueAt` passes. Alarms never overlap, so neither do runs; intent
 * recorded during a run is kept and triggers another one.
 */
export class GitMirrorTracker {
	private readonly db: DrizzleSqliteDODatabase<typeof schema>;
	private readonly artifacts: Artifacts | undefined;

	constructor(db: DrizzleSqliteDODatabase<typeof schema>, artifacts: Artifacts | undefined) {
		this.db = db;
		this.artifacts = artifacts;
	}

	private row(): MirrorRow | undefined {
		return this.db.select().from(schema.gitMirror).where(eq(schema.gitMirror.id, 1)).get();
	}

	private update(changes: Partial<Omit<MirrorRow, "id" | "updatedAt">>): void {
		this.db
			.update(schema.gitMirror)
			.set({ ...changes, updatedAt: Date.now() })
			.where(eq(schema.gitMirror.id, 1))
			.run();
	}

	get dueAt(): number | null {
		return this.row()?.dueAt ?? null;
	}

	/**
	 * Asks for a sync after `delayMs`. A repository too large to push stays as it is unless `force`
	 * is set, because retrying on every push would download the same oversized pack each time.
	 */
	request(delayMs: number, opts?: { force?: boolean }): void {
		if (!this.artifacts) {
			return;
		}
		const now = Date.now();
		const current = this.row();
		if (current?.status === "too_large" && !opts?.force) {
			return;
		}
		const intent = {
			status: current?.status === "ready" ? ("ready" as const) : ("pending" as const),
			requestedAt: now,
			dueAt: now + delayMs,
			attempts: 0,
			updatedAt: now,
		};
		this.db
			.insert(schema.gitMirror)
			.values({ id: 1, ...intent })
			.onConflictDoUpdate({ target: schema.gitMirror.id, set: intent })
			.run();
	}

	requestRemoval(): void {
		const now = Date.now();
		this.update({ status: "removing", requestedAt: now, dueAt: now, attempts: 0 });
	}

	/** Performs the recorded intent. Failures are recorded for retry, never thrown. */
	async run(params: {
		name: string;
		loadSource: () => Promise<GitRemote>;
		onSynced: (source: GitRefListing, startedAt: number) => void;
	}): Promise<void> {
		const { artifacts } = this;
		const row = this.row();
		if (!row || !artifacts) {
			return;
		}
		const startedAt = Date.now();
		this.update({ dueAt: startedAt + RUN_LEASE_MS });
		try {
			if (row.status === "removing") {
				await artifacts.delete(params.name);
				if (!this.wasRequestedSince(startedAt)) {
					this.db.delete(schema.gitMirror).run();
				}
				return;
			}
			this.update({ status: "syncing" });
			const source = await params.loadSource();
			const result = await syncGitMirror({ artifacts, name: params.name, source });
			if (result.state === "synced") {
				params.onSynced(result.source, startedAt);
			}
			this.recordResult(result, startedAt);
		} catch (error) {
			this.recordFailure(error, row.status, startedAt);
		}
	}

	/** Newer intent owns `status` and `dueAt`, so a finishing run must leave both alone. */
	private wasRequestedSince(startedAt: number): boolean {
		return (this.row()?.requestedAt ?? 0) >= startedAt;
	}

	private recordResult(result: GitMirrorSyncResult, startedAt: number): void {
		const superseded = this.wasRequestedSince(startedAt);
		if (result.state === "importing") {
			if (!superseded) {
				this.update({ status: "importing", dueAt: Date.now() + IMPORT_POLL_MS });
			}
			return;
		}
		const { defaultBranch, refs } = result.source;
		this.update({
			lastSyncedSha: refs.get(`refs/heads/${defaultBranch}`)?.sha ?? null,
			lastSyncedAt: Date.now(),
			lastError: null,
			...(superseded ? {} : { status: "ready", dueAt: null, attempts: 0 }),
		});
	}

	private recordFailure(error: unknown, intent: schema.GitMirrorStatus, startedAt: number): void {
		const lastError = error instanceof Error ? error.message : String(error);
		console.warn("Git mirror run failed", { intent, error: lastError });
		if (this.wasRequestedSince(startedAt)) {
			this.update({ lastError });
			return;
		}
		if (error instanceof PackTooLargeError) {
			this.update({ status: "too_large", dueAt: null, lastError });
			return;
		}
		const attempts = (this.row()?.attempts ?? 0) + 1;
		const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
		this.update({
			status: intent === "removing" ? "removing" : "failed",
			dueAt: attempts < MAX_ATTEMPTS ? Date.now() + delay : null,
			attempts,
			lastError,
		});
	}

	snapshot(currentSha: string | null): GitMirrorSnapshot | null {
		const row = this.row();
		return row
			? {
					status: row.status,
					lastSyncedSha: row.lastSyncedSha,
					lastSyncedAt: row.lastSyncedAt,
					stale: row.lastSyncedSha !== currentSha,
					attempts: row.attempts,
					nextAttemptAt: row.dueAt,
					lastError: row.lastError,
				}
			: null;
	}
}
