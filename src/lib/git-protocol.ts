/**
 * Minimal Git smart-HTTP client: enough to list refs, fetch a pack, and push it to another remote.
 *
 * Packs are streamed through untouched (never parsed or buffered), so relaying a repository between
 * two remotes needs neither a Git object store nor memory proportional to the pack.
 *
 * Fetch speaks protocol v2 (GitHub). Push speaks v1, the only version `receive-pack` has.
 */

export interface GitRemote {
	/** Repository URL without a trailing slash, for example `https://github.com/acme/widgets.git`. */
	url: string;
	/** Complete `Authorization` header value, or null for anonymous access. */
	authorization: string | null;
}

export interface GitRef {
	sha: string;
	type: "commit" | "tag";
}

export interface GitRefListing {
	/** Branch that the remote's `HEAD` points to, without `refs/heads/`. */
	defaultBranch: string | null;
	refs: Map<string, GitRef>;
}

export interface GitRefUpdate {
	ref: string;
	oldSha: string | null;
	newSha: string | null;
}

export interface PackLimits {
	maxBytes: number;
	maxObjects: number;
}

export class GitRemoteError extends Error {
	override readonly name = "GitRemoteError";
	readonly status: number | null;

	constructor(message: string, status: number | null = null) {
		super(message);
		this.status = status;
	}
}

export class PackTooLargeError extends Error {
	override readonly name = "PackTooLargeError";
}

const ZERO_SHA = "0".repeat(40);
const AGENT = "agent=subhub/0.1";
const PACK_HEADER_BYTES = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Bytes = Uint8Array<ArrayBuffer>;
type Packet = { kind: "data"; bytes: Bytes } | { kind: "flush" | "delimiter" | "response-end" };

export function basicAuthorization(username: string, password: string): string {
	return `Basic ${btoa(`${username}:${password}`)}`;
}

function encodePacket(line: string): string {
	const length = encoder.encode(line).byteLength + 4;
	return `${length.toString(16).padStart(4, "0")}${line}`;
}

function concatBytes(left: Bytes, right: Bytes): Bytes {
	const joined = new Uint8Array(left.byteLength + right.byteLength);
	joined.set(left);
	joined.set(right, left.byteLength);
	return joined;
}

/** Reads pkt-line framing from a response body. */
class PacketReader {
	private buffered: Bytes = new Uint8Array(0);
	private readonly reader: ReadableStreamDefaultReader<Bytes>;

	constructor(body: ReadableStream<Bytes>) {
		this.reader = body.getReader();
	}

	private async take(length: number): Promise<Bytes | null> {
		while (this.buffered.byteLength < length) {
			const { done, value } = await this.reader.read();
			if (done) {
				if (this.buffered.byteLength === 0) {
					return null;
				}
				throw new GitRemoteError("Git response ended in the middle of a packet");
			}
			this.buffered = this.buffered.byteLength === 0 ? value : concatBytes(this.buffered, value);
		}
		const taken = this.buffered.subarray(0, length);
		this.buffered = this.buffered.subarray(length);
		return taken;
	}

	/** Returns the next packet, or null at the end of the body. */
	async next(): Promise<Packet | null> {
		const header = await this.take(4);
		if (!header) {
			return null;
		}
		const headerText = decoder.decode(header);
		if (!/^[0-9a-f]{4}$/i.test(headerText)) {
			throw new GitRemoteError("Git response is not in pkt-line format");
		}
		const length = Number.parseInt(headerText, 16);
		if (length === 0) {
			return { kind: "flush" };
		}
		if (length === 1) {
			return { kind: "delimiter" };
		}
		if (length === 2) {
			return { kind: "response-end" };
		}
		if (length < 4) {
			throw new GitRemoteError(`Git response has an invalid packet length: ${length}`);
		}
		if (length === 4) {
			return { kind: "data", bytes: new Uint8Array(0) };
		}
		const bytes = await this.take(length - 4);
		if (!bytes) {
			throw new GitRemoteError("Git response ended in the middle of a packet");
		}
		return { kind: "data", bytes };
	}

