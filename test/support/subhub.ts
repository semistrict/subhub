import { exports } from "cloudflare:workers";
import { expect } from "vite-plus/test";
import { signGitHubWebhookSignature } from "../../src/lib/crypto.ts";

const WEBHOOK_SECRET = "test-webhook-secret";
export const ADMIN_SECRET = "test-admin-secret";

export async function sendWebhook(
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

export async function mintKey(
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
