export type AnyRecord = Record<string, unknown>;

export function asRecord(value: unknown): AnyRecord | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as AnyRecord)
		: null;
}

export function asString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

export function asNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The object entries of a JSON array; anything that is not an array yields none. */
export function recordsIn(value: unknown): AnyRecord[] {
	return Array.isArray(value)
		? value.map(asRecord).filter((entry): entry is AnyRecord => entry !== null)
		: [];
}
