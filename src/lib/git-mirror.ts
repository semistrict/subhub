import type { JsonObject } from "../types.ts";

/**
 * Reads Git objects from a repository's Cloudflare Artifacts mirror in GitHub REST shapes.
 *
 * Every read is addressed by object ID, never by branch name. Objects are immutable, so a mirror
 * that is absent, importing, or behind GitHub can only miss; it can never return stale data. A null
 * result always means "ask GitHub instead", including where a mirror cannot match GitHub's answer.
 */

export interface GitMirrorTarget {
	artifacts: Artifacts | undefined;
	installationId: number;
	repoId: number;
	owner: string;
	repo: string;
	isPrivate: boolean;
	defaultBranch: string | null;
}

/** GitHub stops inlining file contents above 1 MB. */
const MAX_INLINE_CONTENT_BYTES = 1_000_000;
const MAX_SYMLINK_TARGET_BYTES = 4_096;
/** `ArtifactsRepo.log` returns at most this many commits. */
const MAX_LOG_COMMITS = 1_000;

const NOT_READY_CODES = new Set([
	"NOT_FOUND",
	"CREATE_IN_PROGRESS",
	"IMPORT_IN_PROGRESS",
	"FORK_IN_PROGRESS",
]);

export function artifactRepoName(installationId: number, repoId: number): string {
	return `inst-${installationId}-repo-${repoId}`;
}

