import { DurableObject, exports } from "cloudflare:workers";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import installationMigrations from "../../drizzle/installation/migrations.js";
import * as schema from "../db/installation.schema.ts";
import { repoCiDoName, repoDoName } from "../lib/auth.ts";
import { buildApiKeyToken, sha256Hex, signGitHubAppJwt } from "../lib/crypto.ts";
import { callUpstreamGitHub, normalizeRepositoryPayload } from "../lib/github.ts";
import { type AnyRecord, asNumber, asRecord, asString, recordsIn } from "../lib/json.ts";
import { backgroundPauseUntil } from "../lib/rate-limit.ts";
import type {
	ApiKeyScope,
	ApiKeySummary,
	AuthLookupResult,
	IssuedApiKey,
	RepoResolution,
	WebhookAck,
} from "../types.ts";

/** Each repo costs two RPCs, so one alarm stays far below the subrequest limit. */
const SYNC_DISPATCH_BATCH = 25;
/** Spreads the first requests of repos that share this installation's quota. */
const SYNC_START_SPACING_MS = 500;
const SYNC_DISPATCH_RETRY_MS = 30_000;

function parseRepoNames(repo: AnyRecord): {
	repoId: number;
	owner: string;
	name: string;
	fullName: string;
} | null {
	const repoId = asNumber(repo.id);
	const fullNameRaw = asString(repo.full_name);
	const nameRaw = asString(repo.name);
	const ownerObj = asRecord(repo.owner);
	const ownerRaw = asString(ownerObj?.login) ?? (fullNameRaw ? fullNameRaw.split("/")[0] : null);
	if (repoId === null || !ownerRaw || !nameRaw) {
		return null;
	}
	const fullName = (fullNameRaw ?? `${ownerRaw}/${nameRaw}`).toLowerCase();
	return {
		repoId,
		owner: ownerRaw.toLowerCase(),
		name: nameRaw.toLowerCase(),
		fullName,
	};
}

