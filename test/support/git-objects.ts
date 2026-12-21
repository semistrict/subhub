/** Builds real Git objects and packs, so tests can push history without a Git executable. */

type Bytes = Uint8Array<ArrayBuffer>;
type ObjectType = "commit" | "tree" | "blob" | "tag";

export interface GitObject {
	type: ObjectType;
	sha: string;
	bytes: Bytes;
}

export interface TreeEntry {
	name: string;
	mode: "100644" | "100755" | "120000" | "160000" | "40000";
	sha: string;
}

const PACK_TYPE_CODES: Record<ObjectType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };
const encoder = new TextEncoder();

function concat(parts: Uint8Array[]): Bytes {
	const joined = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		joined.set(part, offset);
		offset += part.byteLength;
	}
	return joined;
}

async function sha1(bytes: Bytes): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
}

async function gitObject(type: ObjectType, bytes: Bytes): Promise<GitObject> {
	const header = encoder.encode(`${type} ${bytes.byteLength}\0`);
	return { type, bytes, sha: (await sha1(concat([header, bytes]))).toHex() };
}

export function blob(content: string | Bytes): Promise<GitObject> {
	return gitObject("blob", typeof content === "string" ? encoder.encode(content) : content);
}

export function tree(entries: TreeEntry[]): Promise<GitObject> {
	const sortKey = (entry: TreeEntry): string =>
		entry.mode === "40000" ? `${entry.name}/` : entry.name;
	const sorted = entries.toSorted((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
	return gitObject(
		"tree",
		concat(
			sorted.flatMap((entry) => [
				encoder.encode(`${entry.mode} ${entry.name}\0`),
				Uint8Array.fromHex(entry.sha),
			]),
		),
	);
}

export function commit(params: {
	tree: string;
	parents?: string[];
	message: string;
	seconds?: number;
}): Promise<GitObject> {
	const seconds = params.seconds ?? 1_766_000_000;
	const lines = [
		`tree ${params.tree}`,
		...(params.parents ?? []).map((parent) => `parent ${parent}`),
		`author Ada Author <ada@example.test> ${seconds} +0000`,
		`committer Carl Committer <carl@example.test> ${seconds + 60} +0000`,
	];
	return gitObject("commit", encoder.encode(`${lines.join("\n")}\n\n${params.message}\n`));
}

export function annotatedTag(name: string, commitSha: string): Promise<GitObject> {
	return gitObject(
		"tag",
		encoder.encode(
			`object ${commitSha}\ntype commit\ntag ${name}\ntagger Ada Author <ada@example.test> 1766000000 +0000\n\n${name}\n`,
		),
	);
}

async function deflate(bytes: Bytes): Promise<Bytes> {
	const compressed = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
	return new Uint8Array(await new Response(compressed).arrayBuffer());
}

function packEntryHeader(object: GitObject): Bytes {
	let size = object.bytes.byteLength;
	let byte = (PACK_TYPE_CODES[object.type] << 4) | (size & 0x0f);
	size >>>= 4;
	const header: number[] = [];
	while (size > 0) {
		header.push(byte | 0x80);
		byte = size & 0x7f;
		size >>>= 7;
	}
	header.push(byte);
	return new Uint8Array(header);
}

export async function pack(objects: GitObject[]): Promise<Bytes> {
	const header = new Uint8Array(12);
	header.set(encoder.encode("PACK"));
	const view = new DataView(header.buffer);
	view.setUint32(4, 2);
	view.setUint32(8, objects.length);
	const entries = await Promise.all(
		objects.map(async (object) => concat([packEntryHeader(object), await deflate(object.bytes)])),
	);
	const body = concat([header, ...entries]);
	return concat([body, await sha1(body)]);
}
