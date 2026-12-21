import { type AnyRecord, asRecord, asString } from "./json.ts";

/** Local SQLite change implied by a mutation that upstream GitHub accepted. */
export type WriteThroughEffect =
	| { kind: "upsert-issue"; issue: AnyRecord }
	| { kind: "patch-issue"; number: number; fields: AnyRecord }
	| { kind: "upsert-issue-comment"; issueNumber: number; comment: AnyRecord }
	| { kind: "delete-issue-comment"; commentId: number }
	| { kind: "upsert-pull"; pull: AnyRecord }
	| { kind: "patch-pull"; number: number; fields: AnyRecord }
	| { kind: "upsert-review"; prNumber: number; review: AnyRecord }
	| { kind: "delete-review"; reviewId: number }
	| { kind: "upsert-review-comment"; prNumber: number; comment: AnyRecord }
	| { kind: "delete-review-comment"; commentId: number }
	| { kind: "upsert-label"; label: AnyRecord; previousName: string | null }
	| { kind: "delete-label"; name: string }
	| { kind: "upsert-release"; release: AnyRecord }
	| { kind: "delete-release"; releaseId: number }
	| { kind: "upsert-ref"; ref: string; sha: string }
	| { kind: "delete-ref"; ref: string }
	| { kind: "update-repo"; repo: AnyRecord };

interface RouteContext {
	method: string;
	params: string[];
	/** Parsed response body; `undefined` for the empty body of a 204. */
	body: unknown;
}

type Route = [pattern: RegExp, resolve: (ctx: RouteContext) => WriteThroughEffect | null];

/** Comment payloads name their parent only by URL: `.../issues/12`, `.../pulls/15`. */
function trailingNumber(url: unknown): number | null {
	const match = /\/(\d+)$/.exec(asString(url) ?? "");
	return match ? Number(match[1]) : null;
}

function issueEffect(body: unknown): WriteThroughEffect | null {
	const issue = asRecord(body);
	return issue && { kind: "upsert-issue", issue };
}

function pullEffect(body: unknown): WriteThroughEffect | null {
	const pull = asRecord(body);
	return pull && { kind: "upsert-pull", pull };
}

function reviewCommentEffect(prNumber: number | null, body: unknown): WriteThroughEffect | null {
	const comment = asRecord(body);
	return comment && prNumber !== null ? { kind: "upsert-review-comment", prNumber, comment } : null;
}

function mergedPullEffect(number: number, body: unknown): WriteThroughEffect | null {
	const result = asRecord(body);
	if (result?.merged !== true) {
		return null;
	}
	const mergedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
	return {
		kind: "patch-pull",
		number,
		fields: {
			state: "closed",
			merged: true,
			merged_at: mergedAt,
			closed_at: mergedAt,
			merge_commit_sha: asString(result.sha),
		},
	};
}