export function artifactsErrorCode(error: unknown): string | null {
	if (error instanceof Error && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return null;
}

async function readMirror<T>(
	target: GitMirrorTarget,
	read: (repo: ArtifactsRepo) => Promise<T | null>,
): Promise<T | null> {
	if (!target.artifacts) {
		return null;
	}
	const name = artifactRepoName(target.installationId, target.repoId);
	try {
		using repo = await target.artifacts.get(name);
		return await read(repo);
	} catch (error) {
		const code = artifactsErrorCode(error);
		if (!code || !NOT_READY_CODES.has(code)) {
			console.warn("Artifacts read failed; falling back to GitHub", {
				mirror: name,
				code,
				message: error instanceof Error ? error.message : String(error),
			});
		}
		return null;
	}
}

async function gitBlobSha(bytes: Uint8Array): Promise<string> {
	const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
	const object = new Uint8Array(header.byteLength + bytes.byteLength);
	object.set(header);
	object.set(bytes, header.byteLength);
	return new Uint8Array(await crypto.subtle.digest("SHA-1", object)).toHex();
}

function encodePath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

function apiUrl(target: GitMirrorTarget, path: string): string {
	return `https://api.github.com/repos/${target.owner}/${target.repo}${path}`;
}

function htmlUrl(target: GitMirrorTarget, path: string): string {
	return `https://github.com/${target.owner}/${target.repo}${path}`;
}

/**
 * `readFile` does not say whether it followed a path to a regular file or to a symlink, whose blob
 * is just its target path. Only blobs that could be such a path are worth the tree walk.
 */
function couldBeSymlink(bytes: Uint8Array): boolean {
	return (
		bytes.byteLength <= MAX_SYMLINK_TARGET_BYTES && !bytes.includes(0x0a) && !bytes.includes(0)
	);
}

async function isRegularFile(
	repo: ArtifactsRepo,
	commitSha: string,
	path: string,
): Promise<boolean> {
	const segments = path.split("/");
	const fileName = segments.pop();
	const commit = await repo.readCommit(commitSha);
	let treeSha = commit?.treeHash;
	for (const segment of segments) {
		const entries = treeSha ? await repo.readTree(treeSha) : null;
		treeSha = entries?.find((entry) => entry.name === segment && entry.type === "tree")?.hash;
	}
	const entries = treeSha ? await repo.readTree(treeSha) : null;
	const type = entries?.find((entry) => entry.name === fileName)?.type;
	return type === "blob" || type === "exec";
}

/**
 * Reads a regular file for `GET /contents/:path`. Directories, symlinks, submodules, and files too
 * large to inline return null.
 *
 * `ref` is what the client asked for and only appears in URLs; `commitSha` decides what is read.
 */
export async function readContentFromArtifacts(
	target: GitMirrorTarget,
	params: { commitSha: string; ref: string; path: string },
): Promise<JsonObject | null> {
	const { commitSha, ref, path } = params;
	return readMirror(target, async (repo) => {
		const blob = await repo.readFile({ ref: commitSha, path });
		if (!blob || blob.size > MAX_INLINE_CONTENT_BYTES) {
			return null;
		}
		const bytes = new Uint8Array(await blob.arrayBuffer());
		if (couldBeSymlink(bytes) && !(await isRegularFile(repo, commitSha, path))) {
			return null;
		}
		const sha = await gitBlobSha(bytes);
		const url = `${apiUrl(target, `/contents/${encodePath(path)}`)}?ref=${encodeURIComponent(ref)}`;
		const gitUrl = apiUrl(target, `/git/blobs/${sha}`);
		const fileHtmlUrl = htmlUrl(target, `/blob/${encodePath(ref)}/${encodePath(path)}`);
		return {
			type: "file",
			encoding: "base64",
			size: bytes.byteLength,
			name: path.split("/").at(-1),
			path,
			content: bytes.toBase64(),
			sha,
			url,
			git_url: gitUrl,
			html_url: fileHtmlUrl,
			// For private repositories GitHub adds a signed token, which a mirror cannot produce.
			download_url: target.isPrivate
				? null
				: `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${encodePath(ref)}/${encodePath(path)}`,
			_links: { self: url, git: gitUrl, html: fileHtmlUrl },
		};
	});
}

const GITHUB_ENTRY_TYPES: Record<ArtifactsTreeEntryType, string> = {
	tree: "tree",
	blob: "blob",
	exec: "blob",
	symlink: "blob",
	gitlink: "commit",
};

/** Reads one level of a tree. Artifacts does not report blob sizes, so entries omit `size`. */
export async function readTreeFromArtifacts(
	target: GitMirrorTarget,
	sha: string,
): Promise<JsonObject | null> {
	return readMirror(target, async (repo) => {
		const entries = await repo.readTree(sha);
		return (
			entries && {
				sha,
				url: apiUrl(target, `/git/trees/${sha}`),
				truncated: false,
				tree: entries.map((entry) => {
					const type = GITHUB_ENTRY_TYPES[entry.type];
					return {
						path: entry.name,
						// Git stores tree modes without the leading zero that GitHub returns.
						mode: entry.mode.padStart(6, "0"),
						type,
						sha: entry.hash,
						...(type === "commit" ? {} : { url: apiUrl(target, `/git/${type}s/${entry.hash}`) }),
					};
				}),
			}
		);
	});
}

export async function readBlobFromArtifacts(
	target: GitMirrorTarget,
	sha: string,
): Promise<JsonObject | null> {
	return readMirror(target, async (repo) => {
		const blob = await repo.readBlob(sha);
		if (!blob) {
			return null;
		}
		const bytes = new Uint8Array(await blob.arrayBuffer());
		return {
			sha,
			size: bytes.byteLength,
			encoding: "base64",
			content: bytes.toBase64(),
			url: apiUrl(target, `/git/blobs/${sha}`),
		};
	});
}

function toGitHubCommit(target: GitMirrorTarget, commit: ArtifactsCommitMetadata): JsonObject {
	const identity = (person: { name: string; email: string }, seconds: number): JsonObject => ({
		name: person.name,
		email: person.email,
		date: new Date(seconds * 1000).toISOString().replace(".000Z", "Z"),
	});
	const commitUrls = (sha: string): JsonObject => ({
		sha,
		url: apiUrl(target, `/commits/${sha}`),
		html_url: htmlUrl(target, `/commit/${sha}`),
	});
	return {
		...commitUrls(commit.hash),
		comments_url: apiUrl(target, `/commits/${commit.hash}/comments`),
		commit: {
			message: commit.message,
			tree: { sha: commit.treeHash, url: apiUrl(target, `/git/trees/${commit.treeHash}`) },
			author: identity(commit.author, commit.authoredAt),
			committer: identity(commit.committer, commit.committedAt),
			url: apiUrl(target, `/git/commits/${commit.hash}`),
		},
		// Git knows names and emails, not GitHub accounts. GitHub also uses null for "no account".
		author: null,
		committer: null,
		parents: commit.parents.map(commitUrls),
	};
}

/**
 * Reads a page of history. Artifacts walks first parents only while GitHub lists every reachable
 * commit, so the two agree just while history is linear: a merge before the end of the page
 * returns null.
 */
export async function readCommitsFromArtifacts(
	target: GitMirrorTarget,
	params: { commitSha: string; limit: number; offset: number },
): Promise<{ commits: JsonObject[]; hasMore: boolean } | null> {
	const end = params.offset + params.limit;
	if (end >= MAX_LOG_COMMITS) {
		return null;
	}
	return readMirror(target, async (repo) => {
		const history = await repo.log({ ref: params.commitSha, limit: end + 1 });
		const reachesPage = history.slice(0, end);
		if (history.length === 0 || reachesPage.some((commit) => commit.parents.length > 1)) {
			return null;
		}
		return {
			commits: reachesPage.slice(params.offset).map((commit) => toGitHubCommit(target, commit)),
			hasMore: history.length > end,
		};
	});
}
