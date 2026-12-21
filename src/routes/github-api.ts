import { exports } from "cloudflare:workers";
import {
	authenticateRequest,
	hasRequiredScope,
	installationDoName,
	repoCiDoName,
	repoDoName,
} from "../lib/auth.ts";
import {
	readBlobFromArtifacts,
	readCommitsFromArtifacts,
	readContentFromArtifacts,
	readTreeFromArtifacts,
} from "../lib/git-mirror.ts";
import { callUpstreamGitHub } from "../lib/github.ts";
import {
	buildLinkHeader,
	type CacheStatus,
	githubErrorResponse,
	githubJsonResponse,
	githubRawJsonResponse,
	jsonArrayBody,
	parsePagination,
	rewriteUpstreamLinkHeader,
} from "../lib/pagination.ts";

const SHA_PATTERN = /^[0-9a-f]{40}$/i;

function isWriteMethod(method: string): boolean {
	return method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";
}

async function resolveShaForRef(
	repoStub: DurableObjectStub<import("../do/repo.do.ts").RepoDO>,
	ref: string,
): Promise<string> {
	if (SHA_PATTERN.test(ref)) {
		return ref;
	}
	const headRef = await repoStub.getRef(`refs/heads/${ref}`);
	if (headRef?.object.sha) {
		return headRef.object.sha;
	}
	const tagRef = await repoStub.getRef(`refs/tags/${ref}`);
	if (tagRef?.object.sha) {
		return tagRef.object.sha;
	}
	return ref;
}

