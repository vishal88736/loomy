import { checkIssueTrigger, clearRecoveredPollFailure } from "./workflow-issues.js";
import { deleteTarget, finishDeletion } from "./deletion.js";
import { isIssueTrigger } from "@loomy/contracts/workflow";
import { buildWorkflowFromInput, type AppConnectionStatus } from "./workflow-builder.js";
import { workflowClarification, workflowRequest } from "./workflow-planner.js";
import { CAPABILITY_BY_ID, REAL_APPS } from "@loomy/contracts/apps";
import { armPush, deliverPush, deviceFor, newPushState, removeDevice, subscribe, type subscriptionInput } from "./push.js";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { actor, setup } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";
import type { Approval, QuestionAnswer, Bot, BrowserSession, Artifact, ChatCursor, ReplyTarget } from "../../../packages/contracts/src/index.js";
import { defaultAvatar, type BotAvatar } from "@loomy/contracts/avatar";
import { answerQuestion, botScreen, decideApproval, dispatchOccurrence, emit, enqueue, newOwnerState, readHistory, readEvents, resolveReply, setStatus, terminal } from "./state.js";

import { scheduleResult, createSchedule, updateSchedule, deleteSchedule, listSchedules, reconcileSchedules, scheduleCommand, demoSchedule, scheduleInput, syncWorkflowSchedule } from "./schedules.js";
import type { z } from "zod";
import { hasAllowance, usageMeter, usageSnapshot, limitMessage, noPlanMessage, settleUsage, type UsageBuffer } from "./usage.js";
import { classifyTurnError, runPiTurn, recoverUsage } from "./pi.js";
import { configuredConnections, configuredGmailConnections, executeCapability, invokeAdapter, ProviderError } from "@loomy/providers";
import { documentReceipt, resolveOwnerConnection, stageBoundWrite } from "./tools.js";
import { approvalDeadlineAt, expireWorkflowApprovals, createWorkflow, decideWorkflowGate, draftAndEmitWorkflow, executeWorkflowRun, getWorkflow, hydrateConnections, listWorkflows, missingAppsForNodes, planWorkflowFromChat, setWorkflowStatus, syncStaleProviderApprovals, updateWorkflow, WorkflowConflictError } from "./workflows.js";
import type { AppId, CapabilityId, WorkflowDraftBody, WorkflowDraftInput, WorkflowStatus } from "@loomy/contracts";

const configuredEngine = (): "fixture" | "sarvam" | "bedrock" =>
  process.env.LOOMY_MODEL_PROVIDER === "bedrock" ? "bedrock"
    : process.env.LOOMY_MODEL_PROVIDER === "sarvam" ? "sarvam"
    : "fixture";
type ScheduleInput = z.infer<typeof scheduleInput>;

const gmailError = (error: unknown) => error instanceof ProviderError ? error.message : "Gmail is unavailable.";
const draftPending = "The draft is waiting for the user's approval in Loomy.";

/** Bind the same accounting operations to the original turn and Rivet retry action. */
function finishUsage(c: {
  state: ReturnType<typeof newOwnerState>;
  vars: { usageBuffer: UsageBuffer };
  db: RawAccess;
  saveState(options: {immediate:true}): Promise<void>;
  schedule: { after(delay:number, action:"retryUsage", id:string, attempt:number): Promise<unknown> };
  log: { error(event:{msg:string; runId:string; attempt:number}): void };
}, runId: string, attempt: number, reconcile: boolean) {
  return settleUsage({
    state:c.state, buffer:c.vars.usageBuffer,
    recover:(botId, base) => {
      // A delayed repair must stop at the next turn, even if this bot has kept chatting.
      const next = c.state.runs.find(run => run.botId === botId && c.state.baseByRun[run.id] > base);
      return recoverUsage(c.db, botId, base, next && c.state.baseByRun[next.id]);
    },
    save:() => c.saveState({immediate:true}),
    schedule:(delay, next) => c.schedule.after(delay, "retryUsage", runId, next),
    report:(msg, count) => c.log.error({msg, runId, attempt:count}),
  }, runId, attempt, reconcile);
}

/** Pause active workflows referencing apps that just transitioned to revoked, unless another account remains connected. */
async function syncRevokedWorkflows(
  c: {
    state: ReturnType<typeof newOwnerState>;
    key: readonly string[];
    saveState(options: { immediate: true }): Promise<void>;
    schedule: {
      cron(expr: string, action: "fire", ...args: [string]): Promise<unknown>;
      after(delay: number, action: "pump"): Promise<unknown>;
      cancel(id: string): Promise<void>;
      list?(): Promise<unknown[]>;
    };
  },
  connections: ReturnType<typeof configuredConnections>,
) {
  if (!connections) return 0;
  let paused = 0;
  for (const app of connections.drainRevokedApps(c.key[0])) {
    const remaining = await connections.listCached(c.key[0], app);
    if (remaining.some((item) => item.status === "connected")) continue;
    for (const wf of c.state.workflows ?? []) {
      if (wf.status !== "active") continue;
      const snap = getWorkflow(c.state, wf.botId, wf.id);
      if (!snap || !snap.version.nodes.some((node) => node.app === app)) continue;
      const updated = setWorkflowStatus(c.state, wf.botId, wf.id, "paused");
      if (updated) {
        await syncWorkflowSchedule(c as never, updated);
        paused += 1;
      }
    }
  }
  if (paused > 0) await c.saveState({ immediate: true });
  return paused;
}

/** Shared active-app validation, update, provider-approval sync, hydration, and schedule sync helper. */
async function applyWorkflowUpdate(
  c: {
    state: ReturnType<typeof newOwnerState>;
    key: readonly string[];
    saveState(options: { immediate: true }): Promise<void>;
    schedule: {
      cron(expr: string, action: "fire", ...args: [string]): Promise<unknown>;
      after(delay: number, action: "pump"): Promise<unknown>;
      cancel(id: string): Promise<void>;
      list?(): Promise<unknown[]>;
    };
  },
  botId: string,
  workflowId: string,
  expectedVersion: number,
  input: WorkflowDraftBody,
) {
  const existing = getWorkflow(c.state, botId, workflowId);
  if (!existing) return null;
  const connections = configuredConnections();
  if (existing.workflow.status === "active") {
    const missing = await missingAppsForNodes(input.nodes, connections, c.key[0]);
    if (missing.length) {
      throw new WorkflowConflictError(409, `Connect ${missing.join(", ")} before updating an active workflow to use them.`);
    }
  }
  const snap = updateWorkflow(c.state, botId, workflowId, expectedVersion, input);
  if (!snap) return null;
  await syncStaleProviderApprovals(c.state, connections, c.key[0], workflowId, snap.workflow.currentVersion);
  const hydrated = await hydrateConnections(snap, connections, c.key[0]);
  await syncWorkflowSchedule(c as never, hydrated);
  await c.saveState({ immediate: true });
  // Editing can invalidate a waiting approval and release an already queued turn.
  if (c.state.runs.some((run) => run.status === "queued")) await c.schedule.after(10, "pump");
  return hydrated;
}

