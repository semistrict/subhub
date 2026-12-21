import { exports } from "cloudflare:workers";
import { installationDoName } from "../lib/auth.ts";
import { callUpstreamGitHub, type UpstreamGitHubResponse } from "../lib/github.ts";
import {
	backgroundPauseUntil,
	type GitHubRateLimitInfo,
	isCoreRateLimit,
} from "../lib/rate-limit.ts";
import type { SyncStatus } from "../types.ts";

const TOKEN_EXPIRY_MARGIN_MS = 120_000;

/** The sync columns `repo_state` and `ci_state` have in common. */
export interface SyncState {
	installationId: number;
	repoId: number;
	fullName: string;
	cachedToken: string | null;
	cachedTokenExpiresAt: number | null;
	rateLimitRemaining: number | null;
	rateLimitResetAt: number | null;
	rateLimitPausedUntil: number | null;
	backfillStatus: SyncStatus;
	backfillCursorJson: string | null;
	lastReconciledAt: number | null;
}

export type SyncStatePatch = Partial<Omit<SyncState, "installationId" | "repoId" | "fullName">>;

/** A Durable Object's single state row, or `null` before the object knows its repository. */
export interface SyncStateStore {
	read(): SyncState | null;
	patch(values: SyncStatePatch): void;
}

/**
 * One Durable Object's view of GitHub: its installation token and the quota it has observed.
 * Every object paces itself from the headers it sees; nothing central hands out quota.
 */
export class RepoUpstream {
	constructor(
		private readonly origin: string,
		private readonly store: SyncStateStore,
		private readonly jitterKey: string,
	) {}

	async getToken(): Promise<string | null> {
		const state = this.store.read();
		if (!state) {
			return null;
		}
		if (
			state.cachedToken &&
			state.cachedTokenExpiresAt &&
			state.cachedTokenExpiresAt - Date.now() > TOKEN_EXPIRY_MARGIN_MS
		) {
			return state.cachedToken;
		}
		const installation = exports.InstallationDO.getByName(installationDoName(state.installationId));
		const fresh = await installation.getInstallationAccessToken(state.installationId);
		if (!fresh) {
			return null;
		}
		this.store.patch({ cachedToken: fresh.token, cachedTokenExpiresAt: fresh.expiresAt });
		return fresh.token;
	}

	forgetToken(): void {
		this.store.patch({ cachedToken: null, cachedTokenExpiresAt: null });
	}

	/** Records the quota seen on any response, interactive or background, and pauses sync if needed. */
	observe(info: GitHubRateLimitInfo, priorThrottles = 0): void {
		const state = this.store.read();
		if (!state) {
			return;
		}
		const patch: SyncStatePatch = {};
		if (isCoreRateLimit(info) && info.remaining !== null) {
			patch.rateLimitRemaining = info.remaining;
			patch.rateLimitResetAt = info.resetAt;
		}
		const until = backgroundPauseUntil(info, {
			jitterKey: this.jitterKey,
			now: Date.now(),
			priorThrottles,
		});
		if (until !== null) {
			patch.rateLimitPausedUntil = Math.max(until, state.rateLimitPausedUntil ?? 0);
		}
		if (Object.keys(patch).length > 0) {
			this.store.patch(patch);
		}
	}

	async get(
		path: string,
		opts: { token: string; etag: string | null; priorThrottles: number },
	): Promise<UpstreamGitHubResponse> {
		const response = await callUpstreamGitHub({
			origin: this.origin,
			method: "GET",
			pathWithQuery: path,
			token: opts.token,
			etag: opts.etag,
		});
		this.observe(response.rateLimit, opts.priorThrottles);
		return response;
	}

	/** Turns an absolute `Link` target back into a path, refusing to send the token elsewhere. */
	toPath(url: string): string {
		const base = this.origin.replace(/\/+$/, "");
		if (!url.startsWith(`${base}/`)) {
			throw new Error(`GitHub pagination link leaves ${base}: ${url}`);
		}
		return url.slice(base.length);
	}
}
