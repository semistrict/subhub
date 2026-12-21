import type { Pipeline } from "cloudflare:pipelines";
import type { BasinSqlMetrics, BasinWebhookQueryResult, WebhookStreamRecord } from "../types.ts";

/**
 * Basin Pipelines caps a single `send()` request at 5 MB while GitHub webhooks can be up to 25 MB.
 * Payloads <= 4.5 MB stream inline into Basin (zero R2 writes per event).
 * Rare payloads > 4.5 MB spill their raw body to R2 `WEBHOOK_OVERFLOW` and emit a pointer row into Basin.
 */
export const DEFAULT_MAX_INLINE_PAYLOAD_BYTES = 4_500_000;

const CAPTURED_HEADERS = [
	"x-github-event",
	"x-github-delivery",
	"x-github-hook-id",
	"x-github-hook-installation-target-id",
	"x-github-hook-installation-target-type",
	"x-hub-signature-256",
	"content-type",
	"user-agent",
];

const TABLE_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)?$/;

function sanitizeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
}

function escapeSqlString(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

export function extractWebhookHeaders(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of CAPTURED_HEADERS) {
		const value = headers.get(name);
		if (value !== null) {
			out[name] = value;
		}
	}
	return out;
}

export function buildOverflowR2Key(params: {
	installationId: number | null;
	deliveryId: string;
	receivedAtMs: number;
}): string {
	const date = new Date(params.receivedAtMs);
	const yyyy = String(date.getUTCFullYear());
	const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(date.getUTCDate()).padStart(2, "0");
	const scope = params.installationId !== null ? String(params.installationId) : "_unscoped";
	return `overflow/${scope}/${yyyy}/${mm}/${dd}/${sanitizeSegment(params.deliveryId)}.json`;
}

export interface BasinArchiveOutcome {
	mode: "basin" | "basin+overflow" | "disabled";
	record: WebhookStreamRecord;
}

/**
 * Validates and emits a structured webhook record into Basin Pipelines (which batches & writes
 * zstd Parquet Iceberg files to R2 via Basin Catalog).
 * Automatically spills payloads exceeding `maxInlineBytes` into `overflowBucket`.
 */
export async function archiveWebhookToBasin(opts: {
	stream: Pipeline<WebhookStreamRecord> | undefined;
	overflowBucket: R2Bucket;
	deliveryId: string;
	event: string;
	action: string | null;
	signature256: string | null;
	installationId: number | null;
	repoId: number | null;
	repoFullName: string | null;
	headers: Record<string, string>;
	rawBody: string;
	payloadBytes: number;
	receivedAtMs?: number;
	maxInlineBytes?: number;
}): Promise<BasinArchiveOutcome> {
	if (!opts.deliveryId || !opts.event) {
		throw new Error("Basin webhook record requires non-empty delivery_id and event");
	}

	const receivedAtMs = opts.receivedAtMs ?? Date.now();
	const maxInlineBytes = opts.maxInlineBytes ?? DEFAULT_MAX_INLINE_PAYLOAD_BYTES;

	let rawBody: string | null = opts.rawBody;
	let overflowKey: string | null = null;

	if (opts.payloadBytes > maxInlineBytes) {
		overflowKey = buildOverflowR2Key({
			installationId: opts.installationId,
			deliveryId: opts.deliveryId,
			receivedAtMs,
		});
		await opts.overflowBucket.put(overflowKey, opts.rawBody, {
			httpMetadata: { contentType: "application/json; charset=utf-8" },
			customMetadata: {
				deliveryId: opts.deliveryId,
				event: opts.event,
				installationId: opts.installationId !== null ? String(opts.installationId) : "",
			},
		});
		rawBody = null;
	}

	const record: WebhookStreamRecord = {
		delivery_id: opts.deliveryId,
		event: opts.event,
		action: opts.action,
		received_at_ms: receivedAtMs,
		installation_id: opts.installationId,
		repo_id: opts.repoId,
		repo_full_name: opts.repoFullName?.toLowerCase() ?? null,
		signature_256: opts.signature256,
		headers_json: JSON.stringify(opts.headers),
		raw_body: rawBody,
		overflow_r2_key: overflowKey,
		payload_bytes: opts.payloadBytes,
	};

	if (!opts.stream) {
		return { mode: "disabled", record };
	}

	await opts.stream.send([record]);
	return {
		mode: overflowKey ? "basin+overflow" : "basin",
		record,
	};
}

export interface BasinWebhookQueryOptions {
	installationId?: number;
	repoId?: number;
	repoFullName?: string;
	event?: string;
	deliveryId?: string;
	sinceMs?: number;
	untilMs?: number;
	includeBody?: boolean;
	limit?: number;
}

