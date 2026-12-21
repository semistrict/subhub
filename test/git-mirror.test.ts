import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { repoDoName } from "../src/lib/auth.ts";
import {
	artifactRepoName,
	type GitMirrorTarget,
	readBlobFromArtifacts,
	readCommitsFromArtifacts,
	readContentFromArtifacts,
	readTreeFromArtifacts,
} from "../src/lib/git-mirror.ts";
import { syncGitMirror } from "../src/lib/git-mirror-sync.ts";
import { basicAuthorization, PackTooLargeError, pushPack } from "../src/lib/git-protocol.ts";
import type { GitMirrorSnapshot } from "../src/types.ts";
import { FakeGitHub } from "./support/fake-github.ts";
import { annotatedTag, blob, commit, type GitObject, pack, tree } from "./support/git-objects.ts";
import { ADMIN_SECRET, mintKey, sendWebhook } from "./helpers.ts";

let nextId = 60_000;

afterEach(() => {
	vi.restoreAllMocks();
});

function artifactsError(code: string): Error {
	return Object.assign(new Error(code), { name: "ArtifactsError", code });
}

/** The simulator's binding with some namespace operations replaced. */
function artifactsWith(overrides: Partial<Artifacts>): Artifacts {
	return { ...env.ARTIFACTS, ...overrides };
}

/** What production answers when asked to import a private repository. */
const refuseImport: Partial<Artifacts> = {
	import: async () => {
		throw artifactsError("REMOTE_AUTH_REQUIRED");
	},
};

interface History {
	objects: GitObject[];
	readme: GitObject;
	root: GitObject;
	src: GitObject;
	first: GitObject;
	second: GitObject;
}

async function buildHistory(): Promise<History> {
	const oldReadme = await blob("# Widgets\n");
	const readme = await blob("# Widgets v2\n");
	const code = await blob("export const answer = 42;");
	const script = await blob("#!/bin/sh\n");
	const link = await blob("src/answer.ts");
	const src = await tree([{ name: "answer.ts", mode: "100644", sha: code.sha }]);
	const oldRoot = await tree([{ name: "README.md", mode: "100644", sha: oldReadme.sha }]);
	const root = await tree([
		{ name: "README.md", mode: "100644", sha: readme.sha },
		{ name: "run.sh", mode: "100755", sha: script.sha },
		{ name: "link", mode: "120000", sha: link.sha },
		{ name: "src", mode: "40000", sha: src.sha },
		{ name: "vendor", mode: "160000", sha: "c".repeat(40) },
	]);
	const first = await commit({ tree: oldRoot.sha, message: "first" });
	const second = await commit({
		tree: root.sha,
		parents: [first.sha],
		message: "second",
		seconds: 1_766_000_100,
	});
	return {
		objects: [oldReadme, readme, code, script, link, src, oldRoot, root, first, second],
		readme,
		root,
		src,
		first,
		second,
	};
}

/** Adds one commit that rewrites README.md on top of `parent`. */
async function buildUpdate(
	parent: string,
	content: string,
): Promise<{ objects: GitObject[]; head: GitObject; file: GitObject }> {
	const file = await blob(content);
	const root = await tree([{ name: "README.md", mode: "100644", sha: file.sha }]);
	const head = await commit({ tree: root.sha, parents: [parent], message: "update" });
	return { objects: [file, root, head], head, file };
}

function decode(content: unknown): string {
	return new TextDecoder().decode(Uint8Array.fromBase64(String(content)));
}

