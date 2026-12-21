/** Narrowing helpers for untyped GitHub JSON payloads. */

export type AnyRecord = Record<string, unknown>;

export function asRecord(value: unknown): AnyRecord | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as AnyRecord)
		: null;
}

export function asRecords(value: unknown): AnyRecord[] {
	return Array.isArray(value) ? value.map(asRecord).filter((item) => item !== null) : [];
}

export function asString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

export function asNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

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