const ROUTES: Route[] = [
	[
		/^\/?$/,
		({ method, body }) => {
			const repo = asRecord(body);
			return repo && method === "PATCH" ? { kind: "update-repo", repo } : null;
		},
	],
	[/^\/issues(?:\/\d+)?$/, ({ body }) => issueEffect(body)],
	[/^\/issues\/\d+\/assignees$/, ({ body }) => issueEffect(body)],
	[
		// Every label mutation answers with the issue's full label list, except "remove all" (204).
		/^\/issues\/(\d+)\/labels(?:\/[^/]+)?$/,
		({ method, params, body }) => {
			const labels = method === "DELETE" && body === undefined ? [] : body;
			return Array.isArray(labels)
				? { kind: "patch-issue", number: Number(params[0]), fields: { labels } }
				: null;
		},
	],
	[
		/^\/issues\/(\d+)\/comments$/,
		({ params, body }) => {
			const comment = asRecord(body);
			return comment && { kind: "upsert-issue-comment", issueNumber: Number(params[0]), comment };
		},
	],
	[
		/^\/issues\/comments\/(\d+)$/,
		({ method, params, body }) => {
			if (method === "DELETE") {
				return { kind: "delete-issue-comment", commentId: Number(params[0]) };
			}
			const comment = asRecord(body);
			const issueNumber = trailingNumber(comment?.issue_url);
			return comment && issueNumber !== null
				? { kind: "upsert-issue-comment", issueNumber, comment }
				: null;
		},
	],
	[/^\/pulls(?:\/\d+)?$/, ({ body }) => pullEffect(body)],
	[/^\/pulls\/\d+\/requested_reviewers$/, ({ body }) => pullEffect(body)],
	[/^\/pulls\/(\d+)\/merge$/, ({ params, body }) => mergedPullEffect(Number(params[0]), body)],
	[
		// Create, update, submit (`/events`), dismiss (`/dismissals`), or delete a pending review
		/^\/pulls\/(\d+)\/reviews(?:\/(\d+)(?:\/(?:events|dismissals))?)?$/,
		({ method, params, body }) => {
			if (method === "DELETE") {
				return { kind: "delete-review", reviewId: Number(params[1]) };
			}
			const review = asRecord(body);
			return review && { kind: "upsert-review", prNumber: Number(params[0]), review };
		},
	],
	[
		/^\/pulls\/(\d+)\/comments(?:\/\d+\/replies)?$/,
		({ params, body }) => reviewCommentEffect(Number(params[0]), body),
	],
	[
		/^\/pulls\/comments\/(\d+)$/,
		({ method, params, body }) =>
			method === "DELETE"
				? { kind: "delete-review-comment", commentId: Number(params[0]) }
				: reviewCommentEffect(trailingNumber(asRecord(body)?.pull_request_url), body),
	],
	[
		/^\/labels(?:\/([^/]+))?$/,
		({ method, params, body }) => {
			const pathName = params[0] ? decodeURIComponent(params[0]) : null;
			if (method === "DELETE") {
				return pathName ? { kind: "delete-label", name: pathName } : null;
			}
			const label = asRecord(body);
			return label && { kind: "upsert-label", label, previousName: pathName };
		},
	],
	[
		/^\/releases(?:\/(\d+))?$/,
		({ method, params, body }) => {
			if (method === "DELETE") {
				return { kind: "delete-release", releaseId: Number(params[0]) };
			}
			const release = asRecord(body);
			return release && { kind: "upsert-release", release };
		},
	],
	[
		/^\/git\/refs(?:\/(.+))?$/,
		({ method, params, body }) => {
			if (method === "DELETE") {
				return params[0]
					? { kind: "delete-ref", ref: `refs/${decodeURIComponent(params[0])}` }
					: null;
			}
			const refObject = asRecord(body);
			const ref = asString(refObject?.ref);
			const sha = asString(asRecord(refObject?.object)?.sha);
			return ref && sha ? { kind: "upsert-ref", ref, sha } : null;
		},
	],
];

/**
 * Maps a successful upstream mutation to the SQLite change that gives callers read-your-own-writes.
 * Returns `null` for endpoints Subhub does not model; webhooks still converge those.
 */
export function resolveWriteThrough(
	method: string,
	repoRelativePath: string,
	responseBody: string,
): WriteThroughEffect | null {
	let body: unknown;
	if (responseBody !== "") {
		try {
			body = JSON.parse(responseBody);
		} catch {
			return null;
		}
	}
	for (const [pattern, resolve] of ROUTES) {
		const match = pattern.exec(repoRelativePath);
		if (match) {
			return resolve({ method: method.toUpperCase(), params: match.slice(1), body });
		}
	}
	return null;
}

/** Fields an issue shares with its pull request; the issues API can edit both through one call. */
const SHARED_ISSUE_FIELDS = [
	"title",
	"body",
	"state",
	"labels",
	"assignee",
	"assignees",
	"milestone",
	"locked",
	"active_lock_reason",
	"closed_at",
	"updated_at",
] as const;

export function pickSharedIssueFields(issue: AnyRecord): AnyRecord {
	return Object.fromEntries(
		SHARED_ISSUE_FIELDS.filter((key) => issue[key] !== undefined).map((key) => [key, issue[key]]),
	);
}
