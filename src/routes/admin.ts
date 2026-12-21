import { exports } from "cloudflare:workers";
import { extractBearerToken, installationDoName, repoCiDoName, repoDoName } from "../lib/auth.ts";
import { timingSafeStringEqual } from "../lib/crypto.ts";
import {
	type BasinWebhookQueryOptions,
	queryArchivedWebhooksFromBasinSql,
	resolveWebhookRawBody,
} from "../lib/webhook-archive.ts";
import type { ApiKeyScope, WebhookStreamRecord } from "../types.ts";
import { dispatchGitHubWebhook, type WebhookDispatchResult } from "./webhooks.ts";

async function requireAdmin(request: Request, env: Env): Promise<Response | null> {
	const token = extractBearerToken(request);
	if (!token || !env.SUBHUB_ADMIN_SECRET) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const ok = await timingSafeStringEqual(token, env.SUBHUB_ADMIN_SECRET);
	if (!ok) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	return null;
}

function parseOptionalInt(value: string | null): number | undefined {
	if (!value) {
		return undefined;
	}
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : undefined;
}

export async function replayArchivedWebhooks(
	env: Env,
	opts: BasinWebhookQueryOptions & {
		records?: WebhookStreamRecord[];
		force?: boolean;
	},
): Promise<{
	replayed: number;
	failed: number;
	sql: string | null;
	results: WebhookDispatchResult[];
}> {
	let rows: WebhookStreamRecord[];
	let sql: string | null = null;

	if (opts.records && opts.records.length > 0) {
		rows = opts.records;
	} else {
		const queried = await queryArchivedWebhooksFromBasinSql(env, {
			installationId: opts.installationId,
			repoId: opts.repoId,
			repoFullName: opts.repoFullName,
			event: opts.event,
			deliveryId: opts.deliveryId,
			sinceMs: opts.sinceMs,
			untilMs: opts.untilMs,
			limit: opts.limit,
			includeBody: true,
		});
		rows = queried.rows;
		sql = queried.sql;
	}

	const replayRunId = opts.force ? crypto.randomUUID().slice(0, 8) : null;
	const results: WebhookDispatchResult[] = [];
	let failed = 0;

	// Replay sequentially in chronological order (ordered by received_at_ms ASC)
	for (const row of rows) {
		const payloadText = await resolveWebhookRawBody(row, env.WEBHOOK_OVERFLOW);
		if (payloadText === null) {
			failed += 1;
			results.push({
				ok: false,
				deliveryId: row.delivery_id,
				event: row.event,
				installationId: row.installation_id,
				repoId: row.repo_id,
				dispatched: 0,
				results: [],
				error: row.overflow_r2_key
					? `Overflow payload missing in R2: ${row.overflow_r2_key}`
					: "Archived webhook row has neither raw_body nor overflow_r2_key",
			});
			continue;
		}

		const deliveryId = replayRunId ? `replay:${replayRunId}:${row.delivery_id}` : row.delivery_id;

		const res = await dispatchGitHubWebhook({
			deliveryId,
			event: row.event,
			payloadText,
		});
		if (!res.ok) {
			failed += 1;
		}
		results.push(res);
	}

	return {
		replayed: results.length - failed,
		failed,
		sql,
		results,
	};
}

