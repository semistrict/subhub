/** Who is writing a row that GitHub versions with `updated_at`. */
export type WriteSource = "live" | "sync";

/**
 * Webhooks and write-through responses win ties; a background listing never does, because its page
 * may predate them and carries a reduced payload.
 */
export function supersedes(
	incomingUpdatedAt: string,
	existingUpdatedAt: string | undefined,
	source: WriteSource,
): boolean {
	if (!existingUpdatedAt) {
		return true;
	}
	return source === "live"
		? incomingUpdatedAt >= existingUpdatedAt
		: incomingUpdatedAt > existingUpdatedAt;
}
