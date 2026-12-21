import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { repoDoName } from "../src/lib/auth.ts";
import { signGitHubAppJwt, signGitHubWebhookSignature } from "../src/lib/crypto.ts";
import { archiveWebhookToBasin, buildBasinWebhookQuerySql } from "../src/lib/webhook-archive.ts";
import type { BasinWebhookQueryResult, WebhookStreamRecord } from "../src/types.ts";

const WEBHOOK_SECRET = "test-webhook-secret";
const ADMIN_SECRET = "test-admin-secret";

async function sendWebhook(
	event: string,
	payload: Record<string, unknown>,
	deliveryId = crypto.randomUUID(),
): Promise<Response> {
	const raw = JSON.stringify(payload);
	const sig = await signGitHubWebhookSignature(WEBHOOK_SECRET, raw);
	return exports.default.fetch("https://subhub.test/webhooks/github", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": event,
			"x-github-delivery": deliveryId,
			"x-hub-signature-256": sig,
		},
		body: raw,
	});
}

async function mintKey(
	installationId: number,
	opts?: { name?: string; scopes?: string[]; repoAllowlist?: string[] },
): Promise<{ id: string; token: string }> {
	const res = await exports.default.fetch(
		`https://subhub.test/_subhub/installations/${installationId}/keys`,
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${ADMIN_SECRET}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(opts ?? { name: "test-key" }),
		},
	);
	expect(res.status).toBe(201);
	return (await res.json()) as { id: string; token: string };
}

