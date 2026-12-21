import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const installationMeta = sqliteTable("installation_meta", {
	id: integer("id").primaryKey(),
	installationId: integer("installation_id").notNull(),
	accountId: integer("account_id"),
	accountLogin: text("account_login"),
	accountType: text("account_type"),
	suspendedAt: text("suspended_at"),
	appToken: text("app_token"),
	appTokenExpiresAt: integer("app_token_expires_at"),
	payloadJson: text("payload_json"),
	updatedAt: integer("updated_at").notNull(),
});

export const apiKeys = sqliteTable(
	"api_keys",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		keyPrefix: text("key_prefix").notNull(),
		keyHash: text("key_hash").notNull().unique(),
		scopesJson: text("scopes_json").notNull(),
		repoAllowlistJson: text("repo_allowlist_json"),
		createdAt: integer("created_at").notNull(),
		revokedAt: integer("revoked_at"),
		lastUsedAt: integer("last_used_at"),
	},
	(table) => [index("idx_api_keys_hash").on(table.keyHash)],
);

export const repositories = sqliteTable(
	"repositories",
	{
		repoId: integer("repo_id").primaryKey(),
		owner: text("owner").notNull(),
		name: text("name").notNull(),
		fullName: text("full_name").notNull().unique(),
		isPrivate: integer("is_private", { mode: "boolean" }).notNull().default(false),
		defaultBranch: text("default_branch"),
		archived: integer("archived", { mode: "boolean" }).notNull().default(false),
		removedAt: integer("removed_at"),
		payloadJson: text("payload_json").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [
		index("idx_repositories_full_name").on(table.fullName),
		index("idx_repositories_owner").on(table.owner),
	],
);

export const repoAliases = sqliteTable(
	"repo_aliases",
	{
		fullName: text("full_name").primaryKey(),
		repoId: integer("repo_id").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [index("idx_repo_aliases_repo_id").on(table.repoId)],
);

export const orgTeams = sqliteTable(
	"org_teams",
	{
		teamId: integer("team_id").primaryKey(),
		orgLogin: text("org_login").notNull(),
		slug: text("slug").notNull(),
		name: text("name").notNull(),
		payloadJson: text("payload_json").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [index("idx_org_teams_org_slug").on(table.orgLogin, table.slug)],
);

export const orgMembers = sqliteTable(
	"org_members",
	{
		userId: integer("user_id").primaryKey(),
		orgLogin: text("org_login").notNull(),
		login: text("login").notNull(),
		role: text("role"),
		payloadJson: text("payload_json").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [index("idx_org_members_org_login").on(table.orgLogin, table.login)],
);

export const installationWebhookDeliveries = sqliteTable("webhook_deliveries", {
	deliveryId: text("delivery_id").primaryKey(),
	event: text("event").notNull(),
	receivedAt: integer("received_at").notNull(),
});

/** Background sync changes still to be delivered to the repos' own Durable Objects. */
export const syncOutbox = sqliteTable("sync_outbox", {
	repoId: integer("repo_id").primaryKey(),
	change: text("change").$type<"start" | "stop">().notNull(),
});
