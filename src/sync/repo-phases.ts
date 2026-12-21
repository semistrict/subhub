import type { RepoRows } from "../db/repo.rows.ts";
import { type AnyRecord, asRecord, asString, recordsIn } from "../lib/json.ts";
import type { PageOutcome, SyncPhase } from "./engine.ts";

const RECENT_COMMENTS_MS = 90 * 24 * 60 * 60_000;
/** GitHub has no repository-wide review listing, so each pass asks for this many PRs at most. */
const MAX_REVIEWED_PRS_PER_PASS = 100;

/** GitHub timestamps carry no milliseconds; matching that keeps them comparable as strings. */
export function githubTimestamp(ms: number): string {
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** A listing page that is not an array means GitHub answered something else entirely. */
export function listingItems(value: unknown): AnyRecord[] {
	if (!Array.isArray(value)) {
		throw new Error("Expected a GitHub listing page to be an array");
	}
	return recordsIn(value);
}

/**
 * Feeds are read newest-updated first. An item updated mid-scan moves to the front, which can only
 * repeat items on later pages, never hide one, and the next pass picks it up from the watermark.
 */
const FEED_QUERY = "sort=updated&direction=desc&per_page=100";

function feedOutcome(items: AnyRecord[]): PageOutcome {
	return { items: items.length, newest: asString(items[0]?.updated_at) };
}

/** The number a comment belongs to, from the URL of its issue or pull request. */
function parentNumber(url: unknown): number | null {
	const match = /\/(\d+)$/.exec(asString(url) ?? "");
	return match ? Number(match[1]) : null;
}

export function repoPhases(
	rows: RepoRows,
	applyRepoMetadata: (repo: AnyRecord) => void,
): SyncPhase[] {
	return [
		{
			name: "repository",
			required: true,
			plan: ({ repoPath }) => ({ paths: [repoPath], conditional: true }),
			ingest: ({ body }) => {
				const repo = asRecord(body);
				if (!repo) {
					throw new Error("Expected GitHub repository metadata to be an object");
				}
				applyRepoMetadata(repo);
				return { items: 1 };
			},
		},
		{
			name: "labels",
			plan: ({ repoPath }) => ({ paths: [`${repoPath}/labels?per_page=100`], conditional: true }),
			ingest: ({ body, requestedAt }) => {
				const labels = listingItems(body);
				for (const label of labels) {
					rows.upsertLabel(label, requestedAt);
				}
				return { items: labels.length };
			},
			finish: (startedAt) => rows.deleteLabelsUnseenSince(startedAt),
		},
		{
			name: "releases",
			plan: ({ repoPath }) => ({ paths: [`${repoPath}/releases?per_page=50`], conditional: true }),
			ingest: ({ body, requestedAt }) => {
				const releases = listingItems(body);
				for (const release of releases) {
					rows.upsertRelease(release, requestedAt);
				}
				return { items: releases.length };
			},
			finish: (startedAt) => rows.deleteReleasesUnseenSince(startedAt),
		},
		{
			name: "branches",
			plan: ({ repoPath }) => ({
				paths: [`${repoPath}/branches?per_page=100`],
				conditional: true,
			}),
			ingest: ({ body, requestedAt }) => {
				const branches = listingItems(body);
				for (const branch of branches) {
					const name = asString(branch.name);
					const sha = asString(asRecord(branch.commit)?.sha);
					if (name && sha) {
						rows.upsertRef(`refs/heads/${name}`, sha, {
							protected: branch.protected === true,
							observedAt: requestedAt,
						});
					}
				}
				return { items: branches.length };
			},
			finish: (startedAt) => rows.deleteRefsUnseenSince("refs/heads/", startedAt),
		},
		{
			name: "tags",
			plan: ({ repoPath }) => ({
				paths: [`${repoPath}/git/matching-refs/tags/?per_page=100`],
				conditional: true,
			}),
			ingest: ({ body, requestedAt }) => {
				const tags = listingItems(body);
				for (const tag of tags) {
					const ref = asString(tag.ref);
					const target = asRecord(tag.object);
					const sha = asString(target?.sha);
					if (ref && sha) {
						rows.upsertRef(ref, sha, {
							objectType: asString(target?.type) ?? undefined,
							observedAt: requestedAt,
						});
					}
				}
				return { items: tags.length };
			},
			finish: (startedAt) => rows.deleteRefsUnseenSince("refs/tags/", startedAt),
		},
		{
			name: "issues",
			plan: ({ repoPath, since }) => ({
				paths: [`${repoPath}/issues?state=all&${FEED_QUERY}${since ? `&since=${since}` : ""}`],
				conditional: since !== null,
			}),
			ingest: ({ body }) => {
				const issues = listingItems(body);
				for (const issue of issues) {
					rows.upsertIssue(issue, "sync");
				}
				return feedOutcome(issues);
			},
		},
		{
			// This listing has no `since` filter, so it stops at the first page reaching the watermark.
			name: "pull_requests",
			plan: ({ repoPath, since }) => ({
				paths: [`${repoPath}/pulls?state=all&${FEED_QUERY}`],
				conditional: since !== null,
			}),
			ingest: ({ body, since }) => {
				const pulls = listingItems(body);
				for (const pr of pulls) {
					rows.upsertPullRequest(pr, "sync");
				}
				const oldest = asString(pulls.at(-1)?.updated_at);
				return {
					...feedOutcome(pulls),
					reachedKnown: since !== null && oldest !== null && oldest < since,
				};
			},
		},
		{
			name: "issue_comments",
			plan: ({ repoPath, since, now }) => {
				const from = since ?? githubTimestamp(now - RECENT_COMMENTS_MS);
				return {
					paths: [`${repoPath}/issues/comments?${FEED_QUERY}&since=${from}`],
					conditional: since !== null,
					watermark: from,
				};
			},
			ingest: ({ body }) => {
				const comments = listingItems(body);
				for (const comment of comments) {
					const issueNumber = parentNumber(comment.issue_url);
					if (issueNumber !== null) {
						rows.upsertIssueComment(issueNumber, comment, "sync");
					}
				}
				return feedOutcome(comments);
			},
		},
		{
			name: "review_comments",
			plan: ({ repoPath, since, now }) => {
				const from = since ?? githubTimestamp(now - RECENT_COMMENTS_MS);
				return {
					paths: [`${repoPath}/pulls/comments?${FEED_QUERY}&since=${from}`],
					conditional: since !== null,
					watermark: from,
				};
			},
			ingest: ({ body }) => {
				const comments = listingItems(body);
				for (const comment of comments) {
					const prNumber = parentNumber(comment.pull_request_url);
					if (prNumber !== null) {
						rows.upsertPrReviewComment(prNumber, comment, "sync");
					}
				}
				return feedOutcome(comments);
			},
		},
		{
			// Submitting a review bumps its PR's `updated_at`, so changed PRs lead to changed reviews.
			name: "reviews",
			plan: ({ repoPath, since }) => {
				const pulls = rows.recentPullRequests(since, MAX_REVIEWED_PRS_PER_PASS);
				return {
					paths: pulls.map(({ number }) => `${repoPath}/pulls/${number}/reviews?per_page=100`),
					conditional: true,
					watermark: pulls[0]?.updatedAt ?? null,
				};
			},
			ingest: ({ path, body }) => {
				const prNumber = Number(/\/pulls\/(\d+)\/reviews/.exec(path)?.[1]);
				const reviews = listingItems(body);
				for (const review of reviews) {
					rows.upsertPrReview(prNumber, review);
				}
				return { items: reviews.length };
			},
		},
	];
}
