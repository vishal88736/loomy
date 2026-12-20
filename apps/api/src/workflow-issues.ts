/** Owner-local checkpoints for GitHub event triggers running on Rivet cron. */
import type { Run, Workflow, WorkflowVersion } from "@loomy/contracts";
import { isIssueTrigger, type IssueEvent } from "@loomy/contracts/workflow";
import { isGitHubRepository } from "@loomy/contracts/apps";
import { type ConnectionService, executeCapability, ProviderError } from "@loomy/providers";
import { enqueue, type OwnerState } from "./state.js";

/** Start at activation, never at draft creation or the date of the oldest available issue. */
export function syncIssueWatch(state: OwnerState, workflow: Workflow, version: WorkflowVersion) {
  if (workflow.status !== "active" || !version.nodes.some(isIssueTrigger)) {
    if (state.issueWatches) delete state.issueWatches[workflow.id];
    return;
  }
  if (state.issueWatches?.[workflow.id]?.version === version.version) return;
  const now = Date.now();
  (state.issueWatches ??= {})[workflow.id] = { version: version.version, startedAt: now, checkedAt: now };
}

/** Share deduplication and the creation cutoff between scheduled and manual checks. */
export async function checkIssueTrigger(params: {
  state: OwnerState; connections?: ConnectionService; ownerId: string; botId: string;
  workflowId: string; version: number; scheduleId?: string; now?: number;
}): Promise<Run[]> {
  const { state, connections, ownerId, botId, workflowId, version, scheduleId, now = Date.now() } = params;
  const workflow = state.workflows?.find(w => w.id === workflowId && w.botId === botId);
  const trigger = state.workflowVersions?.[workflowId]?.find(v => v.version === version)?.nodes.find(isIssueTrigger);
  const repo = trigger?.config.repo;
  const watch = state.issueWatches?.[workflowId];
  if (!workflow || !watch || workflow.status !== "active" || watch.version !== version || workflow.currentVersion !== version) {
    throw new ProviderError(409, "Activate the latest version to check for new issues.");
  }
  if (!isGitHubRepository(repo)) throw new ProviderError(400, "Provide the GitHub repository first.");
  if (!connections) throw new ProviderError(409, "Connect GitHub first.");
  if (now < watch.checkedAt) return [];
  const { startedAt, checkedAt } = watch;
  // Overlap the last check for delayed delivery. The per-issue receipt is authoritative.
  const result = await executeCapability(connections, ownerId, "github", "github.issues.list", {
    repo, after: Math.max(startedAt, checkedAt - 120_000), through: now,
  }) as { issues: IssueEvent[] };
  const current = state.issueWatches?.[workflowId];
  const schedule = state.schedules.find(s => s.id === scheduleId && s.botId === botId && s.workflowId === workflowId && s.workflowVersion === version);
  if (!current || current.startedAt !== startedAt || current.version !== version || (scheduleId && !schedule?.enabled)) return [];
  const triggers = state.workflowTriggers ??= {};
  const seen = new Set(Object.values(triggers).filter(t =>
    t.workflowId === workflowId && t.issue?.repo.toLowerCase() === repo.toLowerCase(),
  ).map(t => t.issue?.number));
  const admitted: Run[] = [];
  for (const issue of result.issues) {
    if (seen.has(issue.number)) continue;
    const run = enqueue(state, botId, "New GitHub issue in " + repo + " #" + issue.number);
    const occurrenceId = "issue-" + run.id;
    triggers[run.id] = { workflowId, version, occurrenceId, issue };
    if (schedule) {
      schedule.lastRunId = run.id;
      state.receipts.push({ scheduleId: schedule.id, occurrenceId, runId: run.id });
    }
    admitted.push(run);
    seen.add(issue.number);
  }
  current.checkedAt = Math.max(current.checkedAt, now);
  return admitted;
}

/** Clear a schedule's failed-poll alert marker after a clean recovery poll so future outages notify again. */
export function clearRecoveredPollFailure(state: OwnerState, scheduleId: string, workflowVersion: number) {
  const recovered = state.schedules.find((item) => item.id === scheduleId && item.enabled && item.workflowVersion === workflowVersion);
  if (recovered && state.runs.some((item) => item.id === recovered.lastRunId && item.status === "failed")) {
    delete recovered.lastRunId;
  }
}
