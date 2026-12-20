/** Owner-scoped deletion with durable cleanup of resources stored outside the run journal. */
import { randomUUID } from "node:crypto";
import type { ActorCron } from "rivetkit";
import type { RawAccess } from "rivetkit/db";
import { chatImages, configuredConnections } from "@loomy/providers";
import { deleteBotStorage } from "./pi.js";
import { terminal, type OwnerState } from "./state.js";

export type DeletionCleanup = {
  scheduleIds: string[];
  bot?: { id: string; imageIds: string[]; approvalRunIds: string[] };
};

type DeletionContext = {
  state: OwnerState;
  key: string[];
  db: RawAccess;
  cron: ActorCron;
  vars: { viewed: Record<string, number>; activeBots: Record<string, true>; decidingRuns: Record<string, true> };
  saveState(options: { immediate: true }): Promise<void>;
  log: { warn(event: { msg: string }): void };
};

type Target = { kind: "bot"; botId: string } | { kind: "workflow"; botId: string; workflowId: string; version: number };

/** Remove the schedule links before yielding so an in-flight cron delivery cannot recreate a run. */
export async function deleteTarget(c: DeletionContext, target: Target) {
  const { state } = c;
  const { botId } = target;
  if (!state.bots.some(bot => bot.id === botId)) return null;
  const workflows = (state.workflows ?? []).filter(w => w.botId === botId && (target.kind === "bot" || w.id === target.workflowId));
  if (target.kind === "workflow") {
    if (!workflows.length) return null;
    if (workflows[0].currentVersion !== target.version) return { conflict: "This workflow changed. Use its latest version to delete it." };
  }
  const workflowIds = new Set(workflows.map(w => w.id));
  const runs = state.runs.filter(run => run.botId === botId);
  const related = new Set((state.workflowRuns ?? []).filter(run => workflowIds.has(run.workflowId)).map(run => run.runId));
  for (const [id, link] of Object.entries(state.workflowTriggers ?? {})) {
    if (workflowIds.has(link.workflowId)) related.add(id);
  }
  if (c.vars.activeBots[botId] || runs.some(run => (target.kind === "bot" || related.has(run.id)) &&
      (!terminal(run.status) || c.vars.decidingRuns[run.id]))) {
    return { conflict: "Finish or cancel the pending run before deleting." };
  }
  if (target.kind === "bot" && Object.values(state.usagePending).some(item =>
    ("dictation" in item ? item.dictation.botId : item.botId) === botId)) {
    return { conflict: "This bot is finishing usage accounting. Try again in a moment." };
  }

  const schedules = state.schedules.filter(item => item.botId === botId &&
    (target.kind === "bot" || item.workflowId === target.workflowId));
  const scheduleIds = new Set(schedules.map(item => item.id));
  const cleanup: DeletionCleanup = { scheduleIds: [...scheduleIds] };
  state.schedules = state.schedules.filter(s => !scheduleIds.has(s.id));
  state.receipts = state.receipts.filter(r => !scheduleIds.has(r.scheduleId));
  state.workflows = state.workflows?.filter(w => !workflowIds.has(w.id)) ?? [];
  state.workflowRuns = state.workflowRuns?.filter(run => !workflowIds.has(run.workflowId)) ?? [];
  for (const id of workflowIds) {
    delete state.workflowVersions?.[id];
    delete state.issueWatches?.[id];
  }
  for (const id of related) delete state.workflowTriggers?.[id];
  const runIds = new Set(runs.map(run => run.id));
  state.events = state.events.filter(event => target.kind === "bot" ? !runIds.has(event.runId)
    : event.type !== "workflow" || !workflowIds.has(event.workflow.workflow.id));

  if (target.kind === "bot") {
    const approvals = state.approvals.filter(a => runIds.has(a.runId));
    cleanup.bot = {
      id: botId, imageIds: runs.flatMap(run => run.imageIds ?? []),
      approvalRunIds: [...new Set(approvals.map(a => a.runId))],
    };
    for (const a of approvals) {
      delete state.actionApprovals?.[a.id];
      delete state.gmailApprovalIds?.[a.id];
    }
    for (const id of runIds) {
      delete state.baseByRun[id];
      delete state.workflowEdits?.[id];
      delete state.workflowTriggers?.[id];
    }
    state.approvals = state.approvals.filter(a => !runIds.has(a.runId));
    state.bots = state.bots.filter(bot => bot.id !== botId);
    state.runs = state.runs.filter(run => run.botId !== botId);
    state.push.pending = state.push.pending.filter(job => job.botId !== botId);
    delete state.botEngines[botId];
    delete c.vars.viewed[botId];
    // Owner-wide accounting, device subscriptions and connected accounts survive bot deletion.
  }

  const id = randomUUID();
  (state.deletionCleanup ??= {})[id] = cleanup;
  await c.saveState({ immediate: true });
  await finishDeletion(c, id);
  return { deleted: true };
}

/** Retry by server-generated job ID only. Never accept caller-provided table, image or schedule IDs. */
export async function finishDeletion(c: DeletionContext, id: string) {
  const cleanup = c.state.deletionCleanup?.[id];
  if (!cleanup) return;
  try {
    for (const scheduleId of cleanup.scheduleIds) await c.cron.delete(scheduleId);
    if (cleanup.bot) {
      const { id: botId, imageIds, approvalRunIds } = cleanup.bot;
      await deleteBotStorage(c.db, botId);
      const images = chatImages(c.key[0], botId);
      for (const imageId of imageIds) await images.remove(imageId);
      await configuredConnections()?.forgetRunApprovals(c.key[0], approvalRunIds);
    }
    delete c.state.deletionCleanup?.[id];
    await c.saveState({ immediate: true });
  } catch {
    // Removed objects are no longer addressable. Keep the cleanup record for the next actor wake.
    c.log.warn({ msg: "Deleted data cleanup will retry on wake" });
  }
}
