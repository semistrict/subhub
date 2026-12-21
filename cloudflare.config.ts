import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import type { WebhookStreamRecord } from "./src/types.ts";

export default defineConfig(({ mode }) => ({
	worker: {
		name: "subhub",
		domains: ["subhub.semistrict.com"],
		compatibilityDate: "2026-12-21",
		entrypoint,
		// GitHub delivers webhooks to the workers.dev URL; previews would expose old versions with live secrets.
		workersDev: true,
		previewUrls: false,
		observability: {
			enabled: true,
			traces: {
				enabled: true,
			},
		},
		exports: {
			InstallationDO: exports.durableObject({ storage: "sqlite" }),
			RepoDO: exports.durableObject({ storage: "sqlite" }),
			RepoCiDO: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			GITHUB_API_ORIGIN: bindings.text("https://api.github.com"),
			GITHUB_GIT_ORIGIN: bindings.text(
				mode === "test" ? "https://github.test" : "https://github.com",
			),
			// Basin Pipelines stream -> R2 Iceberg table (Basin Catalog).
			// streamId is the ID (not the name) of `subhub_webhooks_stream_v1`, from `cf pipelines streams list`.
			WEBHOOK_STREAM:
				mode === "test"
					? false
					: bindings.pipeline<WebhookStreamRecord>({
							streamId: "3d020fc4c46840e6b8bd7f8df201fae6",
						}),
			// R2 overflow bucket only for rare >4.5 MB GitHub webhooks (Basin send() limit is 5 MB; GitHub max is 25 MB).
			WEBHOOK_OVERFLOW: bindings.r2({ name: "subhub-webhooks-overflow" }),
			BASIN_SQL_ORIGIN: bindings.text("https://api.sql.cloudflarestorage.com"),
			BASIN_BUCKET: bindings.text("subhub-webhooks-iceberg"),
			BASIN_TABLE: bindings.text("subhub.github_webhooks_v1"),
			BASIN_ACCOUNT_ID: mode === "test" ? bindings.text("test-account-id") : bindings.secret(),
			BASIN_SQL_TOKEN: mode === "test" ? bindings.text("test-basin-sql-token") : bindings.secret(),
			ARTIFACTS: bindings.artifacts({ namespace: "subhub", dev: { remote: false } }),
			GITHUB_APP_ID: mode === "test" ? bindings.text("123456") : bindings.secret(),
			GITHUB_APP_PRIVATE_KEY: mode === "test" ? bindings.text("") : bindings.secret(),
			GITHUB_WEBHOOK_SECRET:
				mode === "test" ? bindings.text("test-webhook-secret") : bindings.secret(),
			SUBHUB_ADMIN_SECRET: mode === "test" ? bindings.text("test-admin-secret") : bindings.secret(),
		},
	},
}));
