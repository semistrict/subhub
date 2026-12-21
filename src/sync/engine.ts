import { and, eq, lt } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { syncPages } from "../db/sync.schema.ts";
import { gunzip, gzip } from "../lib/compression.ts";
import { parseLinkHeader } from "../lib/pagination.ts";
import { deterministicJitterMs } from "../lib/rate-limit.ts";
import type { SyncPhaseProgress, SyncProgress, SyncStatus } from "../types.ts";
import type { RepoUpstream, SyncState, SyncStateStore } from "./repo-upstream.ts";

export const RECONCILE_INTERVAL_MS = 15 * 60_000;
/** Bounds one alarm's subrequests, CPU and memory; large repositories simply take more alarms. */
export const MAX_REQUESTS_PER_TICK = 10;

const NEXT_TICK_DELAY_MS = 1_000;
const RECONCILE_JITTER_MS = 60_000;
const RETRY_BASE_MS = 30_000;
const MAX_FAILURES_PER_PAGE = 8;
/** SQLite rows are limited to 2 MB, including the other columns. */
const MAX_STORED_BODY_BYTES = 1_900_000;

/** GitHub's answers for a resource that is missing, disabled, empty or not granted to the App. */
const UNAVAILABLE_STATUSES = new Set([403, 404, 409, 410, 422, 451]);

export interface PhasePlan {
	/** First page of every listing the phase walks, in order. */
	paths: string[];
	/** Store page bodies and revalidate them with `If-None-Match` on later passes. */
	conditional: boolean;
	/** Where the next pass resumes from, unless a page reports something newer. */
	watermark?: string | null;
}

export interface SyncPage {
	path: string;
	body: unknown;
	/** When the request left; local rows written after this are fresher than the page. */
	requestedAt: number;
	since: string | null;
}

export interface PageOutcome {
	items: number;
	/** Newest `updated_at` on the page. */
	newest?: string | null;
	/** Everything after this page was already replicated by an earlier pass. */
	reachedKnown?: boolean;
}

export interface SyncPhase {
	name: string;
	/** Without this resource the rest of the pass is pointless. */
	required?: boolean;
	/** `since` is the watermark of the last pass that completed this phase, or `null`. */
	plan(ctx: { repoPath: string; since: string | null; now: number }): PhasePlan;
	ingest(page: SyncPage): PageOutcome;
	/** Runs only once every page was seen, so rows not touched since `startedAt` are gone upstream. */
	finish?(startedAt: number): void;
}

interface ActivePhase {
	queue: string[];
	conditional: boolean;
	since: string | null;
	watermark: string | null;
	startedAt: number;
}

interface FetchedPage {
	path: string;
	requestedAt: number;
	body: string;
	link: string | null;
	notModified: boolean;
	/** What to keep for revalidation, unless GitHub just confirmed the copy already stored. */
	copy: { etag: string; bodyGzip: Uint8Array<ArrayBuffer> } | null;
}

interface SyncCursor {
	version: 1;
	mode: "backfill" | "reconcile";
	startedAt: number;
	completedAt: number | null;
	phaseIndex: number;
	active: ActivePhase | null;
	progress: SyncPhaseProgress[];
	watermarks: Record<string, string>;
	/** Consecutive failures of, and refusals to serve, the page at the head of the queue. */
	failures: number;
	throttles: number;
	lastError: string | null;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function newer(a: string | null, b: string | null | undefined): string | null {
	return b && (a === null || b > a) ? b : a;
}

/**
 * Walks an ordered list of phases, one GitHub page at a time. The cursor and the rows of a page are
 * committed in one transaction, so an evicted object resumes at the exact page it had reached.
 */
export class SyncEngine {
	constructor(
		private readonly storage: DurableObjectStorage,
		// oxlint-disable-next-line typescript/no-explicit-any -- each Durable Object has its own schema
		private readonly db: DrizzleSqliteDODatabase<any>,
		private readonly store: SyncStateStore,
		private readonly upstream: RepoUpstream,
		private readonly phases: SyncPhase[],
		private readonly jitterKey: string,
	) {}

	/** Marks a pass as wanted. A pass already in progress continues from its cursor. */
	requestRun(): void {
		this.store.patch({ backfillStatus: "scheduled" });
	}

