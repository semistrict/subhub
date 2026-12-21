import { WorkerEntrypoint } from "cloudflare:workers";
import { installationDoName, repoCiDoName, repoDoName } from "./lib/auth.ts";
import {
	type BasinWebhookQueryOptions,
	queryArchivedWebhooksFromBasinSql,
} from "./lib/webhook-archive.ts";
import { handleAdminRequest, replayArchivedWebhooks } from "./routes/admin.ts";
import { handleGitHubApiRequest } from "./routes/github-api.ts";
import { handleGitHubWebhook } from "./routes/webhooks.ts";
import type {
	BasinWebhookQueryResult,
	RepoCiStatusSnapshot,
	RepoStatusSnapshot,
	WebhookStreamRecord,
} from "./types.ts";

export { InstallationDO } from "./do/installation.do.ts";
export { RepoDO } from "./do/repo.do.ts";
export { RepoCiDO } from "./do/repo-ci.do.ts";

/**
 * Subhub edge entrypoint:
 * - Exposes HTTP `fetch` for GitHub webhooks, admin control plane, and drop-in REST API clients
 * - Exposes typed Workers RPC methods so other Cloudflare Workers can query Subhub directly via Service Bindings
 * - All internal Worker <-> Durable Object communication is strictly Workers RPC (no DO `fetch` handlers)
 */
export default class SubhubWorker extends WorkerEntrypoint<Env> {
	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/webhooks/github") {
			return handleGitHubWebhook(request, this.env);
		}

		if (url.pathname.startsWith("/_subhub/")) {
			return handleAdminRequest(request, this.env, url);
		}

		return handleGitHubApiRequest(request, this.env, this.ctx, url);
	}

	/**
	 * Direct Workers RPC read for other Workers bound to Subhub via a Service Binding.
	 */
	async getRepoJson(installationId: number, fullName: string): Promise<string | null> {
		const instStub = this.ctx.exports.InstallationDO.getByName(installationDoName(installationId));
		const resolved = await instStub.resolveRepo(fullName);
		if (!resolved) {
			return null;
		}
		const repoStub = this.ctx.exports.RepoDO.getByName(repoDoName(installationId, resolved.repoId));
		return repoStub.getRepoJson();
	}

	async listIssuesJson(
		installationId: number,
		fullName: string,
		opts?: { state?: string; labels?: string[]; limit?: number; offset?: number },
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const instStub = this.ctx.exports.InstallationDO.getByName(installationDoName(installationId));
		const resolved = await instStub.resolveRepo(fullName);
		if (!resolved) {
			return { totalCount: 0, itemsJson: [] };
		}
		const repoStub = this.ctx.exports.RepoDO.getByName(repoDoName(installationId, resolved.repoId));
		return repoStub.listIssues({
			state: opts?.state ?? "open",
			labels: opts?.labels,
			limit: opts?.limit ?? 30,
			offset: opts?.offset ?? 0,
		});
	}

	async listCheckRunsJson(
		installationId: number,
		fullName: string,
		headSha: string,
	): Promise<{ totalCount: number; itemsJson: string[] }> {
		const instStub = this.ctx.exports.InstallationDO.getByName(installationDoName(installationId));
		const resolved = await instStub.resolveRepo(fullName);
		if (!resolved) {
			return { totalCount: 0, itemsJson: [] };
		}
		const ciStub = this.ctx.exports.RepoCiDO.getByName(
			repoCiDoName(installationId, resolved.repoId),
		);
		return ciStub.listCheckRunsForRef(headSha, { offset: 0, limit: 100 });
	}

	async getRepoStatus(
		installationId: number,
		fullName: string,
	): Promise<{ repo: RepoStatusSnapshot | null; ci: RepoCiStatusSnapshot | null } | null> {
		const instStub = this.ctx.exports.InstallationDO.getByName(installationDoName(installationId));
		const resolved = await instStub.resolveRepo(fullName);
		if (!resolved) {
			return null;
		}
		const repoStub = this.ctx.exports.RepoDO.getByName(repoDoName(installationId, resolved.repoId));
		const ciStub = this.ctx.exports.RepoCiDO.getByName(
			repoCiDoName(installationId, resolved.repoId),
		);
		const [repo, ci] = await Promise.all([repoStub.getStatus(), ciStub.getStatus()]);
		return { repo, ci };
	}

	async queryArchivedWebhooks(opts?: BasinWebhookQueryOptions): Promise<BasinWebhookQueryResult> {
		return queryArchivedWebhooksFromBasinSql(this.env, opts ?? {});
	}

	async replayArchivedWebhooks(
		opts: BasinWebhookQueryOptions & {
			records?: WebhookStreamRecord[];
			force?: boolean;
		},
	): Promise<{ replayed: number; failed: number; sql: string | null }> {
		const res = await replayArchivedWebhooks(this.env, opts);
		return {
			replayed: res.replayed,
			failed: res.failed,
			sql: res.sql,
		};
	}
}
