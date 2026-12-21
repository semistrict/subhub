import type { RepoCiRows } from "../db/repo-ci.rows.ts";
import { asRecord } from "../lib/json.ts";
import type { SyncPhase } from "./engine.ts";
import { githubTimestamp, listingItems } from "./repo-phases.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Runs keep changing after creation, so each reconcile looks back past the previous one. */
const RECONCILE_OVERLAP_MS = 2 * DAY_MS;
/** Check suites are listed per commit; this bounds the commits asked about in one pass. */
const MAX_SUITE_COMMITS_PER_PASS = 30;

export function repoCiPhases(rows: RepoCiRows, retentionMs: number): SyncPhase[] {
	return [
		{
			name: "workflow_runs",
			plan: ({ repoPath, since, now }) => {
				const from = Math.max(
					now - retentionMs,
					since === null ? 0 : Date.parse(since) - RECONCILE_OVERLAP_MS,
				);
				// Whole days keep the URL, and with it the ETag, stable between passes.
				const day = new Date(from).toISOString().slice(0, 10);
				return {
					paths: [
						`${repoPath}/actions/runs?per_page=100&created=${encodeURIComponent(`>=${day}`)}`,
					],
					conditional: true,
					watermark: githubTimestamp(now),
				};
			},
			ingest: ({ body }) => {
				const runs = listingItems(asRecord(body)?.workflow_runs);
				for (const run of runs) {
					rows.upsertWorkflowRun(run, "sync");
				}
				return { items: runs.length };
			},
		},
		{
			// HEAD covers repositories whose checks come from other Apps and never have workflow runs.
			name: "check_suites",
			plan: ({ repoPath, since, now }) => ({
				paths: ["HEAD", ...rows.recentCommits(since, MAX_SUITE_COMMITS_PER_PASS)].map(
					(ref) => `${repoPath}/commits/${ref}/check-suites?per_page=100`,
				),
				conditional: true,
				watermark: githubTimestamp(now),
			}),
			ingest: ({ body }) => {
				const suites = listingItems(asRecord(body)?.check_suites);
				for (const suite of suites) {
					rows.upsertCheckSuite(suite, "sync");
				}
				return { items: suites.length };
			},
		},
	];
}
