import { vi } from "vite-plus/test";

const ORIGIN = "https://api.github.com";

type Item = Record<string, unknown>;

export interface FakeResponse {
	status: number;
	headers?: Record<string, string>;
	body?: unknown;
}

export interface LoggedRequest {
	path: string;
	url: URL;
	etag: string | null;
	status: number;
}

function hash(text: string): string {
	let h = 0;
	for (let i = 0; i < text.length; i++) {
		h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
	}
	return (h >>> 0).toString(16);
}

/**
 * Stands in for api.github.com: paginates listings with `Link` headers in GitHub's
 * `/repositories/:id` form, honours `since` and `If-None-Match`, and reports quota.
 */
export class FakeGitHubApi {
	readonly requests: LoggedRequest[] = [];
	remaining = 5000;
	resetAt = 0;
	/** Answers instead of the listing when it returns a response. */
	intercept: (path: string, url: URL) => FakeResponse | undefined = () => undefined;

	private readonly listings = new Map<string, { items: Item[]; envelope?: string }>();
	private readonly objects = new Map<string, Item>();

	constructor(
		private readonly fullName: string,
		private readonly repoId: number,
		/** Overrides `per_page`, so a few items already span several pages. */
		private readonly pageSize = 2,
	) {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
			this.handle(new Request(input as RequestInfo, init)),
		);
	}

	/** Paths are relative to the repository, e.g. `/labels`. */
	list(path: string, items: Item[], envelope?: string): void {
		this.listings.set(path, { items, envelope });
	}

	object(path: string, value: Item): void {
		this.objects.set(path, value);
	}

	paths(): string[] {
		return this.requests.map(({ path, url }) => {
			const page = url.searchParams.get("page");
			return page ? `${path}#${page}` : path;
		});
	}

	private handle(request: Request): Response {
		const url = new URL(request.url);
		const prefix = [`/repos/${this.fullName}`, `/repositories/${this.repoId}`].find((p) =>
			url.pathname.startsWith(p),
		);
		if (url.origin !== ORIGIN || prefix === undefined) {
			throw new Error(`Unexpected outbound fetch in test: ${request.url}`);
		}
		const path = url.pathname.slice(prefix.length);
		const etag = request.headers.get("if-none-match");
		const answer = this.intercept(path, url) ?? this.answer(path, url);
		const body = answer.body === undefined ? "" : JSON.stringify(answer.body);
		const headers = new Headers({
			"content-type": "application/json",
			"x-ratelimit-limit": "5000",
			"x-ratelimit-remaining": String(this.remaining),
			"x-ratelimit-reset": String(this.resetAt / 1000),
			"x-ratelimit-resource": "core",
			...answer.headers,
		});
		let status = answer.status;
		if (status === 200) {
			const current = `"${hash(body)}"`;
			headers.set("etag", current);
			if (etag === current) {
				status = 304;
				headers.delete("link");
			}
		}
		this.requests.push({ path, url, etag, status });
		return new Response(status === 304 ? null : body, { status, headers });
	}

	private answer(path: string, url: URL): FakeResponse {
		const object = this.objects.get(path);
		if (object) {
			return { status: 200, body: object };
		}
		const listing = this.listings.get(path);
		if (!listing) {
			return { status: 404, body: { message: "Not Found" } };
		}
		const since = url.searchParams.get("since");
		let items = listing.items.filter((item) => !since || String(item.updated_at) >= since);
		if (url.searchParams.get("sort") === "updated") {
			items = items.toSorted((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
		}
		const page = Number(url.searchParams.get("page") ?? "1");
		const lastPage = Math.max(1, Math.ceil(items.length / this.pageSize));
		const headers: Record<string, string> = {};
		if (page < lastPage) {
			const link = (target: number, rel: string): string => {
				const to = new URL(`/repositories/${this.repoId}${path}${url.search}`, ORIGIN);
				to.searchParams.set("page", String(target));
				return `<${to.toString()}>; rel="${rel}"`;
			};
			headers.link = `${link(page + 1, "next")}, ${link(lastPage, "last")}`;
		}
		const slice = items.slice((page - 1) * this.pageSize, page * this.pageSize);
		const body = listing.envelope
			? { total_count: items.length, [listing.envelope]: slice }
			: slice;
		return { status: 200, headers, body };
	}
}
