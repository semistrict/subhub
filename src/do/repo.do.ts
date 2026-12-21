import { DurableObject } from "cloudflare:workers";
import { asc, desc, eq, like, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import repoMigrations from "../../drizzle/repo/migrations.js";
import * as schema from "../db/repo.schema.ts";
import { RepoRows } from "../db/repo.rows.ts";
import { artifactRepoName } from "../lib/git-mirror.ts";
import { basicAuthorization, type GitRefListing } from "../lib/git-protocol.ts";
import { type AnyRecord, asNumber, asRecord, asString } from "../lib/json.ts";
import { normalizeRepositoryPayload } from "../lib/github.ts";
import type { GitHubRateLimitInfo } from "../lib/rate-limit.ts";
import { pickSharedIssueFields, resolveWriteThrough } from "../lib/write-through.ts";
import { SyncEngine } from "../sync/engine.ts";
import { repoPhases } from "../sync/repo-phases.ts";
import { RepoUpstream, type SyncStateStore } from "../sync/repo-upstream.ts";
import type {
	CachedHttpResponse,
	GitMirrorSnapshot,
	GitRefObject,
	InstalledRepo,
	RepoStatusSnapshot,
	WebhookAck,
} from "../types.ts";
import { GitMirrorTracker } from "./git-mirror-tracker.ts";

/** Lets a burst of pushes share one mirror sync. */
const PUSH_SYNC_DELAY_MS = 1_000;

export class RepoDO extends DurableObject<Env> {
	private readonly db: DrizzleSqliteDODatabase<typeof schema>;
	private readonly rows: RepoRows;
	private readonly upstream: RepoUpstream;
	private readonly sync: SyncEngine;
	private readonly gitMirror: GitMirrorTracker;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.db = drizzle(ctx.storage, { schema });
		void ctx.blockConcurrencyWhile(async () => {
			await migrate(this.db, repoMigrations);
		});
		this.rows = new RepoRows(this.db);
		this.gitMirror = new GitMirrorTracker(this.db, env.ARTIFACTS);

		const state: SyncStateStore = {
			read: () => this.readState() ?? null,
			patch: (values) => this.patchState(values),
		};
		const jitterKey = ctx.id.toString();
		this.upstream = new RepoUpstream(env.GITHUB_API_ORIGIN, state, jitterKey);
		this.sync = new SyncEngine(
			ctx.storage,
			this.db,
			state,
			this.upstream,
			repoPhases(this.rows, (repo) => this.applyRepoMetadata(repo)),
			jitterKey,
		);
	}

	private readState(): typeof schema.repoState.$inferSelect | undefined {
		return this.db.select().from(schema.repoState).where(eq(schema.repoState.id, 1)).get();
	}

	private patchState(values: Partial<typeof schema.repoState.$inferInsert>): void {
		this.db
			.update(schema.repoState)
			.set({ ...values, updatedAt: Date.now() })
			.where(eq(schema.repoState.id, 1))
			.run();
	}

	private applyRepoMetadata(repo: AnyRecord): void {
		const identity = {
			owner: asString(asRecord(repo.owner)?.login)?.toLowerCase(),
			name: asString(repo.name)?.toLowerCase(),
			fullName: asString(repo.full_name)?.toLowerCase(),
			defaultBranch: asString(repo.default_branch) ?? undefined,
		};
		this.patchState({ ...identity, payloadJson: JSON.stringify(repo) });
	}

	async ensureInitialized(params: InstalledRepo & { payloadJson?: string | null }): Promise<void> {
		const now = Date.now();
		const existing = this.readState();

		if (!existing) {
			this.db
				.insert(schema.repoState)
				.values({
					id: 1,
					installationId: params.installationId,
					repoId: params.repoId,
					owner: params.owner.toLowerCase(),
					name: params.name.toLowerCase(),
					fullName: params.fullName.toLowerCase(),
					defaultBranch: params.defaultBranch ?? null,
					payloadJson: params.payloadJson ?? null,
					updatedAt: now,
				})
				.run();
			return;
		}

		this.db
			.update(schema.repoState)
			.set({
				owner: params.owner.toLowerCase(),
				name: params.name.toLowerCase(),
				fullName: params.fullName.toLowerCase(),
				defaultBranch: params.defaultBranch ?? existing.defaultBranch,
				payloadJson: params.payloadJson ?? existing.payloadJson,
				updatedAt: now,
			})
			.where(eq(schema.repoState.id, 1))
			.run();
	}

	async getRepoJson(): Promise<string | null> {
		return this.readState()?.payloadJson ?? null;
	}

	async ingestWebhook(deliveryId: string, event: string, payloadJson: string): Promise<WebhookAck> {
		const payload = asRecord(JSON.parse(payloadJson));
		if (!payload) {
			return { accepted: false, duplicate: false, event };
		}
		const action = asString(payload.action) ?? undefined;
		const existing = this.db
			.select({ deliveryId: schema.repoWebhookDeliveries.deliveryId })
			.from(schema.repoWebhookDeliveries)
			.where(eq(schema.repoWebhookDeliveries.deliveryId, deliveryId))
			.get();

		if (existing) {
			return { accepted: true, duplicate: true, event, action };
		}

		const now = Date.now();
		this.db
			.insert(schema.repoWebhookDeliveries)
			.values({ deliveryId, event, action: action ?? null, receivedAt: now })
			.run();

		const repoObj = asRecord(payload.repository);
		const installationObj = asRecord(payload.installation);
		const installationId = asNumber(installationObj?.id);
		if (repoObj && installationId !== null) {
			const repoId = asNumber(repoObj.id);
			const fullName = asString(repoObj.full_name);
			const name = asString(repoObj.name);
			const owner = asString(asRecord(repoObj.owner)?.login);
			if (repoId !== null && fullName && name && owner) {
				await this.ensureInitialized({
					installationId,
					repoId,
					owner,
					name,
					fullName,
					defaultBranch: asString(repoObj.default_branch),
					payloadJson: JSON.stringify(normalizeRepositoryPayload(repoObj)),
				});
			}
		}

		if (event === "issues") {
			const issue = asRecord(payload.issue);
			if (issue) {
				const num = asNumber(issue.number);
				if (action === "deleted" && num !== null) {
					this.db.delete(schema.issues).where(eq(schema.issues.number, num)).run();
					this.db
						.delete(schema.issueComments)
						.where(eq(schema.issueComments.issueNumber, num))
						.run();
				} else {
					this.rows.upsertIssue(issue);
				}
			}
		} else if (event === "issue_comment") {
			const issue = asRecord(payload.issue);
			const comment = asRecord(payload.comment);
			const issueNumber = asNumber(issue?.number);
			if (issue) {
				this.rows.upsertIssue(issue);
			}
			if (comment && issueNumber !== null) {
				const commentId = asNumber(comment.id);
				if (action === "deleted" && commentId !== null) {
					this.deleteIssueComment(commentId);
				} else {
					this.rows.upsertIssueComment(issueNumber, comment);
				}
			}
		} else if (event === "pull_request") {
			const pr = asRecord(payload.pull_request);
			if (pr) {
				this.rows.upsertPullRequest(pr);
			}
		} else if (event === "pull_request_review") {
			const pr = asRecord(payload.pull_request);
			const review = asRecord(payload.review);
			const prNumber = asNumber(pr?.number);
			if (pr) {
				this.rows.upsertPullRequest(pr);
			}
			if (review && prNumber !== null) {
				this.rows.upsertPrReview(prNumber, review);
			}
		} else if (event === "pull_request_review_comment") {
			const pr = asRecord(payload.pull_request);
			const comment = asRecord(payload.comment);
			const prNumber = asNumber(pr?.number);
			if (comment && prNumber !== null) {
				const commentId = asNumber(comment.id);
				if (action === "deleted" && commentId !== null) {
					this.deletePrReviewComment(commentId);
				} else {
					this.rows.upsertPrReviewComment(prNumber, comment);
				}
			}
		} else if (event === "label") {
			const label = asRecord(payload.label);
			if (label) {
				const name = asString(label.name);
				if (action === "deleted" && name) {
					this.deleteLabel(name);
				} else {
					const changes = asRecord(payload.changes);
					const oldName = asString(asRecord(changes?.name)?.from);
					if (action === "edited" && oldName && oldName !== name) {
						this.deleteLabel(oldName);
					}
					this.rows.upsertLabel(label);
				}
			}
		} else if (event === "release") {
			const release = asRecord(payload.release);
			if (release) {
				const releaseId = asNumber(release.id);
				if (action === "deleted" && releaseId !== null) {
					this.deleteRelease(releaseId);
				} else {
					this.rows.upsertRelease(release);
				}
			}
		} else if (event === "push") {
			const ref = asString(payload.ref);
			const after = asString(payload.after);
			if (ref && after) {
				if (payload.deleted === true || /^0{40}$/.test(after)) {
					this.deleteRef(ref);
				} else {
					this.rows.upsertRef(ref, after);
				}
				this.db.delete(schema.httpCache).where(like(schema.httpCache.cacheKey, "/contents%")).run();
				this.db.delete(schema.httpCache).where(like(schema.httpCache.cacheKey, "/commits%")).run();
				this.db.delete(schema.httpCache).where(like(schema.httpCache.cacheKey, "/compare%")).run();
				this.gitMirror.request(PUSH_SYNC_DELAY_MS);
			}
		} else if (event === "repository") {
			if (action === "deleted") {
				this.gitMirror.requestRemoval();
			}
		} else if (event === "delete") {
			const refType = asString(payload.ref_type);
			const refName = asString(payload.ref);
			if (refType && refName) {
				const fullRef = refType === "tag" ? `refs/tags/${refName}` : `refs/heads/${refName}`;
				this.deleteRef(fullRef);
			}
		}

		this.db
			.update(schema.repoState)
			.set({ lastWebhookAt: now, updatedAt: now })
			.where(eq(schema.repoState.id, 1))
			.run();
		await this.armAlarm();

		return { accepted: true, duplicate: false, event, action };
	}

	/** Overlays `fields` on a stored PR, if there is one, leaving `updated_at` alone unless given. */
	private patchPullRequest(number: number, fields: AnyRecord): void {
		const row = this.db
			.select({ payloadJson: schema.pullRequests.payloadJson })
			.from(schema.pullRequests)
			.where(eq(schema.pullRequests.number, number))
			.get();
		if (row) {
			const stored = JSON.parse(row.payloadJson) as AnyRecord;
			const patched = { ...stored, ...fields };
			if (!("merged" in stored)) {
				delete patched.merged; // Its absence marks the listing form; see `getPullRequest`.
			}
			this.rows.upsertPullRequest(patched);
		}
	}

	private applyIssueMutation(issue: AnyRecord): void {
		const number = asNumber(issue.number);
		if (issue.pull_request && number !== null) {
			this.patchPullRequest(number, pickSharedIssueFields(issue));
		}
		this.rows.upsertIssue(issue);
	}

	private deleteLabel(name: string): void {
		// GitHub label names are case-insensitive
		this.db
			.delete(schema.labels)
			.where(sql`lower(${schema.labels.name}) = ${name.toLowerCase()}`)
			.run();
	}

	private deleteIssueComment(commentId: number): void {
		this.db.delete(schema.issueComments).where(eq(schema.issueComments.commentId, commentId)).run();
	}

	private deletePrReviewComment(commentId: number): void {
		this.db
			.delete(schema.prReviewComments)
			.where(eq(schema.prReviewComments.commentId, commentId))
			.run();
	}

	private deleteRelease(releaseId: number): void {
		this.db.delete(schema.releases).where(eq(schema.releases.releaseId, releaseId)).run();
	}

	private deleteRef(ref: string): void {
		this.db.delete(schema.gitRefs).where(eq(schema.gitRefs.ref, ref)).run();
	}

	/** Eagerly mirrors a mutation upstream accepted, so the caller can read its own write. */
	async applyWriteThrough(
		method: string,
		repoRelativePath: string,
		responseBody: string,
	): Promise<void> {
		const effect = resolveWriteThrough(method, repoRelativePath, responseBody);
		if (!effect) {
			return;
		}
		switch (effect.kind) {
			case "upsert-issue":
				return this.applyIssueMutation(effect.issue);
			case "patch-issue": {
				const stored = await this.getIssueJson(effect.number);
				if (stored) {
					this.applyIssueMutation({ ...(JSON.parse(stored) as AnyRecord), ...effect.fields });
				}
				return;
			}
			case "upsert-issue-comment":
				return this.rows.upsertIssueComment(effect.issueNumber, effect.comment);
			case "delete-issue-comment":
				return this.deleteIssueComment(effect.commentId);
			case "upsert-pull":
				return this.rows.upsertPullRequest(effect.pull);
			case "patch-pull":
				return this.patchPullRequest(effect.number, effect.fields);
			case "upsert-review":
				return this.rows.upsertPrReview(effect.prNumber, effect.review);
			case "delete-review":
				this.db
					.delete(schema.prReviews)
					.where(eq(schema.prReviews.reviewId, effect.reviewId))
					.run();
				return;
			case "upsert-review-comment":
				return this.rows.upsertPrReviewComment(effect.prNumber, effect.comment);
			case "delete-review-comment":
				return this.deletePrReviewComment(effect.commentId);
			case "upsert-label":
				if (effect.previousName) {
					this.deleteLabel(effect.previousName);
				}
				return this.rows.upsertLabel(effect.label);
			case "delete-label":
				return this.deleteLabel(effect.name);
			case "upsert-release":
				return this.rows.upsertRelease(effect.release);
			case "delete-release":
				return this.deleteRelease(effect.releaseId);
			case "upsert-ref":
				return this.rows.upsertRef(effect.ref, effect.sha);
			case "delete-ref":
				return this.deleteRef(effect.ref);
			case "update-repo":
				this.db
					.update(schema.repoState)
					.set({ payloadJson: JSON.stringify(effect.repo), updatedAt: Date.now() })
					.where(eq(schema.repoState.id, 1))
					.run();
		}
	}

	async listIssues(opts: {
		state?: string;
		labels?: string[];
		creator?: string;
		assignee?: string;
		since?: string;
		sort?: string;
		direction?: string;
		includePrs?: boolean;
		offset: number;
		limit: number;
	}): Promise<{ totalCount: number; itemsJson: string[] }> {
		const sortCol = opts.sort === "created" ? schema.issues.createdAt : schema.issues.updatedAt;
		const orderExpr = opts.direction === "asc" ? asc(sortCol) : desc(sortCol);

		const rows = this.db.select().from(schema.issues).orderBy(orderExpr).all();

		const stateFilter = (opts.state ?? "open").toLowerCase();
		const requiredLabels = (opts.labels ?? []).map((l) => l.toLowerCase());
		const creatorFilter = opts.creator?.toLowerCase();
		const assigneeFilter = opts.assignee?.toLowerCase();

		const filtered = rows.filter((row) => {
			if (opts.includePrs === false && row.isPr) {
				return false;
			}
			if (stateFilter !== "all" && row.state.toLowerCase() !== stateFilter) {
				return false;
			}
			if (creatorFilter && row.authorLogin !== creatorFilter) {
				return false;
			}
			if (opts.since && row.updatedAt < opts.since) {
				return false;
			}
			if (requiredLabels.length > 0) {
				const rowLabels = JSON.parse(row.labelsJson) as string[];
				if (!requiredLabels.every((l) => rowLabels.includes(l))) {
					return false;
				}
			}
			if (assigneeFilter) {
				const assignees = JSON.parse(row.assigneesJson) as string[];
				if (assigneeFilter === "none" && assignees.length > 0) {
					return false;
				}
				if (assigneeFilter === "*" && assignees.length === 0) {
					return false;
				}
				if (
					assigneeFilter !== "none" &&
					assigneeFilter !== "*" &&
					!assignees.includes(assigneeFilter)
				) {
					return false;
				}
			}
			return true;
		});

		const page = filtered.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: filtered.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async getIssueJson(number: number): Promise<string | null> {
		const row = this.db
			.select({ payloadJson: schema.issues.payloadJson })
			.from(schema.issues)
			.where(eq(schema.issues.number, number))
			.get();
		return row?.payloadJson ?? null;
	}

	async listIssueComments(
		issueNumber: number,
		opts: { since?: string; offset: number; limit: number },
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const rows = this.db
			.select()
			.from(schema.issueComments)
			.where(eq(schema.issueComments.issueNumber, issueNumber))
			.orderBy(asc(schema.issueComments.createdAt))
			.all();

		const filtered = opts.since ? rows.filter((r) => r.updatedAt >= opts.since!) : rows;
		const page = filtered.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: filtered.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async listPullRequests(opts: {
		state?: string;
		head?: string;
		base?: string;
		sort?: string;
		direction?: string;
		offset: number;
		limit: number;
	}): Promise<{ totalCount: number; itemsJson: string[] }> {
		const sortCol =
			opts.sort === "updated" ? schema.pullRequests.updatedAt : schema.pullRequests.createdAt;
		const orderExpr = opts.direction === "asc" ? asc(sortCol) : desc(sortCol);

		const rows = this.db.select().from(schema.pullRequests).orderBy(orderExpr).all();
		const stateFilter = (opts.state ?? "open").toLowerCase();
		const headFilter = opts.head?.toLowerCase();
		const baseFilter = opts.base;

		const filtered = rows.filter((row) => {
			if (stateFilter !== "all" && row.state.toLowerCase() !== stateFilter) {
				return false;
			}
			if (headFilter && row.headLabel !== headFilter && row.headRef?.toLowerCase() !== headFilter) {
				return false;
			}
			if (baseFilter && row.baseRef !== baseFilter) {
				return false;
			}
			return true;
		});

		const page = filtered.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: filtered.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	/**
	 * `isComplete` tells the single-PR representation from the reduced one GitHub uses in listings
	 * and review webhooks, which lacks `merged`, `mergeable`, diff counts and the like.
	 */
	async getPullRequest(
		number: number,
	): Promise<{ payloadJson: string; isComplete: boolean } | null> {
		const row = this.db
			.select({ payloadJson: schema.pullRequests.payloadJson })
			.from(schema.pullRequests)
			.where(eq(schema.pullRequests.number, number))
			.get();
		if (!row) {
			return null;
		}
		return { payloadJson: row.payloadJson, isComplete: "merged" in JSON.parse(row.payloadJson) };
	}

	async listPrReviews(
		prNumber: number,
		opts: { offset: number; limit: number },
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const rows = this.db
			.select()
			.from(schema.prReviews)
			.where(eq(schema.prReviews.prNumber, prNumber))
			.orderBy(asc(schema.prReviews.submittedAt))
			.all();
		const page = rows.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: rows.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async listPrReviewComments(
		prNumber: number,
		opts: { offset: number; limit: number },
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const rows = this.db
			.select()
			.from(schema.prReviewComments)
			.where(eq(schema.prReviewComments.prNumber, prNumber))
			.orderBy(asc(schema.prReviewComments.createdAt))
			.all();
		const page = rows.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: rows.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async listLabels(opts: { offset: number; limit: number }): Promise<{
		totalCount: number;
		itemsJson: string[];
	}> {
		const rows = this.db.select().from(schema.labels).orderBy(asc(schema.labels.name)).all();
		const page = rows.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: rows.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async listReleases(opts: { offset: number; limit: number }): Promise<{
		totalCount: number;
		itemsJson: string[];
	}> {
		const rows = this.db
			.select()
			.from(schema.releases)
			.orderBy(desc(schema.releases.publishedAt))
			.all();
		const page = rows.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: rows.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async listBranches(opts: { offset: number; limit: number }): Promise<{
		totalCount: number;
		itemsJson: string[];
	}> {
		const rows = this.db
			.select()
			.from(schema.gitRefs)
			.where(like(schema.gitRefs.ref, "refs/heads/%"))
			.orderBy(asc(schema.gitRefs.ref))
			.all();
		const page = rows.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: rows.length,
			itemsJson: page.map((r) =>
				JSON.stringify({
					name: r.ref.slice("refs/heads/".length),
					commit: { sha: r.sha },
					protected: r.isProtected,
				}),
			),
		};
	}

	async getRef(refPath: string): Promise<GitRefObject | null> {
		const normalized = refPath.startsWith("refs/") ? refPath : `refs/${refPath}`;
		const row = this.db
			.select()
			.from(schema.gitRefs)
			.where(eq(schema.gitRefs.ref, normalized))
			.get();
		if (!row) {
			return null;
		}
		return {
			ref: row.ref,
			object: {
				sha: row.sha,
				type: row.objectType,
			},
		};
	}

	/**
	 * Resolves a branch, tag, or qualified ref name (or, for null, the default branch) to the object
	 * GitHub last reported for it. Returns null when the ref is unknown here.
	 */
	async resolveRefSha(refName: string | null): Promise<string | null> {
		let name = refName;
		if (name === null || name === "HEAD") {
			const state = this.readState();
			if (!state?.defaultBranch) {
				return null;
			}
			name = `refs/heads/${state.defaultBranch}`;
		}
		const candidates = name.startsWith("refs/")
			? [name]
			: [`refs/heads/${name}`, `refs/tags/${name}`, `refs/${name}`];
		for (const candidate of candidates) {
			const row = this.db
				.select({ sha: schema.gitRefs.sha })
				.from(schema.gitRefs)
				.where(eq(schema.gitRefs.ref, candidate))
				.get();
			if (row) {
				return row.sha;
			}
		}
		return null;
	}

	/** Schedules a mirror sync. Returns null when no Artifacts namespace is bound. */
	async requestGitMirror(
		delayMs: number,
		opts?: { force?: boolean },
	): Promise<GitMirrorSnapshot | null> {
		this.gitMirror.request(delayMs, opts);
		await this.armAlarm();
		return this.gitMirrorSnapshot();
	}

	/** Schedules deletion of the mirror, if there is one. */
	async removeGitMirror(): Promise<void> {
		this.gitMirror.requestRemoval();
		await this.armAlarm();
	}

	private async gitMirrorSnapshot(): Promise<GitMirrorSnapshot | null> {
		return this.gitMirror.snapshot(await this.resolveRefSha(null));
	}

	async getHttpCache(cacheKey: string): Promise<CachedHttpResponse | null> {
		const row = this.db
			.select()
			.from(schema.httpCache)
			.where(eq(schema.httpCache.cacheKey, cacheKey))
			.get();
		if (!row) {
			return null;
		}
		return {
			status: row.status,
			etag: row.etag,
			contentType: row.contentType ?? "application/json; charset=utf-8",
			headers: JSON.parse(row.headersJson) as Record<string, string>,
			body: row.body,
			cachedAt: row.cachedAt,
			revalidatedAt: row.revalidatedAt,
		};
	}

	async putHttpCache(entry: {
		cacheKey: string;
		status: number;
		etag: string | null;
		contentType: string;
		headers: Record<string, string>;
		body: string;
	}): Promise<void> {
		const now = Date.now();
		this.db
			.insert(schema.httpCache)
			.values({
				cacheKey: entry.cacheKey,
				status: entry.status,
				etag: entry.etag,
				contentType: entry.contentType,
				headersJson: JSON.stringify(entry.headers),
				body: entry.body,
				cachedAt: now,
				revalidatedAt: now,
			})
			.onConflictDoUpdate({
				target: schema.httpCache.cacheKey,
				set: {
					status: entry.status,
					etag: entry.etag,
					contentType: entry.contentType,
					headersJson: JSON.stringify(entry.headers),
					body: entry.body,
					cachedAt: now,
					revalidatedAt: now,
				},
			})
			.run();
	}

	async touchHttpCache(cacheKey: string): Promise<void> {
		this.db
			.update(schema.httpCache)
			.set({ revalidatedAt: Date.now() })
			.where(eq(schema.httpCache.cacheKey, cacheKey))
			.run();
	}

	/** Lets interactive traffic, which shares the installation's quota, pause background sync. */
	async observeRateLimit(info: GitHubRateLimitInfo): Promise<void> {
		this.upstream.observe(info);
	}

	async getCachedUpstreamToken(): Promise<string | null> {
		return this.upstream.getToken();
	}

	/** Starts, resumes or hastens background sync; idempotent. */
	async startSync(identity: InstalledRepo, delayMs = 1_000): Promise<{ scheduledAt: number }> {
		await this.ensureInitialized(identity);
		this.sync.requestRun();
		const scheduledAt = Date.now() + Math.max(0, delayMs);
		this.patchState({ reconcileDueAt: scheduledAt });
		await this.armAlarm();
		return { scheduledAt };
	}

	/** Ends background sync when the App loses access; replicated rows stay. */
	async stopSync(): Promise<void> {
		this.sync.stop();
		this.patchState({ reconcileDueAt: null });
		await this.armAlarm();
	}

	/** Points the object's single alarm at whichever background job is due first. */
	private async armAlarm(): Promise<void> {
		const dueTimes = [this.readState()?.reconcileDueAt, this.gitMirror.dueAt].filter(
			(due) => due != null,
		);
		if (dueTimes.length > 0) {
			await this.ctx.storage.setAlarm(Math.min(...dueTimes));
		} else {
			await this.ctx.storage.deleteAlarm();
		}
	}

	async getStatus(): Promise<RepoStatusSnapshot | null> {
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
			backfillStatus: state.backfillStatus,
			backfill: this.sync.progress(),
			lastWebhookAt: state.lastWebhookAt,
			lastReconciledAt: state.lastReconciledAt,
			rateLimitRemaining: state.rateLimitRemaining,
			rateLimitResetAt: state.rateLimitResetAt,
			rateLimitPausedUntil: state.rateLimitPausedUntil,
			gitMirror: await this.gitMirrorSnapshot(),
			nextAlarmAt: await this.ctx.storage.getAlarm(),
			counts: {
				issues: countOf(schema.issues),
				pullRequests: countOf(schema.pullRequests),
				issueComments: countOf(schema.issueComments),
				prReviews: countOf(schema.prReviews),
				prReviewComments: countOf(schema.prReviewComments),
				labels: countOf(schema.labels),
				releases: countOf(schema.releases),
				refs: countOf(schema.gitRefs),
				httpCacheEntries: countOf(schema.httpCache),
			},
		};
	}

	override async alarm(): Promise<void> {
		const isDue = (due: number | null | undefined): boolean => due != null && due <= Date.now();
		if (isDue(this.gitMirror.dueAt)) {
			await this.runGitMirror();
		}
		if (isDue(this.readState()?.reconcileDueAt)) {
			const next = await this.sync.tick();
			// A null means sync was stopped, unless it has been started again since.
			if (next !== null || !this.sync.isEnabled()) {
				this.patchState({ reconcileDueAt: next });
			}
		}
		await this.armAlarm();
	}

	private async runGitMirror(): Promise<void> {
		const state = this.readState();
		if (!state) {
			return;
		}
		await this.gitMirror.run({
			name: artifactRepoName(state.installationId, state.repoId),
			loadSource: async () => {
				const token = await this.upstream.getToken();
				return {
					url: `${this.env.GITHUB_GIT_ORIGIN}/${state.fullName}.git`,
					authorization: token ? basicAuthorization("x-access-token", token) : null,
				};
			},
			onSynced: (source, startedAt) => this.adoptRefs(source, startedAt),
		});
	}

	private adoptRefs(source: GitRefListing, observedAt: number): void {
		this.rows.reconcileRefs(source.refs, observedAt);
		if (source.defaultBranch) {
			this.patchState({ defaultBranch: source.defaultBranch });
		}
	}
}
