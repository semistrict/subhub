import { exports } from "cloudflare:workers";
import { expect, vi } from "vite-plus/test";
import { installationDoName, repoCiDoName, repoDoName } from "../src/lib/auth.ts";
import { signGitHubWebhookSignature } from "../src/lib/crypto.ts";

export const WEBHOOK_SECRET = "test-webhook-secret";
export const ADMIN_SECRET = "test-admin-secret";
export const ORIGIN = "https://subhub.test";

export type Json = Record<string, unknown>;

export async function sendWebhook(
	event: string,
	payload: Json,
	deliveryId = crypto.randomUUID(),
): Promise<Response> {
	const raw = JSON.stringify(payload);
	const sig = await signGitHubWebhookSignature(WEBHOOK_SECRET, raw);
	return exports.default.fetch(`${ORIGIN}/webhooks/github`, {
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

export function adminFetch(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(`${ORIGIN}/_subhub${path}`, {
		...init,
		headers: { authorization: `Bearer ${ADMIN_SECRET}`, "content-type": "application/json" },
	});
}

export async function mintKey(
	installationId: number,
	opts?: { name?: string; scopes?: string[]; repoAllowlist?: string[] },
): Promise<{ id: string; token: string }> {
	const res = await adminFetch(`/installations/${installationId}/keys`, {
		method: "POST",
		body: JSON.stringify(opts ?? { name: "test-key" }),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as { id: string; token: string };
}

/** One registered repository, with a read/write API key and shorthands for talking to Subhub about it. */
export class TestRepo {
	private static nextId = 1;

	private constructor(
		readonly installationId: number,
		readonly repoId: number,
		readonly token: string,
	) {}

	/** Each call uses fresh IDs, so tests never share a Durable Object. */
	static async create(): Promise<TestRepo> {
		const n = TestRepo.nextId++;
		const installationId = 100_000 + n;
		const repoId = 200_000 + n;
		const { token } = await mintKey(installationId);
		const repo = new TestRepo(installationId, repoId, token);
		await repo.webhook("installation", {
			action: "created",
			installation: {
				id: installationId,
				account: { id: 77, login: "Acme", type: "Organization" },
			},
		});
		// Registered by its own event: listing it above would start a background sync mid-test.
		await repo.webhook("repository", { action: "edited", repository: repo.payload });
		return repo;
	}

	readonly fullName = "acme/widgets";

	get payload(): Json {
		return {
			id: this.repoId,
			name: "widgets",
			full_name: this.fullName,
			private: true,
			default_branch: "main",
			owner: { login: "acme" },
		};
	}

	get repoStub() {
		return exports.RepoDO.getByName(repoDoName(this.installationId, this.repoId));
	}

	get ciStub() {
		return exports.RepoCiDO.getByName(repoCiDoName(this.installationId, this.repoId));
	}

	get installationStub() {
		return exports.InstallationDO.getByName(installationDoName(this.installationId));
	}

	/** Delivers an event the way GitHub does: with the repository and a bare installation ID. */
	async webhook(event: string, payload: Json, deliveryId?: string): Promise<void> {
		const res = await sendWebhook(
			event,
			{ installation: { id: this.installationId }, repository: this.payload, ...payload },
			deliveryId,
		);
		expect(res.status, `${event} webhook`).toBe(200);
	}

	/** Any Subhub REST path, authenticated with this repository's key. */
	fetch(path: string, init?: { headers?: Record<string, string> }): Promise<Response> {
		return exports.default.fetch(`${ORIGIN}${path}`, {
			headers: { authorization: `Bearer ${this.token}`, ...init?.headers },
		});
	}

	get(subPath: string, headers?: Record<string, string>): Promise<Response> {
		return this.fetch(`/repos/${this.fullName}${subPath}`, { headers });
	}

	/** GET that must be answered from local SQLite. */
	async read<T = Json>(subPath: string): Promise<T> {
		const res = await this.get(subPath);
		expect(res.status, `GET ${subPath}`).toBe(200);
		expect(res.headers.get("x-subhub-cache"), `GET ${subPath}`).toBe("HIT");
		return (await res.json()) as T;
	}

	/** Mutation that must be proxied upstream and answered successfully. */
	async write(method: string, subPath: string, body?: Json): Promise<Response> {
		const res = await exports.default.fetch(`${ORIGIN}/repos/${this.fullName}${subPath}`, {
			method,
			headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
			body: body && JSON.stringify(body),
		});
		expect(res.ok, `${method} ${subPath}: ${res.status}`).toBe(true);
		expect(res.headers.get("x-subhub-cache")).toBe("WRITE_THROUGH");
		return res;
	}
}

export interface UpstreamCall {
	method: string;
	/** Path and query on `https://api.github.com`. */
	path: string;
	headers: Headers;
	body: string;
}

/** Stands in for api.github.com and records what Subhub sent there. */
export function mockGitHub(
	respond: (call: UpstreamCall) => Response | Promise<Response>,
): UpstreamCall[] {
	const calls: UpstreamCall[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		expect(url.origin).toBe("https://api.github.com");
		const call = {
			method: request.method,
			path: `${url.pathname}${url.search}`,
			headers: request.headers,
			body: await request.text(),
		};
		calls.push(call);
		return respond(call);
	});
	return calls;
}

/** Answers every upstream call with one JSON body; an omitted body makes a 204. */
export function mockGitHubReply(body?: unknown, status = 200): UpstreamCall[] {
	return mockGitHub(() =>
		body === undefined ? new Response(null, { status: 204 }) : Response.json(body, { status }),
	);
}