describe("syncGitMirror", () => {
	it("seeds a private repository, then relays only what changed", async () => {
		const github = await FakeGitHub.create("sync/private");
		github.requiredAuthorization = basicAuthorization("x-access-token", "ghs_test");
		const history = await buildHistory();
		const tag = await annotatedTag("v1", history.first.sha);
		await github.push([...history.objects, tag], {
			"refs/heads/main": history.second.sha,
			"refs/heads/feature/x": history.first.sha,
			"refs/tags/v1": tag.sha,
		});
		const params = {
			artifacts: artifactsWith(refuseImport),
			name: "sync-private",
			source: { url: github.gitUrl, authorization: github.requiredAuthorization },
		};

		const seeded = await syncGitMirror(params);
		expect(seeded).toMatchObject({ state: "synced", source: { defaultBranch: "main" } });
		expect(seeded.state === "synced" && Object.fromEntries(seeded.source.refs)).toEqual({
			"refs/heads/main": { sha: history.second.sha, type: "commit" },
			"refs/heads/feature/x": { sha: history.first.sha, type: "commit" },
			"refs/tags/v1": { sha: tag.sha, type: "tag" },
		});
		using mirror = await env.ARTIFACTS.get("sync-private");
		expect((await mirror.log({ ref: "main" })).map((entry) => entry.hash)).toEqual([
			history.second.sha,
			history.first.sha,
		]);
		expect(await mirror.log({ ref: "feature/x" })).toHaveLength(1);

		// A force-push, a deletion, and a new branch at an existing commit, in one sync.
		const rewritten = await buildUpdate(history.first.sha, "rewritten\n");
		await github.push(rewritten.objects, {
			"refs/heads/main": rewritten.head.sha,
			"refs/heads/feature/x": null,
			"refs/heads/copy": history.second.sha,
		});
		await syncGitMirror(params);
		expect((await mirror.log({ ref: "main" }))[0]?.hash).toBe(rewritten.head.sha);
		expect((await mirror.log({ ref: "copy" }))[0]?.hash).toBe(history.second.sha);
		expect(await mirror.log({ ref: "feature/x" })).toEqual([]);

		// Nothing changed: only the ref listing is fetched, and no push token outlives its sync.
		github.gitCalls.length = 0;
		await syncGitMirror(params);
		expect(github.gitCalls).toEqual(["/git-upload-pack"]);
		const { tokens } = await mirror.listTokens();
		expect(tokens.filter((token) => token.state === "active")).toHaveLength(1);
	});

	it("reports an import that is still running and never sends credentials to it", async () => {
		const github = await FakeGitHub.create("sync/public");
		const history = await buildHistory();
		await github.push(history.objects, { "refs/heads/main": history.second.sha });
		const importRepo = vi.fn<Artifacts["import"]>(async () => ({}) as ArtifactsCreateRepoResult);
		const artifacts = artifactsWith({
			import: importRepo,
			get: async () => {
				throw artifactsError(importRepo.mock.calls.length > 0 ? "IMPORT_IN_PROGRESS" : "NOT_FOUND");
			},
		});
		const source = { url: github.gitUrl, authorization: "Basic secret" };
		expect(await syncGitMirror({ artifacts, name: "sync-public", source })).toEqual({
			state: "importing",
		});
		expect(importRepo.mock.calls).toEqual([
			[{ source: { url: github.gitUrl }, target: { name: "sync-public" } }],
		]);
	});

	it("clears a failed import so the next attempt can start over", async () => {
		const github = await FakeGitHub.create("sync/failed");
		const history = await buildHistory();
		await github.push(history.objects, { "refs/heads/main": history.second.sha });
		const remove = vi.fn<Artifacts["delete"]>(async () => true);
		const artifacts = artifactsWith({
			delete: remove,
			get: async () => {
				throw artifactsError("IMPORT_FAILED");
			},
		});
		const source = { url: github.gitUrl, authorization: null };
		await expect(syncGitMirror({ artifacts, name: "sync-failed", source })).rejects.toMatchObject({
			code: "IMPORT_FAILED",
		});
		expect(remove).toHaveBeenCalledWith("sync-failed");
	});

	it.each([
		{ limit: "objects", limits: { maxBytes: 1_000_000, maxObjects: 5 } },
		{ limit: "bytes", limits: { maxBytes: 100, maxObjects: 1_000 } },
	])("refuses to push a pack over the $limit limit", async ({ limit, limits }) => {
		const history = await buildHistory();
		const created = await env.ARTIFACTS.create(`push-limit-${limit}`);
		await expect(
			pushPack(
				{ url: created.remote, authorization: `Bearer ${created.token}` },
				{
					updates: [{ ref: "refs/heads/main", oldSha: null, newSha: history.second.sha }],
					pack: [await pack(history.objects)],
					limits,
				},
			),
		).rejects.toBeInstanceOf(PackTooLargeError);
		using repo = await env.ARTIFACTS.get(`push-limit-${limit}`);
		expect(await repo.log({ ref: "main" })).toEqual([]);
	});
});

