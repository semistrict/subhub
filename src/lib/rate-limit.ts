/** Requests per window that background sync always leaves for interactive traffic. */
export const RATE_LIMIT_SAFETY_RESERVE = 500;

const UNKNOWN_WAIT_MS = 60_000;
const MAX_ESCALATION_DOUBLINGS = 5;
const MIN_JITTER_MS = 5_000;
const JITTER_SPREAD_MS = 55_000;

export interface GitHubRateLimitInfo {
	/** GitHub refused this request because of a primary or secondary rate limit. */
	limited: boolean;
	/** Quota bucket the numbers belong to; only `core` paces REST background sync. */
	resource: string | null;
	limit: number | null;
	remaining: number | null;
	resetAt: number | null;
	retryAfterMs: number | null;
}

function parseCount(value: string | null): number | null {
	if (!value) {
		return null;
	}
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/** `Retry-After` is either delay-seconds or an HTTP date. */
function parseRetryAfterMs(value: string | null, now: number): number | null {
	if (!value) {
		return null;
	}
	const seconds = Number(value);
	if (Number.isFinite(seconds)) {
		return Math.max(0, seconds * 1000);
	}
	const date = Date.parse(value);
	return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export function parseRateLimit(
	status: number,
	headers: Headers,
	body: string,
	now = Date.now(),
): GitHubRateLimitInfo {
	const remaining = parseCount(headers.get("x-ratelimit-remaining"));
	const resetSeconds = parseCount(headers.get("x-ratelimit-reset"));
	const retryAfterMs = parseRetryAfterMs(headers.get("retry-after"), now);
	return {
		// A 403 is also GitHub's answer to missing permissions, so it needs corroboration.
		limited:
			status === 429 ||
			(status === 403 &&
				(retryAfterMs !== null || remaining === 0 || /rate limit|abuse detection/i.test(body))),
		resource: headers.get("x-ratelimit-resource"),
		limit: parseCount(headers.get("x-ratelimit-limit")),
		remaining,
		resetAt: resetSeconds !== null ? resetSeconds * 1000 : null,
		retryAfterMs,
	};
}

export function isCoreRateLimit(info: GitHubRateLimitInfo): boolean {
	return info.resource === null || info.resource === "core";
}

/** Stable per-key offset (FNV-1a) in `[0, spreadMs)`, so sibling objects never wake in lockstep. */
export function deterministicJitterMs(key: string, spreadMs: number): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < key.length; i++) {
		hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
	}
	return (hash >>> 0) % spreadMs;
}

/**
 * When background sync may next call GitHub after seeing `info`, or `null` if it may continue.
 * `priorThrottles` counts consecutive refusals and doubles the wait GitHub did not specify.
 */
export function backgroundPauseUntil(
	info: GitHubRateLimitInfo,
	opts: { jitterKey: string; now: number; priorThrottles?: number },
): number | null {
	const { now } = opts;
	const waits: number[] = [];
	if (info.retryAfterMs !== null) {
		waits.push(now + info.retryAfterMs);
	}
	const belowReserve =
		isCoreRateLimit(info) && info.remaining !== null && info.remaining < RATE_LIMIT_SAFETY_RESERVE;
	const windowResetAt =
		(belowReserve || (info.limited && info.remaining === 0)) &&
		info.resetAt !== null &&
		info.resetAt > now
			? info.resetAt
			: null;
	if (windowResetAt !== null) {
		waits.push(windowResetAt);
	}
	if (waits.length === 0 && (info.limited || belowReserve)) {
		const doublings = Math.min(opts.priorThrottles ?? 0, MAX_ESCALATION_DOUBLINGS);
		waits.push(now + UNKNOWN_WAIT_MS * 2 ** doublings);
	}
	if (waits.length === 0) {
		return null;
	}
	const until = Math.max(...waits);
	return until + MIN_JITTER_MS + deterministicJitterMs(opts.jitterKey, JITTER_SPREAD_MS);
}