	stop(): void {
		this.store.patch({
			backfillStatus: "stopped",
			cachedToken: null,
			cachedTokenExpiresAt: null,
		});
	}

	isEnabled(): boolean {
		const status = this.store.read()?.backfillStatus;
		return status !== undefined && status !== "idle" && status !== "stopped";
	}

	progress(): SyncProgress | null {
		const cursor = this.readCursor(this.store.read());
		if (!cursor) {
			return null;
		}
		return {
			mode: cursor.mode,
			startedAt: cursor.startedAt,
			completedAt: cursor.completedAt,
			currentPhase:
				cursor.completedAt === null ? (cursor.progress[cursor.phaseIndex]?.name ?? null) : null,
			phasesCompleted: cursor.phaseIndex,
			phasesTotal: cursor.progress.length,
			phases: cursor.progress,
			consecutiveFailures: cursor.failures,
			lastError: cursor.lastError,
		};
	}

	/** Runs one bounded slice of work and returns when the next is due, or `null` when stopped. */
	async tick(): Promise<number | null> {
		const state = this.store.read();
		if (!state || !this.isEnabled()) {
			return null;
		}
		const paused = this.pausedUntil();
		if (paused !== null) {
			return this.rest("rate_limited", paused);
		}

		const cursor = this.resumeOrBegin(state);
		try {
			const token = await this.upstream.getToken();
			if (!this.isEnabled()) {
				return null;
			}
			if (!token) {
				return this.rest("awaiting_credentials", this.nextReconcileAt());
			}
			this.store.patch({ backfillStatus: "syncing" });
			return await this.advance(cursor, state, token);
		} catch (error) {
			return this.isEnabled() ? this.recordFailure(cursor, errorMessage(error)) : null;
		}
	}

	private async advance(
		cursor: SyncCursor,
		state: SyncState,
		token: string,
	): Promise<number | null> {
		let requests = 0;
		while (cursor.phaseIndex < this.phases.length) {
			const phase = this.phases[cursor.phaseIndex]!;
			const active = cursor.active ?? this.beginPhase(cursor, phase, state);
			const path = active.queue[0];
			if (path === undefined) {
				this.finishPhase(cursor, phase, active);
				continue;
			}
			if (requests >= MAX_REQUESTS_PER_TICK) {
				return Date.now() + NEXT_TICK_DELAY_MS;
			}
			requests += 1;

			const stored = active.conditional ? this.readPage(path) : undefined;
			const requestedAt = Date.now();
			const response = await this.upstream.get(path, {
				token,
				etag: stored?.etag ?? null,
				priorThrottles: cursor.throttles,
			});
			const page: FetchedPage = {
				path,
				requestedAt,
				notModified: response.notModified,
				body: response.notModified && stored ? await gunzip(stored.bodyGzip) : response.body,
				link: (response.notModified ? stored?.link : response.headers.link) ?? null,
				copy:
					active.conditional && response.ok && response.etag
						? { etag: response.etag, bodyGzip: await gzip(response.body) }
						: null,
			};
			if (!this.isEnabled()) {
				return null;
			}

			if (response.rateLimit.limited) {
				cursor.throttles += 1;
				cursor.lastError = `GitHub rate limited ${path} (${response.status})`;
				this.saveCursor(cursor);
				return this.rest("rate_limited", this.pausedUntil() ?? this.nextReconcileAt());
			}
			if (response.status === 401) {
				this.upstream.forgetToken();
				cursor.lastError = `GitHub rejected the installation token for ${path}`;
				this.saveCursor(cursor);
				return this.rest("awaiting_credentials", this.nextReconcileAt());
			}
			if (UNAVAILABLE_STATUSES.has(response.status)) {
				const reason = `GitHub answered ${response.status} for ${path}`;
				if (phase.required) {
					return this.abandonPass(cursor, reason);
				}
				// A 403 withholds the whole resource type; the others concern this listing alone.
				this.skipListing(cursor, active, reason, response.status === 403);
			} else if (response.ok || (response.notModified && stored)) {
				this.commitPage(cursor, phase, active, page);
			} else {
				throw new Error(`GitHub answered ${response.status} for ${path}`);
			}

			const paused = this.pausedUntil();
			if (paused !== null) {
				return this.rest("rate_limited", paused);
			}
		}
		return this.finishPass(cursor);
	}