describe("Artifacts readers", () => {
	async function mirroredHistory(): Promise<{ target: GitMirrorTarget; history: History }> {
		const installationId = nextId++;
		const repoId = nextId++;
		const history = await buildHistory();
		const created = await env.ARTIFACTS.create(artifactRepoName(installationId, repoId));
		await pushPack(
			{ url: created.remote, authorization: `Bearer ${created.token}` },
			{
				updates: [{ ref: "refs/heads/main", oldSha: null, newSha: history.second.sha }],
				pack: [await pack(history.objects)],
				limits: { maxBytes: 1_000_000, maxObjects: 1_000 },
			},
		);
		return {
			history,
			target: {
				artifacts: env.ARTIFACTS,
				installationId,
				repoId,
				owner: "acme",
				repo: "widgets",
				isPrivate: true,
				defaultBranch: "main",
			},
		};
	}

	it("reads files, and leaves paths that are not regular files to GitHub", async () => {
		const { target, history } = await mirroredHistory();
		const read = (path: string, commitSha = history.second.sha) =>
			readContentFromArtifacts(target, { commitSha, ref: "main", path });

		const readme = await read("README.md");
		expect(readme).toMatchObject({
			type: "file",
			name: "README.md",
			sha: history.readme.sha,
			size: 13,
			url: "https://api.github.com/repos/acme/widgets/contents/README.md?ref=main",
			download_url: null,
		});
		expect(decode(readme?.content)).toBe("# Widgets v2\n");

		// No newline, so it has to be told apart from a symlink.
		const nested = await read("src/answer.ts");
		expect(nested).toMatchObject({ name: "answer.ts", path: "src/answer.ts" });
		expect(decode(nested?.content)).toBe("export const answer = 42;");

		for (const path of ["link", "src", "vendor", "missing.md"]) {
			expect(await read(path), path).toBeNull();
		}
		expect(await read("README.md", "d".repeat(40))).toBeNull();

		const publicFile = await readContentFromArtifacts(
			{ ...target, isPrivate: false },
			{ commitSha: history.second.sha, ref: "main", path: "README.md" },
		);
		expect(publicFile?.download_url).toBe(
			"https://raw.githubusercontent.com/acme/widgets/main/README.md",
		);
	});

	it("maps tree entries to GitHub modes and types", async () => {
		const { target, history } = await mirroredHistory();
		const listing = await readTreeFromArtifacts(target, history.root.sha);
		const entries = listing?.tree as { path: string; mode: string; type: string; url?: string }[];
		expect(entries.map(({ path, mode, type }) => [path, mode, type])).toEqual([
			["README.md", "100644", "blob"],
			["link", "120000", "blob"],
			["run.sh", "100755", "blob"],
			["src", "040000", "tree"],
			["vendor", "160000", "commit"],
		]);
		expect(entries[3]?.url).toBe(
			`https://api.github.com/repos/acme/widgets/git/trees/${history.src.sha}`,
		);
		expect(entries[4]).not.toHaveProperty("url");
	});

	it("pages through linear history and declines merged history", async () => {
		const { target, history } = await mirroredHistory();
		const page = (commitSha: string, offset: number, limit = 1) =>
			readCommitsFromArtifacts(target, { commitSha, offset, limit });

		const newest = await page(history.second.sha, 0);
		expect(newest).toMatchObject({
			hasMore: true,
			commits: [
				{
					sha: history.second.sha,
					commit: {
						message: "second",
						tree: { sha: history.root.sha },
						author: { name: "Ada Author", date: "2025-12-17T19:35:00Z" },
						committer: { name: "Carl Committer", date: "2025-12-17T19:36:00Z" },
					},
					parents: [{ sha: history.first.sha }],
				},
			],
		});
		expect(await page(history.second.sha, 1)).toMatchObject({
			hasMore: false,
			commits: [{ sha: history.first.sha }],
		});
		expect(await page(history.second.sha, 990, 30)).toBeNull();

		const merge = await commit({
			tree: history.root.sha,
			parents: [history.second.sha, history.first.sha],
			message: "merge",
		});
		using mirror = await env.ARTIFACTS.get(artifactRepoName(target.installationId, target.repoId));
		const token = await mirror.createToken("write");
		await pushPack(
			{ url: (await mirror.info()).remote, authorization: `Bearer ${token.plaintext}` },
			{
				updates: [{ ref: "refs/heads/merged", oldSha: null, newSha: merge.sha }],
				pack: [await pack([merge])],
				limits: { maxBytes: 1_000_000, maxObjects: 1_000 },
			},
		);
		expect(await page(merge.sha, 0)).toBeNull();
		expect(await page(merge.sha, 1)).toBeNull();
	});

	it.each(["NOT_FOUND", "IMPORT_IN_PROGRESS", "INTERNAL_ERROR"])(
		"misses instead of failing on %s, logging only the unexpected",
		async (code) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
			const target: GitMirrorTarget = {
				artifacts: artifactsWith({
					get: async () => {
						throw artifactsError(code);
					},
				}),
				installationId: 1,
				repoId: 2,
				owner: "acme",
				repo: "widgets",
				isPrivate: true,
				defaultBranch: "main",
			};
			const sha = "a".repeat(40);
			expect(await readBlobFromArtifacts(target, sha)).toBeNull();
			expect(await readTreeFromArtifacts(target, sha)).toBeNull();
			expect(
				await readCommitsFromArtifacts(target, { commitSha: sha, limit: 1, offset: 0 }),
			).toBeNull();
			expect(
				await readContentFromArtifacts(target, { commitSha: sha, ref: "main", path: "a" }),
			).toBeNull();
			expect(warn).toHaveBeenCalledTimes(code === "INTERNAL_ERROR" ? 4 : 0);
		},
	);
});

