const encoder = new TextEncoder();

export function toHex(bytes: Uint8Array): string {
	let out = "";
	for (const b of bytes) {
		out += b.toString(16).padStart(2, "0");
	}
	return out;
}

export function fromHex(hex: string): Uint8Array | null {
	if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
		return null;
	}
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

export async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
	return toHex(new Uint8Array(digest));
}

export async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
	const [hashA, hashB] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(a)),
		crypto.subtle.digest("SHA-256", encoder.encode(b)),
	]);
	return crypto.subtle.timingSafeEqual(hashA, hashB);
}

export function generateRandomHex(byteLength = 32): string {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	return toHex(bytes);
}

export function buildApiKeyToken(installationId: number): {
	token: string;
	keyPrefix: string;
} {
	const secret = generateRandomHex(24);
	const token = `sh_live_${installationId}_${secret}`;
	const keyPrefix = `sh_live_${installationId}_${secret.slice(0, 8)}`;
	return { token, keyPrefix };
}

export async function verifyGitHubWebhookSignature(
	secret: string,
	rawBody: ArrayBuffer,
	signatureHeader: string | null,
): Promise<boolean> {
	if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
		return false;
	}
	const sigBytes = fromHex(signatureHeader.slice("sha256=".length));
	if (!sigBytes) {
		return false;
	}
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	return crypto.subtle.verify("HMAC", key, sigBytes, rawBody);
}

export async function signGitHubWebhookSignature(
	secret: string,
	rawBody: string | ArrayBuffer,
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const data = typeof rawBody === "string" ? encoder.encode(rawBody) : rawBody;
	const mac = await crypto.subtle.sign("HMAC", key, data);
	return `sha256=${toHex(new Uint8Array(mac))}`;
}

function base64UrlEncode(data: Uint8Array): string {
	let binary = "";
	for (const byte of data) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

function derEncode(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
	const length: number[] = [];
	if (content.length < 0x80) {
		length.push(content.length);
	} else {
		for (let rest = content.length; rest > 0; rest >>= 8) {
			length.unshift(rest & 0xff);
		}
		length.unshift(0x80 | length.length);
	}
	return concatBytes(Uint8Array.of(tag, ...length), content);
}

// PKCS#8 header for RSA keys: INTEGER 0, then SEQUENCE { OID rsaEncryption, NULL }
const PKCS8_RSA_HEADER = fromHex("020100300d06092a864886f70d0101010500")!;

/**
 * Decodes an RSA private key PEM to the PKCS#8 DER that WebCrypto imports.
 * GitHub issues App keys as PKCS#1 (`BEGIN RSA PRIVATE KEY`), which WebCrypto rejects, so those are wrapped.
 */
function decodeRsaPrivateKeyPem(pem: string): Uint8Array<ArrayBuffer> {
	const base64 = pem
		.replace(/\\n/g, "\n")
		.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "")
		.replace(/\s+/g, "");
	const der = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
	if (!pem.includes("BEGIN RSA PRIVATE KEY")) {
		return der;
	}
	return derEncode(0x30, concatBytes(PKCS8_RSA_HEADER, derEncode(0x04, der)));
}

export async function signGitHubAppJwt(appId: string, privateKeyPem: string): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
	const payload = base64UrlEncode(
		encoder.encode(
			JSON.stringify({
				iat: now - 60,
				exp: now + 9 * 60,
				iss: appId,
			}),
		),
	);
	const signingInput = `${header}.${payload}`;
	const key = await crypto.subtle.importKey(
		"pkcs8",
		decodeRsaPrivateKeyPem(privateKeyPem),
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		key,
		encoder.encode(signingInput),
	);
	return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}