	private resumeOrBegin(state: SyncState): SyncCursor {
		const previous = this.readCursor(state);
		if (previous?.completedAt === null && this.matchesPhases(previous)) {
			return previous;
		}
		const cursor: SyncCursor = {
			version: 1,
			mode: state.lastReconciledAt === null ? "backfill" : "reconcile",
			startedAt: Date.now(),
			completedAt: null,
			phaseIndex: 0,
			active: null,
			progress: this.phases.map(({ name }) => ({
				name,
				status: "pending",
				pages: 0,
				notModifiedPages: 0,
				totalPages: null,
				items: 0,
				skippedListings: 0,
				error: null,
			})),
			watermarks: previous?.watermarks ?? {},
			failures: 0,
			throttles: 0,
			lastError: null,
		};
		this.saveCursor(cursor);
		return cursor;
	}

	/** A deployment may change the phase list, which a cursor's index is only valid against. */
	private matchesPhases(cursor: SyncCursor): boolean {
		return (
			cursor.progress.length === this.phases.length &&
			cursor.progress.every(({ name }, i) => name === this.phases[i]!.name)
		);
	}

	private beginPhase(cursor: SyncCursor, phase: SyncPhase, state: SyncState): ActivePhase {
		const since = cursor.watermarks[phase.name] ?? null;
		const now = Date.now();
		const plan = phase.plan({ repoPath: `/repos/${state.fullName}`, since, now });
		const active: ActivePhase = {
			queue: plan.paths,
			conditional: plan.conditional,
			since,
			watermark: newer(since, plan.watermark),
			startedAt: now,
		};
		cursor.active = active;
		cursor.progress[cursor.phaseIndex]!.status = "running";
		this.saveCursor(cursor);
		return active;
	}

	private commitPage(
		cursor: SyncCursor,
		phase: SyncPhase,
		active: ActivePhase,
		page: FetchedPage,
	): void {
		const { path, requestedAt } = page;
		const links = parseLinkHeader(page.link);
		const next = links.next ? this.upstream.toPath(links.next) : null;
		const body: unknown = JSON.parse(page.body);
		// Work on a copy: if the transaction rolls back, the caller's cursor must still match storage.
		const draft = structuredClone({ active, progress: cursor.progress[cursor.phaseIndex]! });

		this.storage.transactionSync(() => {
			const outcome = phase.ingest({ path, body, requestedAt, since: active.since });
			if (active.conditional) {
				this.storePage(phase.name, page);
			}
			draft.active.watermark = newer(draft.active.watermark, outcome.newest);
			if (next !== null && !outcome.reachedKnown) {
				draft.active.queue[0] = next;
			} else {
				draft.active.queue.shift();
			}
			draft.progress.pages += 1;
			draft.progress.items += outcome.items;
			if (page.notModified) {
				draft.progress.notModifiedPages += 1;
			}
			const lastPage = links.last ? new URL(links.last).searchParams.get("page") : null;
			if (lastPage !== null) {
				draft.progress.totalPages = Number(lastPage);
			}
			const progress = [...cursor.progress];
			progress[cursor.phaseIndex] = draft.progress;
			this.saveCursor({
				...cursor,
				active: draft.active,
				progress,
				failures: 0,
				throttles: 0,
				lastError: null,
			});
		});

		cursor.active = draft.active;
		cursor.progress[cursor.phaseIndex] = draft.progress;
		cursor.failures = 0;
		cursor.throttles = 0;
		cursor.lastError = null;
	}

	private skipListing(
		cursor: SyncCursor,
		active: ActivePhase,
		reason: string,
		wholePhase: boolean,
	): void {
		const progress = cursor.progress[cursor.phaseIndex]!;
		progress.skippedListings += wholePhase ? active.queue.length : 1;
		progress.error = reason;
		active.queue = wholePhase ? [] : active.queue.slice(1);
		cursor.failures = 0;
		cursor.throttles = 0;
		this.saveCursor(cursor);
	}

