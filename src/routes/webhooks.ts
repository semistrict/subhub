import { exports } from "cloudflare:workers";
import { installationDoName, repoCiDoName, repoDoName } from "../lib/auth.ts";
import { verifyGitHubWebhookSignature } from "../lib/crypto.ts";
import { archiveWebhookToBasin, extractWebhookHeaders } from "../lib/webhook-archive.ts";
import type { WebhookAck } from "../types.ts";

const INSTALLATION_EVENTS = new Set([
	"installation",
	"installation_repositories",
	"repository",
	"team",
	"organization",
	"member",
	"membership",
]);

const CI_EVENTS = new Set([
	"check_suite",
	"check_run",
	"workflow_run",
	"workflow_job",
	"status",
	"deployment",
	"deployment_status",
]);

const REPO_EVENTS = new Set([
	"repository",
	"issues",
	"issue_comment",
	"pull_request",
	"pull_request_review",
	"pull_request_review_comment",
	"label",
	"release",
	"push",
	"create",
	"delete",
]);

type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as AnyRecord)
		: null;
}

function asString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export interface WebhookDispatchResult {
	ok: boolean;
	deliveryId: string;
	event: string;
	installationId: number | null;
	repoId: number | null;
	dispatched: number;
	results: WebhookAck[];
	error?: string;
}

/**
 * Shared RPC dispatcher used by both live `POST /webhooks/github` and Basin SQL replay.
 */
export async function dispatchGitHubWebhook(params: {
	deliveryId: string;
	event: string;
	payloadText: string;
}): Promise<WebhookDispatchResult> {
	if (params.event === "ping") {
		return {
			ok: true,
			deliveryId: params.deliveryId,
			event: "ping",
			installationId: null,
			repoId: null,
			dispatched: 0,
			results: [],
		};
	}

	let payload: AnyRecord | null = null;
	try {
		payload = asRecord(JSON.parse(params.payloadText));
	} catch {
		return {
			ok: false,
			deliveryId: params.deliveryId,
			event: params.event,
			installationId: null,
			repoId: null,
			dispatched: 0,
			results: [],
			error: "Invalid JSON payload",
		};
	}

	if (!payload) {
		return {
			ok: false,
			deliveryId: params.deliveryId,
			event: params.event,
			installationId: null,
			repoId: null,
			dispatched: 0,
			results: [],
			error: "Expected JSON object payload",
		};
	}

	const installationId = asNumber(asRecord(payload.installation)?.id);
	if (installationId === null) {
		return {
			ok: false,
			deliveryId: params.deliveryId,
			event: params.event,
			installationId: null,
			repoId: null,
			dispatched: 0,
			results: [],
			error: "Webhook payload missing installation.id (GitHub App installation required)",
		};
	}

	const repoObj = asRecord(payload.repository);
	const repoId = asNumber(repoObj?.id);

	const dispatches: Promise<WebhookAck>[] = [];

	if (INSTALLATION_EVENTS.has(params.event)) {
		const instStub = exports.InstallationDO.getByName(installationDoName(installationId));
		dispatches.push(instStub.ingestWebhook(params.deliveryId, params.event, params.payloadText));
	}

	if (repoId !== null) {
		if (repoObj && !INSTALLATION_EVENTS.has(params.event)) {
			const instStub = exports.InstallationDO.getByName(installationDoName(installationId));
			await instStub.ensureInstallation({ installationId });
			await instStub.upsertRepositoryJson(JSON.stringify(repoObj));
		}

		if (CI_EVENTS.has(params.event)) {
			const ciStub = exports.RepoCiDO.getByName(repoCiDoName(installationId, repoId));
			dispatches.push(ciStub.ingestWebhook(params.deliveryId, params.event, params.payloadText));
		}

		if (REPO_EVENTS.has(params.event)) {
			const repoStub = exports.RepoDO.getByName(repoDoName(installationId, repoId));
			dispatches.push(repoStub.ingestWebhook(params.deliveryId, params.event, params.payloadText));
		}
	}

	const results = await Promise.all(dispatches);
	return {
		ok: true,
		deliveryId: params.deliveryId,
		event: params.event,
		installationId,
		repoId,
		dispatched: results.length,
		results,
	};
}

export async function handleGitHubWebhook(request: Request, env: Env): Promise<Response> {
	if (request.method !== "POST") {
		return Response.json({ error: "Method Not Allowed" }, { status: 405 });
	}

	const event = request.headers.get("x-github-event");
	const deliveryId = request.headers.get("x-github-delivery") ?? crypto.randomUUID();
	const signature = request.headers.get("x-hub-signature-256");

	if (!event) {
		return Response.json({ error: "Missing X-GitHub-Event header" }, { status: 400 });
	}

	const rawBody = await request.arrayBuffer();
	const valid = await verifyGitHubWebhookSignature(env.GITHUB_WEBHOOK_SECRET, rawBody, signature);
	if (!valid) {
		return Response.json({ error: "Invalid webhook signature" }, { status: 401 });
	}

	const payloadText = new TextDecoder().decode(rawBody);
	let parsed: AnyRecord | null = null;
	try {
		parsed = asRecord(JSON.parse(payloadText));
	} catch {
		parsed = null;
	}

	const installationId = asNumber(asRecord(parsed?.installation)?.id);
	const repoObj = asRecord(parsed?.repository);
	const repoId = asNumber(repoObj?.id);
	const repoFullName = asString(repoObj?.full_name);
	const action = asString(parsed?.action);

	// Stream verified event to Basin Pipelines (managed batching -> R2 Iceberg via Basin Catalog),
	// spilling only >4.5 MB payloads to R2 overflow, BEFORE DO dispatch so failures remain replayable.
	const archived = await archiveWebhookToBasin({
		stream: env.WEBHOOK_STREAM,
		overflowBucket: env.WEBHOOK_OVERFLOW,
		deliveryId,
		event,
		action,
		signature256: signature,
		installationId,
		repoId,
		repoFullName,
		headers: extractWebhookHeaders(request.headers),
		rawBody: payloadText,
		payloadBytes: rawBody.byteLength,
	});

	if (event === "ping") {
		return Response.json({
			ok: true,
			event: "ping",
			deliveryId,
			archiveMode: archived.mode,
			overflowR2Key: archived.record.overflow_r2_key,
		});
	}

	const dispatched = await dispatchGitHubWebhook({
		deliveryId,
		event,
		payloadText,
	});

	if (!dispatched.ok) {
		return Response.json(
			{
				error: dispatched.error ?? "Webhook dispatch failed",
				deliveryId,
				archiveMode: archived.mode,
				overflowR2Key: archived.record.overflow_r2_key,
			},
			{ status: 400 },
		);
	}

	return Response.json({
		...dispatched,
		archiveMode: archived.mode,
		overflowR2Key: archived.record.overflow_r2_key,
	});
}
