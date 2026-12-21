import { describe, expect, it } from "vite-plus/test";
import { signGitHubAppJwt } from "../src/lib/crypto.ts";

function toPem(label: string, der: Uint8Array): string {
	const lines = btoa(String.fromCharCode(...der)).match(/.{1,64}/g) ?? [];
	return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`].join("\n");
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
	const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
	return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

describe("signGitHubAppJwt", () => {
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
});
