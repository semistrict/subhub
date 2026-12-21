import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { signGitHubAppJwt } from "../src/lib/crypto.ts";
import { mockGitHub, mockGitHubReply, TestRepo } from "./helpers.ts";

const HOUR_MS = 60 * 60_000;

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

let publicKey: CryptoKey;
let privateKeyPem: string;

beforeAll(async () => {
	const pair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	publicKey = pair.publicKey;
	const der = new Uint8Array(
		(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
	);
	const base64 = btoa(String.fromCharCode(...der)).replace(/.{64}/g, "$&\n");
	privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----\n`;
});

/** Checks the RS256 signature and returns the claims. */
async function verifyJwt(jwt: string): Promise<{ iat: number; exp: number; iss: string }> {
	const [header, payload, signature] = jwt.split(".");
	expect(JSON.parse(atob(header))).toEqual({ alg: "RS256", typ: "JWT" });
	const valid = await crypto.subtle.verify(
		"RSASSA-PKCS1-v1_5",
		publicKey,
		decodeBase64Url(signature),
		new TextEncoder().encode(`${header}.${payload}`),
	);
	expect(valid).toBe(true);
	return JSON.parse(new TextDecoder().decode(decodeBase64Url(payload))) as {
		iat: number;
		exp: number;
		iss: string;
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("GitHub App JWT", () => {
	it("is RS256-signed, backdated for clock skew, and within GitHub's 10-minute limit", async () => {
		const nowSec = Math.floor(Date.now() / 1000);
		const claims = await verifyJwt(await signGitHubAppJwt("123456", privateKeyPem));
		expect(claims.iss).toBe("123456");
		expect(claims.iat).toBeLessThan(nowSec);
		expect(claims.exp).toBeGreaterThan(nowSec);
		expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
	});

	it("accepts keys whose newlines were escaped for an env file", async () => {
		await verifyJwt(await signGitHubAppJwt("1", privateKeyPem.replace(/\n/g, "\\n")));
	});
});

describe("installation access tokens", () => {
	let repo: TestRepo;
	beforeEach(async () => {
		repo = await TestRepo.create();
	});

	/** The test config has no App key, so give this one InstallationDO the generated key. */
	const configureAppKey = (): Promise<void> =>
		runInDurableObject(repo.installationStub, (instance) => {
			Reflect.set(instance, "env", { ...env, GITHUB_APP_PRIVATE_KEY: privateKeyPem });
		});

	/** Issues `ghs_1`, `ghs_2`, ... each valid for `ttlMs`. */
	const mockTokenEndpoint = (ttlMs = HOUR_MS) => {
		let issued = 0;
		return mockGitHub(({ path }) =>
			path.endsWith("/access_tokens")
				? Response.json(
						{
							token: `ghs_${++issued}`,
							expires_at: new Date(Date.now() + ttlMs).toISOString(),
						},
						{ status: 201 },
					)
				: Response.json({ id: 1 }),
		);
	};

	it("exchanges a signed JWT once, then serves the token from cache for its hour", async () => {
		await configureAppKey();
		const calls = mockTokenEndpoint();
		const first = await repo.installationStub.getInstallationAccessToken(repo.installationId);
		const second = await repo.installationStub.getInstallationAccessToken(repo.installationId);

		expect(first?.token).toBe("ghs_1");
		expect(second).toEqual(first);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			method: "POST",
			path: `/app/installations/${repo.installationId}/access_tokens`,
		});
		const jwt = calls[0].headers.get("authorization")?.replace("Bearer ", "") ?? "";
		expect((await verifyJwt(jwt)).iss).toBe("123456");
	});

	it("renews a token that is about to expire", async () => {
		await configureAppKey();
		mockTokenEndpoint(90_000);
		await repo.installationStub.getInstallationAccessToken(repo.installationId);
		const renewed = await repo.installationStub.getInstallationAccessToken(repo.installationId);
		expect(renewed?.token).toBe("ghs_2");
	});

	it("returns null without an App key or when GitHub refuses", async () => {
		const calls = mockGitHubReply({ message: "Bad credentials" }, 401);
		expect(await repo.installationStub.getInstallationAccessToken(repo.installationId)).toBeNull();
		expect(calls).toHaveLength(0);
		await configureAppKey();
		expect(await repo.installationStub.getInstallationAccessToken(repo.installationId)).toBeNull();
		expect(calls).toHaveLength(1);
	});

	it("keeps the installation's account details when storing a token", async () => {
		await configureAppKey();
		mockTokenEndpoint();
		await repo.installationStub.getInstallationAccessToken(repo.installationId);
		await repo.webhook("push", { ref: "refs/heads/main", after: "a".repeat(40) });
		const meta = await runInDurableObject(repo.installationStub, (_instance, state) =>
			state.storage.sql
				.exec("SELECT account_id, account_login, account_type, app_token FROM installation_meta")
				.one(),
		);
		expect(meta).toEqual({
			account_id: 77,
			account_login: "acme",
			account_type: "Organization",
			app_token: "ghs_1",
		});
	});

	it("caches the token in RepoDO and authenticates proxied requests with it", async () => {
		await configureAppKey();
		const calls = mockTokenEndpoint();
		expect(await repo.repoStub.getCachedUpstreamToken()).toBe("ghs_1");

		// With InstallationDO's copy gone, only RepoDO's own cache can still answer `ghs_1`
		await runInDurableObject(repo.installationStub, (_instance, state) => {
			state.storage.sql.exec("UPDATE installation_meta SET app_token = NULL");
		});
		expect(await repo.repoStub.getCachedUpstreamToken()).toBe("ghs_1");

		await repo.get("/milestones");
		await repo.write("POST", "/milestones", { title: "M1" });
		expect(calls).toHaveLength(3);
		for (const call of calls.slice(1)) {
			expect(call.headers.get("authorization")).toBe("Bearer ghs_1");
		}

		await runInDurableObject(repo.repoStub, (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE repo_state SET cached_token_expires_at = ?",
				Date.now() + 60_000,
			);
		});
		expect(await repo.repoStub.getCachedUpstreamToken()).toBe("ghs_2");
	});
});