	/** Yields text lines, skipping section markers, until the body ends. */
	async *lines(): AsyncGenerator<string> {
		for (let packet = await this.next(); packet; packet = await this.next()) {
			if (packet.kind === "data") {
				const line = decoder.decode(packet.bytes).replace(/\n$/, "");
				if (line.startsWith("ERR ")) {
					throw new GitRemoteError(`Git remote reported: ${line.slice(4)}`);
				}
				yield line;
			}
		}
	}

	async cancel(reason?: unknown): Promise<void> {
		await this.reader.cancel(reason);
	}
}

async function gitRequest(
	remote: GitRemote,
	path: string,
	init: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: BodyInit },
): Promise<ReadableStream<Bytes>> {
	const headers = new Headers(init.headers);
	headers.set("user-agent", "git/2 (subhub)");
	if (remote.authorization) {
		headers.set("authorization", remote.authorization);
	}
	const response = await fetch(`${remote.url}${path}`, {
		method: init.method ?? "GET",
		headers,
		body: init.body,
		// A redirect means the repository moved; following it could replay the POST as a GET.
		redirect: "manual",
	});
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new GitRemoteError(
			`Git remote ${new URL(remote.url).host} answered HTTP ${response.status}`,
			response.status,
		);
	}
	return response.body as ReadableStream<Bytes>;
}

async function uploadPackCommand(
	remote: GitRemote,
	command: string,
	args: string[],
): Promise<PacketReader> {
	const body = [
		encodePacket(`command=${command}\n`),
		encodePacket(`${AGENT}\n`),
		encodePacket("object-format=sha1\n"),
		"0001",
		...args.map((arg) => encodePacket(`${arg}\n`)),
		"0000",
	].join("");
	const response = await gitRequest(remote, "/git-upload-pack", {
		method: "POST",
		headers: {
			accept: "application/x-git-upload-pack-result",
			"content-type": "application/x-git-upload-pack-request",
			"git-protocol": "version=2",
		},
		body,
	});
	return new PacketReader(response);
}

/** Lists branches, tags, and the default branch of a remote. */
export async function listRemoteRefs(remote: GitRemote): Promise<GitRefListing> {
	const response = await uploadPackCommand(remote, "ls-refs", [
		"symrefs",
		"peel",
		"ref-prefix HEAD",
		"ref-prefix refs/heads/",
		"ref-prefix refs/tags/",
	]);
	const listing: GitRefListing = { defaultBranch: null, refs: new Map() };
	for await (const line of response.lines()) {
		const [sha, ref, ...attributes] = line.split(" ");
		if (!sha || !ref) {
			continue;
		}
		if (ref === "HEAD") {
			const target = attributes.find((attr) => attr.startsWith("symref-target:refs/heads/"));
			listing.defaultBranch = target?.slice("symref-target:refs/heads/".length) ?? null;
		} else if (sha !== "unborn") {
			const annotated = attributes.some((attr) => attr.startsWith("peeled:"));
			listing.refs.set(ref, { sha, type: annotated ? "tag" : "commit" });
		}
	}
	return listing;
}

/** Lists the branches and tags a push to this remote would update. */
export async function listPushRefs(remote: GitRemote): Promise<Map<string, string>> {
	const body = await gitRequest(remote, "/info/refs?service=git-receive-pack", {});
	const refs = new Map<string, string>();
	for await (const line of new PacketReader(body).lines()) {
		const [advertised] = line.split("\0", 1);
		const match = /^([0-9a-f]{40}) (refs\/(?:heads|tags)\/.+)$/.exec(advertised ?? "");
		if (match?.[1] && match[2] && !match[2].endsWith("^{}")) {
			refs.set(match[2], match[1]);
		}
	}
	return refs;
}

/**
 * Fetches a self-contained pack holding everything reachable from `wants` but not from `haves`.
 */
