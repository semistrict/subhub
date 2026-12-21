declare module "*.sql" {
	const sql: string;
	export default sql;
}

declare module "*/drizzle/*/migrations.js" {
	interface DrizzleMigrationBundle {
		journal: {
			entries: {
				idx: number;
				when: number;
				tag: string;
				breakpoints: boolean;
			}[];
		};
		migrations: Record<string, string>;
	}
	const bundle: DrizzleMigrationBundle;
	export default bundle;
}