	private finishPhase(cursor: SyncCursor, phase: SyncPhase, active: ActivePhase): void {
		const progress = cursor.progress[cursor.phaseIndex]!;
		const complete = progress.skippedListings === 0;
		progress.status = complete || progress.pages > 0 ? "done" : "skipped";
		cursor.phaseIndex += 1;
		cursor.active = null;
		// An incomplete phase keeps its old watermark, so the next pass covers the gap again.
		if (complete && active.watermark !== null) {
			cursor.watermarks[phase.name] = active.watermark;
		}
		this.storage.transactionSync(() => {
			if (complete) {
				phase.finish?.(active.startedAt);
				this.db
					.delete(syncPages)
					.where(and(eq(syncPages.phase, phase.name), lt(syncPages.fetchedAt, active.startedAt)))
					.run();
			}
			this.saveCursor(cursor);
		});
	}

	private finishPass(cursor: SyncCursor): number {
		cursor.completedAt = Date.now();
		this.saveCursor(cursor);
		this.store.patch({ lastReconciledAt: cursor.completedAt });
		return this.rest("synced", this.nextReconcileAt());
	}

	/** Ends the pass without counting it as a reconciliation; the next one starts over. */
	private abandonPass(cursor: SyncCursor, reason: string): number {
		const progress = cursor.progress[cursor.phaseIndex]!;
		progress.status = "skipped";
		progress.error = reason;
		cursor.lastError = reason;
		cursor.active = null;
		cursor.completedAt = Date.now();
		this.saveCursor(cursor);
		return this.rest("failed", this.nextReconcileAt());
	}

	private recordFailure(cursor: SyncCursor, reason: string): number {
		cursor.failures += 1;
		cursor.lastError = reason;
		if (cursor.failures >= MAX_FAILURES_PER_PAGE && cursor.active?.queue.length) {
			if (this.phases[cursor.phaseIndex]?.required) {
				return this.abandonPass(cursor, reason);
			}
			this.skipListing(cursor, cursor.active, reason, false);
			return this.rest("retrying", Date.now() + NEXT_TICK_DELAY_MS);
		}
		this.saveCursor(cursor);
		const delay = Math.min(RETRY_BASE_MS * 2 ** (cursor.failures - 1), RECONCILE_INTERVAL_MS);
		return this.rest(
			"retrying",
			Date.now() + delay + deterministicJitterMs(this.jitterKey, RETRY_BASE_MS),
		);
	}

	private rest(status: SyncStatus, until: number): number {
		this.store.patch({ backfillStatus: status });
		return until;
	}

	private pausedUntil(): number | null {
		const until = this.store.read()?.rateLimitPausedUntil ?? null;
		return until !== null && until > Date.now() ? until : null;
	}

	private nextReconcileAt(): number {
		return (
			Date.now() +
			RECONCILE_INTERVAL_MS +
			deterministicJitterMs(this.jitterKey, RECONCILE_JITTER_MS)
		);
	}

	private readCursor(state: SyncState | null): SyncCursor | null {
		return state?.backfillCursorJson ? (JSON.parse(state.backfillCursorJson) as SyncCursor) : null;
	}

	private saveCursor(cursor: SyncCursor): void {
		this.store.patch({ backfillCursorJson: JSON.stringify(cursor) });
	}

	private readPage(path: string): typeof syncPages.$inferSelect | undefined {
		return this.db.select().from(syncPages).where(eq(syncPages.path, path)).get();
	}

	private storePage(phase: string, page: FetchedPage): void {
		const { path, requestedAt: fetchedAt, link, copy } = page;
		if (page.notModified) {
			this.db.update(syncPages).set({ fetchedAt }).where(eq(syncPages.path, path)).run();
			return;
		}
		if (!copy || copy.bodyGzip.byteLength > MAX_STORED_BODY_BYTES) {
			this.db.delete(syncPages).where(eq(syncPages.path, path)).run();
			return;
		}
		const values = { phase, link, fetchedAt, ...copy };
		this.db
			.insert(syncPages)
			.values({ path, ...values })
			.onConflictDoUpdate({ target: syncPages.path, set: values })
			.run();
	}
}
