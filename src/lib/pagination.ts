export interface PaginationParams {
	page: number;
	perPage: number;
	offset: number;
}

export function parsePagination(url: URL, defaultPerPage = 30, maxPerPage = 100): PaginationParams {
	const rawPage = Number(url.searchParams.get("page") ?? "1");
	const rawPerPage = Number(url.searchParams.get("per_page") ?? String(defaultPerPage));

	const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
	const perPage =
		Number.isFinite(rawPerPage) && rawPerPage >= 1
			? Math.min(Math.floor(rawPerPage), maxPerPage)
			: defaultPerPage;

	return {
		page,
		perPage,
		offset: (page - 1) * perPage,
	};
}

function pageUrl(url: URL, page: number, perPage: number): string {
	const target = new URL(url.toString());
	target.searchParams.set("page", String(page));
	target.searchParams.set("per_page", String(perPage));
	return target.toString();
}

export function buildLinkHeader(
	url: URL,
	page: number,
	perPage: number,
	totalCount: number,
): string | null {
	const lastPage = Math.max(1, Math.ceil(totalCount / perPage));
	if (lastPage <= 1) {
		return null;
	}

	const links: string[] = [];
	const makeUrl = (targetPage: number): string => pageUrl(url, targetPage, perPage);

	if (page > 1) {
		links.push(`<${makeUrl(page - 1)}>; rel="prev"`);
		links.push(`<${makeUrl(1)}>; rel="first"`);
	}
	if (page < lastPage) {
		links.push(`<${makeUrl(page + 1)}>; rel="next"`);
		links.push(`<${makeUrl(lastPage)}>; rel="last"`);
	}

	return links.length > 0 ? links.join(", ") : null;
}

/** Maps each `rel` of a `Link` header to its URL. */
export function parseLinkHeader(header: string | null): Record<string, string | undefined> {
	const links: Record<string, string | undefined> = {};
	for (const match of (header ?? "").matchAll(/<([^>]+)>\s*;[^,<]*\brel="([^"]+)"/g)) {
		links[match[2]!] = match[1]!;
	}
	return links;
}

/** Builds a `Link` header when only the existence of a next page is known, not the total. */
export function buildOpenEndedLinkHeader(
	url: URL,
	page: number,
	perPage: number,
	hasMore: boolean,
): string | null {
	const links: string[] = [];
	if (page > 1) {
		links.push(`<${pageUrl(url, page - 1, perPage)}>; rel="prev"`);
		links.push(`<${pageUrl(url, 1, perPage)}>; rel="first"`);
	}
	if (hasMore) {
		links.push(`<${pageUrl(url, page + 1, perPage)}>; rel="next"`);
	}
	return links.length > 0 ? links.join(", ") : null;
}

/**
 * Points an upstream `Link` header back at Subhub. GitHub links to its own origin, often under
 * `/repositories/:id`, where a Subhub API key is useless; only the query names the page.
 */
export function rewriteUpstreamLinkHeader(link: string, requestUrl: URL): string {
	return link.replace(/<([^>]+)>/g, (_match, target: string) => {
		const rewritten = new URL(requestUrl);
		rewritten.search = new URL(target).search;
		return `<${rewritten.toString()}>`;
	});
}

export type CacheStatus = "HIT" | "MISS" | "REVALIDATED" | "WRITE_THROUGH" | "PROXY" | "ARTIFACTS";

export function jsonArrayBody(itemsJson: string[]): string {
	return `[${itemsJson.join(",")}]`;
}

export function githubRawJsonResponse(
	jsonBody: string,
	opts?: {
		status?: number;
		cacheStatus?: CacheStatus;
		link?: string | null;
		etag?: string | null;
		extraHeaders?: Record<string, string>;
	},
): Response {
	const headers = new Headers({
		"content-type": "application/json; charset=utf-8",
		"x-github-media-type": "github.v3; format=json",
		"x-ratelimit-limit": "999999",
		"x-ratelimit-remaining": "999999",
		"x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
		"x-subhub-cache": opts?.cacheStatus ?? "HIT",
	});
	if (opts?.link) {
		headers.set("link", opts.link);
	}
	if (opts?.etag) {
		headers.set("etag", opts.etag);
	}
	if (opts?.extraHeaders) {
		for (const [k, v] of Object.entries(opts.extraHeaders)) {
			headers.set(k, v);
		}
	}
	return new Response(jsonBody, {
		status: opts?.status ?? 200,
		headers,
	});
}

export function githubJsonResponse(
	data: unknown,
	opts?: {
		status?: number;
		cacheStatus?: CacheStatus;
		link?: string | null;
		etag?: string | null;
		extraHeaders?: Record<string, string>;
	},
): Response {
	return githubRawJsonResponse(JSON.stringify(data), opts);
}

export function githubErrorResponse(status: number, message: string): Response {
	return githubJsonResponse(
		{
			message,
			documentation_url: "https://docs.github.com/rest",
		},
		{ status, cacheStatus: "HIT" },
	);
}
