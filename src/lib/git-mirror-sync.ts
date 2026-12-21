import { artifactsErrorCode } from "./git-mirror.ts";
import {
	fetchPack,
	type GitRefListing,
	type GitRefUpdate,
	type GitRemote,
	GitRemoteError,
	listPushRefs,
	listRemoteRefs,
	pushPack,
} from "./git-protocol.ts";

/**
 * Brings an Artifacts repository up to date with its GitHub source.
 *
 * `Artifacts.import` only accepts public repositories, copies only the default branch, and cannot
 * refresh an existing repository. It is therefore used just to seed public mirrors without the push
 * size limit. Everything else (private repositories, other branches, tags, and every later update)
 * is relayed: GitHub builds a pack of exactly the missing objects and it streams into Artifacts.
 */

/** Artifacts push limits: https://developers.cloudflare.com/artifacts/platform/limits/ */
const PUSH_LIMITS = { maxBytes: 64 * 1024 * 1024, maxObjects: 50_000 };
/** Longer than a Durable Object alarm may run. */
const PUSH_TOKEN_TTL_SECONDS = 20 * 60;

const IN_PROGRESS_CODES = new Set(["CREATE_IN_PROGRESS", "IMPORT_IN_PROGRESS", "FORK_IN_PROGRESS"]);

export type GitMirrorSyncResult =
	| { state: "importing" }
	| { state: "synced"; source: GitRefListing };

async function openMirror(
	artifacts: Artifacts,
	name: string,
): Promise<ArtifactsRepo | "missing" | "in-progress"> {
	try {
		return await artifacts.get(name);
	} catch (error) {
		const code = artifactsErrorCode(error);
		if (code === "NOT_FOUND") {
			return "missing";
		}
		if (code && IN_PROGRESS_CODES.has(code)) {
			return "in-progress";
		}
		if (code === "IMPORT_FAILED") {
			// The import failed after `import()` returned. Clear it so the next attempt starts over.
			await artifacts.delete(name);
		}
		throw error;
	}
}

async function provisionMirror(
	artifacts: Artifacts,
	name: string,
	sourceUrl: string,
	source: GitRefListing,
): Promise<void> {
	try {
		if (source.refs.size > 0) {
			try {
				await artifacts.import({ source: { url: sourceUrl }, target: { name } });
				return;
			} catch (error) {
				if (artifactsErrorCode(error) !== "REMOTE_AUTH_REQUIRED") {
					throw error;
				}
				// Private repository: start empty and let the relay fill it.
			}
		}
		await artifacts.create(name, { setDefaultBranch: source.defaultBranch ?? undefined });
	} catch (error) {
		if (artifactsErrorCode(error) !== "ALREADY_EXISTS") {
			throw error;
		}
	}
}

function diffRefs(source: GitRefListing, mirrored: Map<string, string>): GitRefUpdate[] {
	const updates: GitRefUpdate[] = [];
	for (const [ref, { sha }] of source.refs) {
		const oldSha = mirrored.get(ref) ?? null;
		if (oldSha !== sha) {
			updates.push({ ref, oldSha, newSha: sha });
		}
	}
	for (const [ref, oldSha] of mirrored) {
		if (!source.refs.has(ref)) {
			updates.push({ ref, oldSha, newSha: null });
		}
	}
	return updates;
}

async function relayMissingObjects(
	sourceRemote: GitRemote,
	source: GitRefListing,
	mirror: ArtifactsRepo,
): Promise<void> {
	const { remote } = await mirror.info();
	const token = await mirror.createToken("write", PUSH_TOKEN_TTL_SECONDS);
	try {
		const mirrorRemote = { url: remote, authorization: `Bearer ${token.plaintext}` };
		const mirrored = await listPushRefs(mirrorRemote);
		const updates = diffRefs(source, mirrored);
		if (updates.length === 0) {
			return;
		}
		const wants = new Set(updates.map((update) => update.newSha).filter((sha) => sha !== null));
		const pack =
			wants.size > 0 ? fetchPack(sourceRemote, { wants, haves: new Set(mirrored.values()) }) : null;
		const rejected = await pushPack(mirrorRemote, { updates, pack, limits: PUSH_LIMITS });
		for (const { ref, newSha } of updates) {
			// A leftover branch is harmless because reads go by commit; a missing commit is not.
			if (newSha !== null && rejected.has(ref)) {
				throw new GitRemoteError(`Artifacts rejected ${ref}: ${rejected.get(ref)}`);
			}
		}
	} finally {
		// The token expires on its own, so failing to revoke it must not fail the sync.
		await mirror.revokeToken(token.id).catch(() => false);
	}
}

export async function syncGitMirror(params: {
	artifacts: Artifacts;
	name: string;
	source: GitRemote;
}): Promise<GitMirrorSyncResult> {
	const { artifacts, name } = params;
	const source = await listRemoteRefs(params.source);

	let opened = await openMirror(artifacts, name);
	if (opened === "missing") {
		await provisionMirror(artifacts, name, params.source.url, source);
		opened = await openMirror(artifacts, name);
	}
	if (typeof opened === "string") {
		return { state: "importing" };
	}
	using mirror = opened;
	await relayMissingObjects(params.source, source, mirror);
	return { state: "synced", source };
}