export const owner = actor({
  state: newOwnerState(),
  db: db(),
  vars: {
    sendingPush: false, nextPushAt: 0, viewed: {} as Record<string,number>,
    usageBuffer: {} as UsageBuffer, activeBots: {} as Record<string,true>, decidingRuns: {} as Record<string,true>,
  },
  options: { actionTimeout: 180_000 },
  onWake: async (c) => {
    // Migrate fixture actors created prior to harness selection without changing
    // the model assigned to an existing conversation.
    c.state.push ??= newPushState();
    c.state.usage ??= [];
    // Preserve separate charges in development actors created before receipt IDs.
    for (const receipt of c.state.usage) receipt.id ??= randomUUID();
    c.state.usagePending ??= {};
    c.state.botEngines ??= {};
    c.state.baseByRun ??= {};
    for (const bot of c.state.bots) {
      bot.avatar ??= { ...defaultAvatar };
      bot.avatar.material ??= "flat";
      c.state.botEngines[bot.id] ??= c.state.runs.some(run=>run.botId===bot.id) ? "fixture" : configuredEngine();
    }
    for (const run of c.state.runs) {
      if (run.status !== "running" && run.status !== "waiting") continue;
      const wfTrigger = c.state.workflowTriggers?.[run.id];
      if (wfTrigger) {
        const wfRun = c.state.workflowRuns?.find(item => item.runId === run.id);
        const uncertain = wfRun?.steps.some(step => step.status === "uncertain") ?? false;
        // Reconcile host runs left waiting after a crash between terminal workflow persistence and host update.
        if (run.status === "waiting" && !uncertain && wfRun && ["completed", "failed", "cancelled", "interrupted"].includes(wfRun.status)) {
          const reconciled = wfRun.status === "completed" ? "completed" : wfRun.status === "cancelled" ? "cancelled" : wfRun.status === "failed" ? "failed" : "interrupted";
          setStatus(c.state, run, reconciled);
          c.log.info({msg:"Workflow run recovered after Actor wake",runId:run.id,status:reconciled});
          continue;
        }
        // Preserve genuine unanswered approvals; only reconcile waiting runs whose write became uncertain or mid-dispatch.
        if (run.status === "waiting" && !uncertain && wfRun?.status !== "running") continue;
        if (uncertain || wfRun?.status === "interrupted") {
          const message = "Workflow paused for reconciliation because a write outcome is uncertain. Verify the destination before retrying.";
          if (wfRun) {
            wfRun.status = "interrupted";
            wfRun.finishedAt ??= new Date().toISOString();
            for (const step of wfRun.steps) {
              if (step.status === "waiting_approval") {
                step.status = "uncertain";
                step.error ??= message;
              }
            }
          }
          for (const approval of c.state.approvals) {
            if (approval.runId === run.id && approval.status === "pending") {
              approval.status = "uncertain";
              emit(c.state, run.id, { type: "approval", approval: { ...approval } });
            }
          }
          emit(c.state, run.id, { type: "error", code: "interrupted", message });
          setStatus(c.state, run, "interrupted");
          if (wfRun) {
            const snap = getWorkflow(c.state, run.botId, wfRun.workflowId, wfRun.version);
            if (snap) {
              emit(c.state, run.id, { type: "workflow", workflow: await hydrateConnections(snap, configuredConnections(), c.key[0]) });
            }
          }
          c.log.info({msg:"Workflow run recovered after Actor wake",runId:run.id,status:"interrupted"});
          continue;
        }
        setStatus(c.state, run, "queued");
        c.log.info({msg:"Workflow run recovered after Actor wake",runId:run.id,status:"queued"});
        continue;
      }
      if (run.status !== "running") continue;
      const replayable = (c.state.botEngines[run.botId] === "sarvam" || c.state.botEngines[run.botId] === "bedrock") &&
        c.state.botEngines[run.botId] === configuredEngine() && !run.prompt.startsWith("/schedule ");
      const status = replayable ? "queued" : "interrupted";
      setStatus(c.state, run, status);
      c.log.info({msg:"Run recovered after Actor wake",runId:run.id,status});
    }
    // Rivet automatically commits mutations made in onWake; avoid calling saveState({ immediate: true }) inside wake.
    for (const [id, pending] of Object.entries(c.state.usagePending)) {
      if (c.state.runs.some(run => run.id === id && run.status === "queued")) continue;
      const delay = Math.max(100, (pending.retryAt ?? 0) - Date.now());
      await c.schedule.after(delay, "retryUsage", id, pending.attempt).catch(() => {
        c.log.error({msg:"UsageAccountingFailed", runId:id});
      });
    }
    await armPush(c);
    await reconcileSchedules(c);
    for (const id of Object.keys(c.state.deletionCleanup ?? {})) await finishDeletion(c, id);
    for (const run of c.state.workflowRuns ?? []) {
      if (run.status === "waiting") await c.schedule.after(Math.max(10, approvalDeadlineAt(run) - Date.now() + 1), "pump");
    }
    if (c.state.runs.some((run) => run.status === "queued")) {
      await c.schedule.after(100, "pump");
    }
  },
  actions: {
    hasPush: (c, endpoint: string) => !!deviceFor(c.state.push, endpoint),
    subscribePush: async (c, subscription: z.infer<typeof subscriptionInput>) => {
      if (!subscribe(c.state.push, subscription)) return false;
      await c.saveState({ immediate: true });
      return true;
    },
    unsubscribePush: async (c, endpoint: string) => {
      const device = deviceFor(c.state.push, endpoint);
      if (device) {
        removeDevice(c.state.push, device);
        await c.saveState({ immediate: true });
      }
    },
    // A newer run or a wake may already have replaced this alarm.
    deliverPush: async (c, due: number) => {
      if (due === c.vars.nextPushAt) await deliverPush(c);
    },
    setAllowance: (c, limit: number | null) => {
      c.state.weeklyTokenLimit = limit;
    },
    usage: (c) => usageSnapshot(c.state, Date.now(), undefined, c.vars.usageBuffer),
    canDictate: (c, botId: string) => c.state.bots.some(bot => bot.id === botId)
      ? hasAllowance(c.state, c.vars.usageBuffer) : null,
    recordDictation: async (c, botId: string, id: string, seconds: number) => {
      // Convert ₹0.50/min to GLM 5.3 Flash input equivalents at ₹13.50 per million.
      const input = Math.ceil(seconds * 0.50 * 1_000_000 / (60 * 13.50));
      const receipt = {id, at:Date.now(), botId, input, output:0};
      if (c.state.usage.some(entry => entry.id === id)) return;
      c.state.usagePending[id] = {attempt:0, dictation:receipt};
      await finishUsage(c, id, 0, false);
    },
    retryUsage: (c, id: string, attempt: number) => finishUsage(c, id, attempt, true),
    bots: (c) => c.state.bots,
    hasImage: (c, botId: string, id: string) => c.state.runs.some(run => run.botId === botId && run.imageIds?.includes(id)),
    hasBrowserResource: (c, kind: "artifacts" | "browser", id: string) => c.state.events.some(event =>
      kind === "browser" ? event.type === "browser" && event.session.id === id : event.type === "artifact" && event.artifact.id === id),
    deleteBot: (c, botId: string) => deleteTarget(c, { kind: "bot", botId }),
    deleteWorkflow: (c, botId: string, workflowId: string, version: number) =>
      deleteTarget(c, { kind: "workflow", botId, workflowId, version }),
    createBot: (c, name: string, instructions: string, avatar?: BotAvatar) => {
      const bot: Bot = { id: randomUUID(), name, instructions, avatar: avatar ?? { ...defaultAvatar }, createdAt: new Date().toISOString() };
      c.state.bots.push(bot);
      c.state.botEngines[bot.id] = configuredEngine();
      return bot;
    },
    updateBot: (c, id: string, input: Partial<Pick<Bot, "name" | "instructions" | "avatar">>) => {
      const bot = c.state.bots.find((item) => item.id === id);
      if (!bot) return null;
      Object.assign(bot, input);
      return bot;
    },
    screen: (c, botId: string) => botScreen(c.state, botId),
    runs: (c, botId: string, visible = false) => {
      if (!c.state.bots.some(bot => bot.id === botId)) return null;
      if (visible) c.vars.viewed[botId] = c.state.nextEventId - 1;
      return c.state.runs.filter(run => run.botId === botId);
    },
    history: (c, botId: string, visible: boolean, cursor?: ChatCursor) => {
      const page = readHistory(c.state, botId, cursor);
      if (page && visible && !(cursor && "before" in cursor)) c.vars.viewed[botId] = c.state.nextEventId - 1;
      return page;
    },
    createRun: async (c, botId: string, prompt: string, imageIds?: string[], target?: ReplyTarget) => {
      if (!c.state.bots.some((bot) => bot.id === botId)) return null;
      const replyTo = target && resolveReply(c.state, botId, target);
      if (target && !replyTo) return null;
      const run = enqueue(c.state, botId, prompt, imageIds, replyTo);
      c.log.info({msg:"Run admitted",runId:run.id,status:"queued"});
      // Allow deterministic workflow edits sent in chat to supersede a waiting workflow approval
      // without reordering unrelated queued turns, across all configured engines.
      const waitingRuns = !imageIds?.length && !replyTo && !c.vars.activeBots[botId]
        ? [...(c.state.workflowRuns ?? [])].reverse().filter((item) => item.botId === botId && item.status === "waiting" &&
            c.state.runs.some((other) => other.id === item.runId && other.status === "waiting"))
        : [];
      const waitingMatch = waitingRuns
        .map((wfRun) => {
          const snap = getWorkflow(c.state, botId, wfRun.workflowId);
          const plan = snap ? planWorkflowFromChat(prompt, snap) : undefined;
          return snap && plan?.kind === "update" && plan.workflowId === wfRun.workflowId ? { wfRun, snap, plan } : undefined;
        })
        .find((item) => item !== undefined);
      if (waitingMatch) {
        c.vars.activeBots[botId] = true;
        setStatus(c.state, run, "running");
        try {
          const hydrated = await applyWorkflowUpdate(c as never, botId, waitingMatch.plan.workflowId, waitingMatch.plan.expectedVersion, waitingMatch.plan.draft);
          if (run.status === "running") {
            if (hydrated) {
              emit(c.state, run.id, { type: "workflow", workflow: hydrated });
              emit(c.state, run.id, { type: "text", text: waitingMatch.plan.reply });
              setStatus(c.state, run, "completed");
            } else {
              emit(c.state, run.id, { type: "error", code: "provider_error", message: "Workflow not found." });
              setStatus(c.state, run, "failed");
            }
          }
        } catch (error) {
          if (run.status === "running") {
            const message = error instanceof WorkflowConflictError ? error.message : "Could not update workflow.";
            emit(c.state, run.id, { type: "error", code: "provider_error", message });
            setStatus(c.state, run, "failed");
          }
        } finally {
          delete c.vars.activeBots[botId];
        }
        await c.saveState({ immediate: true });
        if (c.state.runs.some((item) => item.status === "queued")) await c.schedule.after(10, "pump");
        return run;
      }
      await c.saveState({ immediate: true });
      await c.schedule.after(10, "pump");
      return run;
    },
    recordProviderEvent: async (c, event: { type: "browser"; session: BrowserSession } | { type: "artifact"; artifact: Artifact }) => {
      const id = event.type === "browser" ? event.session.runId : event.artifact.runId;
      if (!c.state.runs.some((run) => run.id === id)) return false;
      emit(c.state, id, event);
      await c.saveState({ immediate: true });
      return true;
    },
    events: (c, botId: string, runId: string, cursor: number) => readEvents(c.state, botId, runId, cursor),
    cancel: async (c, botId: string, runId: string) => {
      const run = c.state.runs.find((item) => item.botId === botId && item.id === runId);
      if (!run || terminal(run.status) || c.vars.decidingRuns[runId]) return null;
      const approvals = c.state.approvals.filter(a => a.runId === runId && a.status === "pending");
      for (const approval of approvals) {
        approval.status = "stale";
        emit(c.state, run.id, { type: "approval", approval: { ...approval } });
      }
      const workflowRun = c.state.workflowRuns?.find(item => item.runId === runId);
      if (workflowRun?.status === "waiting") {
        workflowRun.status = "cancelled";
        workflowRun.finishedAt = new Date().toISOString();
        for (const step of workflowRun.steps) {
          if (step.status === "waiting_approval" || step.status === "pending") step.status = "skipped";
        }
        const snap = getWorkflow(c.state, botId, workflowRun.workflowId, workflowRun.version);
        if (snap) emit(c.state, runId, { type: "workflow", workflow: snap });
      }
      setStatus(c.state, run, "cancelled");
      await c.saveState({ immediate: true });
      for (const approval of approvals) {
        await configuredConnections()?.markApprovalStale(c.key[0], approval.id, runId).catch(() => {});
      }
      c.log.info({msg:"Run ended",runId:run.id,status:"cancelled"});
      await c.schedule.after(10, "pump");
      return run;
    },
    answer: async (c, botId: string, runId: string, id: string, answer: QuestionAnswer) => {
      const run = answerQuestion(c.state, botId, runId, id, answer);
      if (!run) return null;
      await c.saveState({ immediate: true });
      await c.schedule.after(10, "pump");
      return run;
    },
    decide: async (c, botId: string, runId: string, id: string, approved: boolean) => {
      const run = c.state.runs.find(item => item.id === runId && item.botId === botId);
      if (!run || run.status !== "waiting" || c.vars.decidingRuns[runId]) return null;
      if (c.state.workflowRuns?.some(item => item.runId === runId && item.steps.some(step => step.approvalId === id && step.status === "waiting_approval"))) {
        const wfRun = c.state.workflowRuns.find(item => item.runId === runId && item.steps.some(step => step.approvalId === id && step.status === "waiting_approval"))!;
        c.vars.decidingRuns[runId] = true;
        try {
          const decided = await decideWorkflowGate({
            state: c.state,
            connections: configuredConnections(),
            ownerId: c.key[0],
            botId,
            workflowId: wfRun.workflowId,
            workflowRunId: wfRun.id,
            approvalId: id,
            approved,
            save: () => c.saveState({ immediate: true }),
          });
          await syncRevokedWorkflows(c as never, configuredConnections());
          if (!decided) return null;
          if (decided?.workflowRun.status === "waiting") await c.schedule.after(Math.max(10, approvalDeadlineAt(wfRun) - Date.now() + 1), "pump");
          await armPush(c);
          await c.schedule.after(10, "pump");
          return c.state.approvals.find(item => item.id === id) ?? null;
        } finally {
          delete c.vars.decidingRuns[runId];
        }
      }
      if (c.state.actionApprovals?.[id]) {
        const meta = c.state.actionApprovals[id];
        const pending = c.state.approvals.find(item => item.id === id && item.runId === runId && item.status === "pending");
        const broker = configuredConnections();
        if (!pending || !broker) return null;
        c.vars.decidingRuns[runId] = true;
        try {
          let receipt = "";
          let result: Awaited<ReturnType<typeof broker.respondApproval>>;
          try {
            result = await broker.respondApproval(
              c.key[0],
              id,
              approved ? "approve" : "deny",
              runId,
              async (stored, account) => {
                const output = await invokeAdapter(broker, c.key[0], account, stored.capability, meta.payload);
                receipt = documentReceipt(stored.capability, output);
                return output;
              },
              {
                connectionId: meta.connectionId,
                payloadHash: meta.payloadHash,
                destination: meta.destination,
                capability: meta.capability,
              },
            );
          } catch (error) {
            if (error instanceof ProviderError && error.status === 400) {
              pending.status = "stale";
              emit(c.state, run.id, { type: "approval", approval: { ...pending } });
              emit(c.state, run.id, { type: "error", code: "provider_error", message: error.message });
              setStatus(c.state, run, "failed");
              await c.saveState({ immediate: true });
              await armPush(c);
              await c.schedule.after(10, "pump");
              return pending;
            }
            throw error;
          }
          await syncRevokedWorkflows(c as never, broker);
          pending.status = result.status;
          emit(c.state, run.id, { type: "approval", approval: { ...pending } });
          switch (result.status) {
            case "approved":
              emit(c.state, run.id, { type: "text", text: `\nApproved ${meta.app} action completed.` + receipt });
              setStatus(c.state, run, "completed");
              break;
            case "denied":
              emit(c.state, run.id, { type: "text", text: `\n${meta.app} action denied; nothing was executed.` });
              setStatus(c.state, run, "completed");
              break;
            case "stale":
              emit(c.state, run.id, { type: "error", message: `${meta.app} was disconnected or changed. Reconnect and try again.` });
              setStatus(c.state, run, "interrupted");
              break;
            case "uncertain":
              emit(c.state, run.id, { type: "error", message: `${meta.app} did not confirm the result. Verify the destination before retrying.` });
              setStatus(c.state, run, "interrupted");
              break;
          }
          await c.saveState({ immediate: true });
          await armPush(c);
          await c.schedule.after(10, "pump");
          return pending;
        } finally {
          delete c.vars.decidingRuns[runId];
        }
      }
      if (c.state.gmailApprovalIds?.[id]) {
        const pending = c.state.approvals.find(item => item.id === id && item.runId === runId && item.status === "pending");
        const gmail = configuredGmailConnections();
        if (!pending || !gmail) return null;
        c.vars.decidingRuns[runId] = true;
        try {
          let result: Awaited<ReturnType<typeof gmail.respondApproval>>;
          try {
            result = await gmail.respondApproval(c.key[0], id, approved ? "approve" : "deny", runId);
          } catch (error) {
            if (error instanceof ProviderError && error.status === 400) {
              pending.status = "stale";
              emit(c.state, run.id, { type: "approval", approval: { ...pending } });
              emit(c.state, run.id, { type: "error", code: "provider_error", message: error.message });
              setStatus(c.state, run, "failed");
              await c.saveState({ immediate: true });
              await armPush(c);
              await c.schedule.after(10, "pump");
              return pending;
            }
            throw error;
          }
          pending.status = result.status;
          emit(c.state, run.id, { type: "approval", approval: { ...pending } });
          switch (result.status) {
            case "approved":
              emit(c.state, run.id, {type:"text", text:"\nDraft created in Gmail."});
              setStatus(c.state, run, "completed");
              break;
            case "denied":
              emit(c.state, run.id, {type:"text", text:"\nDraft denied."});
              setStatus(c.state, run, "completed");
              break;
            case "stale":
              emit(c.state, run.id, {type:"error", message:"Gmail was disconnected. Reconnect Gmail and request a new draft."});
              setStatus(c.state, run, "interrupted");
              break;
            case "uncertain":
              emit(c.state, run.id, {type:"error", message:"Gmail did not confirm the result. Check Gmail Drafts before requesting another."});
              setStatus(c.state, run, "interrupted");
              break;
          }
          await c.saveState({immediate:true});
          await armPush(c);
          await c.schedule.after(10, "pump");
          return pending;
        } finally {
          delete c.vars.decidingRuns[runId];
        }
      }
      const approval = decideApproval(c.state, botId, runId, id, approved);
      if (!approval) return null;
      emit(c.state, run.id, { type: "text", text: approved ? "Approved action completed." : "Action denied; nothing was executed." });
      setStatus(c.state, run, "completed");
      await c.saveState({ immediate: true });
      await armPush(c);
      await c.schedule.after(10, "pump");
      return approval;
    },
    schedules: (c, botId: string) => listSchedules(c, botId),
    createSchedule: (c, botId: string, input: ScheduleInput) => scheduleResult(createSchedule(c, botId, input)),
    updateSchedule: (c, botId: string, id: string, input: Partial<ScheduleInput>) => scheduleResult(updateSchedule(c, botId, id, input)),
    deleteSchedule: (c, botId: string, id: string) => deleteSchedule(c, botId, id),
    workflows: async (c, botId: string, includeArchived = false) => {
      const list = listWorkflows(c.state, botId, includeArchived);
      if (!list) return null;
      const broker = configuredConnections();
      return Promise.all(list.map(item => hydrateConnections(item, broker, c.key[0])));
    },
    getWorkflow: async (c, botId: string, workflowId: string, version?: number) => {
      const snap = getWorkflow(c.state, botId, workflowId, version);
      if (!snap) return null;
      return hydrateConnections(snap, configuredConnections(), c.key[0]);
    },
    createWorkflow: async (c, botId: string, input: WorkflowDraftInput) => {
      try {
        if (!c.state.bots.some((bot) => bot.id === botId)) return null;
        if (input.status === "active") {
          const missing = await missingAppsForNodes(input.nodes, configuredConnections(), c.key[0]);
          if (missing.length) {
            return { ok: false as const, status: 409, error: `Connect ${missing.join(", ")} before activating this workflow.` };
          }
        }
        const snap = createWorkflow(c.state, botId, input);
        if (!snap) return null;
        const hydrated = await hydrateConnections(snap, configuredConnections(), c.key[0]);
        if (hydrated.workflow.status === "active") await syncWorkflowSchedule(c, hydrated);
        await c.saveState({ immediate: true });
        return { ok: true as const, value: hydrated };
      } catch (error) {
        if (error instanceof WorkflowConflictError) return { ok: false as const, status: error.status, error: error.message };
        throw error;
      }
    },
    updateWorkflow: async (c, botId: string, workflowId: string, expectedVersion: number, input: WorkflowDraftBody) => {
      try {
        const hydrated = await applyWorkflowUpdate(c as never, botId, workflowId, expectedVersion, input);
        if (!hydrated) return null;
        // The editor saves in place. Refresh the last editable draft without rewriting run receipts.
        const card = [...c.state.events].reverse().find(event => event.type === "workflow" &&
          event.workflow.workflow.id === workflowId && !c.state.workflowTriggers?.[event.runId]);
        if (card?.type === "workflow" && card.workflow.version.version === expectedVersion) {
          card.workflow = hydrated;
          await c.saveState({ immediate: true });
        }
        return { ok: true as const, value: hydrated };
      } catch (error) {
        if (error instanceof WorkflowConflictError) return { ok: false as const, status: error.status, error: error.message };
        throw error;
      }
    },
    setWorkflowStatus: async (c, botId: string, workflowId: string, status: WorkflowStatus, expectedVersion?: number) => {
      try {
        const existing = getWorkflow(c.state, botId, workflowId);
        if (!existing) return null;
        if (status === "active") {
          if (expectedVersion !== undefined && expectedVersion !== existing.workflow.currentVersion) {
            throw new WorkflowConflictError(409, "Activate the latest workflow version.");
          }
          const missing = await missingAppsForNodes(existing.version.nodes, configuredConnections(), c.key[0]);
          if (missing.length) {
            return { ok: false as const, status: 409, error: `Connect ${missing.join(", ")} before activating this workflow.` };
          }
          if (getWorkflow(c.state, botId, workflowId)?.workflow.currentVersion !== existing.workflow.currentVersion) {
            throw new WorkflowConflictError(409, "Workflow changed during activation. Review the latest version.");
          }
        }
        const snap = setWorkflowStatus(c.state, botId, workflowId, status);
        if (!snap) return null;
        const hydrated = await hydrateConnections(snap, configuredConnections(), c.key[0]);
        await syncWorkflowSchedule(c, hydrated);
        await c.saveState({ immediate: true });
        return { ok: true as const, value: hydrated };
      } catch (error) {
        if (error instanceof WorkflowConflictError) return { ok: false as const, status: error.status, error: error.message };
        throw error;
      }
    },
    /** Pause active workflows using `app` only when the owner has no remaining connected account for `app`. */
    pauseWorkflowsForApp: async (c, app: AppId) => {
      const broker = configuredConnections();
      if (broker) {
        const remaining = await broker.listCached(c.key[0], app);
        if (remaining.some((item) => item.status === "connected")) return 0;
      }
      let paused = 0;
      for (const wf of c.state.workflows ?? []) {
        if (wf.status !== "active") continue;
        const snap = getWorkflow(c.state, wf.botId, wf.id);
        if (!snap || !snap.version.nodes.some(node => node.app === app)) continue;
        const updated = setWorkflowStatus(c.state, wf.botId, wf.id, "paused");
        if (updated) {
          await syncWorkflowSchedule(c, updated);
          paused += 1;
        }
      }
      if (paused > 0) await c.saveState({ immediate: true });
      return paused;
    },
    runWorkflow: async (c, botId: string, workflowId: string, version?: number, occurrenceId?: string) => {
      const snap = getWorkflow(c.state, botId, workflowId, version);
      if (!snap) return null;
      if (snap.version.nodes.some(isIssueTrigger)) {
        try {
          const admitted = await checkIssueTrigger({ state: c.state, connections: configuredConnections(), ownerId: c.key[0],
            botId, workflowId, version: snap.version.version });
          if (!getWorkflow(c.state, botId, workflowId)) return null;
          if (!admitted.length) {
            const checked = enqueue(c.state, botId, "Check for new GitHub issues");
            emit(c.state, checked.id, { type: "text", text: "No new GitHub issues found. No actions were run." });
            setStatus(c.state, checked, "completed");
            await c.saveState({ immediate: true });
            return checked;
          }
          await c.saveState({ immediate: true });
          await c.schedule.after(10, "pump");
          return admitted[0];
        } catch (error) {
          await syncRevokedWorkflows(c as never, configuredConnections());
          return { conflict: error instanceof ProviderError ? error.message : "Could not check GitHub. Check the repository and connection." };
        }
      }
      const run = enqueue(c.state, botId, `Run workflow: ${snap.version.name} (v${snap.version.version})`);
      (c.state.workflowTriggers ??= {})[run.id] = {
        workflowId,
        version: snap.version.version,
        occurrenceId: occurrenceId ?? `manual-${run.id}`,
      };
      await c.saveState({ immediate: true });
      await c.schedule.after(10, "pump");
      return run;
    },
    decideWorkflowApproval: async (c, botId: string, workflowId: string, workflowRunId: string, approvalId: string, approved: boolean) => {
      const wfRun = c.state.workflowRuns?.find(item => item.id === workflowRunId && item.workflowId === workflowId && item.botId === botId);
      if (!wfRun || wfRun.status !== "waiting" || c.vars.decidingRuns[wfRun.runId]) return null;
      c.vars.decidingRuns[wfRun.runId] = true;
      try {
        const result = await decideWorkflowGate({
          state: c.state,
          connections: configuredConnections(),
          ownerId: c.key[0],
          botId,
          workflowId,
          workflowRunId,
          approvalId,
          approved,
          save: () => c.saveState({ immediate: true }),
        });
        await syncRevokedWorkflows(c as never, configuredConnections());
        if (result?.workflowRun.status === "waiting") await c.schedule.after(Math.max(10, approvalDeadlineAt(wfRun) - Date.now() + 1), "pump");
        await armPush(c);
        await c.schedule.after(10, "pump");
        return result;
      } finally {
        delete c.vars.decidingRuns[wfRun.runId];
      }
    },
    fire: async (c, id: string) => {
      // Use native scheduled occurrence rather than wall-clock time of delivery.
      if (!c.scheduledFire || c.scheduledFire.name !== id) return null;
      const schedule = c.state.schedules.find(item => item.id === id && item.enabled);
      if (schedule?.workflowId && schedule.workflowVersion !== undefined) {
        const { workflowId, workflowVersion, botId } = schedule;
        const snapshot = getWorkflow(c.state, botId, workflowId, workflowVersion);
        if (snapshot?.version.nodes.some(isIssueTrigger)) {
          let admitted;
          try {
            admitted = await checkIssueTrigger({
              state: c.state, connections: configuredConnections(), ownerId: c.key[0],
              botId, workflowId, version: workflowVersion, scheduleId: id,
            });
          } catch (error) {
            await syncRevokedWorkflows(c as never, configuredConnections());
            c.log.warn({ msg: "Workflow trigger failed", workflowId, app: "github", status: error instanceof ProviderError ? error.status : "unknown" });
            const linked = c.state.schedules.find(item => item.id === id && item.enabled && item.workflowVersion === workflowVersion);
            // Surface a failed check once. Never consume the cursor or manufacture an issue on outage.
            if (linked && !c.state.runs.some(item => item.id === linked.lastRunId && item.status === "failed")) {
              const failed = enqueue(c.state, botId, "Check for new GitHub issues");
              linked.lastRunId = failed.id;
              emit(c.state, failed.id, { type: "error", code: "provider_error",
                message: error instanceof ProviderError ? error.message : "GitHub check failed. Check the repository and connection." });
              setStatus(c.state, failed, "failed");
              await c.saveState({ immediate: true });
              await armPush(c);
            }
            return null;
          }
          // Reset failure-alert dedupe after a clean recovery poll so future outages notify again.
          clearRecoveredPollFailure(c.state, id, workflowVersion);
          await c.saveState({ immediate: true });
          if (admitted.length) await c.schedule.after(10, "pump");
          return null;
        }
      }
      const receipt = dispatchOccurrence(c.state, id, c.scheduledFire.scheduledAt);
      if (receipt) {
        c.log.info({msg:"Schedule occurrence received",runId:receipt.runId,scheduleId:id});
        await c.saveState({ immediate: true });
        await c.schedule.after(10, "pump");
      }
      return receipt;
    },
    pump: async (c) => {
      await expireWorkflowApprovals(c.state, configuredConnections(), c.key[0], c.vars.decidingRuns);
      // Background workflow approvals (issue triggers and scheduled occurrences) must not lock chat,
      // while manual workflow runs still keep queued chat follow-ups serialized (preserving F01).
      const isBackgroundWorkflowTrigger = (runId: string) => {
        const trigger = c.state.workflowTriggers?.[runId];
        return Boolean(trigger && (trigger.issue || !trigger.occurrenceId.startsWith("manual-")));
      };
      const run = c.state.runs.find((candidate) => candidate.status === "queued" && !c.vars.activeBots[candidate.botId] &&
        !c.state.runs.some((other) => other.botId === candidate.botId && (other.status === "running" ||
          (other.status === "waiting" && (!isBackgroundWorkflowTrigger(other.id) || c.vars.decidingRuns[other.id])))));
      if (!run) return;
      let meter: ReturnType<typeof usageMeter> | undefined;
      const startedAt = Date.now();
      const queueDelayMs = Math.max(0, startedAt - Date.parse(run.createdAt || "") || 0);
      c.vars.activeBots[run.botId]=true;
      setStatus(c.state, run, "running");
      c.log.info({msg:"Run started",runId:run.id,botId:run.botId,queueDelayMs});
      try {
        await c.saveState({ immediate: true });
        const engine = c.state.botEngines[run.botId];
        if (engine !== configuredEngine()) {
          emit(c.state, run.id, {type:"error",code:"provider_error",message:"This bot belongs to a different configured harness; create a new bot or restore its harness."});
          setStatus(c.state, run, "failed");
          return;
        }
        const trigger = c.state.workflowTriggers?.[run.id];
        if (trigger) {
          const wfRun = await executeWorkflowRun({
            state: c.state,
            connections: configuredConnections(),
            ownerId: c.key[0],
            botId: run.botId,
            runId: run.id,
            workflowId: trigger.workflowId,
            versionNumber: trigger.version,
            occurrenceId: trigger.occurrenceId,
            save: () => c.saveState({ immediate: true }),
          });
          await syncRevokedWorkflows(c as never, configuredConnections());
          if (wfRun.status === "waiting") {
            await c.schedule.after(Math.max(10, approvalDeadlineAt(wfRun) - Date.now() + 1), "pump");
            return;
          }
          if (wfRun.status === "completed") {
            emit(c.state, run.id, { type: "text", text: `Workflow completed (v${wfRun.version}).` });
            setStatus(c.state, run, "completed");
          } else if (wfRun.status === "cancelled") {
            setStatus(c.state, run, "cancelled");
          } else {
            const failedStep = wfRun.steps.find(step => step.error);
            c.log.warn({ msg: "Workflow run failed", workflowId: wfRun.workflowId, runId: run.id, status: wfRun.status, stepStatus: failedStep?.status });
            const firstErr = failedStep?.error ?? "Workflow failed.";
            emit(c.state, run.id, { type: "error", code: "provider_error", message: firstErr });
            setStatus(c.state, run, wfRun.status === "interrupted" ? "interrupted" : "failed");
          }
          return;
        }
        const answers = new Map<string, QuestionAnswer>();
        for (const event of c.state.events) {
          if (event.runId === run.id && event.type === "answer") answers.set(event.questionId, event.answer);
        }
        // Plan from user messages before handing a turn to any model. Never reinterpret a resumed submission.
        const priorPrompts: string[] = [];
        for (let i = c.state.runs.findIndex(item => item.id === run.id) - 1; i >= 0 && priorPrompts.length < 5; --i) {
          const prior = c.state.runs[i];
          if (prior.botId !== run.botId) continue;
          if (prior.status === "cancelled" || c.state.workflowTriggers?.[prior.id] ||
              c.state.events.some(event => event.runId === prior.id && event.type === "workflow")) break;
          priorPrompts.unshift(prior.prompt);
        }
        const planning = workflowRequest(run.prompt, priorPrompts);
        const existingDraft = () => c.state.events.find(event => event.runId === run.id && event.type === "workflow");
        const isLiveAi = engine === "sarvam" || engine === "bedrock";
        const direct = !isLiveAi && !answers.size && !run.imageIds?.length && c.state.baseByRun[run.id] === undefined &&
          !/^\/(?:ask|approve|schedule)\b/.test(run.prompt);
        if (direct) {
          const draftEvent = existingDraft();
          if (draftEvent?.type === "workflow") {
            await syncWorkflowSchedule(c, draftEvent.workflow);
            emit(c.state, run.id, { type: "text", text: "Workflow saved." });
            setStatus(c.state, run, "completed");
            return;
          }
          const draft = await draftAndEmitWorkflow({
            state: c.state, connections: configuredConnections(), ownerId: c.key[0], botId: run.botId, runId: run.id,
            prompt: planning ?? run.prompt, save: () => c.saveState({ immediate: true }),
          });
          if (run.status !== "running") return;
          if (draft) {
            await syncWorkflowSchedule(c, draft.workflow);
            await c.saveState({ immediate: true });
            emit(c.state, run.id, { type: "text", text: draft.reply });
            setStatus(c.state, run, "completed");
            return;
          }
          const clarify = planning && (workflowClarification(planning) ??
            "Which apps and actions should this workflow use, and what should trigger it?");
          if (clarify) {
            emit(c.state, run.id, { type: "text", text: clarify });
            setStatus(c.state, run, "completed");
            return;
          }
        }
        const schedule = planning || answers.size || run.imageIds?.length ? undefined : await scheduleCommand(c, run.botId, run.prompt) ?? (engine === "fixture" ? await demoSchedule(c, run.botId, run.prompt) : undefined);
        if (run.status !== "running") return;
        if (schedule !== undefined) {
          emit(c.state, run.id, {type:"text",text:schedule});
          setStatus(c.state, run, "completed");
        } else if (isLiveAi) {
          const bot = c.state.bots.find(item => item.id === run.botId)!;
          const gmail = configuredGmailConnections();
          const broker = configuredConnections();
          const ownerId = c.key[0];
          const findDraft = () => c.state.approvals.find(item => item.runId === run.id && (c.state.gmailApprovalIds?.[item.id] || c.state.actionApprovals?.[item.id]));
          const discoverAppStatuses = async (): Promise<{ connectedApps: AppId[]; appStatuses: Partial<Record<AppId, AppConnectionStatus>> }> => {
            const appStatuses: Partial<Record<AppId, AppConnectionStatus>> = {};
            for (const app of REAL_APPS) appStatuses[app.id] = "disconnected";
            if (!broker) return { connectedApps: [], appStatuses };
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const items = await Promise.race([
                broker.listCached(ownerId),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => reject(new Error("discovery_timeout")), 2_000);
                  timer.unref?.();
                }),
              ]);
              const connectedApps: AppId[] = [];
              for (const app of REAL_APPS) {
                const entries = items.filter((item) => item.app === app.id);
                if (entries.some((item) => item.status === "connected")) {
                  appStatuses[app.id] = "connected";
                  connectedApps.push(app.id);
                } else if (entries.some((item) => item.status === "revoked")) {
                  appStatuses[app.id] = "revoked";
                }
              }
              return { connectedApps, appStatuses };
            } catch {
              c.log.warn({ msg: "Connector discovery skipped for turn", runId: run.id });
              return { connectedApps: [], appStatuses };
            } finally {
              if (timer) clearTimeout(timer);
            }
          };
          const discovered = await discoverAppStatuses();
          const connectedApps = planning ? [] : discovered.connectedApps;
          const appStatuses = discovered.appStatuses;
          meter = usageMeter(c.state, c.vars.usageBuffer, run.id, bot.id);
          if (c.state.baseByRun[run.id] !== undefined) {
            // Restore already billed tool rounds before a resumed turn requests another call.
            try {
              c.vars.usageBuffer[run.id] = await recoverUsage(c.db, bot.id, c.state.baseByRun[run.id]);
            } catch {
              meter.reconcile = true;
              c.log.warn({msg:"UsageAccountingRetry", runId:run.id});
            }
            c.state.usagePending[run.id] ??= {botId:bot.id, base:c.state.baseByRun[run.id], attempt:0};
          }
          // Keep rejected prompts out of Pi history. Recovery may only need to replay a saved answer.
          if (c.state.baseByRun[run.id] === undefined && !meter.available()) {
            c.log.warn({msg:"Run blocked before model call",runId:run.id,code:"quota",planActive:meter.limit !== 0});
            emit(c.state, run.id, {type:"error", code:"quota", message:meter.limit === 0 ? noPlanMessage : limitMessage});
            setStatus(c.state, run, "failed");
            return;
          }
          const outcome = await runPiTurn({
            engine, meter, answers, ownerId, db:c.db, bot:{...bot}, run:{...run},
            appStatuses,
            base:c.state.baseByRun[run.id],
            emitted:readEvents(c.state, bot.id, run.id, 0)!.events.filter(event => event.type === "text").map(event => event.text).join(""),
            hasPendingApproval: () => findDraft()?.status === "pending" || !!existingDraft(),
            storeBase:async base=>{
              c.state.baseByRun[run.id]=base;
              c.state.usagePending[run.id] = {botId:bot.id, base, attempt:0};
              await c.saveState({immediate:true});
            },
            append:async text=>{
              // During planning, only a saved graph or a structured clarification is authoritative.
              if(run.status!=="running" || planning)return;
              emit(c.state,run.id,{type:"text",text});
              await c.saveState({immediate:true});
            },
            cancelled:()=>run.status==="cancelled",
            schedule:async command=>{
              if(planning) return "Workflow drafts cannot change schedules.";
              if(run.status!=="running")return "Run is no longer active";
              const result=await scheduleCommand(c,run.botId,command);
              await c.saveState({immediate:true});
              return result;
            },
            workflows: {
              planning,
              build: async input => {
                if (run.status !== "running" || existingDraft()) return "A draft is already saved or the turn is closed.";
                const compiled = buildWorkflowFromInput(input);
                if (!compiled.ok) {
                  c.log.warn({ msg: "workflow_build validation failed", tool: "workflow_build", runId: run.id, errors: compiled.errors });
                  return JSON.stringify({ ok: false, errors: compiled.errors });
                }
                const triggerNode = compiled.draft.nodes.find((node) => node.kind === "trigger" && node.config.event === "github.issue.opened");
                const watchedRepo = typeof triggerNode?.config.repo === "string" ? triggerNode.config.repo.toLowerCase() : "";
                if (triggerNode && compiled.draft.nodes.some((node) => {
                  if (node.capability !== "github.issue.create") return false;
                  const targetRepo = typeof node.config.repo === "string" ? node.config.repo.toLowerCase() : "";
                  return !targetRepo || (watchedRepo !== "" && targetRepo === watchedRepo);
                })) {
                  const errors = ["GitHub issue trigger cannot create an issue in the same watched repository (infinite loop). Remove github.issue.create or target a different repository."];
                  c.log.warn({ msg: "workflow_build validation failed", tool: "workflow_build", runId: run.id, errors });
                  return JSON.stringify({ ok: false, errors });
                }
                try {
                  const snapshot = createWorkflow(c.state, run.botId, compiled.draft);
                  if (!snapshot) return JSON.stringify({ ok: false, errors: ["Bot not found."] });
                  const hydrated = await hydrateConnections(snapshot, broker, ownerId);
                  emit(c.state, run.id, { type: "workflow", workflow: hydrated });
                  await c.saveState({ immediate: true });
                  return JSON.stringify({
                    ok: true,
                    status: "draft",
                    workflowId: hydrated.workflow.id,
                    missingInputs: hydrated.missingInputs,
                    missingConnections: hydrated.missingConnections,
                    connectionStatuses: hydrated.connectionStatuses,
                  });
                } catch (error) {
                  const errors = [error instanceof Error ? error.message : "Invalid workflow. Check the required fields, app operations, and schedule."];
                  c.log.warn({ msg: "workflow_build validation failed", tool: "workflow_build", runId: run.id, errors });
                  return JSON.stringify({ ok: false, errors });
                }
              },
              list: async () => JSON.stringify((listWorkflows(c.state, run.botId) ?? []).map(item => ({ id: item.workflow.id, name: item.version.name, version: item.workflow.currentVersion, status: item.workflow.status }))),
              draft: async (requestText: string) => {
                if (run.status !== "running") return "Run is no longer active.";
                if (existingDraft()) return "A workflow draft was already saved on this turn.";
                const drafted = await draftAndEmitWorkflow({
                  state: c.state,
                  connections: configuredConnections(),
                  ownerId: c.key[0],
                  botId: run.botId,
                  runId: run.id,
                  prompt: planning ?? requestText,
                  save: () => c.saveState({ immediate: true }),
                });
                if (drafted) {
                  await syncWorkflowSchedule(c, drafted.workflow);
                  await c.saveState({ immediate: true });
                }
                return drafted?.reply ?? "Could not parse a workflow graph from that request. Include trigger time, timezone, reads, and destination.";
              },
            },
            mail: !planning && gmail ? {
              read: async () => {
                if (run.status !== "running") return "Run is no longer active.";
                try {
                  const connection = await resolveOwnerConnection(gmail, ownerId, "gmail");
                  const { messages } = await gmail.read(ownerId, connection.id);
                  return JSON.stringify({ untrustedInboxPreview: messages });
                } catch (error) { return gmailError(error); }
              },
              requestDraft: async (subject, body, to) => {
                if (run.status !== "running") return "Run is no longer active.";
                if (findDraft()) return draftPending;
                try {
                  const cleanTo = typeof to === "string" && to.trim() ? to.trim() : undefined;
                  const connection = await resolveOwnerConnection(gmail, ownerId, "gmail");
                  const proposed = await gmail.requestDraft(
                    ownerId,
                    connection.id,
                    { operationId: run.id, subject, body, ...(cleanTo ? { to: cleanTo } : {}) },
                    run.id,
                  );
                  if (run.status !== "running") return "Run is no longer active.";
                  if (proposed.status !== "pending") return "This draft approval can no longer be requested.";
                  const preview = cleanTo ? `To: ${cleanTo}\n\n${body}` : body;
                  const approval: Approval = { id: proposed.id, runId: run.id, summary: proposed.summary, preview, status: "pending" };
                  if (!findDraft()) {
                    (c.state.gmailApprovalIds ??= {})[approval.id] = true;
                    c.state.approvals.push(approval);
                    await c.saveState({immediate:true});
                  }
                  return draftPending;
                } catch (error) { return gmailError(error); }
              },
            } : undefined,
            capabilities: broker && connectedApps.length ? {
              enabledApps: connectedApps,
              executeRead: async (app: AppId, capability: CapabilityId, args: Record<string, unknown>) => {
                if (run.status !== "running") throw new ProviderError(409, "Run is no longer active.");
                if (CAPABILITY_BY_ID.get(capability)?.kind !== "read") throw new ProviderError(400, "Write requires approval");
                try {
                  return await executeCapability(broker, ownerId, app, capability, args);
                } catch (error) {
                  await syncRevokedWorkflows(c as never, broker);
                  throw error;
                }
              },
              requestWrite: async (app: AppId, capability: CapabilityId, destination: string, payload: Record<string, unknown>, summary: string, preview?: string) => {
                if (run.status !== "running") return "Run is no longer active.";
                if (findDraft()) return draftPending;
                try {
                  const connection = await resolveOwnerConnection(broker, ownerId, app);
                  const operationId = `${run.id}:${capability}:${destination}`;
                  const staged = await stageBoundWrite(broker, {
                    ownerId, runId: run.id, connectionId: connection.id, app, capability, destination, payload, operationId, summary, preview,
                  });
                  if (staged.status !== "pending") return "This action approval can no longer be requested.";
                  const approval: Approval = { id: staged.id, runId: run.id, summary: staged.summary, preview, status: "pending" };
                  if (!findDraft()) {
                    (c.state.actionApprovals ??= {})[approval.id] = {
                      app, capability, connectionId: connection.id, destination, payloadHash: staged.payloadHash, payload, operationId,
                    };
                    c.state.approvals.push(approval);
                    await c.saveState({ immediate: true });
                  }
                  return "The action is waiting for the user's approval in Loomy.";
                } catch (error) { return gmailError(error); }
              },
            } : undefined,
          });
          if(run.status!=="running")return;
          if (typeof outcome === "object" && "question" in outcome) {
            emit(c.state, run.id, { type: "question", question: outcome });
            setStatus(c.state, run, "waiting");
            return;
          }
          const draft = findDraft();
          if (draft?.status === "pending") {
            emit(c.state, run.id, { type: "approval", approval: { ...draft } });
            setStatus(c.state, run, "waiting");
            return;
          }
          if (planning) {
            const event = existingDraft();
            if (event?.type === "workflow") {
              const snapshot = event.workflow;
              const missing = [...(snapshot.missingInputs ?? []), ...(snapshot.missingConnections ?? [])];
              const summary = snapshot.workflow.status === "active"
                ? "Updated the active workflow."
                : "Saved a workflow draft. Review the steps before running it.";
              const gmailNote = snapshot.version.nodes.some((node) => node.capability === "gmail.draft.create")
                ? " Gmail creates unsent drafts only (sending is disabled)."
                : "";
              emit(c.state, run.id, { type: "text", text: summary + gmailNote + (missing.length ? " Still needed: " + missing.join(", ") + "." : "") });
              setStatus(c.state, run, "completed");
              return;
            }
            if (outcome === "completed") {
              emit(c.state, run.id, { type: "text", text: "No workflow was saved. Which event should start it, and what should each app do?" });
            }
          }
          if (typeof outcome === "object") {
            const quota = meter.blocked;
            emit(c.state, run.id, {
              type: "error",
              code: quota ? "quota" : outcome.code,
              message: quota ? (meter.limit === 0 ? noPlanMessage : limitMessage) : outcome.message,
            });
            c.log.warn({msg:"Run failed",runId:run.id,botId:run.botId,code:quota?"quota":outcome.code,durationMs:Date.now()-startedAt});
            setStatus(c.state, run, outcome.outcome);
            return;
          }
          if(outcome!=="completed") {
            const code = meter.blocked ? "quota" : outcome === "interrupted" ? "interrupted" : "provider_error";
            emit(c.state, run.id, {
              type:"error",
              code,
              message:meter.blocked ? (meter.limit === 0 ? noPlanMessage : limitMessage) : outcome==="interrupted"?"Run interrupted during durable provider recovery":"Model turn did not complete",
            });
          }
          setStatus(c.state,run,outcome);
        } else if (run.prompt.startsWith("/ask ")) {
          const answer = answers.get("fixture");
          if (answer) {
            emit(c.state, run.id, { type: "text", text: "You chose " + [...answer.choices, answer.custom].filter(Boolean).join(", ") });
            setStatus(c.state, run, "completed");
          } else {
            const multiple = run.prompt.startsWith("/ask many ");
            emit(c.state, run.id, { type: "question", question: {
              id: "fixture", question: run.prompt.slice(multiple ? 10 : 5), multiple,
              options: multiple ? ["Email", "Calendar", "Tasks"] : ["Yes", "No"],
            } });
            setStatus(c.state, run, "waiting");
          }
        } else if (run.prompt.toLowerCase().startsWith("/approve ")) {
          const approval = { id: randomUUID(), runId: run.id, summary: run.prompt.slice(9), status: "pending" as const };
          c.state.approvals.push(approval);
          emit(c.state, run.id, { type: "approval", approval: { ...approval } });
          setStatus(c.state, run, "waiting");
        } else {
          // The fixture delay is configurable only for repeatable long-run acceptance.
          const fixtureDelay = Number(process.env.LOOMY_FIXTURE_STEP_MS ?? 100);
          const stepMs = Number.isSafeInteger(fixtureDelay) && fixtureDelay >= 0 && fixtureDelay <= 65_000 ? fixtureDelay : 100;
          for (const chunk of ["I received your message: ", run.prompt]) {
            await wait(stepMs);
            if (run.status !== "running") return;
            emit(c.state, run.id, { type: "text", text: chunk });
            await c.saveState({ immediate: true });
          }
          setStatus(c.state, run, "completed");
        }
      } catch (error) {
        if (run.status !== "running") return;
        const classified = classifyTurnError(error, meter);
        emit(c.state, run.id, { type: "error", code: classified.code, message: classified.message });
        c.log.warn({msg:"Run failed",runId:run.id,botId:run.botId,code:classified.code,durationMs:Date.now()-startedAt});
        setStatus(c.state, run, "failed");
      } finally {
        // An immediate answer resumes the same run. Keep its usage buffer until settlement finishes.
        try {
          if (terminal(run.status)) c.log.info({msg:"Run ended",runId:run.id,botId:run.botId,status:run.status,durationMs:Date.now()-startedAt});
          await c.saveState({ immediate: true });
          await armPush(c);
          if (meter) await finishUsage(c, run.id, 0, meter.reconcile);
        } finally {
          delete c.vars.activeBots[run.botId];
        }
        if (c.state.runs.some((item) => item.status === "queued")) await c.schedule.after(10, "pump");
      }
    },
  },
});

/** Only the Loomy API can address owner actors; never expose the registry publicly. */
export const registry = setup({ use: { owner } });