export async function handleAdminRequest(request: Request, env: Env, url: URL): Promise<Response> {
	const path = url.pathname;

	if (path === "/_subhub/health" && request.method === "GET") {
		return Response.json({
			ok: true,
			service: "subhub",
			architecture: "sqlite-do-rpc-drizzle-basin",
		});
	}

	const authError = await requireAdmin(request, env);
	if (authError) {
		return authError;
	}

	// GET /_subhub/webhooks — query archived Iceberg webhook table via Basin SQL
	if (path === "/_subhub/webhooks" && request.method === "GET") {
		try {
			const queried = await queryArchivedWebhooksFromBasinSql(env, {
				installationId: parseOptionalInt(url.searchParams.get("installationId")),
				repoId: parseOptionalInt(url.searchParams.get("repoId")),
				repoFullName: url.searchParams.get("repo") ?? undefined,
				event: url.searchParams.get("event") ?? undefined,
				deliveryId: url.searchParams.get("deliveryId") ?? undefined,
				sinceMs: parseOptionalInt(url.searchParams.get("sinceMs")),
				untilMs: parseOptionalInt(url.searchParams.get("untilMs")),
				includeBody: url.searchParams.get("includeBody") === "true",
				limit: parseOptionalInt(url.searchParams.get("limit")),
			});
			return Response.json(queried);
		} catch (err) {
			const message = err instanceof Error ? err.message : "Basin SQL query failed";
			return Response.json({ error: message }, { status: 502 });
		}
	}

	// POST /_subhub/webhooks/replay — replay webhooks from Basin SQL (or inline fixtures) through DO RPC
	if (path === "/_subhub/webhooks/replay" && request.method === "POST") {
		const body = (await request.json().catch(() => ({}))) as BasinWebhookQueryOptions & {
			records?: WebhookStreamRecord[];
			force?: boolean;
		};
		try {
			const outcome = await replayArchivedWebhooks(env, body);
			return Response.json(outcome);
		} catch (err) {
			const message = err instanceof Error ? err.message : "Replay failed";
			return Response.json({ error: message }, { status: 502 });
		}
	}

	// POST /_subhub/installations/:id/keys
	// GET  /_subhub/installations/:id/keys
	const keysMatch = /^\/_subhub\/installations\/(\d+)\/keys$/.exec(path);
	if (keysMatch) {
		const installationId = Number(keysMatch[1]);
		const instStub = exports.InstallationDO.getByName(installationDoName(installationId));

		if (request.method === "POST") {
			const body = (await request.json().catch(() => ({}))) as {
				name?: string;
				scopes?: ApiKeyScope[];
				repoAllowlist?: string[] | null;
			};
			const issued = await instStub.issueApiKey({
				installationId,
				name: body.name?.trim() || "default",
				scopes: body.scopes,
				repoAllowlist: body.repoAllowlist ?? null,
			});
			return Response.json(issued, { status: 201 });
		}

		if (request.method === "GET") {
			const keys = await instStub.listApiKeys();
			return Response.json({ installationId, keys });
		}

		return Response.json({ error: "Method Not Allowed" }, { status: 405 });
	}

	// DELETE /_subhub/installations/:id/keys/:keyId
	const revokeMatch = /^\/_subhub\/installations\/(\d+)\/keys\/([^/]+)$/.exec(path);
	if (revokeMatch && request.method === "DELETE") {
		const installationId = Number(revokeMatch[1]);
		const keyId = decodeURIComponent(revokeMatch[2]);
		const instStub = exports.InstallationDO.getByName(installationDoName(installationId));
		const revoked = await instStub.revokeApiKey(keyId);
		if (!revoked) {
			return Response.json({ error: "Key not found" }, { status: 404 });
		}
		return Response.json({ ok: true, keyId, revoked: true });
	}

	// POST /_subhub/installations/:id/repos/:owner/:repo/sync
	const syncMatch = /^\/_subhub\/installations\/(\d+)\/repos\/([^/]+)\/([^/]+)\/sync$/.exec(path);
	if (syncMatch && request.method === "POST") {
		const installationId = Number(syncMatch[1]);
		const fullName = `${syncMatch[2]}/${syncMatch[3]}`.toLowerCase();
		const instStub = exports.InstallationDO.getByName(installationDoName(installationId));
		const repo = await instStub.resolveRepo(fullName);
		if (!repo) {
			return Response.json({ error: "Repository not found in installation" }, { status: 404 });
		}
		const repoStub = exports.RepoDO.getByName(repoDoName(installationId, repo.repoId));
		const ciStub = exports.RepoCiDO.getByName(repoCiDoName(installationId, repo.repoId));
		const identity = { installationId, ...repo };
		const [scheduled] = await Promise.all([
			repoStub.startSync(identity, 500),
			ciStub.startSync(identity, 500),
		]);
		return Response.json({ ok: true, installationId, repoId: repo.repoId, ...scheduled });
	}

	// POST /_subhub/installations/:id/repos/:owner/:repo/mirror-git
	const mirrorMatch = /^\/_subhub\/installations\/(\d+)\/repos\/([^/]+)\/([^/]+)\/mirror-git$/.exec(
		path,
	);
	if (mirrorMatch && request.method === "POST") {
		const installationId = Number(mirrorMatch[1]);
		const fullName = `${mirrorMatch[2]}/${mirrorMatch[3]}`.toLowerCase();
		const instStub = exports.InstallationDO.getByName(installationDoName(installationId));
		const repo = await instStub.resolveRepo(fullName);
		if (!repo) {
			return Response.json({ error: "Repository not found in installation" }, { status: 404 });
		}
		const repoStub = exports.RepoDO.getByName(repoDoName(installationId, repo.repoId));
		await repoStub.ensureInitialized({ installationId, ...repo });
		const gitMirror = await repoStub.requestGitMirror(0, { force: true });
		if (!gitMirror) {
			return Response.json({ error: "No ARTIFACTS binding is configured" }, { status: 503 });
		}
		return Response.json(
			{ ok: true, installationId, repoId: repo.repoId, gitMirror },
			{ status: 202 },
		);
	}

	// GET /_subhub/installations/:id/repos/:owner/:repo/status
	const statusMatch = /^\/_subhub\/installations\/(\d+)\/repos\/([^/]+)\/([^/]+)\/status$/.exec(
		path,
	);
	if (statusMatch && request.method === "GET") {
		const installationId = Number(statusMatch[1]);
		const fullName = `${statusMatch[2]}/${statusMatch[3]}`.toLowerCase();
		const instStub = exports.InstallationDO.getByName(installationDoName(installationId));
		const repo = await instStub.resolveRepo(fullName);
		if (!repo) {
			return Response.json({ error: "Repository not found in installation" }, { status: 404 });
		}
		const repoStub = exports.RepoDO.getByName(repoDoName(installationId, repo.repoId));
		const ciStub = exports.RepoCiDO.getByName(repoCiDoName(installationId, repo.repoId));
		const [repoStatus, ciStatus] = await Promise.all([repoStub.getStatus(), ciStub.getStatus()]);
		return Response.json({
			installationId,
			repoId: repo.repoId,
			fullName: repo.fullName,
			repo: repoStatus,
			ci: ciStatus,
		});
	}

	return Response.json({ error: "Not Found" }, { status: 404 });
}