export class InstallationDO extends DurableObject<Env> {
	private readonly db: DrizzleSqliteDODatabase<typeof schema>;
	private tokenRequest: Promise<{ token: string; expiresAt: number } | null> | null = null;
	private tokenPausedUntil = 0;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.db = drizzle(ctx.storage, { schema });
		void ctx.blockConcurrencyWhile(async () => {
			await migrate(this.db, installationMigrations);
		});
	}

	async ensureInstallation(params: {
		installationId: number;
		accountId?: number | null;
		accountLogin?: string | null;
		accountType?: string | null;
		payloadJson?: string | null;
	}): Promise<void> {
		const now = Date.now();
		// Most webhooks name the installation by ID alone; they must not erase its account details
		const known = {
			...(params.accountId != null && { accountId: params.accountId }),
			...(params.accountLogin && { accountLogin: params.accountLogin.toLowerCase() }),
			...(params.accountType && { accountType: params.accountType }),
			...(params.payloadJson && { payloadJson: params.payloadJson }),
		};
		this.db
			.insert(schema.installationMeta)
			.values({
				id: 1,
				installationId: params.installationId,
				...known,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: schema.installationMeta.id,
				set: {
					installationId: params.installationId,
					...known,
					updatedAt: now,
				},
			})
			.run();
	}

	async issueApiKey(params: {
		installationId: number;
		name: string;
		scopes?: ApiKeyScope[];
		repoAllowlist?: string[] | null;
	}): Promise<IssuedApiKey> {
		const now = Date.now();
		await this.ensureInstallation({ installationId: params.installationId });

		const scopes: ApiKeyScope[] =
			params.scopes && params.scopes.length > 0 ? params.scopes : ["read", "write"];
		const normalizedAllowlist =
			params.repoAllowlist && params.repoAllowlist.length > 0
				? params.repoAllowlist.map((r) => r.toLowerCase())
				: null;

		const id = crypto.randomUUID();
		const { token, keyPrefix } = buildApiKeyToken(params.installationId);
		const keyHash = await sha256Hex(token);

		this.db
			.insert(schema.apiKeys)
			.values({
				id,
				name: params.name,
				keyPrefix,
				keyHash,
				scopesJson: JSON.stringify(scopes),
				repoAllowlistJson: normalizedAllowlist ? JSON.stringify(normalizedAllowlist) : null,
				createdAt: now,
			})
			.run();

		return {
			id,
			name: params.name,
			token,
			keyPrefix,
			scopes,
			repoAllowlist: normalizedAllowlist,
			createdAt: now,
		};
	}

	async listApiKeys(): Promise<ApiKeySummary[]> {
		const rows = this.db
			.select()
			.from(schema.apiKeys)
			.orderBy(desc(schema.apiKeys.createdAt))
			.all();
		return rows.map((row) => ({
			id: row.id,
			name: row.name,
			keyPrefix: row.keyPrefix,
			scopes: JSON.parse(row.scopesJson) as ApiKeyScope[],
			repoAllowlist: row.repoAllowlistJson ? (JSON.parse(row.repoAllowlistJson) as string[]) : null,
			createdAt: row.createdAt,
			revokedAt: row.revokedAt,
			lastUsedAt: row.lastUsedAt,
		}));
	}

	async revokeApiKey(keyId: string): Promise<boolean> {
		const existing = this.db
			.select({ id: schema.apiKeys.id })
			.from(schema.apiKeys)
			.where(eq(schema.apiKeys.id, keyId))
			.get();
		if (!existing) {
			return false;
		}
		this.db
			.update(schema.apiKeys)
			.set({ revokedAt: Date.now() })
			.where(eq(schema.apiKeys.id, keyId))
			.run();
		return true;
	}

	async authenticateAndResolve(keyHash: string, repoFullName?: string): Promise<AuthLookupResult> {
		const keyRow = this.db
			.select()
			.from(schema.apiKeys)
			.where(eq(schema.apiKeys.keyHash, keyHash))
			.get();

		if (!keyRow || keyRow.revokedAt !== null) {
			return { ok: false, status: 401, message: "Bad credentials" };
		}

		const meta = this.db
			.select()
			.from(schema.installationMeta)
			.where(eq(schema.installationMeta.id, 1))
			.get();

		if (!meta) {
			return { ok: false, status: 401, message: "Installation not initialized" };
		}
		if (meta.suspendedAt) {
			return { ok: false, status: 403, message: "GitHub App installation is suspended" };
		}

		const scopes = JSON.parse(keyRow.scopesJson) as ApiKeyScope[];
		const repoAllowlist = keyRow.repoAllowlistJson
			? (JSON.parse(keyRow.repoAllowlistJson) as string[])
			: null;

		this.db
			.update(schema.apiKeys)
			.set({ lastUsedAt: Date.now() })
			.where(eq(schema.apiKeys.id, keyRow.id))
			.run();

		let repo: RepoResolution | undefined;
		if (repoFullName) {
			const normalized = repoFullName.toLowerCase();
			const resolved = await this.resolveRepo(normalized);
			if (!resolved) {
				return { ok: false, status: 404, message: "Not Found" };
			}
			if (
				repoAllowlist &&
				!repoAllowlist.includes(normalized) &&
				!repoAllowlist.includes(resolved.fullName)
			) {
				return {
					ok: false,
					status: 403,
					message: "API key does not have access to this repository",
				};
			}
			repo = resolved;
		}

		return {
			ok: true,
			auth: {
				installationId: meta.installationId,
				keyId: keyRow.id,
				scopes,
				repoAllowlist,
			},
			repo,
		};
	}

	async resolveRepo(fullName: string): Promise<RepoResolution | null> {
		const normalized = fullName.toLowerCase();

		let row = this.db
			.select()
			.from(schema.repositories)
			.where(
				and(eq(schema.repositories.fullName, normalized), isNull(schema.repositories.removedAt)),
			)
			.get();

		if (!row) {
			const alias = this.db
				.select()
				.from(schema.repoAliases)
				.where(eq(schema.repoAliases.fullName, normalized))
				.get();
			if (alias) {
				row = this.db
					.select()
					.from(schema.repositories)
					.where(
						and(
							eq(schema.repositories.repoId, alias.repoId),
							isNull(schema.repositories.removedAt),
						),
					)
					.get();
			}
		}

		if (!row) {
			return null;
		}

		return {
			repoId: row.repoId,
			owner: row.owner,
			name: row.name,
			fullName: row.fullName,
			defaultBranch: row.defaultBranch,
			isPrivate: row.isPrivate,
		};
	}

	private upsertRepositoryRecord(repoPayload: AnyRecord): RepoResolution | null {
		const parsed = parseRepoNames(repoPayload);
		if (!parsed) {
			return null;
		}
		const now = Date.now();
		const isPrivate = repoPayload.private === true;
		const archived = repoPayload.archived === true;
		const payloadJson = JSON.stringify(normalizeRepositoryPayload(repoPayload));

		const existing = this.db
			.select()
			.from(schema.repositories)
			.where(eq(schema.repositories.repoId, parsed.repoId))
			.get();

		// `installation` events list repos without their default branch
		const defaultBranch = asString(repoPayload.default_branch) ?? existing?.defaultBranch ?? null;

		// A name belongs to one repo at a time: drop whichever one (deleted or renamed) had it before
		this.db
			.delete(schema.repositories)
			.where(
				and(
					eq(schema.repositories.fullName, parsed.fullName),
					ne(schema.repositories.repoId, parsed.repoId),
				),
			)
			.run();

		// Preserve old full_name as a rename alias so stale URLs keep routing to the immutable repoId
		if (existing && existing.fullName !== parsed.fullName) {
			this.db
				.insert(schema.repoAliases)
				.values({
					fullName: existing.fullName,
					repoId: parsed.repoId,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: schema.repoAliases.fullName,
					set: { repoId: parsed.repoId, updatedAt: now },
				})
				.run();
		}

		this.db
			.insert(schema.repositories)
			.values({
				repoId: parsed.repoId,
				owner: parsed.owner,
				name: parsed.name,
				fullName: parsed.fullName,
				isPrivate,
				defaultBranch,
				archived,
				removedAt: null,
				payloadJson,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: schema.repositories.repoId,
				set: {
					owner: parsed.owner,
					name: parsed.name,
					fullName: parsed.fullName,
					isPrivate,
					defaultBranch,
					archived,
					removedAt: null,
					payloadJson,
					updatedAt: now,
				},
			})
			.run();

		this.db
			.insert(schema.repoAliases)
			.values({
				fullName: parsed.fullName,
				repoId: parsed.repoId,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: schema.repoAliases.fullName,
				set: { repoId: parsed.repoId, updatedAt: now },
			})
			.run();

		return {
			repoId: parsed.repoId,
			owner: parsed.owner,
			name: parsed.name,
			fullName: parsed.fullName,
			defaultBranch,
			isPrivate,
		};
	}

	async upsertRepositoryJson(repoPayloadJson: string): Promise<RepoResolution | null> {
		const parsed = asRecord(JSON.parse(repoPayloadJson));
		if (!parsed) {
			return null;
		}
		return this.upsertRepositoryRecord(parsed);
	}

	async listRepositories(opts: {
		offset: number;
		limit: number;
		orgLogin?: string;
		repoAllowlist?: string[] | null;
	}): Promise<{ totalCount: number; itemsJson: string[] }> {
		const conditions = [isNull(schema.repositories.removedAt)];
		if (opts.orgLogin) {
			conditions.push(eq(schema.repositories.owner, opts.orgLogin.toLowerCase()));
		}

		const allRows = this.db
			.select()
			.from(schema.repositories)
			.where(and(...conditions))
			.orderBy(desc(schema.repositories.updatedAt))
			.all();

		const filtered = opts.repoAllowlist
			? allRows.filter((r) => opts.repoAllowlist?.includes(r.fullName))
			: allRows;

		const page = filtered.slice(opts.offset, opts.offset + opts.limit);
		return {
			totalCount: filtered.length,
			itemsJson: page.map((r) => r.payloadJson),
		};
	}

	async listOrgTeams(
		orgLogin: string,
		opts: { offset: number; limit: number },
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const normalized = orgLogin.toLowerCase();
		const totalRow = this.db
			.select({ count: sql<number>`count(*)` })
			.from(schema.orgTeams)
			.where(eq(schema.orgTeams.orgLogin, normalized))
			.get();
		const rows = this.db
			.select()
			.from(schema.orgTeams)
			.where(eq(schema.orgTeams.orgLogin, normalized))
			.orderBy(schema.orgTeams.slug)
			.limit(opts.limit)
			.offset(opts.offset)
			.all();

		return {
			totalCount: totalRow?.count ?? 0,
			itemsJson: rows.map((r) => r.payloadJson),
		};
	}

	async listOrgMembers(
		orgLogin: string,
		opts: { offset: number; limit: number },
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const normalized = orgLogin.toLowerCase();
		const totalRow = this.db
			.select({ count: sql<number>`count(*)` })
			.from(schema.orgMembers)
			.where(eq(schema.orgMembers.orgLogin, normalized))
			.get();
		const rows = this.db
			.select()
			.from(schema.orgMembers)
			.where(eq(schema.orgMembers.orgLogin, normalized))
			.orderBy(schema.orgMembers.login)
			.limit(opts.limit)
			.offset(opts.offset)
			.all();

		return {
			totalCount: totalRow?.count ?? 0,
			itemsJson: rows.map((r) => r.payloadJson),
		};
	}

	async ingestWebhook(deliveryId: string, event: string, payloadJson: string): Promise<WebhookAck> {
		const payload = asRecord(JSON.parse(payloadJson));
		if (!payload) {
			return { accepted: false, duplicate: false, event };
		}
		const action = asString(payload.action) ?? undefined;
		const existing = this.db
			.select({ deliveryId: schema.installationWebhookDeliveries.deliveryId })
			.from(schema.installationWebhookDeliveries)
			.where(eq(schema.installationWebhookDeliveries.deliveryId, deliveryId))
			.get();

		if (existing) {
			return { accepted: true, duplicate: true, event, action };
		}

		const now = Date.now();
		this.db
			.insert(schema.installationWebhookDeliveries)
			.values({ deliveryId, event, receivedAt: now })
			.run();

		const installationObj = asRecord(payload.installation);
		const installationId = asNumber(installationObj?.id);
		if (installationId !== null) {
			const account = asRecord(installationObj?.account);
			await this.ensureInstallation({
				installationId,
				accountId: asNumber(account?.id),
				accountLogin: asString(account?.login),
				accountType: asString(account?.type),
				payloadJson: account ? JSON.stringify(installationObj) : null,
			});
		}

		if (event === "installation") {
			if (action === "suspend") {
				this.db
					.update(schema.installationMeta)
					.set({
						suspendedAt: new Date(now).toISOString(),
						appToken: null,
						appTokenExpiresAt: null,
						updatedAt: now,
					})
					.where(eq(schema.installationMeta.id, 1))
					.run();
			} else if (action === "unsuspend") {
				this.db
					.update(schema.installationMeta)
					.set({ suspendedAt: null, updatedAt: now })
					.where(eq(schema.installationMeta.id, 1))
					.run();
			}

			if (action === "deleted") {
				this.requestSync("stop", this.activeRepoIds());
				this.db
					.update(schema.repositories)
					.set({ removedAt: now, updatedAt: now })
					.where(isNull(schema.repositories.removedAt))
					.run();
			} else {
				for (const repo of recordsIn(payload.repositories)) {
					this.upsertRepositoryRecord(repo);
				}
				if (action === "suspend") {
					this.requestSync("stop", this.activeRepoIds());
				} else {
					this.requestSync("start", this.activeRepoIds());
				}
			}
		} else if (event === "installation_repositories") {
			for (const repo of recordsIn(payload.repositories_added)) {
				const added = this.upsertRepositoryRecord(repo);
				if (added) {
					this.requestSync("start", [added.repoId]);
				}
			}
			for (const repo of recordsIn(payload.repositories_removed)) {
				const repoId = asNumber(repo.id);
				if (repoId !== null) {
					this.removeRepository(repoId, now);
				}
			}
		} else if (event === "repository") {
			const repoObj = asRecord(payload.repository);
			if (repoObj) {
				if (action === "deleted") {
					const repoId = asNumber(repoObj.id);
					if (repoId !== null) {
						this.removeRepository(repoId, now);
					}
				} else {
					this.upsertRepositoryRecord(repoObj);
				}
			}
		} else if (event === "team") {
			const team = asRecord(payload.team);
			const org = asRecord(payload.organization);
			const teamId = asNumber(team?.id);
			const orgLogin = asString(org?.login)?.toLowerCase();
			if (team && teamId !== null && orgLogin) {
				if (action === "deleted") {
					this.db.delete(schema.orgTeams).where(eq(schema.orgTeams.teamId, teamId)).run();
				} else {
					this.db
						.insert(schema.orgTeams)
						.values({
							teamId,
							orgLogin,
							slug: asString(team.slug) ?? String(teamId),
							name: asString(team.name) ?? String(teamId),
							payloadJson: JSON.stringify(team),
							updatedAt: now,
						})
						.onConflictDoUpdate({
							target: schema.orgTeams.teamId,
							set: {
								slug: asString(team.slug) ?? String(teamId),
								name: asString(team.name) ?? String(teamId),
								payloadJson: JSON.stringify(team),
								updatedAt: now,
							},
						})
						.run();
				}
			}
		} else if (event === "organization") {
			// Not `member`: that event is about a repository's collaborators, not who is in the org
			const org = asRecord(payload.organization);
			const membership = asRecord(payload.membership);
			const user = asRecord(membership?.user);
			const userId = asNumber(user?.id);
			const orgLogin = asString(org?.login)?.toLowerCase();
			if (user && userId !== null && orgLogin) {
				if (action === "member_removed") {
					this.db.delete(schema.orgMembers).where(eq(schema.orgMembers.userId, userId)).run();
				} else {
					this.db
						.insert(schema.orgMembers)
						.values({
							userId,
							orgLogin,
							login: asString(user.login) ?? String(userId),
							role: asString(membership?.role),
							payloadJson: JSON.stringify(user),
							updatedAt: now,
						})
						.onConflictDoUpdate({
							target: schema.orgMembers.userId,
							set: {
								login: asString(user.login) ?? String(userId),
								role: asString(membership?.role),
								payloadJson: JSON.stringify(user),
								updatedAt: now,
							},
						})
						.run();
				}
			}
		}

		await this.scheduleSyncDispatch();
		return { accepted: true, duplicate: false, event, action };
	}

	private removeRepository(repoId: number, now: number): void {
		this.requestSync("stop", [repoId]);
		this.db
			.update(schema.repositories)
			.set({ removedAt: now, updatedAt: now })
			.where(eq(schema.repositories.repoId, repoId))
			.run();
	}

	private activeRepoIds(): number[] {
		return this.db
			.select({ repoId: schema.repositories.repoId })
			.from(schema.repositories)
			.where(isNull(schema.repositories.removedAt))
			.all()
			.map((row) => row.repoId);
	}

	/**
	 * Queues a sync change per repo. The outbox is written with the webhook itself, so neither a
	 * crash nor a huge installation loses a repo.
	 */
	private requestSync(change: "start" | "stop", repoIds: number[]): void {
		for (const repoId of repoIds) {
			this.db
				.insert(schema.syncOutbox)
				.values({ repoId, change })
				.onConflictDoUpdate({ target: schema.syncOutbox.repoId, set: { change } })
				.run();
		}
	}

	private async scheduleSyncDispatch(delayMs = 0): Promise<void> {
		if (this.db.select().from(schema.syncOutbox).limit(1).get()) {
			await this.ctx.storage.setAlarm(Date.now() + delayMs);
		}
	}

	private async deliverSyncChange(
		installationId: number,
		{ repoId, change }: typeof schema.syncOutbox.$inferSelect,
		delayMs: number,
	): Promise<void> {
		const repo = exports.RepoDO.getByName(repoDoName(installationId, repoId));
		const ci = exports.RepoCiDO.getByName(repoCiDoName(installationId, repoId));
		const known = this.db
			.select()
			.from(schema.repositories)
			.where(eq(schema.repositories.repoId, repoId))
			.get();
		if (change === "stop") {
			await Promise.all([repo.stopSync(), ci.stopSync()]);
		} else if (known) {
			const { owner, name, fullName, defaultBranch } = known;
			const identity = { installationId, repoId, owner, name, fullName, defaultBranch };
			await Promise.all([repo.startSync(identity, delayMs), ci.startSync(identity, delayMs)]);
		}
		// A webhook may have queued the opposite change meanwhile; leave that one pending.
		this.db
			.delete(schema.syncOutbox)
			.where(and(eq(schema.syncOutbox.repoId, repoId), eq(schema.syncOutbox.change, change)))
			.run();
	}

	/** Delivers queued sync changes to the repos' own objects, which then pace themselves. */
	async alarm(): Promise<void> {
		const installationId = this.db.select().from(schema.installationMeta).get()?.installationId;
		if (installationId === undefined) {
			return;
		}
		const batch = this.db.select().from(schema.syncOutbox).limit(SYNC_DISPATCH_BATCH).all();
		const deliveries = await Promise.allSettled(
			batch.map((entry, position) =>
				this.deliverSyncChange(installationId, entry, (position + 1) * SYNC_START_SPACING_MS),
			),
		);
		const failed = deliveries.some(({ status }) => status === "rejected");
		await this.scheduleSyncDispatch(
			failed ? SYNC_DISPATCH_RETRY_MS : batch.length * SYNC_START_SPACING_MS,
		);
	}

	async getInstallationAccessToken(
		installationId: number,
	): Promise<{ token: string; expiresAt: number } | null> {
		const now = Date.now();
		const meta = this.db
			.select()
			.from(schema.installationMeta)
			.where(eq(schema.installationMeta.id, 1))
			.get();

		if (meta?.appToken && meta.appTokenExpiresAt && meta.appTokenExpiresAt - now > 120_000) {
			return { token: meta.appToken, expiresAt: meta.appTokenExpiresAt };
		}

		if (
			!this.env.GITHUB_APP_ID ||
			!this.env.GITHUB_APP_PRIVATE_KEY ||
			now < this.tokenPausedUntil
		) {
			return null;
		}
		// Many repos start at once and would otherwise each mint a token.
		this.tokenRequest ??= this.requestInstallationToken(installationId).finally(() => {
			this.tokenRequest = null;
		});
		return this.tokenRequest;
	}

	private async requestInstallationToken(
		installationId: number,
	): Promise<{ token: string; expiresAt: number } | null> {
		const now = Date.now();
		const jwt = await signGitHubAppJwt(this.env.GITHUB_APP_ID, this.env.GITHUB_APP_PRIVATE_KEY);
		const upstream = await callUpstreamGitHub({
			origin: this.env.GITHUB_API_ORIGIN,
			method: "POST",
			pathWithQuery: `/app/installations/${installationId}/access_tokens`,
			token: jwt,
		});

		if (upstream.rateLimit.limited) {
			const jitterKey = this.ctx.id.toString();
			this.tokenPausedUntil = backgroundPauseUntil(upstream.rateLimit, { jitterKey, now }) ?? 0;
		}
		if (!upstream.ok) {
			return null;
		}

		const body = JSON.parse(upstream.body) as { token?: string; expires_at?: string };
		if (!body.token) {
			return null;
		}

		const expiresAt = body.expires_at ? Date.parse(body.expires_at) : now + 55 * 60_000;
		await this.ensureInstallation({ installationId });
		this.db
			.update(schema.installationMeta)
			.set({
				appToken: body.token,
				appTokenExpiresAt: expiresAt,
				updatedAt: now,
			})
			.where(eq(schema.installationMeta.id, 1))
			.run();

		return { token: body.token, expiresAt };
	}
}
