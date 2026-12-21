export interface GitHubRateLimitInfo {
	limit: number | null;
	remaining: number | null;
	resetAt: number | null;
	retryAfterMs: number | null;
}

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

export function parseRateLimitHeaders(headers: Headers): GitHubRateLimitInfo {
	const parseNum = (name: string): number | null => {
		const val = headers.get(name);
		if (!val) {
			return null;
		}
		const n = Number(val);
		return Number.isFinite(n) ? n : null;
	};

	const resetSec = parseNum("x-ratelimit-reset");
	const retryAfterSec = parseNum("retry-after");

	return {
		limit: parseNum("x-ratelimit-limit"),
		remaining: parseNum("x-ratelimit-remaining"),
		resetAt: resetSec !== null ? resetSec * 1000 : null,
		retryAfterMs: retryAfterSec !== null ? retryAfterSec * 1000 : null,
	};
}

export function shouldBackoffBackgroundSync(
	remaining: number | null,
	resetAt: number | null,
	safetyWatermark = 500,
): number | null {
	if (remaining === null || remaining >= safetyWatermark) {
		return null;
	}
	const now = Date.now();
	if (resetAt !== null && resetAt > now) {
		// Add 5-30s deterministic jitter spread so repos don't wake in lockstep
		return resetAt - now + 5_000;
	}
	return 60_000;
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

	const rateLimit = parseRateLimitHeaders(response.headers);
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
		rateLimit,
	};
}
