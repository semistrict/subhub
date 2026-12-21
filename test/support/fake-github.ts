import { env } from "cloudflare:workers";
import { vi } from "vite-plus/test";
import { type GitRefUpdate, pushPack } from "../../src/lib/git-protocol.ts";
import { type GitObject, pack } from "./git-objects.ts";

const PUSH_LIMITS = { maxBytes: 64 * 1024 * 1024, maxObjects: 50_000 };

export interface RestCall {
	path: string;
	ifNoneMatch: string | null;
}

/**
 * A stand-in for one GitHub repository. Git traffic to `GITHUB_GIT_ORIGIN` is answered by real Git
 * (a second repository in the local Artifacts simulator), REST traffic by a canned ETagged reply.
 */
export class FakeGitHub {
	readonly restCalls: RestCall[] = [];
	readonly gitCalls: string[] = [];
	/** Runs before each Git request is answered; throw or return a response to interfere. */
	onGitRequest: ((path: string) => Promise<Response | void> | Response | void) | null = null;
	/** When set, Git requests without this Authorization value get GitHub's 401. */
	requiredAuthorization: string | null = null;

	private readonly heads = new Map<string, string>();

	private constructor(
		readonly fullName: string,
		private readonly remote: { url: string; authorization: string },
	) {}

	static async create(fullName: string): Promise<FakeGitHub> {
		const name = `github-${fullName.replace("/", "-")}`;
		const created = await env.ARTIFACTS.create(name, { setDefaultBranch: "main" });
		const github = new FakeGitHub(fullName, {
			url: created.remote,
			authorization: `Bearer ${created.token}`,
		});
		github.interceptFetch();
		return github;
	}

	get gitUrl(): string {
		return `${env.GITHUB_GIT_ORIGIN}/${this.fullName}.git`;
	}

	private interceptFetch(): void {
		const realFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			const url = new URL(request.url);
			if (url.href.startsWith(this.gitUrl)) {
				return this.answerGit(realFetch, request, url.href.slice(this.gitUrl.length));
			}
			if (url.origin === env.GITHUB_API_ORIGIN) {
				return this.answerRest(request, url);
			}
			return realFetch(input, init);
		});
	}

	private async answerGit(
		realFetch: typeof fetch,
		request: Request,
		path: string,
	): Promise<Response> {
		this.gitCalls.push(path);
		const interference = await this.onGitRequest?.(path);
		if (interference) {
			return interference;
		}
		if (
			this.requiredAuthorization !== null &&
			request.headers.get("authorization") !== this.requiredAuthorization
		) {
			return new Response("Repository not found.", { status: 401 });
		}
		const headers = new Headers(request.headers);
		headers.set("authorization", this.remote.authorization);
		return realFetch(`${this.remote.url}${path}`, {
			method: request.method,
			headers,
			body: request.method === "POST" ? await request.arrayBuffer() : undefined,
		});
	}

	private answerRest(request: Request, url: URL): Response {
		const ifNoneMatch = request.headers.get("if-none-match");
		this.restCalls.push({ path: `${url.pathname}${url.search}`, ifNoneMatch });
		const headers = { etag: '"upstream-v1"', "content-type": "application/json" };
		return ifNoneMatch === headers.etag
			? new Response(null, { status: 304, headers })
			: Response.json({ servedBy: "github" }, { headers });
	}

	/** Pushes objects and moves refs. A null SHA deletes the ref. */
	async push(objects: GitObject[], refs: Record<string, string | null>): Promise<void> {
		const updates: GitRefUpdate[] = Object.entries(refs).map(([ref, newSha]) => ({
			ref,
			oldSha: this.heads.get(ref) ?? null,
			newSha,
		}));
		const needsPack = updates.some((update) => update.newSha !== null);
		const rejected = await pushPack(this.remote, {
			updates,
			pack: needsPack ? [await pack(objects)] : null,
			limits: PUSH_LIMITS,
		});
		if (rejected.size > 0) {
			throw new Error(`Fixture push rejected: ${JSON.stringify([...rejected])}`);
		}
		for (const [ref, sha] of Object.entries(refs)) {
			if (sha === null) {
				this.heads.delete(ref);
			} else {
				this.heads.set(ref, sha);
			}
		}
	}
}