function toPem(label: string, der: Uint8Array): string {
	const lines = btoa(String.fromCharCode(...der)).match(/.{1,64}/g) ?? [];
	return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`].join("\n");
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
	const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
	return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

describe("Subhub SQLite DO + Drizzle + Workers RPC", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});
	it("serves health check and protects admin routes", async () => {
		const health = await exports.default.fetch("https://subhub.test/_subhub/health");
		expect(health.status).toBe(200);
		expect(await health.json()).toMatchObject({ ok: true, service: "subhub" });

		const unauth = await exports.default.fetch(
			"https://subhub.test/_subhub/installations/100/keys",
		);
		expect(unauth.status).toBe(401);
	});

	it("signs GitHub App JWTs with the PKCS#1 keys GitHub issues and with PKCS#8 keys", async () => {
		const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
		const { privateKey, publicKey } = (await crypto.subtle.generateKey(
			{ ...algorithm, modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1) },
			true,
			["sign", "verify"],
		)) as CryptoKeyPair;
		const pkcs8 = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", privateKey)) as ArrayBuffer,
		);
		// A 2048-bit PKCS#8 key is a fixed 26-byte header followed by the PKCS#1 key.
		const pems = [toPem("RSA PRIVATE KEY", pkcs8.subarray(26)), toPem("PRIVATE KEY", pkcs8)];

		for (const pem of pems) {
			const [header, payload, signature] = (await signGitHubAppJwt("123456", pem)).split(".");
			const valid = await crypto.subtle.verify(
				algorithm,
				publicKey,
				base64UrlDecode(signature),
				new TextEncoder().encode(`${header}.${payload}`),
			);
			expect(valid).toBe(true);
			expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)))).toMatchObject({
				iss: "123456",
			});
		}
	});

	it("rejects webhooks with invalid HMAC-SHA256 signatures", async () => {
		const res = await exports.default.fetch("https://subhub.test/webhooks/github", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": "ping",
				"x-github-delivery": "bad-sig-1",
				"x-hub-signature-256": "sha256=deadbeef",
			},
			body: JSON.stringify({ zen: "nope" }),
		});
		expect(res.status).toBe(401);
	});

	it("ingests collaboration & CI webhooks, serves zero-latency REST reads, deduplicates deliveries, and survives repo renames", async () => {
		const installationId = 4242;
		const repoId = 9001;
		const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

		// 1. Installation + repository registration
		const instRes = await sendWebhook("installation", {
			action: "created",
			installation: {
				id: installationId,
				account: { id: 77, login: "acme", type: "Organization" },
			},
			repositories: [
				{
					id: repoId,
					name: "widgets",
					full_name: "acme/widgets",
					private: true,
					default_branch: "main",
					owner: { login: "acme" },
				},
			],
		});
		expect(instRes.status).toBe(200);

		const repoWebhook = await sendWebhook("repository", {
			action: "edited",
			installation: { id: installationId },
			repository: {
				id: repoId,
				name: "widgets",
				full_name: "acme/widgets",
				private: true,
				default_branch: "main",
				description: "Acme widgets service",
				owner: { login: "acme" },
			},
		});
		expect(repoWebhook.status).toBe(200);

		// 2. Mint scoped API key for this installation
		const { token } = await mintKey(installationId, {
			name: "agent-reader",
			scopes: ["read"],
		});

		// 3. Ingest issue, comment, PR, review, label, release, push
		const issueDeliveryId = "delivery-issue-1";
		const issueRes = await sendWebhook(
			"issues",
			{
				action: "opened",
				installation: { id: installationId },
				repository: {
					id: repoId,
					name: "widgets",
					full_name: "acme/widgets",
					owner: { login: "acme" },
				},
				issue: {
					id: 5001,
					number: 12,
					state: "open",
					title: "Fix race condition",
					user: { login: "alice" },
					labels: [{ name: "bug", color: "d73a4a" }],
					assignees: [{ login: "bob" }],
					created_at: "2026-12-20T10:00:00Z",
					updated_at: "2026-12-20T12:00:00Z",
				},
			},
			issueDeliveryId,
		);
		expect(issueRes.status).toBe(200);

		// Replay same delivery ID -> must be marked duplicate
		const dupRes = await sendWebhook(
			"issues",
			{
				action: "opened",
				installation: { id: installationId },
				repository: {
					id: repoId,
					name: "widgets",
					full_name: "acme/widgets",
					owner: { login: "acme" },
				},
				issue: {
					id: 5001,
					number: 12,
					state: "open",
					title: "Should be ignored",
					created_at: "2026-12-20T10:00:00Z",
					updated_at: "2026-12-20T13:00:00Z",
				},
			},
			issueDeliveryId,
		);
		const dupJson = (await dupRes.json()) as { results: { duplicate: boolean }[] };
		expect(dupJson.results[0]?.duplicate).toBe(true);

		// Out-of-order older webhook (different delivery ID, older updated_at) must not overwrite newer issue
		await sendWebhook("issues", {
			action: "edited",
			installation: { id: installationId },
			repository: {
				id: repoId,
				name: "widgets",
				full_name: "acme/widgets",
				owner: { login: "acme" },
			},
			issue: {
				id: 5001,
				number: 12,
				state: "open",
				title: "Stale title",
				created_at: "2026-12-20T10:00:00Z",
				updated_at: "2026-12-20T11:00:00Z",
			},
		});

		await sendWebhook("pull_request", {
			action: "opened",
			installation: { id: installationId },
			repository: {
				id: repoId,
				name: "widgets",
				full_name: "acme/widgets",
				owner: { login: "acme" },
			},
			pull_request: {
				id: 6001,
				number: 15,
				state: "open",
				draft: false,
				merged: false,
				title: "Add edge cache",
				user: { login: "bob" },
				head: { ref: "feat/cache", sha: headSha, label: "acme:feat/cache" },
				base: { ref: "main", sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
				created_at: "2026-12-20T12:30:00Z",
				updated_at: "2026-12-20T12:30:00Z",
			},
		});

		await sendWebhook("push", {
			installation: { id: installationId },
			repository: {
				id: repoId,
				name: "widgets",
				full_name: "acme/widgets",
				owner: { login: "acme" },
			},
			ref: "refs/heads/main",
			after: headSha,
		});

		// 4. Ingest CI webhooks (routed to isolated RepoCiDO)
		await sendWebhook("check_run", {
			action: "completed",
			installation: { id: installationId },
			repository: {
				id: repoId,
				name: "widgets",
				full_name: "acme/widgets",
				owner: { login: "acme" },
			},
			check_run: {
				id: 8001,
				name: "unit-tests",
				head_sha: headSha,
				status: "completed",
				conclusion: "success",
				started_at: "2026-12-20T12:31:00Z",
				completed_at: "2026-12-20T12:32:00Z",
				check_suite: { id: 7001 },
			},
		});

		await sendWebhook("status", {
			id: 8101,
			installation: { id: installationId },
			repository: {
				id: repoId,
				name: "widgets",
				full_name: "acme/widgets",
				owner: { login: "acme" },
			},
			sha: headSha,
			context: "ci/lint",
			state: "success",
			created_at: "2026-12-20T12:32:00Z",
			updated_at: "2026-12-20T12:32:00Z",
		});

		// 5. Query GitHub REST endpoints locally
		const authHeaders = { authorization: `Bearer ${token}` };

		const issuesRes = await exports.default.fetch(
			"https://subhub.test/repos/acme/widgets/issues?state=open&labels=bug",
			{ headers: authHeaders },
		);
		expect(issuesRes.status).toBe(200);
		expect(issuesRes.headers.get("x-subhub-cache")).toBe("HIT");
		const issuesList = (await issuesRes.json()) as { number: number; title: string }[];
		expect(issuesList).toHaveLength(1);
		expect(issuesList[0]).toMatchObject({ number: 12, title: "Fix race condition" });

		const prsRes = await exports.default.fetch(
			"https://subhub.test/repos/acme/widgets/pulls?base=main",
			{
				headers: authHeaders,
			},
		);
		expect(prsRes.status).toBe(200);
		const prsList = (await prsRes.json()) as { number: number; title: string }[];
		expect(prsList).toHaveLength(1);
		expect(prsList[0]).toMatchObject({ number: 15, title: "Add edge cache" });

		// Branch ref `main` resolves to headSha and queries RepoCiDO
		const checksRes = await exports.default.fetch(
			"https://subhub.test/repos/acme/widgets/commits/main/check-runs",
			{ headers: authHeaders },
		);
		expect(checksRes.status).toBe(200);
		const checksJson = (await checksRes.json()) as {
			total_count: number;
			check_runs: { name: string; conclusion: string }[];
		};
		expect(checksJson.total_count).toBe(1);
		expect(checksJson.check_runs[0]).toMatchObject({
			name: "unit-tests",
			conclusion: "success",
		});

		const statusRes = await exports.default.fetch(
			"https://subhub.test/repos/acme/widgets/commits/main/status",
			{ headers: authHeaders },
		);
		expect(statusRes.status).toBe(200);
		expect(await statusRes.json()).toMatchObject({
			state: "success",
			sha: headSha,
			total_count: 1,
		});

		// 6. Read-only key cannot mutate
		const writeBlocked = await exports.default.fetch(
			"https://subhub.test/repos/acme/widgets/issues",
			{
				method: "POST",
				headers: { ...authHeaders, "content-type": "application/json" },
				body: JSON.stringify({ title: "Nope" }),
			},
		);
		expect(writeBlocked.status).toBe(403);

		// 7. Repo rename preserves immutable repoId DO & old alias continues to resolve
		await sendWebhook("repository", {
			action: "renamed",
			installation: { id: installationId },
			repository: {
				id: repoId,
				name: "widgets-v2",
				full_name: "acme/widgets-v2",
				private: true,
				default_branch: "main",
				owner: { login: "acme" },
			},
		});

		const renamedRes = await exports.default.fetch(
			"https://subhub.test/repos/acme/widgets-v2/issues/12",
			{
				headers: authHeaders,
			},
		);
		expect(renamedRes.status).toBe(200);
		expect(await renamedRes.json()).toMatchObject({ number: 12, title: "Fix race condition" });

		const aliasRes = await exports.default.fetch(
			"https://subhub.test/repos/acme/widgets/issues/12",
			{
				headers: { ...authHeaders, "cache-control": "no-cache" },
			},
		);
		expect(aliasRes.status).toBe(200);
		expect(await aliasRes.json()).toMatchObject({ number: 12, title: "Fix race condition" });

		// Direct Workers RPC calls on WorkerEntrypoint and Durable Objects (no HTTP fetch)
		const rpcIssues = await exports.default.listIssuesJson(installationId, "acme/widgets-v2", {
			state: "open",
			labels: ["bug"],
		});
		expect(rpcIssues.totalCount).toBe(1);
		expect(JSON.parse(rpcIssues.itemsJson[0]!)).toMatchObject({
			number: 12,
			title: "Fix race condition",
		});

		const rpcChecks = await exports.default.listCheckRunsJson(
			installationId,
			"acme/widgets-v2",
			headSha,
		);
		expect(rpcChecks.totalCount).toBe(1);

		const directRepoStatus = await exports.RepoDO.getByName(
			repoDoName(installationId, repoId),
		).getStatus();
		expect(directRepoStatus?.counts.issues).toBe(2);

		// 8. Admin repo status aggregates both RepoDO and RepoCiDO
		const adminStatusRes = await exports.default.fetch(
			`https://subhub.test/_subhub/installations/${installationId}/repos/acme/widgets-v2/status`,
			{ headers: { authorization: `Bearer ${ADMIN_SECRET}` } },
		);
		expect(adminStatusRes.status).toBe(200);
		expect(await adminStatusRes.json()).toMatchObject({
			repoId,
			fullName: "acme/widgets-v2",
			repo: {
				counts: {
					issues: 2,
					pullRequests: 1,
					refs: 1,
				},
			},
			ci: {
				counts: {
					checkRuns: 1,
					commitStatuses: 1,
				},
			},
		});
	});

	it("enforces multi-tenant isolation and repository allowlists", async () => {
		const instA = 5001;
		const instB = 5002;

		await sendWebhook("installation", {
			action: "created",
			installation: { id: instA, account: { id: 1, login: "org-a", type: "Organization" } },
			repositories: [
				{
					id: 101,
					name: "secret",
					full_name: "org-a/secret",
					private: true,
					owner: { login: "org-a" },
				},
				{
					id: 102,
					name: "public",
					full_name: "org-a/public",
					private: false,
					owner: { login: "org-a" },
				},
			],
		});
		await sendWebhook("installation", {
			action: "created",
			installation: { id: instB, account: { id: 2, login: "org-b", type: "Organization" } },
			repositories: [
				{ id: 201, name: "app", full_name: "org-b/app", private: true, owner: { login: "org-b" } },
			],
		});

		const keyA = await mintKey(instA, {
			name: "only-public",
			scopes: ["read"],
			repoAllowlist: ["org-a/public"],
		});
		const keyB = await mintKey(instB, { name: "org-b-key", scopes: ["read"] });

		// Key A cannot access org-a/secret (blocked by allowlist)
		const deniedAllowlist = await exports.default.fetch(
			"https://subhub.test/repos/org-a/secret/issues",
			{
				headers: { authorization: `Bearer ${keyA.token}` },
			},
		);
		expect(deniedAllowlist.status).toBe(403);

		// Key B cannot see org-a/public (strict per-installation isolation)
		const deniedCrossTenant = await exports.default.fetch(
			"https://subhub.test/repos/org-a/public/issues",
			{
				headers: { authorization: `Bearer ${keyB.token}` },
			},
		);
		expect(deniedCrossTenant.status).toBe(404);
	});

	it("streams webhooks to Basin Pipelines (0 R2 puts for normal payloads), spills >4.5MB to R2 overflow, and replays from Basin SQL", async () => {
		const installationId = 7777;
		const repoId = 8888;
		const adminHeaders = { authorization: `Bearer ${ADMIN_SECRET}` };

		// 1. Normal webhook streams inline to Basin Pipelines with zero R2 overflow writes
		const sentRecords: WebhookStreamRecord[] = [];
		const mockStream = {
			async send(records: WebhookStreamRecord[]): Promise<void> {
				sentRecords.push(...records);
			},
		};

		const normalPayload = JSON.stringify({
			action: "opened",
			installation: { id: installationId },
			repository: {
				id: repoId,
				name: "basin-demo",
				full_name: "replay-org/basin-demo",
				private: true,
				default_branch: "main",
				owner: { login: "replay-org" },
			},
			issue: {
				id: 99001,
				number: 1,
				state: "open",
				title: "Inline Basin Iceberg issue",
				user: { login: "ramon" },
				labels: [{ name: "basin" }],
				assignees: [],
				created_at: "2026-12-21T10:00:00Z",
				updated_at: "2026-12-21T10:00:00Z",
			},
		});

		const inlineOutcome = await archiveWebhookToBasin({
			stream: mockStream,
			overflowBucket: env.WEBHOOK_OVERFLOW,
			deliveryId: "del-basin-1",
			event: "issues",
			action: "opened",
			signature256: "sha256=abc",
			installationId,
			repoId,
			repoFullName: "replay-org/basin-demo",
			headers: { "x-github-event": "issues", "x-github-delivery": "del-basin-1" },
			rawBody: normalPayload,
			payloadBytes: new TextEncoder().encode(normalPayload).byteLength,
			receivedAtMs: 1_766_300_000_000,
		});

		expect(inlineOutcome.mode).toBe("basin");
		expect(inlineOutcome.record.overflow_r2_key).toBeNull();
		expect(inlineOutcome.record.raw_body).toBe(normalPayload);
		expect(sentRecords).toHaveLength(1);
		expect((await env.WEBHOOK_OVERFLOW.list({ prefix: "overflow/7777/" })).objects).toHaveLength(0);

		// 2. Oversized webhook (> maxInlineBytes) spills raw body to R2 overflow and emits lightweight Basin pointer
		const bigPayload = JSON.stringify({
			action: "opened",
			installation: { id: installationId },
			repository: {
				id: repoId,
				name: "basin-demo",
				full_name: "replay-org/basin-demo",
				private: true,
				default_branch: "main",
				owner: { login: "replay-org" },
			},
			issue: {
				id: 99002,
				number: 2,
				state: "open",
				title: "Oversized webhook spilled to R2 overflow",
				body: "x".repeat(2_000),
				user: { login: "ramon" },
				labels: [{ name: "overflow" }],
				assignees: [],
				created_at: "2026-12-21T10:05:00Z",
				updated_at: "2026-12-21T10:05:00Z",
			},
		});

		const overflowOutcome = await archiveWebhookToBasin({
			stream: mockStream,
			overflowBucket: env.WEBHOOK_OVERFLOW,
			deliveryId: "del-basin-2",
			event: "issues",
			action: "opened",
			signature256: "sha256=def",
			installationId,
			repoId,
			repoFullName: "replay-org/basin-demo",
			headers: { "x-github-event": "issues", "x-github-delivery": "del-basin-2" },
			rawBody: bigPayload,
			payloadBytes: new TextEncoder().encode(bigPayload).byteLength,
			receivedAtMs: 1_766_300_300_000,
			maxInlineBytes: 1_024,
		});

		expect(overflowOutcome.mode).toBe("basin+overflow");
		expect(overflowOutcome.record.raw_body).toBeNull();
		expect(overflowOutcome.record.overflow_r2_key).toMatch(/^overflow\/7777\//);
		expect(sentRecords).toHaveLength(2);

		// 3. Query Basin SQL via admin endpoint (mocked Basin SQL REST API)
		const expectedSql = buildBasinWebhookQuerySql("subhub.github_webhooks_v1", {
			installationId,
			repoId,
			event: "issues",
			includeBody: false,
		});
		expect(expectedSql).toContain(
			"WHERE installation_id = 7777 AND repo_id = 8888 AND event = 'issues'",
		);
		expect(expectedSql).toContain("ORDER BY received_at_ms ASC");

		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (
				url ===
				"https://api.sql.cloudflarestorage.com/api/v1/accounts/test-account-id/basin-sql/query/subhub-webhooks-iceberg"
			) {
				expect(init?.method).toBe("POST");
				return new Response(
					JSON.stringify({
						success: true,
						result: {
							request_id: "dqe-test-1",
							rows: sentRecords,
							metrics: {
								r2_requests_count: 2,
								files_scanned: 1,
								bytes_scanned: 4096,
								cache_hits: 0,
							},
						},
						errors: [],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`Unexpected outbound fetch in test: ${url}`);
		});

		const queryRes = await exports.default.fetch(
			`https://subhub.test/_subhub/webhooks?installationId=${installationId}&repoId=${repoId}&event=issues`,
			{ headers: adminHeaders },
		);
		expect(queryRes.status).toBe(200);
		const queried = (await queryRes.json()) as BasinWebhookQueryResult;
		expect(queried.rows).toHaveLength(2);
		expect(queried.metrics?.files_scanned).toBe(1);

		// 4. Replay both inline Basin row AND R2 overflow pointer row chronologically into fresh SQLite DOs
		const replayRes = await exports.default.fetch("https://subhub.test/_subhub/webhooks/replay", {
			method: "POST",
			headers: { ...adminHeaders, "content-type": "application/json" },
			body: JSON.stringify({ installationId, repoId, event: "issues" }),
		});
		expect(replayRes.status).toBe(200);
		const replayJson = (await replayRes.json()) as { replayed: number; failed: number };
		expect(replayJson).toMatchObject({ replayed: 2, failed: 0 });
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		// Verify BOTH inline and R2-overflow issues were reconstructed in RepoDO SQLite
		const reconstructed = await exports.default.listIssuesJson(
			installationId,
			"replay-org/basin-demo",
			{ state: "open" },
		);
		expect(reconstructed.totalCount).toBe(2);
		const titles = reconstructed.itemsJson.map((j) => (JSON.parse(j) as { title: string }).title);
		expect(titles).toContain("Inline Basin Iceberg issue");
		expect(titles).toContain("Oversized webhook spilled to R2 overflow");
	});
});
