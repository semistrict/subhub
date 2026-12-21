import { defineConfig } from "drizzle-kit";

export default defineConfig({
	dialect: "sqlite",
	driver: "durable-sqlite",
	schema: "./src/db/repo-ci.schema.ts",
	out: "./drizzle/repo-ci",
});
