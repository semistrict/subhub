import type { RepoDO } from "../do/repo.do.ts";
import {
	type GitMirrorTarget,
	readBlobFromArtifacts,
	readCommitsFromArtifacts,
	readContentFromArtifacts,
	readTreeFromArtifacts,
} from "../lib/git-mirror.ts";
import type { JsonObject } from "../types.ts";
import {
	buildOpenEndedLinkHeader,
	githubJsonResponse,
	parsePagination,
} from "../lib/pagination.ts";

const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const JSON_MEDIA_TYPES = new Set([
	"*/*",
	"application/*",
	"application/json",
	"application/vnd.github+json",
	"application/vnd.github.json",
	"application/vnd.github.v3+json",
]);
/** `GET /commits` filters that Artifacts cannot evaluate. */
const COMMIT_FILTERS = ["path", "author", "committer", "since", "until"];

/** Resolves a ref to a commit; null means RepoDO does not know it. */
export async function resolveRef(
	repoStub: DurableObjectStub<RepoDO>,
	ref: string | null,
): Promise<string | null> {
	return ref !== null && SHA_PATTERN.test(ref) ? ref.toLowerCase() : repoStub.resolveRefSha(ref);
}

/** Media types such as `raw`, `html`, and `object` change the response body. */
function wantsDefaultJson(request: Request): boolean {
	const accept = request.headers.get("accept") ?? "*/*";
	return accept
		.split(",")
		.map((entry) => entry.split(";", 1)[0]?.trim().toLowerCase() ?? "")
		.every((mediaType) => JSON_MEDIA_TYPES.has(mediaType));
}

/**
 * Serves Git content routes from the Artifacts mirror. Returns null for any other route, and
 * whenever the mirror cannot give the answer GitHub would, so that the caller falls back to the
 * ETag cache.
 */
export async function serveGitContent(params: {
	request: Request;
	url: URL;
	subPath: string;
	target: GitMirrorTarget;
	repoStub: DurableObjectStub<RepoDO>;
}): Promise<Response | null> {
	const { request, url, subPath, target, repoStub } = params;
	if (!target.artifacts || !wantsDefaultJson(request)) {
		return null;
	}
	const respond = (body: JsonObject | null): Response | null =>
		body && githubJsonResponse(body, { cacheStatus: "ARTIFACTS" });

	const contentsMatch = /^\/contents\/(.*[^/])$/.exec(subPath);
	if (contentsMatch?.[1]) {
		const requestedRef = url.searchParams.get("ref") || null;
		const commitSha = await resolveRef(repoStub, requestedRef);
		if (!commitSha) {
			return null;
		}
		return respond(
			await readContentFromArtifacts(target, {
				commitSha,
				ref: requestedRef ?? target.defaultBranch ?? commitSha,
				path: decodeURIComponent(contentsMatch[1]),
			}),
		);
	}

	const objectMatch = /^\/git\/(trees|blobs)\/([0-9a-f]{40})$/i.exec(subPath);
	if (objectMatch?.[2]) {
		const sha = objectMatch[2].toLowerCase();
		if (objectMatch[1] === "blobs") {
			return respond(await readBlobFromArtifacts(target, sha));
		}
		// GitHub treats any value of `recursive`, even "0", as true.
		return url.searchParams.has("recursive")
			? null
			: respond(await readTreeFromArtifacts(target, sha));
	}

	if (subPath === "/commits" && !COMMIT_FILTERS.some((name) => url.searchParams.has(name))) {
		const commitSha = await resolveRef(repoStub, url.searchParams.get("sha") || null);
		if (!commitSha) {
			return null;
		}
		const { page, perPage, offset } = parsePagination(url);
		const history = await readCommitsFromArtifacts(target, { commitSha, limit: perPage, offset });
		return (
			history &&
			githubJsonResponse(history.commits, {
				cacheStatus: "ARTIFACTS",
				link: buildOpenEndedLinkHeader(url, page, perPage, history.hasMore),
			})
		);
	}

	return null;
}
