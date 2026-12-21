import type { JsonObject } from "../types.ts";

export function artifactRepoName(installationId: number, repoId: number): string {
	return `inst-${installationId}-repo-${repoId}`;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, i + chunkSize);
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

export async function readContentFromArtifacts(
	artifacts: Artifacts | undefined,
	params: {
		installationId: number;
		repoId: number;
		owner: string;
		repo: string;
		ref: string;
		path: string;
	},
): Promise<JsonObject | null> {
	if (!artifacts) {
		return null;
	}
	try {
		using repoHandle = await artifacts.get(artifactRepoName(params.installationId, params.repoId));
		const blob = await repoHandle.readFile({ ref: params.ref, path: params.path });
		if (!blob) {
			return null;
		}
		const bytes = new Uint8Array(await blob.arrayBuffer());
		const name = params.path.split("/").pop() ?? params.path;
		return {
			type: "file",
			encoding: "base64",
			size: bytes.byteLength,
			name,
			path: params.path,
			content: bytesToBase64(bytes),
			url: `https://api.github.com/repos/${params.owner}/${params.repo}/contents/${params.path}?ref=${encodeURIComponent(params.ref)}`,
		};
	} catch {
		return null;
	}
}

export async function readTreeFromArtifacts(
	artifacts: Artifacts | undefined,
	params: { installationId: number; repoId: number; sha: string },
): Promise<JsonObject | null> {
	if (!artifacts) {
		return null;
	}
	try {
		using repoHandle = await artifacts.get(artifactRepoName(params.installationId, params.repoId));
		const entries = await repoHandle.readTree(params.sha);
		if (!entries) {
			return null;
		}
		return {
			sha: params.sha,
			truncated: false,
			tree: entries.map((entry) => ({
				path: entry.name,
				mode: entry.mode,
				type: entry.type === "exec" ? "blob" : entry.type,
				sha: entry.hash,
			})),
		};
	} catch {
		return null;
	}
}

export async function readBlobFromArtifacts(
	artifacts: Artifacts | undefined,
	params: { installationId: number; repoId: number; sha: string },
): Promise<JsonObject | null> {
	if (!artifacts) {
		return null;
	}
	try {
		using repoHandle = await artifacts.get(artifactRepoName(params.installationId, params.repoId));
		const blob = await repoHandle.readBlob(params.sha);
		if (!blob) {
			return null;
		}
		const bytes = new Uint8Array(await blob.arrayBuffer());
		return {
			sha: params.sha,
			size: bytes.byteLength,
			encoding: "base64",
			content: bytesToBase64(bytes),
		};
	} catch {
		return null;
	}
}

export async function readCommitsFromArtifacts(
	artifacts: Artifacts | undefined,
	params: {
		installationId: number;
		repoId: number;
		ref?: string;
		limit: number;
		offset: number;
	},
): Promise<JsonObject[] | null> {
	if (!artifacts) {
		return null;
	}
	try {
		using repoHandle = await artifacts.get(artifactRepoName(params.installationId, params.repoId));
		const commits = await repoHandle.log({
			ref: params.ref,
			limit: params.limit,
			offset: params.offset,
		});
		if (commits.length === 0) {
			return null;
		}
		return commits.map((c) => ({
			sha: c.hash,
			commit: {
				message: c.message,
				tree: { sha: c.treeHash },
				author: {
					name: c.author.name,
					email: c.author.email,
					date: new Date(c.authoredAt * 1000).toISOString(),
				},
				committer: {
					name: c.committer.name,
					email: c.committer.email,
					date: new Date(c.committedAt * 1000).toISOString(),
				},
			},
			parents: c.parents.map((sha) => ({ sha })),
		}));
	} catch {
		return null;
	}
}