describe("mirrored repository", () => {
	interface Fixture {
		github: FakeGitHub;
		history: History;
		installationId: number;
		repository: Record<string, unknown>;
		mirrorName: string;
		get: (path: string, headers?: Record<string, string>) => Promise<Response>;
		admin: (method: string, action: string) => Promise<Response>;
		push: (after: string, ref?: string) => Promise<void>;
		runAlarm: () => Promise<GitMirrorSnapshot | null>;
	}

	/** Installs the app on a repository whose GitHub side holds `buildHistory`. */
	async function install(name: string): Promise<Fixture> {
		const installationId = nextId++;
		const repoId = nextId++;
		const fullName = `acme/${name}`;
		const github = await FakeGitHub.create(fullName);
		const history = await buildHistory();
		await github.push(history.objects, { "refs/heads/main": history.second.sha });
		const mirrorName = artifactRepoName(installationId, repoId);
		// The simulator imports with its own Git process, which cannot reach the fake GitHub. An
		// empty mirror is the state a refused import of a private repository leads to.
		await env.ARTIFACTS.create(mirrorName);

		// Real installation payloads have neither `owner` nor `default_branch`.
		await sendWebhook("installation", {
			action: "created",
			installation: { id: installationId, account: { id: 1, login: "acme" } },
			repositories: [{ id: repoId, name, full_name: fullName, private: true }],
		});
		const { token } = await mintKey(installationId, { scopes: ["read"] });
		const repository = {
			id: repoId,
			name,
			full_name: fullName,
			private: true,
			default_branch: "main",
			owner: { login: "acme" },
		};
		const stub = exports.RepoDO.getByName(repoDoName(installationId, repoId));
		return {
			github,
			history,
			installationId,
			repository,
			mirrorName,
			get: (path, headers) =>
				exports.default.fetch(`https://subhub.test/repos/${fullName}${path}`, {
					headers: { authorization: `Bearer ${token}`, ...headers },
				}),
			admin: (method, action) =>
				exports.default.fetch(
					`https://subhub.test/_subhub/installations/${installationId}/repos/${fullName}/${action}`,
					{ method, headers: { authorization: `Bearer ${ADMIN_SECRET}` } },
				),
			push: async (after, ref = "refs/heads/main") => {
				const res = await sendWebhook("push", {
					installation: { id: installationId },
					repository,
					ref,
					after,
				});
				expect(res.status).toBe(200);
			},
			runAlarm: async () => {
				// Make pending work due now rather than waiting out its delay.
				await runInDurableObject(stub, (_instance, state) => {
					state.storage.sql.exec("UPDATE git_mirror SET due_at = 1 WHERE due_at IS NOT NULL");
				});
				const mirrorStatus = async () => (await stub.getStatus())?.gitMirror ?? null;
				const fired = await runDurableObjectAlarm(stub);
				// Work without a delay starts by itself, and stopping background sync can re-arm the alarm
				// meanwhile. So even an alarm fired here may not be the run in progress; wait for that one.
				const unfinished = fired ? ["syncing", "removing"] : ["pending", "syncing", "removing"];
				await vi.waitFor(async () => {
					expect(unfinished).not.toContain((await mirrorStatus())?.status);
				});
				return mirrorStatus();
			},
		};
	}

	const cacheStatus = (response: Response): string | null => response.headers.get("x-subhub-cache");

	it("mirrors on installation and serves every Git route from Artifacts", async () => {
		const { github, history, get, runAlarm } = await install("served");

		const beforeSync = await get("/contents/README.md");
		expect(cacheStatus(beforeSync)).toBe("MISS");
		expect(cacheStatus(await get("/contents/README.md"))).toBe("REVALIDATED");

		expect(await runAlarm()).toMatchObject({
			status: "ready",
			stale: false,
			lastSyncedSha: history.second.sha,
			nextAttemptAt: null,
			lastError: null,
		});
		github.restCalls.length = 0;

		const contents = await get("/contents/README.md");
		expect(cacheStatus(contents)).toBe("ARTIFACTS");
		expect(decode(((await contents.json()) as { content: string }).content)).toBe("# Widgets v2\n");
		const atCommit = await get(`/contents/README.md?ref=${history.first.sha}`);
		expect(cacheStatus(atCommit)).toBe("ARTIFACTS");
		expect(decode(((await atCommit.json()) as { content: string }).content)).toBe("# Widgets\n");

		const treeResponse = await get(`/git/trees/${history.root.sha}`);
		expect(cacheStatus(treeResponse)).toBe("ARTIFACTS");
		expect(await treeResponse.json()).toMatchObject({ sha: history.root.sha, truncated: false });

		const blobResponse = await get(`/git/blobs/${history.readme.sha.toUpperCase()}`);
		expect(cacheStatus(blobResponse)).toBe("ARTIFACTS");
		expect(await blobResponse.json()).toMatchObject({ sha: history.readme.sha, size: 13 });

		const commits = await get("/commits?per_page=1");
		expect(cacheStatus(commits)).toBe("ARTIFACTS");
		expect(commits.headers.get("link")).toMatch(/[?&]page=2[^>]*>; rel="next"/);
		expect(await commits.json()).toMatchObject([{ sha: history.second.sha }]);
		const lastPage = await get("/commits?sha=main&per_page=1&page=2");
		expect(lastPage.headers.get("link")).not.toContain('rel="next"');
		expect(await lastPage.json()).toMatchObject([{ sha: history.first.sha }]);

		// The sync also taught RepoDO the refs that no webhook has mentioned.
		const ref = await get("/git/ref/heads/main");
		expect(await ref.json()).toMatchObject({ object: { sha: history.second.sha } });
		expect(github.restCalls).toEqual([]);
	});

	it("asks GitHub whenever the mirror cannot give GitHub's answer", async () => {
		const { history, get, runAlarm } = await install("declined");
		await runAlarm();
		for (const path of [
			"/contents/src",
			"/contents/link",
			"/contents/README.md?ref=unknown-branch",
			`/git/trees/${history.root.sha}?recursive=1`,
			`/git/blobs/${"e".repeat(40)}`,
			"/commits?path=README.md",
			"/commits?since=2025-01-01T00:00:00Z",
		]) {
			expect(cacheStatus(await get(path)), path).toBe("MISS");
		}
		const raw = await get("/contents/README.md", { accept: "application/vnd.github.raw+json" });
		expect(cacheStatus(raw)).toBe("MISS");
		const live = await get("/contents/README.md", { "x-subhub-mode": "live" });
		expect(cacheStatus(live)).not.toBe("ARTIFACTS");
	});

	it("falls back while the mirror is behind a push, then catches up", async () => {
		const { github, history, get, push, admin, runAlarm } = await install("stale");
		await runAlarm();
		const update = await buildUpdate(history.second.sha, "pushed\n");
		await github.push(update.objects, { "refs/heads/main": update.head.sha });
		await push(update.head.sha);

		expect(cacheStatus(await get("/contents/README.md"))).toBe("MISS");
		expect(cacheStatus(await get("/commits"))).toBe("MISS");
		// Immutable objects stay served: they cannot be stale.
		expect(cacheStatus(await get(`/git/blobs/${history.readme.sha}`))).toBe("ARTIFACTS");
		const status = (await (await admin("GET", "status")).json()) as {
			repo: { gitMirror: GitMirrorSnapshot };
		};
		expect(status.repo.gitMirror).toMatchObject({
			stale: true,
			lastSyncedSha: history.second.sha,
		});

		expect(await runAlarm()).toMatchObject({ status: "ready", stale: false });
		const caughtUp = await get("/contents/README.md");
		expect(cacheStatus(caughtUp)).toBe("ARTIFACTS");
		expect(decode(((await caughtUp.json()) as { content: string }).content)).toBe("pushed\n");
	});

	it("runs again when a push lands during a sync, and keeps the newer ref", async () => {
		const { github, history, push, get, runAlarm } = await install("racing");
		const update = await buildUpdate(history.second.sha, "raced\n");
		let raced = false;
		github.onGitRequest = async () => {
			if (raced) {
				return;
			}
			raced = true;
			// GitHub answers this listing with the old head after the webhook for the new one.
			await push(update.head.sha);
		};
		expect(await runAlarm()).toMatchObject({
			status: "pending",
			stale: true,
			nextAttemptAt: expect.any(Number),
		});
		expect(cacheStatus(await get("/contents/README.md"))).toBe("MISS");

		await github.push(update.objects, { "refs/heads/main": update.head.sha });
		expect(await runAlarm()).toMatchObject({ status: "ready", stale: false });
		expect(cacheStatus(await get("/contents/README.md"))).toBe("ARTIFACTS");
	});

	it("records failures, backs off, and recovers through the admin endpoint", async () => {
		const { github, admin, runAlarm } = await install("failing");
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		github.onGitRequest = () => new Response("unavailable", { status: 503 });

		const first = await runAlarm();
		expect(first).toMatchObject({ status: "failed", attempts: 1, lastSyncedSha: null });
		expect(first?.lastError).toContain("HTTP 503");
		const second = await runAlarm();
		expect(second?.attempts).toBe(2);
		expect((second?.nextAttemptAt ?? 0) - Date.now()).toBeGreaterThan(50_000);

		github.onGitRequest = null;
		const requested = await admin("POST", "mirror-git");
		expect(requested.status).toBe(202);
		expect(await requested.json()).toMatchObject({
			gitMirror: { status: "pending", attempts: 0 },
		});
		expect(await runAlarm()).toMatchObject({ status: "ready", lastError: null });
	});

	it("deletes the mirror when the repository leaves the installation", async () => {
		const { installationId, repository, mirrorName, get, runAlarm } = await install("removed");
		await runAlarm();
		await sendWebhook("installation_repositories", {
			action: "removed",
			installation: { id: installationId },
			repositories_added: [],
			repositories_removed: [repository],
		});
		expect(await runAlarm()).toBeNull();
		await expect(env.ARTIFACTS.get(mirrorName)).rejects.toMatchObject({ code: "NOT_FOUND" });
		const denied = await get("/contents/README.md", { "cache-control": "no-cache" });
		expect(denied.status).toBe(404);
	});

	it("drops every repository when the app is uninstalled", async () => {
		const { installationId, repository, mirrorName, get, runAlarm } = await install("uninstalled");
		await sendWebhook("installation", {
			action: "deleted",
			installation: { id: installationId, account: { id: 1, login: "acme" } },
			repositories: [repository],
		});
		expect(await runAlarm()).toBeNull();
		await expect(env.ARTIFACTS.get(mirrorName)).rejects.toMatchObject({ code: "NOT_FOUND" });
		const denied = await get("/contents/README.md", { "cache-control": "no-cache" });
		expect(denied.status).toBe(404);
	});

	it("rejects mirror requests that are unauthenticated or for unknown repositories", async () => {
		const url = "https://subhub.test/_subhub/installations/1/repos/acme/nope/mirror-git";
		expect((await exports.default.fetch(url, { method: "POST" })).status).toBe(401);
		const unknown = await exports.default.fetch(url, {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN_SECRET}` },
		});
		expect(unknown.status).toBe(404);
	});
});
