import { defineConfig } from "drizzle-kit";

export default defineConfig({
	dialect: "sqlite",
	driver: "durable-sqlite",
	schema: "./src/db/repo.schema.ts",
	out: "./drizzle/repo",
});
