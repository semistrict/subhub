import type { GitMirrorStatus } from "./db/repo.schema.ts";
import type { RepoIdentity } from "./lib/github.ts";

export type ApiKeyScope = "read" | "write" | "admin";

export interface AuthContext {
	installationId: number;
	keyId: string;
	scopes: ApiKeyScope[];
	repoAllowlist: string[] | null;
}

export interface RepoResolution {
	repoId: number;
	owner: string;
	name: string;
	fullName: string;
	defaultBranch: string | null;
	isPrivate: boolean;
}

export interface AuthAndRepoResult {
	ok: true;
	auth: AuthContext;
	repo?: RepoResolution;
}

export interface AuthErrorResult {
	ok: false;
	status: number;
	message: string;
}

export type AuthLookupResult = AuthAndRepoResult | AuthErrorResult;

export interface IssuedApiKey {
	id: string;
	name: string;
	token: string;
	keyPrefix: string;
	scopes: ApiKeyScope[];
	repoAllowlist: string[] | null;
	createdAt: number;
}

export interface ApiKeySummary {
	id: string;
	name: string;
	keyPrefix: string;
	scopes: ApiKeyScope[];
	repoAllowlist: string[] | null;
	createdAt: number;
	revokedAt: number | null;
	lastUsedAt: number | null;
}

export interface CachedHttpResponse {
	status: number;
	etag: string | null;
	contentType: string;
	headers: Record<string, string>;
	body: string;
	cachedAt: number;
	revalidatedAt: number;
}

export interface WebhookAck {
	accepted: boolean;
	duplicate: boolean;
	event: string;
	action?: string;
}

/**
 * Structured record sent to Basin Pipelines (`basin/webhooks.schema.json`).
 * Note: Basin automatically adds `__ingest_ts` (day-partitioned TIMESTAMP).
 */
export interface WebhookStreamRecord {
	[key: string]: string | number | null;
	delivery_id: string;
	event: string;
	action: string | null;
	received_at_ms: number;
	installation_id: number | null;
	repo_id: number | null;
	repo_full_name: string | null;
	signature_256: string | null;
	headers_json: string;
	raw_body: string | null;
	overflow_r2_key: string | null;
	payload_bytes: number;
}

export interface BasinSqlMetrics {
	r2_requests_count: number;
	files_scanned: number;
	bytes_scanned: number;
	cache_hits: number;
}

export interface BasinWebhookQueryResult {
	sql: string;
	rows: WebhookStreamRecord[];
	metrics: BasinSqlMetrics | null;
}

export interface GitMirrorSnapshot {
	status: GitMirrorStatus;
	/** Default-branch commit that the mirror held after its last successful sync. */
	lastSyncedSha: string | null;
	lastSyncedAt: number | null;
	/** Whether the default branch has moved since then; such reads fall back to GitHub. */
	stale: boolean;
	attempts: number;
	nextAttemptAt: number | null;
	lastError: string | null;
}

export type SyncStatus =
	| "idle"
	| "scheduled"
	| "syncing"
	| "rate_limited"
	| "retrying"
	| "awaiting_credentials"
	| "failed"
	| "synced"
	| "stopped";

export interface SyncPhaseProgress {
	name: string;
	status: "pending" | "running" | "done" | "skipped";
	/** Pages replicated so far, including those GitHub confirmed with a 304. */
	pages: number;
	notModifiedPages: number;
	/** From `Link: rel="last"`; `null` where GitHub does not say. */
	totalPages: number | null;
	items: number;
	/** Listings GitHub would not serve, for the reason in `error`. */
	skippedListings: number;
	error: string | null;
}

export interface SyncProgress {
	/** `backfill` until the first complete pass, `reconcile` afterwards. */
	mode: "backfill" | "reconcile";
	startedAt: number;
	completedAt: number | null;
	currentPhase: string | null;
	phasesCompleted: number;
	phasesTotal: number;
	phases: SyncPhaseProgress[];
	consecutiveFailures: number;
	lastError: string | null;
}

/** Background sync state reported by both `RepoDO` and `RepoCiDO`. */
export interface SyncSnapshot {
	backfillStatus: SyncStatus;
	backfill: SyncProgress | null;
	lastReconciledAt: number | null;
	nextAlarmAt: number | null;
	rateLimitRemaining: number | null;
	rateLimitResetAt: number | null;
	rateLimitPausedUntil: number | null;
}

/** A repository as the installation that grants access to it knows it. */
export interface InstalledRepo extends RepoIdentity {
	installationId: number;
	defaultBranch?: string | null;
}

export interface RepoStatusSnapshot extends SyncSnapshot {
	installationId: number;
	repoId: number;
	fullName: string;
	lastWebhookAt: number | null;
	/** Null until a mirror is requested. */
	gitMirror: GitMirrorSnapshot | null;
	counts: {
		issues: number;
		pullRequests: number;
		issueComments: number;
		prReviews: number;
		prReviewComments: number;
		labels: number;
		releases: number;
		refs: number;
		httpCacheEntries: number;
	};
}

export interface RepoCiStatusSnapshot extends SyncSnapshot {
	installationId: number;
	repoId: number;
	fullName: string;
	lastWebhookAt: number | null;
	lastPrunedAt: number | null;
	counts: {
		checkSuites: number;
		checkRuns: number;
		workflowRuns: number;
		workflowJobs: number;
		commitStatuses: number;
		deployments: number;
	};
}

export interface GitRefObject {
	ref: string;
	object: {
		sha: string;
		type: string;
	};
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
	[key: string]: JsonValue | undefined;
}
