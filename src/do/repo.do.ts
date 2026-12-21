import { DurableObject } from "cloudflare:workers";
import { asc, desc, eq, like, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import repoMigrations from "../../drizzle/repo/migrations.js";
import * as schema from "../db/repo.schema.ts";
import { installationDoName } from "../lib/auth.ts";
import { artifactRepoName } from "../lib/git-mirror.ts";
import { basicAuthorization, type GitRefListing } from "../lib/git-protocol.ts";
import {
	callUpstreamGitHub,
	normalizeRepositoryPayload,
	shouldBackoffBackgroundSync,
	type UpstreamGitHubResponse,
} from "../lib/github.ts";
import { type AnyRecord, asNumber, asRecord, asString } from "../lib/json.ts";
import { pickSharedIssueFields, resolveWriteThrough } from "../lib/write-through.ts";
import type {
	CachedHttpResponse,
	GitMirrorSnapshot,
	GitRefObject,
	RepoStatusSnapshot,
	WebhookAck,
} from "../types.ts";
import { GitMirrorTracker } from "./git-mirror-tracker.ts";

const RECONCILE_INTERVAL_MS = 15 * 60_000;
/** Lets a burst of pushes share one mirror sync. */
const PUSH_SYNC_DELAY_MS = 1_000;

type RepoState = typeof schema.repoState.$inferSelect;

function extractLabelNames(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const names: string[] = [];
	for (const item of value) {
		if (typeof item === "string") {
			names.push(item.toLowerCase());
		} else {
			const rec = asRecord(item);
			const name = asString(rec?.name);
			if (name) {
				names.push(name.toLowerCase());
			}
		}
	}
	return names;
}

function extractAssigneeLogins(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const logins: string[] = [];
	for (const item of value) {
		const rec = asRecord(item);
		const login = asString(rec?.login);
		if (login) {
			logins.push(login.toLowerCase());
		}
	}
	return logins;
}

function isNewerOrEqual(incomingUpdatedAt: string, existingUpdatedAt: string | undefined): boolean {
	if (!existingUpdatedAt) {
		return true;
	}
	return incomingUpdatedAt >= existingUpdatedAt;
}

export class RepoDO extends DurableObject<Env> {
	private readonly db: DrizzleSqliteDODatabase<typeof schema>;
	private readonly gitMirror: GitMirrorTracker;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.db = drizzle(ctx.storage, { schema });
		this.gitMirror = new GitMirrorTracker(this.db, env.ARTIFACTS);
		void ctx.blockConcurrencyWhile(async () => {
			await migrate(this.db, repoMigrations);
		});
	}

	async ensureInitialized(params: {
		installationId: number;
		repoId: number;
		owner: string;
		name: string;
		fullName: string;
		defaultBranch?: string | null;
		payloadJson?: string | null;
	}): Promise<void> {
		const now = Date.now();
		const existing = this.db
			.select()
			.from(schema.repoState)
			.where(eq(schema.repoState.id, 1))
			.get();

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
		const row = this.db.select().from(schema.repoState).where(eq(schema.repoState.id, 1)).get();
		return row?.payloadJson ?? null;
	}

	private upsertIssueRow(issue: AnyRecord, isPrOverride?: boolean): void {
		const number = asNumber(issue.number);
		const githubId = asNumber(issue.id);
		if (number === null || githubId === null) {
			return;
		}
		const nowIso = new Date().toISOString();
		const updatedAt = asString(issue.updated_at) ?? nowIso;

		const existing = this.db
			.select({ updatedAt: schema.issues.updatedAt })
			.from(schema.issues)
			.where(eq(schema.issues.number, number))
			.get();
		if (!isNewerOrEqual(updatedAt, existing?.updatedAt)) {
			return;
		}

		const user = asRecord(issue.user);
		const milestone = asRecord(issue.milestone);
		const isPr = isPrOverride ?? Boolean(issue.pull_request);

		this.db
			.insert(schema.issues)
			.values({
				number,
				githubId,
				isPr,
				state: asString(issue.state) ?? "open",
				title: asString(issue.title) ?? "",
				authorLogin: asString(user?.login)?.toLowerCase() ?? null,
				labelsJson: JSON.stringify(extractLabelNames(issue.labels)),
				assigneesJson: JSON.stringify(extractAssigneeLogins(issue.assignees)),
				milestoneNumber: asNumber(milestone?.number),
				createdAt: asString(issue.created_at) ?? nowIso,
				updatedAt,
				closedAt: asString(issue.closed_at),
				payloadJson: JSON.stringify(issue),
			})
			.onConflictDoUpdate({
				target: schema.issues.number,
				set: {
					githubId,
					isPr,
					state: asString(issue.state) ?? "open",
					title: asString(issue.title) ?? "",
					authorLogin: asString(user?.login)?.toLowerCase() ?? null,
					labelsJson: JSON.stringify(extractLabelNames(issue.labels)),
					assigneesJson: JSON.stringify(extractAssigneeLogins(issue.assignees)),
					milestoneNumber: asNumber(milestone?.number),
					updatedAt,
					closedAt: asString(issue.closed_at),
					payloadJson: JSON.stringify(issue),
				},
			})
			.run();
	}

	private upsertPullRequestRow(pr: AnyRecord): void {
		const number = asNumber(pr.number);
		const githubId = asNumber(pr.id);
		if (number === null || githubId === null) {
			return;
		}
		const nowIso = new Date().toISOString();
		const updatedAt = asString(pr.updated_at) ?? nowIso;

		const existing = this.db
			.select({ updatedAt: schema.pullRequests.updatedAt })
			.from(schema.pullRequests)
			.where(eq(schema.pullRequests.number, number))
			.get();
		if (!isNewerOrEqual(updatedAt, existing?.updatedAt)) {
			return;
		}

		const head = asRecord(pr.head);
		const base = asRecord(pr.base);
		const user = asRecord(pr.user);

		this.db
			.insert(schema.pullRequests)
			.values({
				number,
				githubId,
				state: asString(pr.state) ?? "open",
				draft: pr.draft === true,
				merged: pr.merged === true || asString(pr.merged_at) !== null,
				headRef: asString(head?.ref),
				headSha: asString(head?.sha),
				headLabel: asString(head?.label)?.toLowerCase() ?? null,
				baseRef: asString(base?.ref),
				baseSha: asString(base?.sha),
				authorLogin: asString(user?.login)?.toLowerCase() ?? null,
				createdAt: asString(pr.created_at) ?? nowIso,
				updatedAt,
				mergedAt: asString(pr.merged_at),
				payloadJson: JSON.stringify(pr),
			})
			.onConflictDoUpdate({
				target: schema.pullRequests.number,
				set: {
					githubId,
					state: asString(pr.state) ?? "open",
					draft: pr.draft === true,
					merged: pr.merged === true || asString(pr.merged_at) !== null,
					headRef: asString(head?.ref),
					headSha: asString(head?.sha),
					headLabel: asString(head?.label)?.toLowerCase() ?? null,
					baseRef: asString(base?.ref),
					baseSha: asString(base?.sha),
					authorLogin: asString(user?.login)?.toLowerCase() ?? null,
					updatedAt,
					mergedAt: asString(pr.merged_at),
					payloadJson: JSON.stringify(pr),
				},
			})
			.run();

		// GitHub's /issues endpoint includes pull requests as issues with a `pull_request` object
		this.upsertIssueRow(
			{
				...pr,
				pull_request: pr.pull_request ?? {
					url: pr.url ?? null,
					html_url: pr.html_url ?? null,
					diff_url: pr.diff_url ?? null,
					patch_url: pr.patch_url ?? null,
					merged_at: pr.merged_at ?? null,
				},
			},
			true,
		);
	}

	private upsertIssueCommentRow(issueNumber: number, comment: AnyRecord): void {
		const commentId = asNumber(comment.id);
		if (commentId === null) {
			return;
		}
		const nowIso = new Date().toISOString();
		const updatedAt = asString(comment.updated_at) ?? nowIso;
		const existing = this.db
			.select({ updatedAt: schema.issueComments.updatedAt })
			.from(schema.issueComments)
			.where(eq(schema.issueComments.commentId, commentId))
			.get();
		if (!isNewerOrEqual(updatedAt, existing?.updatedAt)) {
			return;
		}
		const user = asRecord(comment.user);

		this.db
			.insert(schema.issueComments)
			.values({
				commentId,
				issueNumber,
				authorLogin: asString(user?.login)?.toLowerCase() ?? null,
				createdAt: asString(comment.created_at) ?? nowIso,
				updatedAt,
				payloadJson: JSON.stringify(comment),
			})
			.onConflictDoUpdate({
				target: schema.issueComments.commentId,
				set: {
					issueNumber,
					authorLogin: asString(user?.login)?.toLowerCase() ?? null,
					updatedAt,
					payloadJson: JSON.stringify(comment),
				},
			})
			.run();
	}

	private upsertPrReviewRow(prNumber: number, review: AnyRecord): void {
		const reviewId = asNumber(review.id);
		if (reviewId === null) {
			return;
		}
		// Webhooks send `approved` where the REST API has `APPROVED`; serve the REST form
		const state = asString(review.state)?.toUpperCase() ?? "COMMENTED";
		const payloadJson = JSON.stringify({ ...review, state });
		const user = asRecord(review.user);
		this.db
			.insert(schema.prReviews)
			.values({
				reviewId,
				prNumber,
				authorLogin: asString(user?.login)?.toLowerCase() ?? null,
				state,
				submittedAt: asString(review.submitted_at),
				payloadJson,
			})
			.onConflictDoUpdate({
				target: schema.prReviews.reviewId,
				set: {
					prNumber,
					authorLogin: asString(user?.login)?.toLowerCase() ?? null,
					state,
					submittedAt: asString(review.submitted_at),
					payloadJson,
				},
			})
			.run();
	}

	private upsertPrReviewCommentRow(prNumber: number, comment: AnyRecord): void {
		const commentId = asNumber(comment.id);
		if (commentId === null) {
			return;
		}
		const nowIso = new Date().toISOString();
		const updatedAt = asString(comment.updated_at) ?? nowIso;
		const existing = this.db
			.select({ updatedAt: schema.prReviewComments.updatedAt })
			.from(schema.prReviewComments)
			.where(eq(schema.prReviewComments.commentId, commentId))
			.get();
		if (!isNewerOrEqual(updatedAt, existing?.updatedAt)) {
			return;
		}
		const user = asRecord(comment.user);
		this.db
			.insert(schema.prReviewComments)
			.values({
				commentId,
				prNumber,
				reviewId: asNumber(comment.pull_request_review_id),
				path: asString(comment.path),
				authorLogin: asString(user?.login)?.toLowerCase() ?? null,
				createdAt: asString(comment.created_at) ?? nowIso,
				updatedAt,
				payloadJson: JSON.stringify(comment),
			})
			.onConflictDoUpdate({
				target: schema.prReviewComments.commentId,
				set: {
					reviewId: asNumber(comment.pull_request_review_id),
					path: asString(comment.path),
					updatedAt,
					payloadJson: JSON.stringify(comment),
				},
			})
			.run();
	}

	private upsertLabelRow(label: AnyRecord): void {
		const name = asString(label.name);
		if (!name) {
			return;
		}
		const now = Date.now();
		this.db
			.insert(schema.labels)
			.values({
				name,
				githubId: asNumber(label.id),
				color: asString(label.color),
				description: asString(label.description),
				payloadJson: JSON.stringify(label),
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: schema.labels.name,
				set: {
					githubId: asNumber(label.id),
					color: asString(label.color),
					description: asString(label.description),
					payloadJson: JSON.stringify(label),
					updatedAt: now,
				},
			})
			.run();
	}

	private upsertReleaseRow(release: AnyRecord): void {
		const releaseId = asNumber(release.id);
		if (releaseId === null) {
			return;
		}
		const now = Date.now();
		this.db
			.insert(schema.releases)
			.values({
				releaseId,
				tagName: asString(release.tag_name) ?? "",
				draft: release.draft === true,
				prerelease: release.prerelease === true,
				publishedAt: asString(release.published_at),
				updatedAt: now,
				payloadJson: JSON.stringify(release),
			})
			.onConflictDoUpdate({
				target: schema.releases.releaseId,
				set: {
					tagName: asString(release.tag_name) ?? "",
					draft: release.draft === true,
					prerelease: release.prerelease === true,
					publishedAt: asString(release.published_at),
					updatedAt: now,
					payloadJson: JSON.stringify(release),
				},
			})
			.run();
	}

	private upsertRefRow(
		ref: string,
		sha: string,
		extra?: { protected?: boolean; payload?: AnyRecord; objectType?: string },
	): void {
		const now = Date.now();
		const name = ref.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "");
		const objectType = extra?.objectType ?? "commit";
		const payload: AnyRecord = extra?.payload ?? {
			ref,
			name,
			commit: { sha },
			object: { sha, type: objectType },
			protected: extra?.protected ?? false,
		};
		this.db
			.insert(schema.gitRefs)
			.values({
				ref,
				sha,
				objectType,
				isProtected: extra?.protected ?? false,
				payloadJson: JSON.stringify(payload),
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: schema.gitRefs.ref,
				set: {
					sha,
					objectType,
					isProtected: extra?.protected ?? false,
					payloadJson: JSON.stringify(payload),
					updatedAt: now,
				},
			})
			.run();
	}

	/**
	 * Adopts the refs GitHub reported at `observedAt`, repairing webhooks that were missed or
	 * arrived out of order. Refs written by a webhook since then are newer and stay untouched.
	 */
	private reconcileRefs(source: GitRefListing, observedAt: number): void {
		const known = new Map(
			this.db
				.select()
				.from(schema.gitRefs)
				.all()
				.map((row) => [row.ref, row]),
		);
		for (const [ref, { sha, type }] of source.refs) {
			const row = known.get(ref);
			const isCurrent = row?.sha === sha && row.objectType === type;
			if (!isCurrent && (!row || row.updatedAt < observedAt)) {
				this.upsertRefRow(ref, sha, { objectType: type, protected: row?.isProtected });
			}
		}
		for (const row of known.values()) {
			if (!source.refs.has(row.ref) && row.updatedAt < observedAt) {
				this.db.delete(schema.gitRefs).where(eq(schema.gitRefs.ref, row.ref)).run();
			}
		}
		if (source.defaultBranch) {
			this.db
				.update(schema.repoState)
				.set({ defaultBranch: source.defaultBranch, updatedAt: Date.now() })
				.where(eq(schema.repoState.id, 1))
				.run();
		}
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
					this.upsertIssueRow(issue);
				}
			}
		} else if (event === "issue_comment") {
			const issue = asRecord(payload.issue);
			const comment = asRecord(payload.comment);
			const issueNumber = asNumber(issue?.number);
			if (issue) {
				this.upsertIssueRow(issue);
			}
			if (comment && issueNumber !== null) {
				const commentId = asNumber(comment.id);
				if (action === "deleted" && commentId !== null) {
					this.deleteIssueComment(commentId);
				} else {
					this.upsertIssueCommentRow(issueNumber, comment);
				}
			}
		} else if (event === "pull_request") {
			const pr = asRecord(payload.pull_request);
			if (pr) {
				this.upsertPullRequestRow(pr);
			}
		} else if (event === "pull_request_review") {
			const pr = asRecord(payload.pull_request);
			const review = asRecord(payload.review);
			const prNumber = asNumber(pr?.number);
			if (pr) {
				this.upsertPullRequestRow(pr);
			}
			if (review && prNumber !== null) {
				this.upsertPrReviewRow(prNumber, review);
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
					this.upsertPrReviewCommentRow(prNumber, comment);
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
					this.upsertLabelRow(label);
				}
			}
		} else if (event === "release") {
			const release = asRecord(payload.release);
			if (release) {
				const releaseId = asNumber(release.id);
				if (action === "deleted" && releaseId !== null) {
					this.deleteRelease(releaseId);
				} else {
					this.upsertReleaseRow(release);
				}
			}
		} else if (event === "push") {
			const ref = asString(payload.ref);
			const after = asString(payload.after);
			if (ref && after) {
				if (payload.deleted === true || /^0{40}$/.test(after)) {
					this.deleteRef(ref);
				} else {
					this.upsertRefRow(ref, after);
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
			this.upsertPullRequestRow({ ...(JSON.parse(row.payloadJson) as AnyRecord), ...fields });
		}
	}

	private applyIssueMutation(issue: AnyRecord): void {
		const number = asNumber(issue.number);
		if (issue.pull_request && number !== null) {
			this.patchPullRequest(number, pickSharedIssueFields(issue));
		}
		this.upsertIssueRow(issue);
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
				return this.upsertIssueCommentRow(effect.issueNumber, effect.comment);
			case "delete-issue-comment":
				return this.deleteIssueComment(effect.commentId);
			case "upsert-pull":
				return this.upsertPullRequestRow(effect.pull);
			case "patch-pull":
				return this.patchPullRequest(effect.number, effect.fields);
			case "upsert-review":
				return this.upsertPrReviewRow(effect.prNumber, effect.review);
			case "delete-review":
				this.db
					.delete(schema.prReviews)
					.where(eq(schema.prReviews.reviewId, effect.reviewId))
					.run();
				return;
			case "upsert-review-comment":
				return this.upsertPrReviewCommentRow(effect.prNumber, effect.comment);
			case "delete-review-comment":
				return this.deletePrReviewComment(effect.commentId);
			case "upsert-label":
				if (effect.previousName) {
					this.deleteLabel(effect.previousName);
				}
				return this.upsertLabelRow(effect.label);
			case "delete-label":
				return this.deleteLabel(effect.name);
			case "upsert-release":
				return this.upsertReleaseRow(effect.release);
			case "delete-release":
				return this.deleteRelease(effect.releaseId);
			case "upsert-ref":
				return this.upsertRefRow(effect.ref, effect.sha);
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

	async getPullRequestJson(number: number): Promise<string | null> {
		const row = this.db
			.select({ payloadJson: schema.pullRequests.payloadJson })
			.from(schema.pullRequests)
			.where(eq(schema.pullRequests.number, number))
			.get();
		return row?.payloadJson ?? null;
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
			const state = this.db.select().from(schema.repoState).where(eq(schema.repoState.id, 1)).get();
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

	async recordRateLimit(remaining: number | null, resetAt: number | null): Promise<void> {
		if (remaining === null && resetAt === null) {
			return;
		}
		this.db
			.update(schema.repoState)
			.set({
				rateLimitRemaining: remaining,
				rateLimitResetAt: resetAt,
				updatedAt: Date.now(),
			})
			.where(eq(schema.repoState.id, 1))
			.run();
	}

	async getCachedUpstreamToken(): Promise<string | null> {
		const now = Date.now();
		const state = this.db.select().from(schema.repoState).where(eq(schema.repoState.id, 1)).get();
		if (!state) {
			return null;
		}
		if (
			state.cachedToken &&
			state.cachedTokenExpiresAt &&
			state.cachedTokenExpiresAt - now > 120_000
		) {
			return state.cachedToken;
		}
		const instStub = this.ctx.exports.InstallationDO.getByName(
			installationDoName(state.installationId),
		);
		const fresh = await instStub.getInstallationAccessToken(state.installationId);
		if (!fresh) {
			return null;
		}
		this.db
			.update(schema.repoState)
			.set({
				cachedToken: fresh.token,
				cachedTokenExpiresAt: fresh.expiresAt,
				updatedAt: now,
			})
			.where(eq(schema.repoState.id, 1))
			.run();
		return fresh.token;
	}

	async scheduleSync(delayMs = 1_000): Promise<{ scheduledAt: number }> {
		const scheduledAt = Date.now() + Math.max(0, delayMs);
		this.db
			.update(schema.repoState)
			.set({
				backfillStatus: "scheduled",
				reconcileDueAt: scheduledAt,
				updatedAt: Date.now(),
			})
			.where(eq(schema.repoState.id, 1))
			.run();
		await this.armAlarm();
		return { scheduledAt };
	}

	/** Points the object's single alarm at whichever background job is due first. */
	private async armAlarm(): Promise<void> {
		const state = this.db.select().from(schema.repoState).where(eq(schema.repoState.id, 1)).get();
		const dueTimes = [state?.reconcileDueAt, this.gitMirror.dueAt].filter((due) => due != null);
		if (dueTimes.length > 0) {
			await this.ctx.storage.setAlarm(Math.min(...dueTimes));
		} else {
			await this.ctx.storage.deleteAlarm();
		}
	}

	async getStatus(): Promise<RepoStatusSnapshot | null> {
		const state = this.db.select().from(schema.repoState).where(eq(schema.repoState.id, 1)).get();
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
			lastWebhookAt: state.lastWebhookAt,
			lastReconciledAt: state.lastReconciledAt,
			rateLimitRemaining: state.rateLimitRemaining,
			rateLimitResetAt: state.rateLimitResetAt,
			gitMirror: await this.gitMirrorSnapshot(),
			counts: {
				issues: countOf(schema.issues),
				pullRequests: countOf(schema.pullRequests),
				issueComments: countOf(schema.issueComments),
				prReviews: countOf(schema.prReviews),
				labels: countOf(schema.labels),
				releases: countOf(schema.releases),
				refs: countOf(schema.gitRefs),
				httpCacheEntries: countOf(schema.httpCache),
			},
		};
	}

	override async alarm(): Promise<void> {
		const state = this.db.select().from(schema.repoState).where(eq(schema.repoState.id, 1)).get();
		if (!state) {
			return;
		}
		const now = Date.now();
		const isDue = (due: number | null): boolean => due !== null && due <= now;
		if (isDue(this.gitMirror.dueAt)) {
			await this.runGitMirror(state);
		}
		if (isDue(state.reconcileDueAt)) {
			await this.reconcileFromGitHub(state);
		}
		await this.armAlarm();
	}

	private async runGitMirror(state: RepoState): Promise<void> {
		await this.gitMirror.run({
			name: artifactRepoName(state.installationId, state.repoId),
			loadSource: async () => {
				const token = await this.getCachedUpstreamToken();
				return {
					url: `${this.env.GITHUB_GIT_ORIGIN}/${state.fullName}.git`,
					authorization: token ? basicAuthorization("x-access-token", token) : null,
				};
			},
			onSynced: (source, startedAt) => this.reconcileRefs(source, startedAt),
		});
	}

	private setReconcileDueAt(reconcileDueAt: number): void {
		this.db
			.update(schema.repoState)
			.set({ reconcileDueAt })
			.where(eq(schema.repoState.id, 1))
			.run();
	}

	private async reconcileFromGitHub(state: RepoState): Promise<void> {
		const backoffMs = shouldBackoffBackgroundSync(
			state.rateLimitRemaining,
			state.rateLimitResetAt,
			state.repoId,
		);
		if (backoffMs !== null) {
			this.setReconcileDueAt(Date.now() + backoffMs);
			return;
		}

		const token = await this.getCachedUpstreamToken();
		if (!token) {
			// Credentials may be absent or just temporarily refused, so keep the reconciler alive
			this.setBackfillStatus("awaiting_credentials");
			this.setReconcileDueAt(Date.now() + RECONCILE_INTERVAL_MS);
			return;
		}

		this.setBackfillStatus("syncing");
		let failure: UpstreamGitHubResponse | null;
		try {
			failure = await this.reconcile(state, token);
		} catch (err) {
			// An alarm that keeps throwing is dropped after a few retries, which would end reconciliation
			console.error(`Reconciling ${state.fullName} failed`, err);
			this.setBackfillStatus("error");
			this.setReconcileDueAt(Date.now() + RECONCILE_INTERVAL_MS);
			return;
		}
		if (failure) {
			this.setBackfillStatus("error");
			this.setReconcileDueAt(
				Date.now() + (failure.rateLimit.retryAfterMs ?? RECONCILE_INTERVAL_MS),
			);
			return;
		}

		const now = Date.now();
		this.db
			.update(schema.repoState)
			.set({ backfillStatus: "synced", lastReconciledAt: now, updatedAt: now })
			.where(eq(schema.repoState.id, 1))
			.run();
		this.setReconcileDueAt(now + RECONCILE_INTERVAL_MS);
	}

	private setBackfillStatus(backfillStatus: string): void {
		this.db
			.update(schema.repoState)
			.set({ backfillStatus, updatedAt: Date.now() })
			.where(eq(schema.repoState.id, 1))
			.run();
	}

	/** Pulls repo metadata and recently updated issues; returns the upstream response that failed, if any. */
	private async reconcile(state: RepoState, token: string): Promise<UpstreamGitHubResponse | null> {
		const repoRes = await callUpstreamGitHub({
			origin: this.env.GITHUB_API_ORIGIN,
			method: "GET",
			pathWithQuery: `/repos/${state.fullName}`,
			token,
			etag: state.repoEtag,
		});
		await this.recordRateLimit(repoRes.rateLimit.remaining, repoRes.rateLimit.resetAt);
		if (!repoRes.ok && !repoRes.notModified) {
			return repoRes;
		}

		const repoJson = repoRes.notModified ? null : asRecord(JSON.parse(repoRes.body));
		if (repoJson) {
			this.db
				.update(schema.repoState)
				.set({
					repoEtag: repoRes.etag,
					defaultBranch: asString(repoJson.default_branch) ?? state.defaultBranch,
					payloadJson: repoRes.body,
					updatedAt: Date.now(),
				})
				.where(eq(schema.repoState.id, 1))
				.run();
		}

		const issuesRes = await callUpstreamGitHub({
			origin: this.env.GITHUB_API_ORIGIN,
			method: "GET",
			pathWithQuery: `/repos/${state.fullName}/issues?state=all&sort=updated&direction=desc&per_page=100`,
			token,
		});
		await this.recordRateLimit(issuesRes.rateLimit.remaining, issuesRes.rateLimit.resetAt);
		if (!issuesRes.ok) {
			return issuesRes;
		}

		const list: unknown = JSON.parse(issuesRes.body);
		for (const item of Array.isArray(list) ? list : []) {
			const issue = asRecord(item);
			if (issue) {
				this.upsertIssueRow(issue);
			}
		}
		return null;
	}
}