export function buildBasinWebhookQuerySql(table: string, opts: BasinWebhookQueryOptions): string {
	if (!TABLE_IDENTIFIER_PATTERN.test(table)) {
		throw new Error(`Invalid Basin SQL table identifier: ${table}`);
	}

	const columns = [
		"delivery_id",
		"event",
		"action",
		"received_at_ms",
		"installation_id",
		"repo_id",
		"repo_full_name",
		"signature_256",
		"headers_json",
		opts.includeBody === false ? "CAST(NULL AS VARCHAR) AS raw_body" : "raw_body",
		"overflow_r2_key",
		"payload_bytes",
	];

	const predicates: string[] = [];
	if (opts.installationId !== undefined) {
		if (!Number.isSafeInteger(opts.installationId)) {
			throw new Error("installationId must be a safe integer");
		}
		predicates.push(`installation_id = ${opts.installationId}`);
	}
	if (opts.repoId !== undefined) {
		if (!Number.isSafeInteger(opts.repoId)) {
			throw new Error("repoId must be a safe integer");
		}
		predicates.push(`repo_id = ${opts.repoId}`);
	}
	if (opts.repoFullName) {
		predicates.push(`repo_full_name = ${escapeSqlString(opts.repoFullName.toLowerCase())}`);
	}
	if (opts.event) {
		predicates.push(`event = ${escapeSqlString(opts.event)}`);
	}
	if (opts.deliveryId) {
		predicates.push(`delivery_id = ${escapeSqlString(opts.deliveryId)}`);
	}
	if (opts.sinceMs !== undefined) {
		if (!Number.isSafeInteger(opts.sinceMs)) {
			throw new Error("sinceMs must be a safe integer");
		}
		predicates.push(`received_at_ms >= ${opts.sinceMs}`);
	}
	if (opts.untilMs !== undefined) {
		if (!Number.isSafeInteger(opts.untilMs)) {
			throw new Error("untilMs must be a safe integer");
		}
		predicates.push(`received_at_ms <= ${opts.untilMs}`);
	}

	const limit = Math.min(Math.max(Math.floor(opts.limit ?? 500), 1), 10_000);
	const whereClause = predicates.length > 0 ? ` WHERE ${predicates.join(" AND ")}` : "";
	return `SELECT ${columns.join(", ")} FROM ${table}${whereClause} ORDER BY received_at_ms ASC LIMIT ${limit}`;
}

interface BasinSqlApiResponse {
	success: boolean;
	result?: {
		request_id?: string;
		rows?: WebhookStreamRecord[];
		metrics?: BasinSqlMetrics;
	} | null;
	errors?: { code?: number; message?: string }[];
}

/**
 * Executes a read-only analytical query over the Iceberg webhook archive via Basin SQL REST API.
 */
export async function queryArchivedWebhooksFromBasinSql(
	env: Env,
	opts: BasinWebhookQueryOptions,
): Promise<BasinWebhookQueryResult> {
	if (!env.BASIN_ACCOUNT_ID || !env.BASIN_SQL_TOKEN) {
		throw new Error("BASIN_ACCOUNT_ID and BASIN_SQL_TOKEN are required for Basin SQL queries");
	}

	const sql = buildBasinWebhookQuerySql(env.BASIN_TABLE, opts);
	const endpoint = `${env.BASIN_SQL_ORIGIN.replace(/\/+$/, "")}/api/v1/accounts/${encodeURIComponent(env.BASIN_ACCOUNT_ID)}/basin-sql/query/${encodeURIComponent(env.BASIN_BUCKET)}`;

	const response = await fetch(endpoint, {
		method: "POST",
		headers: {
			authorization: `Bearer ${env.BASIN_SQL_TOKEN}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({ query: sql }),
	});

	const data = (await response.json()) as BasinSqlApiResponse;
	if (!response.ok || !data.success || !data.result) {
		const details =
			data.errors?.map((e) => `${e.code ?? "ERR"}: ${e.message ?? "unknown"}`).join("; ") ??
			`HTTP ${response.status}`;
		throw new Error(`Basin SQL query failed: ${details}`);
	}

	return {
		sql,
		rows: data.result.rows ?? [],
		metrics: data.result.metrics ?? null,
	};
}

/**
 * Resolves the verbatim raw webhook JSON string from either inline Iceberg column or R2 overflow.
 */
export async function resolveWebhookRawBody(
	record: Pick<WebhookStreamRecord, "raw_body" | "overflow_r2_key">,
	overflowBucket: R2Bucket,
): Promise<string | null> {
	if (typeof record.raw_body === "string") {
		return record.raw_body;
	}
	if (!record.overflow_r2_key || !record.overflow_r2_key.startsWith("overflow/")) {
		return null;
	}
	const obj = await overflowBucket.get(record.overflow_r2_key);
	if (!obj) {
		return null;
	}
	return obj.text();
}