export async function* fetchPack(
	remote: GitRemote,
	params: { wants: Iterable<string>; haves: Iterable<string> },
): AsyncGenerator<Bytes, void> {
	// `thin-pack` is deliberately not requested: the receiver may not accept deltas against
	// objects outside the pack.
	const packets = await uploadPackCommand(remote, "fetch", [
		"ofs-delta",
		"no-progress",
		...Array.from(params.wants, (sha) => `want ${sha}`),
		...Array.from(params.haves, (sha) => `have ${sha}`),
		"done",
	]);
	try {
		const section = await packets.next();
		const sectionName = section?.kind === "data" ? decoder.decode(section.bytes).trimEnd() : "";
		if (sectionName !== "packfile") {
			throw new GitRemoteError(`Expected a packfile, got: ${sectionName || "an empty response"}`);
		}
		for (;;) {
			const packet = await packets.next();
			if (!packet) {
				throw new GitRemoteError("Git response ended before the packfile was complete");
			}
			if (packet.kind !== "data") {
				return;
			}
			const [band] = packet.bytes;
			if (band === 1 && packet.bytes.byteLength > 1) {
				// Copied because the request body may take ownership of the buffer.
				yield packet.bytes.slice(1);
			} else if (band === 3) {
				const message = decoder.decode(packet.bytes.subarray(1)).trim();
				throw new GitRemoteError(`Git remote reported: ${message}`);
			}
		}
	} finally {
		await packets.cancel();
	}
}

/** Passes a pack through, failing as soon as it is known to exceed the receiver's limits. */
async function* enforcePackLimits(
	pack: AsyncIterable<Bytes> | Iterable<Bytes>,
	limits: PackLimits,
): AsyncGenerator<Bytes, void> {
	let header: Bytes | null = new Uint8Array(0);
	let total = 0;
	for await (const chunk of pack) {
		total += chunk.byteLength;
		if (total > limits.maxBytes) {
			throw new PackTooLargeError(`Pack exceeds the ${limits.maxBytes}-byte push limit`);
		}
		if (!header) {
			yield chunk;
			continue;
		}
		header = concatBytes(header, chunk);
		if (header.byteLength >= PACK_HEADER_BYTES) {
			const objects = new DataView(header.buffer, header.byteOffset).getUint32(8);
			if (objects > limits.maxObjects) {
				throw new PackTooLargeError(
					`Pack has ${objects} objects, over the ${limits.maxObjects}-object push limit`,
				);
			}
			yield header;
			header = null;
		}
	}
}

/**
 * Pushes ref updates and, unless every update is a deletion, the pack that backs them.
 * Returns the refs the remote refused to update, with its reasons.
 */
export async function pushPack(
	remote: GitRemote,
	params: {
		updates: GitRefUpdate[];
		pack: AsyncIterable<Bytes> | Iterable<Bytes> | null;
		limits: PackLimits;
	},
): Promise<Map<string, string>> {
	const commands = params.updates
		.map(({ ref, oldSha, newSha }, index) => {
			const command = `${oldSha ?? ZERO_SHA} ${newSha ?? ZERO_SHA} ${ref}`;
			const capabilities = `\0report-status delete-refs ofs-delta object-format=sha1 ${AGENT}`;
			return encodePacket(index === 0 ? `${command}${capabilities}` : command);
		})
		.join("");
	const pack = params.pack && enforcePackLimits(params.pack, params.limits);

	let packError: unknown = null;
	const body = new ReadableStream<Bytes>({
		start(controller) {
			controller.enqueue(encoder.encode(`${commands}0000`));
		},
		async pull(controller) {
			try {
				const next = await pack?.next();
				if (next && !next.done) {
					controller.enqueue(next.value);
				} else {
					controller.close();
				}
			} catch (error) {
				packError = error;
				controller.error(error);
			}
		},
		async cancel() {
			await pack?.return();
		},
	});

	let response: ReadableStream<Bytes>;
	try {
		response = await gitRequest(remote, "/git-receive-pack", {
			method: "POST",
			headers: {
				accept: "application/x-git-receive-pack-result",
				"content-type": "application/x-git-receive-pack-request",
			},
			body,
		});
	} catch (error) {
		// A request fails when its body does, and then the body's own error is the useful one.
		throw packError ?? error;
	}

	const rejected = new Map<string, string>();
	let unpackStatus = "no status reported";
	for await (const line of new PacketReader(response).lines()) {
		if (line.startsWith("unpack ")) {
			unpackStatus = line.slice("unpack ".length);
		} else if (line.startsWith("ng ")) {
			const [ref = "", ...reason] = line.slice("ng ".length).split(" ");
			rejected.set(ref, reason.join(" "));
		}
	}
	if (packError) {
		throw packError;
	}
	if (unpackStatus !== "ok") {
		throw new GitRemoteError(`Git push failed to unpack: ${unpackStatus}`);
	}
	return rejected;
}
