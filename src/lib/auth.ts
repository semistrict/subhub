import { exports } from "cloudflare:workers";
import type { ApiKeyScope, AuthLookupResult } from "../types.ts";
import { sha256Hex } from "./crypto.ts";

const TOKEN_PATTERN = /^sh_(?:live|test)_(\d+)_([a-f0-9]{16,128})$/i;
const EDGE_AUTH_CACHE_TTL_SECONDS = 30;

export function installationDoName(installationId: number): string {
	return `inst:${installationId}`;
}

export function repoDoName(installationId: number, repoId: number): string {
	return `repo:${installationId}:${repoId}`;
}

export function repoCiDoName(installationId: number, repoId: number): string {
	return `ci:${installationId}:${repoId}`;
}

export function extractBearerToken(request: Request): string | null {
	const header = request.headers.get("authorization");
	if (!header) {
		return null;
	}
	const trimmed = header.trim();
	if (/^bearer\s+/i.test(trimmed)) {
		return trimmed.replace(/^bearer\s+/i, "").trim();
	}
	if (/^token\s+/i.test(trimmed)) {
		return trimmed.replace(/^token\s+/i, "").trim();
	}
	return null;
}

export function parseSubhubToken(token: string): { installationId: number } | null {
	const match = TOKEN_PATTERN.exec(token);
	if (!match) {
		return null;
	}
	const installationId = Number(match[1]);
	if (!Number.isSafeInteger(installationId) || installationId <= 0) {
		return null;
	}
	return { installationId };
}

export function hasRequiredScope(scopes: ApiKeyScope[], required: ApiKeyScope): boolean {
	if (scopes.includes("admin")) {
		return true;
	}
	if (required === "read") {
		return scopes.includes("read") || scopes.includes("write");
	}
	return scopes.includes(required);
}

/**
 * Authenticates a Subhub API key and optionally resolves `owner/repo -> repoId`.
 * Uses a short-lived edge cache (30s) so hot reads bypass InstallationDO completely
 * and route straight to RepoDO / RepoCiDO / Artifacts via Workers RPC.
 */
export async function authenticateRequest(
	request: Request,
	ctx: ExecutionContext,
	repoFullName?: string,
): Promise<AuthLookupResult> {
	const token = extractBearerToken(request);
	if (!token) {
		return {
			ok: false,
			status: 401,
			message: "Requires authentication (expected Authorization: Bearer sh_live_<instId>_<secret>)",
		};
	}

	const parsed = parseSubhubToken(token);
	if (!parsed) {
		return {
			ok: false,
			status: 401,
			message: "Invalid Subhub API token format",
		};
	}

	const keyHash = await sha256Hex(token);
	const normalizedRepo = repoFullName?.toLowerCase();
	const bypassCache =
		request.headers.get("x-subhub-mode") === "live" ||
		request.headers.get("cache-control")?.includes("no-cache") === true;

	const cacheKeyUrl = new URL("https://subhub.internal/auth-cache");
	cacheKeyUrl.searchParams.set("inst", String(parsed.installationId));
	cacheKeyUrl.searchParams.set("kh", keyHash);
	if (normalizedRepo) {
		cacheKeyUrl.searchParams.set("repo", normalizedRepo);
	}
	const cacheRequest = new Request(cacheKeyUrl.toString());

	if (!bypassCache) {
		const cached = await caches.default.match(cacheRequest);
		if (cached) {
			return (await cached.json()) as AuthLookupResult;
		}
	}

	const instStub = exports.InstallationDO.getByName(installationDoName(parsed.installationId));
	const result = await instStub.authenticateAndResolve(keyHash, normalizedRepo);

	if (result.ok && !bypassCache) {
		const cacheResponse = new Response(JSON.stringify(result), {
			headers: {
				"content-type": "application/json",
				"cache-control": `max-age=${EDGE_AUTH_CACHE_TTL_SECONDS}`,
			},
		});
		ctx.waitUntil(caches.default.put(cacheRequest, cacheResponse));
	}

	return result;
}
