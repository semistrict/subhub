import { customType, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Drizzle's own blob column needs Node's `Buffer`. */
const bytes = customType<{ data: Uint8Array<ArrayBuffer>; driverData: ArrayBuffer }>({
	dataType: () => "blob",
	fromDriver: (value) => new Uint8Array(value),
	toDriver: (value) => value.slice().buffer,
});

/**
 * Last fetched body of each conditionally requested listing page. A `304` replays the stored body
 * through the same ingest path as a `200`, so unchanged pages cost no GitHub quota.
 */
export const syncPages = sqliteTable(
	"sync_pages",
	{
		path: text("path").primaryKey(),
		phase: text("phase").notNull(),
		etag: text("etag").notNull(),
		link: text("link"),
		/** Pages of a busy repository exceed SQLite's 2 MB row limit unless compressed. */
		bodyGzip: bytes("body_gzip").notNull(),
		fetchedAt: integer("fetched_at").notNull(),
	},
	(table) => [index("idx_sync_pages_phase").on(table.phase, table.fetchedAt)],
);