/** Statuses whose responses must have a null body. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function upstreamResponse(
	upstream: { status: number; contentType: string; headers: Record<string, string>; body: string },
	requestUrl: URL,
	cacheStatus: CacheStatus,
): Response {
	const headers = new Headers(upstream.headers);
	headers.set("x-subhub-cache", cacheStatus);
	const link = headers.get("link");
	if (link) {
		headers.set("link", rewriteUpstreamLinkHeader(link, requestUrl));
	}
	if (NULL_BODY_STATUSES.has(upstream.status)) {
		return new Response(null, { status: upstream.status, headers });
	}
	headers.set("content-type", upstream.contentType);
	return new Response(upstream.body, { status: upstream.status, headers });
}

async function proxyWithEtagCache(params: {
	env: Env;
	request: Request;
	url: URL;
	repoStub: DurableObjectStub<import("../do/repo.do.ts").RepoDO>;
	cacheKey: string;
	upstreamPathWithQuery: string;
}): Promise<Response> {
	const cached = await params.repoStub.getHttpCache(params.cacheKey);
	const token = await params.repoStub.getCachedUpstreamToken();
	const upstream = await callUpstreamGitHub({
		origin: params.env.GITHUB_API_ORIGIN,
		method: "GET",
		pathWithQuery: params.upstreamPathWithQuery,
		token,
		etag: cached?.etag ?? null,
		accept: params.request.headers.get("accept"),
	});

	await params.repoStub.observeRateLimit(upstream.rateLimit);

	if (upstream.notModified && cached) {
		await params.repoStub.touchHttpCache(params.cacheKey);
		const response = upstreamResponse(cached, params.url, "REVALIDATED");
		response.headers.set("x-ratelimit-limit", "999999");
		response.headers.set("x-ratelimit-remaining", "999999");
		return response;
	}

	if (upstream.ok) {
		await params.repoStub.putHttpCache({
			cacheKey: params.cacheKey,
			status: upstream.status,
			etag: upstream.etag,
			contentType: upstream.contentType,
			headers: upstream.headers,
			body: upstream.body,
		});
	}

	return upstreamResponse(upstream, params.url, upstream.ok ? "MISS" : "PROXY");
}

export async function handleGitHubApiRequest(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	url: URL,
): Promise<Response> {
	const path = url.pathname;
	const method = request.method.toUpperCase();
	const forceLive = request.headers.get("x-subhub-mode") === "live";

	// 1. Repository-scoped routes: /repos/:owner/:repo(/...)
	const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
	if (repoMatch) {
		const owner = decodeURIComponent(repoMatch[1]);
		const repoName = decodeURIComponent(repoMatch[2]);
		const subPath = repoMatch[3] ?? "";
		const fullName = `${owner}/${repoName}`;

		const authResult = await authenticateRequest(request, ctx, fullName);
		if (!authResult.ok) {
			return githubErrorResponse(authResult.status, authResult.message);
		}
		if (!authResult.repo) {
			return githubErrorResponse(404, "Not Found");
		}

		const requiredScope = isWriteMethod(method) ? "write" : "read";
		if (!hasRequiredScope(authResult.auth.scopes, requiredScope)) {
			return githubErrorResponse(403, `API key missing required '${requiredScope}' scope`);
		}

		const { installationId } = authResult.auth;
		const { repoId } = authResult.repo;
		const repoStub = exports.RepoDO.getByName(repoDoName(installationId, repoId));
		const ciStub = exports.RepoCiDO.getByName(repoCiDoName(installationId, repoId));

		// Write-through proxy for all mutations
		if (isWriteMethod(method)) {
			const token = await repoStub.getCachedUpstreamToken();
			// Some DELETE endpoints (assignees, requested reviewers, contents) take a JSON body too
			const rawBody = await request.text();
			const upstream = await callUpstreamGitHub({
				origin: env.GITHUB_API_ORIGIN,
				method,
				pathWithQuery: `${url.pathname}${url.search}`,
				token,
				accept: request.headers.get("accept"),
				body: rawBody || null,
				contentType: request.headers.get("content-type"),
			});
			await repoStub.observeRateLimit(upstream.rateLimit);

			if (upstream.ok) {
				await repoStub.applyWriteThrough(method, subPath, upstream.body);
			}

			return upstreamResponse(upstream, url, "WRITE_THROUGH");
		}

		if (method !== "GET" && method !== "HEAD") {
			return githubErrorResponse(405, "Method Not Allowed");
		}

		const { page, perPage, offset } = parsePagination(url);

		if (!forceLive) {
			// GET /repos/:owner/:repo
			if (subPath === "" || subPath === "/") {
				const repoJson = await repoStub.getRepoJson();
				if (repoJson) {
					return githubRawJsonResponse(repoJson, { cacheStatus: "HIT" });
				}
			}

			// GET /repos/:owner/:repo/issues
			if (subPath === "/issues") {
				const labelsParam = url.searchParams.get("labels");
				const result = await repoStub.listIssues({
					state: url.searchParams.get("state") ?? "open",
					labels: labelsParam
						? labelsParam
								.split(",")
								.map((s) => s.trim())
								.filter(Boolean)
						: undefined,
					creator: url.searchParams.get("creator") ?? undefined,
					assignee: url.searchParams.get("assignee") ?? undefined,
					since: url.searchParams.get("since") ?? undefined,
					sort: url.searchParams.get("sort") ?? "created",
					direction: url.searchParams.get("direction") ?? "desc",
					offset,
					limit: perPage,
				});
				return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
					cacheStatus: "HIT",
					link: buildLinkHeader(url, page, perPage, result.totalCount),
				});
			}

			// GET /repos/:owner/:repo/issues/:number
			const issueMatch = /^\/issues\/(\d+)$/.exec(subPath);
			if (issueMatch) {
				const issueJson = await repoStub.getIssueJson(Number(issueMatch[1]));
				if (issueJson) {
					return githubRawJsonResponse(issueJson, { cacheStatus: "HIT" });
				}
				return githubErrorResponse(404, "Not Found");
			}

			// GET /repos/:owner/:repo/issues/:number/comments
			const issueCommentsMatch = /^\/issues\/(\d+)\/comments$/.exec(subPath);
			if (issueCommentsMatch) {
				const result = await repoStub.listIssueComments(Number(issueCommentsMatch[1]), {
					since: url.searchParams.get("since") ?? undefined,
					offset,
					limit: perPage,
				});
				return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
					cacheStatus: "HIT",
					link: buildLinkHeader(url, page, perPage, result.totalCount),
				});
			}

			// GET /repos/:owner/:repo/pulls
			if (subPath === "/pulls") {
				const result = await repoStub.listPullRequests({
					state: url.searchParams.get("state") ?? "open",
					head: url.searchParams.get("head") ?? undefined,
					base: url.searchParams.get("base") ?? undefined,
					sort: url.searchParams.get("sort") ?? "created",
					direction: url.searchParams.get("direction") ?? "desc",
					offset,
					limit: perPage,
				});
				return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
					cacheStatus: "HIT",
					link: buildLinkHeader(url, page, perPage, result.totalCount),
				});
			}

			// GET /repos/:owner/:repo/pulls/:number
			const prMatch = /^\/pulls\/(\d+)$/.exec(subPath);
			if (prMatch) {
				const pr = await repoStub.getPullRequest(Number(prMatch[1]));
				if (!pr) {
					return githubErrorResponse(404, "Not Found");
				}
				if (pr.isComplete) {
					return githubRawJsonResponse(pr.payloadJson, { cacheStatus: "HIT" });
				}
				// Only the list representation is replicated: fall through to the ETag proxy.
			}

			// GET /repos/:owner/:repo/pulls/:number/reviews
			const prReviewsMatch = /^\/pulls\/(\d+)\/reviews$/.exec(subPath);
			if (prReviewsMatch) {
				const result = await repoStub.listPrReviews(Number(prReviewsMatch[1]), {
					offset,
					limit: perPage,
				});
				return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
					cacheStatus: "HIT",
					link: buildLinkHeader(url, page, perPage, result.totalCount),
				});
			}

			// GET /repos/:owner/:repo/pulls/:number/comments
			const prCommentsMatch = /^\/pulls\/(\d+)\/comments$/.exec(subPath);
			if (prCommentsMatch) {
				const result = await repoStub.listPrReviewComments(Number(prCommentsMatch[1]), {
					offset,
					limit: perPage,
				});
				return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
					cacheStatus: "HIT",
					link: buildLinkHeader(url, page, perPage, result.totalCount),
				});
			}

			// GET /repos/:owner/:repo/labels
			if (subPath === "/labels") {
				const result = await repoStub.listLabels({ offset, limit: perPage });
				return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
					cacheStatus: "HIT",
					link: buildLinkHeader(url, page, perPage, result.totalCount),
				});
			}

			// GET /repos/:owner/:repo/releases
			if (subPath === "/releases") {
				const result = await repoStub.listReleases({ offset, limit: perPage });
				return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
					cacheStatus: "HIT",
					link: buildLinkHeader(url, page, perPage, result.totalCount),
				});
			}

			// GET /repos/:owner/:repo/branches
			if (subPath === "/branches") {
				const result = await repoStub.listBranches({ offset, limit: perPage });
				return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
					cacheStatus: "HIT",
					link: buildLinkHeader(url, page, perPage, result.totalCount),
				});
			}

			// GET /repos/:owner/:repo/git/ref/*
			const refMatch = /^\/git\/ref\/(.+)$/.exec(subPath);
			if (refMatch) {
				const refObj = await repoStub.getRef(decodeURIComponent(refMatch[1]));
				if (refObj) {
					return githubJsonResponse(refObj, { cacheStatus: "HIT" });
				}
			}

			// ── CI slice (routed directly to RepoCiDO via Workers RPC) ──

			// GET /repos/:owner/:repo/commits/:ref/check-runs
			const checkRunsMatch = /^\/commits\/([^/]+)\/check-runs$/.exec(subPath);
			if (checkRunsMatch) {
				const sha = await resolveShaForRef(repoStub, decodeURIComponent(checkRunsMatch[1]));
				const result = await ciStub.listCheckRunsForRef(sha, {
					checkName: url.searchParams.get("check_name") ?? undefined,
					status: url.searchParams.get("status") ?? undefined,
					offset,
					limit: perPage,
				});
				return githubRawJsonResponse(
					`{"total_count":${result.totalCount},"check_runs":${jsonArrayBody(result.itemsJson)}}`,
					{
						cacheStatus: "HIT",
						link: buildLinkHeader(url, page, perPage, result.totalCount),
					},
				);
			}

			// GET /repos/:owner/:repo/check-runs/:id
			const singleCheckRunMatch = /^\/check-runs\/(\d+)$/.exec(subPath);
			if (singleCheckRunMatch) {
				const runJson = await ciStub.getCheckRunJson(Number(singleCheckRunMatch[1]));
				if (runJson) {
					return githubRawJsonResponse(runJson, { cacheStatus: "HIT" });
				}
				return githubErrorResponse(404, "Not Found");
			}

			// GET /repos/:owner/:repo/commits/:ref/check-suites
			const checkSuitesMatch = /^\/commits\/([^/]+)\/check-suites$/.exec(subPath);
			if (checkSuitesMatch) {
				const sha = await resolveShaForRef(repoStub, decodeURIComponent(checkSuitesMatch[1]));
				const result = await ciStub.listCheckSuitesForRef(sha, { offset, limit: perPage });
				return githubRawJsonResponse(
					`{"total_count":${result.totalCount},"check_suites":${jsonArrayBody(result.itemsJson)}}`,
					{
						cacheStatus: "HIT",
						link: buildLinkHeader(url, page, perPage, result.totalCount),
					},
				);
			}

			// GET /repos/:owner/:repo/commits/:ref/status
			const combinedStatusMatch = /^\/commits\/([^/]+)\/status$/.exec(subPath);
			if (combinedStatusMatch) {
				const sha = await resolveShaForRef(repoStub, decodeURIComponent(combinedStatusMatch[1]));
				const combinedJson = await ciStub.getCombinedStatusJson(sha);
				return githubRawJsonResponse(combinedJson, { cacheStatus: "HIT" });
			}

			// GET /repos/:owner/:repo/actions/runs
			if (subPath === "/actions/runs") {
				const result = await ciStub.listWorkflowRuns({
					branch: url.searchParams.get("branch") ?? undefined,
					event: url.searchParams.get("event") ?? undefined,
					status: url.searchParams.get("status") ?? undefined,
					headSha: url.searchParams.get("head_sha") ?? undefined,
					offset,
					limit: perPage,
				});
				return githubRawJsonResponse(
					`{"total_count":${result.totalCount},"workflow_runs":${jsonArrayBody(result.itemsJson)}}`,
					{
						cacheStatus: "HIT",
						link: buildLinkHeader(url, page, perPage, result.totalCount),
					},
				);
			}

			// GET /repos/:owner/:repo/actions/runs/:id
			const workflowRunMatch = /^\/actions\/runs\/(\d+)$/.exec(subPath);
			if (workflowRunMatch) {
				const runJson = await ciStub.getWorkflowRunJson(Number(workflowRunMatch[1]));
				if (runJson) {
					return githubRawJsonResponse(runJson, { cacheStatus: "HIT" });
				}
				return githubErrorResponse(404, "Not Found");
			}

			// GET /repos/:owner/:repo/actions/runs/:id/jobs
			const workflowJobsMatch = /^\/actions\/runs\/(\d+)\/jobs$/.exec(subPath);
			if (workflowJobsMatch) {
				const result = await ciStub.listWorkflowJobs(Number(workflowJobsMatch[1]), {
					offset,
					limit: perPage,
				});
				return githubRawJsonResponse(
					`{"total_count":${result.totalCount},"jobs":${jsonArrayBody(result.itemsJson)}}`,
					{
						cacheStatus: "HIT",
						link: buildLinkHeader(url, page, perPage, result.totalCount),
					},
				);
			}

			// GET /repos/:owner/:repo/deployments
			if (subPath === "/deployments") {
				const result = await ciStub.listDeployments({
					environment: url.searchParams.get("environment") ?? undefined,
					ref: url.searchParams.get("ref") ?? undefined,
					sha: url.searchParams.get("sha") ?? undefined,
					offset,
					limit: perPage,
				});
				return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
					cacheStatus: "HIT",
					link: buildLinkHeader(url, page, perPage, result.totalCount),
				});
			}

			// ── Git content slice (Cloudflare Artifacts first, ETag cache fallback) ──

			const contentsMatch = /^\/contents\/(.+)$/.exec(subPath);
			if (contentsMatch) {
				const ref = url.searchParams.get("ref") ?? authResult.repo.defaultBranch ?? "HEAD";
				const fileJson = await readContentFromArtifacts(env.ARTIFACTS, {
					installationId,
					repoId,
					owner,
					repo: repoName,
					ref,
					path: decodeURIComponent(contentsMatch[1]),
				});
				if (fileJson) {
					return githubJsonResponse(fileJson, { cacheStatus: "ARTIFACTS" });
				}
			}

			const treeMatch = /^\/git\/trees\/([0-9a-f]{40})$/i.exec(subPath);
			if (treeMatch) {
				const treeJson = await readTreeFromArtifacts(env.ARTIFACTS, {
					installationId,
					repoId,
					sha: treeMatch[1].toLowerCase(),
				});
				if (treeJson) {
					return githubJsonResponse(treeJson, { cacheStatus: "ARTIFACTS" });
				}
			}

			const blobMatch = /^\/git\/blobs\/([0-9a-f]{40})$/i.exec(subPath);
			if (blobMatch) {
				const blobJson = await readBlobFromArtifacts(env.ARTIFACTS, {
					installationId,
					repoId,
					sha: blobMatch[1].toLowerCase(),
				});
				if (blobJson) {
					return githubJsonResponse(blobJson, { cacheStatus: "ARTIFACTS" });
				}
			}

			if (subPath === "/commits") {
				const commits = await readCommitsFromArtifacts(env.ARTIFACTS, {
					installationId,
					repoId,
					ref: url.searchParams.get("sha") ?? authResult.repo.defaultBranch ?? undefined,
					limit: perPage,
					offset,
				});
				if (commits) {
					return githubJsonResponse(commits, { cacheStatus: "ARTIFACTS" });
				}
			}
		}

		// Hybrid fallback: ETag-revalidated GET cache inside RepoDO
		return proxyWithEtagCache({
			env,
			request,
			url,
			repoStub,
			cacheKey: `${subPath || "/"}${url.search}`,
			upstreamPathWithQuery: `${url.pathname}${url.search}`,
		});
	}

	// 2. Installation & Org-scoped routes
	const authResult = await authenticateRequest(request, ctx);
	if (!authResult.ok) {
		return githubErrorResponse(authResult.status, authResult.message);
	}
	if (!hasRequiredScope(authResult.auth.scopes, "read")) {
		return githubErrorResponse(403, "API key missing read scope");
	}

	const instStub = exports.InstallationDO.getByName(
		installationDoName(authResult.auth.installationId),
	);
	const { page, perPage, offset } = parsePagination(url);

	if (path === "/installation/repositories" && method === "GET") {
		const result = await instStub.listRepositories({
			offset,
			limit: perPage,
			repoAllowlist: authResult.auth.repoAllowlist,
		});
		return githubRawJsonResponse(
			`{"total_count":${result.totalCount},"repositories":${jsonArrayBody(result.itemsJson)}}`,
			{
				cacheStatus: "HIT",
				link: buildLinkHeader(url, page, perPage, result.totalCount),
			},
		);
	}

	const orgReposMatch = /^\/orgs\/([^/]+)\/repos$/.exec(path);
	if (orgReposMatch && method === "GET") {
		const result = await instStub.listRepositories({
			offset,
			limit: perPage,
			orgLogin: decodeURIComponent(orgReposMatch[1]),
			repoAllowlist: authResult.auth.repoAllowlist,
		});
		return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
			cacheStatus: "HIT",
			link: buildLinkHeader(url, page, perPage, result.totalCount),
		});
	}

	const orgTeamsMatch = /^\/orgs\/([^/]+)\/teams$/.exec(path);
	if (orgTeamsMatch && method === "GET") {
		const result = await instStub.listOrgTeams(decodeURIComponent(orgTeamsMatch[1]), {
			offset,
			limit: perPage,
		});
		return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
			cacheStatus: "HIT",
			link: buildLinkHeader(url, page, perPage, result.totalCount),
		});
	}

	const orgMembersMatch = /^\/orgs\/([^/]+)\/members$/.exec(path);
	if (orgMembersMatch && method === "GET") {
		const result = await instStub.listOrgMembers(decodeURIComponent(orgMembersMatch[1]), {
			offset,
			limit: perPage,
		});
		return githubRawJsonResponse(jsonArrayBody(result.itemsJson), {
			cacheStatus: "HIT",
			link: buildLinkHeader(url, page, perPage, result.totalCount),
		});
	}

	return githubErrorResponse(404, "Not Found");
}
