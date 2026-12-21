import { and, desc, eq, gte, like, lt } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import type { GitRefListing } from "../lib/git-protocol.ts";
import { type AnyRecord, asNumber, asRecord, asString } from "../lib/json.ts";
import * as schema from "./repo.schema.ts";
import { supersedes, type WriteSource } from "./write-source.ts";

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

/** Writes GitHub REST and webhook objects into `RepoDO`'s tables. */
export class RepoRows {
	constructor(private readonly db: DrizzleSqliteDODatabase<typeof schema>) {}

	upsertIssue(issue: AnyRecord, source: WriteSource = "live"): void {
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
		if (!supersedes(updatedAt, existing?.updatedAt, source)) {
			return;
		}

		const user = asRecord(issue.user);
		const milestone = asRecord(issue.milestone);
		const isPr = Boolean(issue.pull_request);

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

	upsertPullRequest(pr: AnyRecord, source: WriteSource = "live"): void {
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
		if (!supersedes(updatedAt, existing?.updatedAt, source)) {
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

		// Background sync replicates /issues itself; it only needs this where Issues are disabled.
		if (source === "sync" && this.hasIssue(number)) {
			return;
		}
		// GitHub's /issues endpoint includes pull requests as issues with a `pull_request` object
		this.upsertIssue(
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
			source,
		);
	}

	private hasIssue(number: number): boolean {
		return (
			this.db
				.select({ number: schema.issues.number })
				.from(schema.issues)
				.where(eq(schema.issues.number, number))
				.get() !== undefined
		);
	}

	upsertIssueComment(issueNumber: number, comment: AnyRecord, source: WriteSource = "live"): void {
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
		if (!supersedes(updatedAt, existing?.updatedAt, source)) {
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

	upsertPrReview(prNumber: number, review: AnyRecord): void {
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

	upsertPrReviewComment(prNumber: number, comment: AnyRecord, source: WriteSource = "live"): void {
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
		if (!supersedes(updatedAt, existing?.updatedAt, source)) {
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

	upsertLabel(label: AnyRecord, observedAt = Date.now()): void {
		const name = asString(label.name);
		if (!name) {
			return;
		}
		const now = Date.now();
		const existing = this.db.select().from(schema.labels).where(eq(schema.labels.name, name)).get();
		if (existing && existing.updatedAt > observedAt) {
			return;
		}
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

	upsertRelease(release: AnyRecord, observedAt = Date.now()): void {
		const releaseId = asNumber(release.id);
		if (releaseId === null) {
			return;
		}
		const now = Date.now();
		const existing = this.db
			.select()
			.from(schema.releases)
			.where(eq(schema.releases.releaseId, releaseId))
			.get();
		if (existing && existing.updatedAt > observedAt) {
			return;
		}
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

	upsertRef(
		ref: string,
		sha: string,
		extra: { objectType?: string; protected?: boolean; observedAt?: number } = {},
	): void {
		const now = Date.now();
		const existing = this.db.select().from(schema.gitRefs).where(eq(schema.gitRefs.ref, ref)).get();
		if (existing && existing.updatedAt > (extra.observedAt ?? now)) {
			return;
		}
		const objectType = extra.objectType ?? "commit";
		// Pushes do not say whether a branch is protected, so keep what a listing told us.
		const isProtected = extra.protected ?? existing?.isProtected ?? false;
		const values = {
			sha,
			objectType,
			isProtected,
			payloadJson: JSON.stringify({ ref, object: { sha, type: objectType } }),
			updatedAt: now,
		};
		this.db
			.insert(schema.gitRefs)
			.values({ ref, ...values })
			.onConflictDoUpdate({ target: schema.gitRefs.ref, set: values })
			.run();
	}

	/**
	 * Adopts the complete ref listing GitHub gave at `observedAt`, repairing webhooks that were missed
	 * or arrived out of order. Refs written since then are newer and stay untouched.
	 */
	reconcileRefs(refs: GitRefListing["refs"], observedAt: number): void {
		const known = new Map(
			this.db
				.select()
				.from(schema.gitRefs)
				.all()
				.map((row) => [row.ref, row]),
		);
		for (const [ref, { sha, type }] of refs) {
			const row = known.get(ref);
			const isCurrent = row?.sha === sha && row.objectType === type;
			if (!isCurrent && (!row || row.updatedAt < observedAt)) {
				this.upsertRef(ref, sha, { objectType: type });
			}
		}
		for (const row of known.values()) {
			if (!refs.has(row.ref) && row.updatedAt < observedAt) {
				this.db.delete(schema.gitRefs).where(eq(schema.gitRefs.ref, row.ref)).run();
			}
		}
	}

	/** Pull requests touched at or after `since`, most recently updated first. */
	recentPullRequests(since: string | null, limit: number): { number: number; updatedAt: string }[] {
		return this.db
			.select({ number: schema.pullRequests.number, updatedAt: schema.pullRequests.updatedAt })
			.from(schema.pullRequests)
			.where(since === null ? undefined : gte(schema.pullRequests.updatedAt, since))
			.orderBy(desc(schema.pullRequests.updatedAt))
			.limit(limit)
			.all();
	}

	/** Drops rows a complete listing, begun at `startedAt`, did not mention. */
	deleteLabelsUnseenSince(startedAt: number): void {
		this.db.delete(schema.labels).where(lt(schema.labels.updatedAt, startedAt)).run();
	}

	deleteReleasesUnseenSince(startedAt: number): void {
		this.db.delete(schema.releases).where(lt(schema.releases.updatedAt, startedAt)).run();
	}

	deleteRefsUnseenSince(prefix: "refs/heads/" | "refs/tags/", startedAt: number): void {
		this.db
			.delete(schema.gitRefs)
			.where(and(like(schema.gitRefs.ref, `${prefix}%`), lt(schema.gitRefs.updatedAt, startedAt)))
			.run();
	}
}
