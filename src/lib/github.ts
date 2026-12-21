import { type AnyRecord, asNumber, asRecord, asString } from "./json.ts";
import { type GitHubRateLimitInfo, parseRateLimit } from "./rate-limit.ts";

export interface UpstreamGitHubResponse {
	status: number;
	ok: boolean;
	notModified: boolean;
	etag: string | null;
	contentType: string;
	headers: Record<string, string>;
	body: string;
	rateLimit: GitHubRateLimitInfo;
}

const FORWARDED_RESPONSE_HEADERS = [
	"content-type",
	"etag",
	"last-modified",
	"link",
	"location",
	"x-github-media-type",
	"x-poll-interval",
];

export interface RepoIdentity {
	repoId: number;
	owner: string;
	name: string;
	fullName: string;
}

/**
 * Reads the lowercased identity of a repository payload. Installation webhooks omit `owner`, so it
 * falls back to the prefix of `full_name`.
 */
export function parseRepoIdentity(repo: AnyRecord): RepoIdentity | null {
	const repoId = asNumber(repo.id);
	const fullName = asString(repo.full_name);
	const name = asString(repo.name);
	const owner = asString(asRecord(repo.owner)?.login) ?? fullName?.split("/")[0];
	if (repoId === null || !owner || !name) {
		return null;
	}
	return {
		repoId,
		owner: owner.toLowerCase(),
		name: name.toLowerCase(),
		fullName: (fullName ?? `${owner}/${name}`).toLowerCase(),
	};
}

/** `push` payloads give repository timestamps as Unix seconds; the REST API always uses ISO 8601. */
export function normalizeRepositoryPayload(repo: AnyRecord): AnyRecord {
	const normalized = { ...repo };
	for (const key of ["created_at", "updated_at", "pushed_at"]) {
		const seconds = asNumber(repo[key]);
		if (seconds !== null) {
			normalized[key] = new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
		}
	}
	return normalized;
}

export async function callUpstreamGitHub(opts: {
	origin: string;
	method: string;
	pathWithQuery: string;
	token?: string | null;
	etag?: string | null;
	accept?: string | null;
	body?: string | null;
	contentType?: string | null;
}): Promise<UpstreamGitHubResponse> {
	const url = `${opts.origin.replace(/\/+$/, "")}${opts.pathWithQuery.startsWith("/") ? "" : "/"}${opts.pathWithQuery}`;
	const headers = new Headers();
	headers.set("accept", opts.accept ?? "application/vnd.github+json");
	headers.set("x-github-api-version", "2022-11-28");
	headers.set("user-agent", "subhub-edge-cache/0.1");
	if (opts.token) {
		headers.set("authorization", `Bearer ${opts.token}`);
	}
	if (opts.etag) {
		headers.set("if-none-match", opts.etag);
	}
	if (opts.body !== undefined && opts.body !== null) {
		headers.set("content-type", opts.contentType ?? "application/json");
	}

	const response = await fetch(url, {
		method: opts.method,
		headers,
		body: opts.method === "GET" || opts.method === "HEAD" ? undefined : (opts.body ?? undefined),
	});

	const pickedHeaders: Record<string, string> = {};
	for (const name of FORWARDED_RESPONSE_HEADERS) {
		const value = response.headers.get(name);
		if (value !== null) {
			pickedHeaders[name] = value;
		}
	}

	const body = response.status === 304 || response.status === 204 ? "" : await response.text();

	return {
		status: response.status,
		ok: response.ok,
		notModified: response.status === 304,
		etag: response.headers.get("etag"),
		contentType: response.headers.get("content-type") ?? "application/json; charset=utf-8",
		headers: pickedHeaders,
		body,
		rateLimit: parseRateLimit(response.status, response.headers, body),
	};
}
