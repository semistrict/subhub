import { exports } from "cloudflare:workers";
import { installationDoName, repoCiDoName, repoDoName } from "../lib/auth.ts";
import { verifyGitHubWebhookSignature } from "../lib/crypto.ts";
import { parseRepoIdentity } from "../lib/github.ts";
import { type AnyRecord, asNumber, asRecord, asRecords, asString } from "../lib/json.ts";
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

/** Spreads the first sync of a large installation so its repositories do not all start at once. */
const MIRROR_ENROLL_JITTER_MS = 30_000;
const MIRROR_FANOUT_BATCH = 25;

/**
 * Starts mirroring repositories an installation gained and drops the mirrors of those it lost.
 * Both are idempotent, so a redelivered webhook can finish a fan-out that failed part-way.
 */
async function updateMirroredRepositories(
	installationId: number,
	event: string,
	payload: AnyRecord,
): Promise<void> {
	let gained: AnyRecord[] = [];
	let lost: AnyRecord[] = [];
	if (event === "installation" && payload.action === "created") {
		gained = asRecords(payload.repositories);
	} else if (event === "installation" && payload.action === "deleted") {
		lost = asRecords(payload.repositories);
	} else if (event === "installation_repositories") {
		gained = asRecords(payload.repositories_added);
		lost = asRecords(payload.repositories_removed);
	} else if (event === "repository" && payload.action === "created") {
		gained = asRecords([payload.repository]);
	}

	const enroll = async (repo: AnyRecord): Promise<void> => {
		const identity = parseRepoIdentity(repo);
		if (!identity) {
			return;
		}
		const stub = exports.RepoDO.getByName(repoDoName(installationId, identity.repoId));
		await stub.ensureInitialized({
			installationId,
			...identity,
			defaultBranch: asString(repo.default_branch),
		});
		await stub.requestGitMirror(Math.random() * MIRROR_ENROLL_JITTER_MS);
	};
	const drop = async (repo: AnyRecord): Promise<void> => {
		const repoId = asNumber(repo.id);
		if (repoId !== null) {
			await exports.RepoDO.getByName(repoDoName(installationId, repoId)).removeGitMirror();
		}
	};

	const tasks = [
		...gained.map((repo) => () => enroll(repo)),
		...lost.map((repo) => () => drop(repo)),
	];
	for (let start = 0; start < tasks.length; start += MIRROR_FANOUT_BATCH) {
		await Promise.all(tasks.slice(start, start + MIRROR_FANOUT_BATCH).map((task) => task()));
	}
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
	await updateMirroredRepositories(installationId, params.event, payload);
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
