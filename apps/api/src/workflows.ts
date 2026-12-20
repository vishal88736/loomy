/** Owner-scoped visual workflow CRUD, DAG executor, and approval-gate orchestration. */
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { CronExpressionParser } from "cron-parser";
import type { AppConnectionStatuses, AppId, Workflow, WorkflowDraftBody, WorkflowDraftInput, WorkflowEdge, WorkflowNode, WorkflowRun, WorkflowSnapshot, WorkflowStatus, WorkflowVersion, StepRun } from "@loomy/contracts";
import { syncIssueWatch } from "./workflow-issues.js";
import { isIssueTrigger, validateWorkflowGraph, WORKFLOW_INPUT_LIMITS } from "@loomy/contracts/workflow";
import { appConnectionStatus, CAPABILITY_BY_ID, REAL_APPS } from "@loomy/contracts/apps";
import { executeCapability, invokeAdapter, ProviderError, type ConnectionService } from "@loomy/providers";
import { documentReceipt, resolveOwnerConnection, stageBoundWrite } from "./tools.js";
import { emit, type OwnerState, setStatus, validateTimezone } from "./state.js";
import { dayWindowInTimezone, planWorkflowFromChat } from "./workflow-planner.js";
import { resolveWorkflowConfig, extractPortValue, formatApprovalPreview, resolveWriteRequest, summarizeUpstream } from "./workflow-ports.js";

export { dayWindowInTimezone, planWorkflowFromChat };

export class WorkflowConflictError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function ensureWorkflowState(state: OwnerState) {
  state.workflows ??= [];
  state.workflowVersions ??= {};
  state.workflowRuns ??= [];
}

function validateScheduleFields(cron?: string, timezone?: string) {
  if (cron !== undefined) {
    try {
      if (cron.trim().split(/\s+/).length !== 5 || !CronExpressionParser.parse(cron.trim())) {
        throw new Error();
      }
    } catch {
      throw new WorkflowConflictError(400, "Invalid five-field cron expression.");
    }
  }
  if (timezone !== undefined) {
    try { validateTimezone(timezone); }
    catch { throw new WorkflowConflictError(400, "Invalid timezone."); }
  }
}

function snapshotFor(state: OwnerState, workflow: Workflow, versionNumber?: number): WorkflowSnapshot {
  ensureWorkflowState(state);
  const versions = state.workflowVersions![workflow.id] ?? [];
  const version = versions.find((item) => item.version === (versionNumber ?? workflow.currentVersion));
  if (!version) {
    throw new WorkflowConflictError(404, `Workflow version ${versionNumber ?? workflow.currentVersion} not found.`);
  }
  const latestRun = [...state.workflowRuns!]
    .reverse()
    .find((item) => item.workflowId === workflow.id && item.version === version.version);
  const check = validateWorkflowGraph(version);
  return {
    workflow: { ...workflow },
    version: { ...version, nodes: [...version.nodes], edges: [...version.edges] },
    ...(latestRun ? { latestRun: { ...latestRun, steps: latestRun.steps.map((s) => ({ ...s })) } } : {}),
    missingInputs: check.ok ? check.missingInputs : check.errors,
  };
}

/** Return apps referenced by `nodes` that are not currently connected for `ownerId`. */
export async function missingAppsForNodes(nodes: WorkflowNode[], connections: ConnectionService | undefined, ownerId: string, options?: { cached?: boolean }): Promise<AppId[]> {
  const needed = [...new Set(nodes.map((n) => n.app).filter((a): a is AppId => Boolean(a)))];
  if (!connections || needed.length === 0) return needed;
  const list = options?.cached
    ? await connections.listCached(ownerId)
    : (await Promise.all(needed.map(app => connections.list(ownerId, app)))).flat();
  const connected = new Set(list.filter((c) => c.status === "connected").map((c) => c.app));
  return needed.filter((app) => !connected.has(app));
}

/** Discover owner-scoped cached statuses once per turn. Execution still requires a fresh connection check. */
export async function appConnectionStatuses(
  connections: ConnectionService | undefined, ownerId: string, onFailure?: () => void,
): Promise<AppConnectionStatuses> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const accounts = connections ? await Promise.race([
      connections.listCached(ownerId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("discovery_timeout")), 2_000);
        timer.unref?.();
      }),
    ]) : [];
    return Object.fromEntries(REAL_APPS.map(app =>
      [app.id, appConnectionStatus(accounts.filter(item => item.app === app.id))],
    ));
  } catch {
    onFailure?.();
    return {};
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Bind only the relevant connection flags, with no network or storage gap between draft and event. */
export function withConnectionStatuses(snapshot: WorkflowSnapshot, statuses: AppConnectionStatuses): WorkflowSnapshot {
  const needed = [...new Set(snapshot.version.nodes.flatMap(node => node.app ? [node.app] : []))];
  return {
    ...snapshot,
    connectionStatuses: Object.fromEntries(needed.map(app => [app, statuses[app] ?? "disconnected"])),
    missingConnections: needed.filter(app => statuses[app] !== "connected"),
  };
}

/** A status outage must not prevent owners from viewing and editing persisted drafts. */
export async function hydrateConnections(snapshot: WorkflowSnapshot, connections: ConnectionService | undefined, ownerId: string) {
  return withConnectionStatuses(snapshot, await appConnectionStatuses(connections, ownerId));
}

export function listWorkflows(state: OwnerState, botId: string, includeArchived = false): WorkflowSnapshot[] | null {
  if (!state.bots.some((bot) => bot.id === botId)) return null;
  ensureWorkflowState(state);
  return state.workflows!
    .filter((wf) => wf.botId === botId && (includeArchived || wf.status !== "archived"))
    .map((wf) => snapshotFor(state, wf));
}

export function getWorkflow(state: OwnerState, botId: string, workflowId: string, version?: number): WorkflowSnapshot | null {
  ensureWorkflowState(state);
  const wf = state.workflows!.find((item) => item.botId === botId && item.id === workflowId);
  if (!wf) return null;
  if (version !== undefined && !(state.workflowVersions![workflowId] ?? []).some((item) => item.version === version)) {
    return null;
  }
  return snapshotFor(state, wf, version);
}

export function createWorkflow(
  state: OwnerState,
  botId: string,
  input: WorkflowDraftInput,
): WorkflowSnapshot | null {
  if (!state.bots.some((bot) => bot.id === botId)) return null;
  const requireInputs = input.status === "active";
  const validation = validateWorkflowGraph(input, { requireInputs });
  if (!validation.ok) throw new WorkflowConflictError(400, validation.errors.join(" "));
  validateScheduleFields(input.cron, input.timezone);
  ensureWorkflowState(state);
  const now = new Date().toISOString();
  const id = randomUUID();
  const version: WorkflowVersion = {
    version: 1,
    name: input.name.trim().slice(0, WORKFLOW_INPUT_LIMITS.maxNameLength) || "Untitled workflow",
    ...(input.cron ? { cron: input.cron } : {}),
    ...(input.timezone ? { timezone: input.timezone } : {}),
    nodes: input.nodes,
    edges: input.edges,
    createdAt: now,
  };
  const workflow: Workflow = {
    id,
    botId,
    status: input.status ?? "draft",
    currentVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
  state.workflows!.push(workflow);
  state.workflowVersions![id] = [version];
  syncIssueWatch(state, workflow, version);
  return snapshotFor(state, workflow);
}

const staleVersionMessage = (version: number) =>
  `Workflow was updated to v${version}; request a fresh approval before running.`;

/** Durably mark superseded provider-side approval records stale so storage matches actor state. */
export async function syncStaleProviderApprovals(
  state: OwnerState,
  connections: ConnectionService | undefined,
  ownerId: string,
  workflowId: string,
  currentVersion: number,
): Promise<void> {
  if (!connections) return;
  for (const wfRun of state.workflowRuns ?? []) {
    if (wfRun.workflowId !== workflowId || wfRun.version >= currentVersion) continue;
    for (const step of wfRun.steps) {
      if (step.status !== "stale" || !step.approvalId) continue;
      await connections.markApprovalStale(ownerId, step.approvalId, wfRun.runId).catch(() => {});
    }
  }
}

/** Durably invalidate pending approvals belonging to superseded workflow versions so old cards never fire. */
function invalidateSupersededApprovals(state: OwnerState, workflow: Workflow, newVersion: number) {
  const now = new Date().toISOString();
  const message = `Workflow was updated to v${newVersion}; previous approval is stale and was not executed.`;
  for (const wfRun of state.workflowRuns ?? []) {
    if (wfRun.workflowId !== workflow.id || wfRun.status !== "waiting" || wfRun.version >= newVersion) continue;
    const version = (state.workflowVersions?.[workflow.id] ?? []).find((v) => v.version === wfRun.version);
    for (const step of wfRun.steps) {
      if (step.status !== "waiting_approval") continue;
      step.status = "stale";
      step.error = message;
      step.finishedAt = now;
      if (version) markDependentsSkipped(wfRun.steps, version.edges, step.nodeId);
    }
    for (const approval of state.approvals) {
      if (approval.runId === wfRun.runId && approval.status === "pending") {
        approval.status = "stale";
        emit(state, wfRun.runId, { type: "approval", approval: { ...approval } });
      }
    }
    wfRun.status = "interrupted";
    wfRun.finishedAt = now;
    const hostRun = state.runs.find((r) => r.id === wfRun.runId);
    if (hostRun && hostRun.status === "waiting") {
      emit(state, wfRun.runId, { type: "error", message });
      setStatus(state, hostRun, "interrupted");
    }
    emit(state, wfRun.runId, { type: "workflow", workflow: snapshotFor(state, workflow, wfRun.version) });
  }
}

export function updateWorkflow(
  state: OwnerState,
  botId: string,
  workflowId: string,
  expectedVersion: number,
  input: WorkflowDraftBody,
): WorkflowSnapshot | null {
  ensureWorkflowState(state);
  const workflow = state.workflows!.find((item) => item.botId === botId && item.id === workflowId);
  if (!workflow) return null;
  if (workflow.currentVersion !== expectedVersion) {
    throw new WorkflowConflictError(409, `Workflow version mismatch (expected ${expectedVersion}, current ${workflow.currentVersion}).`);
  }
  const validation = validateWorkflowGraph(input, { requireInputs: workflow.status === "active" });
  if (!validation.ok) throw new WorkflowConflictError(400, validation.errors.join(" "));
  validateScheduleFields(input.cron, input.timezone);
  const nextVersion = workflow.currentVersion + 1;
  const version: WorkflowVersion = {
    version: nextVersion,
    name: input.name.trim().slice(0, WORKFLOW_INPUT_LIMITS.maxNameLength) || "Untitled workflow",
    ...(input.cron ? { cron: input.cron } : {}),
    ...(input.timezone ? { timezone: input.timezone } : {}),
    nodes: input.nodes,
    edges: input.edges,
    createdAt: new Date().toISOString(),
  };
  (state.workflowVersions![workflowId] ??= []).push(version);
  workflow.currentVersion = nextVersion;
  syncIssueWatch(state, workflow, version);
  workflow.updatedAt = version.createdAt;
  invalidateSupersededApprovals(state, workflow, nextVersion);
  return snapshotFor(state, workflow);
}

export function setWorkflowStatus(
  state: OwnerState,
  botId: string,
  workflowId: string,
  status: WorkflowStatus,
): WorkflowSnapshot | null {
  ensureWorkflowState(state);
  const workflow = state.workflows!.find((item) => item.botId === botId && item.id === workflowId);
  if (!workflow) return null;
  if (status === "active") {
    const snap = snapshotFor(state, workflow);
    const check = validateWorkflowGraph(snap.version, { requireInputs: true });
    if (!check.ok) throw new WorkflowConflictError(400, check.errors.join(" "));
  }
  workflow.status = status;
  syncIssueWatch(state, workflow, snapshotFor(state, workflow).version);
  workflow.updatedAt = new Date().toISOString();
  return snapshotFor(state, workflow);
}

/** Save a deterministic draft or edit the specific workflow shown in the preceding chat turn. */
export async function draftAndEmitWorkflow(params: {
  state: OwnerState;
  connections: ConnectionService | undefined;
  ownerId: string;
  botId: string;
  runId: string;
  workflowId?: string;
  prompt: string;
  save(): Promise<void>;
}): Promise<{ workflow: WorkflowSnapshot; reply: string } | null> {
  const { state, connections, ownerId, botId, runId, prompt, save } = params;
  const latest = params.workflowId ? getWorkflow(state, botId, params.workflowId) : undefined;
  const plan = planWorkflowFromChat(prompt, latest && latest.workflow.status !== "archived" ? latest : undefined);
  if (!plan) return null;
  if (plan.kind === "update" && latest?.workflow.status === "active") {
    const missing = await missingAppsForNodes(plan.draft.nodes, connections, ownerId);
    if (missing.length) throw new WorkflowConflictError(409, "Connect " + missing.join(", ") + " before updating this active workflow.");
  }
  const saved = plan.kind === "create"
    ? createWorkflow(state, botId, plan.draft)
    : updateWorkflow(state, botId, plan.workflowId, plan.expectedVersion, plan.draft);
  if (!saved) return null;
  const hydrated = await hydrateConnections(saved, connections, ownerId);
  emit(state, runId, { type: "workflow", workflow: hydrated });
  await save();
  return { workflow: hydrated, reply: plan.reply };
}

/** Only independent, unattended reads are safe to continue during a chat wait or after another read fails. */
export function isReadOnlyWorkflow(version: WorkflowVersion) {
  return version.nodes.every(node => {
    if (node.kind === "trigger" || node.kind === "summarize") return true;
    const operation = node.capability && CAPABILITY_BY_ID.get(node.capability);
    return node.kind === "action" && operation?.kind === "read" && !operation.interactive && !operation.requiresApproval;
  });
}

function markDependentsSkipped(steps: StepRun[], edges: WorkflowEdge[], startNodeId: string) {
  const stepMap = new Map(steps.map((s) => [s.nodeId, s]));
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adj.get(edge.from) ?? [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }
  const queue = [...(adj.get(startNodeId) ?? [])];
  while (queue.length) {
    const id = queue.shift()!;
    const s = stepMap.get(id);
    if (s && s.status === "pending") {
      s.status = "skipped";
      queue.push(...(adj.get(id) ?? []));
    }
  }
}

async function advanceWorkflowSteps(params: {
  state: OwnerState;
  workflow: Workflow;
  version: WorkflowVersion;
  wfRun: WorkflowRun;
  order: string[];
  connections: ConnectionService | undefined;
  ownerId: string;
  botId: string;
  runId: string;
  save(): Promise<void>;
  deadline: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}): Promise<WorkflowRun> {
  const {
    state, workflow, version, wfRun, order, connections, ownerId, botId, runId, save, deadline,
    sleep = (ms: number) => wait(ms),
    random = Math.random,
  } = params;
  const nodeMap = new Map(version.nodes.map((n) => [n.id, n]));
  const stepMap = new Map(wfRun.steps.map((s) => [s.nodeId, s]));
  const incomingEdges = new Map<string, WorkflowEdge[]>();
  const outgoingEdges = new Map<string, WorkflowEdge[]>();
  for (const edge of version.edges) {
    const inc = incomingEdges.get(edge.to) ?? [];
    inc.push(edge);
    incomingEdges.set(edge.to, inc);
    const out = outgoingEdges.get(edge.from) ?? [];
    out.push(edge);
    outgoingEdges.set(edge.from, out);
  }

  for (const nodeId of order) {
    const node = nodeMap.get(nodeId)!;
    const step = stepMap.get(nodeId)!;
    if (step.status !== "pending") continue;
    const hostRun = state.runs.find((r) => r.id === runId);
    if (hostRun?.status === "cancelled") {
      wfRun.status = "cancelled";
      wfRun.finishedAt = new Date().toISOString();
      await save();
      break;
    }

    const deps = incomingEdges.get(nodeId) ?? [];
    const depFailed = deps.some((edge) => stepMap.get(edge.from)?.status !== "completed");
    if (depFailed) {
      step.status = "skipped";
      await save();
      continue;
    }
    if (Date.now() > deadline) {
      step.status = "failed";
      step.error = "Workflow runtime limit exceeded.";
      wfRun.status = "failed";
      wfRun.finishedAt = new Date().toISOString();
      markDependentsSkipped(wfRun.steps, version.edges, nodeId);
      if (hostRun) {
        emit(state, hostRun.id, { type: "error", code: "provider_timeout", message: step.error });
        setStatus(state, hostRun, "failed");
      }
      await save();
      break;
    }

    // Collect explicit named upstream output ports into typed input object.
    const inputObj: Record<string, unknown> = {};
    for (const edge of deps) {
      inputObj[edge.toInput] = extractPortValue(nodeMap.get(edge.from), stepMap.get(edge.from)?.output, edge.fromOutput);
    }
    step.input = inputObj;
    step.startedAt = new Date().toISOString();
    step.status = "running";
    step.attempt += 1;
    await save();

    if (node.kind === "trigger") {
      const issue = state.workflowTriggers?.[runId]?.issue;
      if (isIssueTrigger(node) && (!issue || issue.repo !== node.config.repo ||
          state.issueWatches?.[workflow.id]?.version !== version.version || workflow.status !== "active")) {
        step.status = "failed";
        step.error = "A new issue from the active repository is required. No action was taken.";
        wfRun.status = "failed";
        markDependentsSkipped(wfRun.steps, version.edges, nodeId);
        await save();
        break;
      }
      step.output = issue ?? { occurrenceId: wfRun.occurrenceId, cron: version.cron, timezone: version.timezone };
      step.status = "completed";
      step.finishedAt = new Date().toISOString();
      await save();
      continue;
    }

    if (node.kind === "summarize") {
      const sources = Object.fromEntries(deps.map(edge => [edge.toInput, nodeMap.get(edge.from)?.app]));
      step.output = { text: summarizeUpstream(inputObj, sources) };
      step.status = "completed";
      step.finishedAt = new Date().toISOString();
      await save();
      continue;
    }

    if (node.kind === "approval") {
      const targetEdge = (outgoingEdges.get(node.id) ?? []).find((edge) => {
        const target = nodeMap.get(edge.to);
        return target?.kind === "action" && target.capability && CAPABILITY_BY_ID.get(target.capability)?.requiresApproval;
      });
      const targetNode = targetEdge ? nodeMap.get(targetEdge.to) : undefined;
      const gateSources = incomingEdges.get(node.id) ?? [];
      const hasNonTriggerOrIssueData = gateSources.some((edge) => {
        const src = nodeMap.get(edge.from);
        if (!src) return false;
        return src.kind !== "trigger" || Boolean(state.workflowTriggers?.[runId]?.issue);
      });
      const summaryText = !hasNonTriggerOrIssueData
        ? ""
        : typeof inputObj.preview === "string"
          ? inputObj.preview
          : typeof (inputObj.preview as { text?: string } | undefined)?.text === "string"
            ? (inputObj.preview as { text: string }).text
            : typeof inputObj.text === "string"
              ? inputObj.text
              : typeof (inputObj.input as { text?: string } | undefined)?.text === "string"
                ? (inputObj.input as { text: string }).text
                : summarizeUpstream(inputObj);

      if (targetNode?.app && targetNode.capability) {
        if (!connections) {
          step.status = "failed";
          step.error = "Connected apps are not configured on the server.";
          wfRun.status = "failed";
          markDependentsSkipped(wfRun.steps, version.edges, nodeId);
          await save();
          break;
        }
        try {
          const config = resolveWorkflowConfig(targetNode, stepMap);
          const resolved = resolveWriteRequest({ ...targetNode, config }, summaryText);
          const active = await resolveOwnerConnection(connections, ownerId, targetNode.app);
          const operationId = `${wfRun.occurrenceId}:${wfRun.workflowId}:v${wfRun.version}:${targetNode.id}`;
          const preview = formatApprovalPreview(targetNode.app, resolved.destination, active.id, resolved.payload);
          const summary = `Approve ${CAPABILITY_BY_ID.get(targetNode.capability)?.label ?? targetNode.label} (${resolved.destination})`;
          const staged = await stageBoundWrite(connections, {
            ownerId,
            runId,
            connectionId: active.id,
            app: targetNode.app,
            capability: targetNode.capability,
            destination: resolved.destination,
            payload: resolved.payload,
            operationId,
            summary,
            preview,
            binding: {
              botId,
              occurrenceId: wfRun.occurrenceId,
              workflowId: wfRun.workflowId,
              workflowVersion: wfRun.version,
              nodeId: targetNode.id,
            },
          });
          if (state.runs.find(run => run.id === runId)?.status === "cancelled") {
            await connections.markApprovalStale(ownerId, staged.id, runId).catch(() => {});
            step.status = "skipped";
            wfRun.status = "cancelled";
            wfRun.finishedAt = new Date().toISOString();
            markDependentsSkipped(wfRun.steps, version.edges, nodeId);
            await save();
            break;
          }
          // Re-check workflow version after async staging so concurrent edits never emit a stale pending card.
          if (workflow.currentVersion !== wfRun.version) {
            await connections.markApprovalStale(ownerId, staged.id, runId).catch(() => {});
            step.status = "stale";
            step.error = staleVersionMessage(workflow.currentVersion);
            wfRun.status = "interrupted";
            wfRun.finishedAt = new Date().toISOString();
            markDependentsSkipped(wfRun.steps, version.edges, nodeId);
            if (hostRun) {
              emit(state, runId, { type: "error", message: step.error });
              setStatus(state, hostRun, "interrupted");
            }
            await save();
            break;
          }
          step.status = "waiting_approval";
          step.approvalId = staged.id;
          step.connectionId = active.id;
          step.destination = resolved.destination;
          step.payloadHash = staged.payloadHash;
          step.targetNodeId = targetNode.id;
          step.input = resolved.payload;
          state.approvals.push({ id: staged.id, runId, summary: staged.summary, preview, status: "pending" });
          emit(state, runId, { type: "approval", approval: { id: staged.id, runId, summary: staged.summary, preview, status: "pending" } });
          parkForApproval(wfRun, deadline);
          if (hostRun) setStatus(state, hostRun, "waiting");
          await save();
          break;
        } catch (error) {
          step.status = error instanceof ProviderError && error.status === 409 ? "stale" : "failed";
          step.error = targetNode.label + ": " + (error instanceof ProviderError ? error.message : "Could not stage approval.");
          wfRun.status = step.status === "stale" ? "interrupted" : "failed";
          markDependentsSkipped(wfRun.steps, version.edges, nodeId);
          await save();
          break;
        }
      }

      // Non-write standalone approval checkpoint (no downstream mutating capability).
      const approvalId = randomUUID();
      step.status = "waiting_approval";
      step.approvalId = approvalId;
      state.approvals.push({ id: approvalId, runId, summary: `Approve workflow step: ${node.label}`, preview: summaryText, status: "pending" });
      emit(state, runId, { type: "approval", approval: { id: approvalId, runId, summary: `Approve workflow step: ${node.label}`, preview: summaryText, status: "pending" } });
      parkForApproval(wfRun, deadline);
      if (hostRun) setStatus(state, hostRun, "waiting");
      await save();
      break;
    }

    if (node.kind === "action" && node.app && node.capability) {
      // Defense-in-depth: never dispatch any mutating capability without a bound approval decision.
      if (CAPABILITY_BY_ID.get(node.capability)?.requiresApproval) {
        step.status = "failed";
        step.error = `Mutating action "${node.label}" requires an explicit approval decision before dispatch.`;
        wfRun.status = "failed";
        markDependentsSkipped(wfRun.steps, version.edges, nodeId);
        await save();
        break;
      }
      if (!connections) {
        step.status = "failed";
        step.error = "Connected apps are not configured on the server.";
        wfRun.status = "failed";
        markDependentsSkipped(wfRun.steps, version.edges, nodeId);
        await save();
        break;
      }
      try {
        // Resolve dynamic typed inputs (timezone day window for Calendar; upstream query/events for Drive).
        const actionArgs = resolveWorkflowConfig(node, stepMap);
        if (node.capability === "calendar.list" && (!actionArgs.timeMin || !actionArgs.timeMax)) {
          Object.assign(actionArgs, dayWindowInTimezone(version.timezone ?? "UTC"));
        }
        if (node.capability === "drive.search" && !String(actionArgs.query ?? "").trim()) {
          if (typeof inputObj.query === "string" && inputObj.query.trim()) {
            actionArgs.query = inputObj.query.trim().slice(0, 200);
          } else if (Array.isArray(inputObj.events) && inputObj.events.length > 0) {
            const first = inputObj.events[0] as { summary?: unknown } | undefined;
            if (first?.summary && typeof first.summary === "string") {
              actionArgs.query = first.summary.trim().slice(0, 200);
            }
          }
        }
        if (node.capability === "photos.get_selection" && !String(actionArgs.sessionId ?? "").trim() && typeof inputObj.sessionId === "string" && inputObj.sessionId.trim()) {
          actionArgs.sessionId = inputObj.sessionId.trim();
        }
        step.input = actionArgs;
        // Bounded exponential backoff (with Retry-After and jitter) for safe read-only steps on 429/503.
        const runReadWithRetry = async (args: Record<string, unknown>): Promise<unknown> => {
          let value: unknown;
          let lastErr: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (state.runs.find((r) => r.id === runId)?.status === "cancelled") break;
            if (Date.now() > deadline) throw new ProviderError(408, "Workflow runtime limit exceeded.");
            try {
              value = await executeCapability(connections, ownerId, node.app!, node.capability!, args);
              lastErr = undefined;
              break;
            } catch (err) {
              lastErr = err;
              const retryable = err instanceof ProviderError && (err.status === 429 || err.status === 503);
              if (!retryable || attempt === 2) break;
              const expBackoff = Math.max(100, Math.round(250 * 2 ** attempt * (0.5 + random() * 0.5)));
              const delayMs = err.retryAfterMs !== undefined && err.retryAfterMs > 0
                ? Math.min(err.retryAfterMs, 30_000)
                : expBackoff;
              if (Date.now() + delayMs > deadline) break;
              await sleep(delayMs);
              if (state.runs.find((r) => r.id === runId)?.status === "cancelled") break;
            }
          }
          if (lastErr !== undefined) throw lastErr;
          return value;
        };

        let result: unknown;
        // Bounded fan-out (top 10 recent repos) when github.repos.list feeds issues/pulls without a static repo.
        const upstreamRepos = Array.isArray(inputObj.repos)
          ? inputObj.repos
          : inputObj.items && typeof inputObj.items === "object" && "repos" in inputObj.items && Array.isArray((inputObj.items as { repos?: unknown[] }).repos)
            ? (inputObj.items as { repos: unknown[] }).repos
            : undefined;
        if ((node.capability === "github.issues.list" || node.capability === "github.pulls.list") &&
            !String(actionArgs.repo ?? "").trim() && upstreamRepos) {
          const repoNames = upstreamRepos
            .map((item) => item && typeof item === "object" && "full_name" in item ? String((item as { full_name?: unknown }).full_name ?? "").trim() : "")
            .filter(Boolean)
            .slice(0, 10);
          const collected: unknown[] = [];
          for (const repoName of repoNames) {
            if (state.runs.find((r) => r.id === runId)?.status === "cancelled") break;
            const part = await runReadWithRetry({ ...actionArgs, repo: repoName }) as Record<string, unknown> | undefined;
            const key = node.capability === "github.pulls.list" ? "pulls" : "issues";
            const items = Array.isArray(part?.[key]) ? part![key] as unknown[] : [];
            for (const entry of items) {
              collected.push(entry && typeof entry === "object" ? { repo: repoName, ...(entry as Record<string, unknown>) } : entry);
            }
          }
          result = node.capability === "github.pulls.list"
            ? { reposChecked: repoNames, pulls: collected }
            : { reposChecked: repoNames, issues: collected };
        } else {
          result = await runReadWithRetry(actionArgs);
        }
        if (state.runs.find((r) => r.id === runId)?.status === "cancelled") {
          step.status = "skipped";
          wfRun.status = "cancelled";
          wfRun.finishedAt = new Date().toISOString();
          await save();
          break;
        }
        step.output = result;
        step.status = "completed";
        step.finishedAt = new Date().toISOString();
        await save();
      } catch (error) {
        step.status = "failed";
        step.error = node.label + ": " + (error instanceof ProviderError ? error.message : "Step execution failed.");
        step.finishedAt = new Date().toISOString();
        markDependentsSkipped(wfRun.steps, version.edges, nodeId);
        if (isReadOnlyWorkflow(version)) {
          await save();
          continue;
        }
        wfRun.status = "failed";
        await save();
        break;
      }
    }
  }

  if (wfRun.status === "running") {
    wfRun.status = wfRun.steps.some(s => s.status === "failed") ? "failed" : "completed";
    wfRun.finishedAt = new Date().toISOString();
  }
  emit(state, runId, { type: "workflow", workflow: await hydrateConnections(snapshotFor(state, workflow, version.version), connections, ownerId) });
  await save();
  return wfRun;
}

/** Human response time has a separate budget. Never grant extra execution time on resume. */
function parkForApproval(run: WorkflowRun, deadline: number) {
  run.approvalStartedAt = Date.now();
  run.deadlineAt = new Date(deadline).toISOString();
  run.status = "waiting";
}

/** Older checkpoints retain their original deadline after an upgrade. */
export function approvalDeadlineAt(run: WorkflowRun) {
  return run.approvalStartedAt === undefined ? resolveRunDeadline(run, 60_000) : run.approvalStartedAt + 15 * 60_000;
}

/** Release blocked chat turns when nobody responds, without ever dispatching a write. */
export async function expireWorkflowApprovals(state: OwnerState, connections: ConnectionService | undefined, ownerId: string, deciding: Record<string, true>) {
  for (const run of state.workflowRuns ?? []) {
    if (run.status !== "waiting" || deciding[run.runId] || approvalDeadlineAt(run) > Date.now()) continue;
    const host = state.runs.find(item => item.id === run.runId);
    const gate = run.steps.find(s => s.status === "waiting_approval");
    if (!gate || !host || host.status !== "waiting") continue;
    const approval = state.approvals.find(a => a.id === gate.approvalId && a.runId === host.id);
    gate.status = "failed";
    gate.error = "Workflow approval expired. Run the workflow again to request approval.";
    run.status = "failed";
    run.finishedAt = gate.finishedAt = new Date().toISOString();
    for (const step of run.steps) if (step.status === "pending") step.status = "skipped";
    if (approval) {
      approval.status = "stale";
      emit(state, host.id, {type:"approval", approval:{...approval}});
    }
    emit(state, host.id, {type:"error", message:gate.error});
    setStatus(state, host, "failed");
    const snapshot = getWorkflow(state, host.botId, run.workflowId, run.version);
    if (snapshot) emit(state, host.id, {type:"workflow", workflow:snapshot});
    if (approval) await connections?.markApprovalStale(ownerId, approval.id, host.id).catch(() => {});
  }
}

/** Preserve the original run deadline across async waits and runner restarts. */
function resolveRunDeadline(wfRun: WorkflowRun, fallbackMs: number): number {
  if (wfRun.deadlineAt) {
    const parsed = Date.parse(wfRun.deadlineAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  const created = Date.parse(wfRun.createdAt);
  return Number.isFinite(created) ? created + fallbackMs : Date.now() + fallbackMs;
}

/** Execute a validated workflow DAG in dependency order, persisting every step before releasing dependents. */
export async function executeWorkflowRun(params: {
  state: OwnerState;
  connections: ConnectionService | undefined;
  ownerId: string;
  botId: string;
  runId: string;
  workflowId: string;
  versionNumber?: number;
  occurrenceId: string;
  save(): Promise<void>;
  maxRuntimeMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}): Promise<WorkflowRun> {
  const { state, connections, ownerId, botId, runId, workflowId, occurrenceId, save, maxRuntimeMs = 60_000, sleep, random } = params;
  ensureWorkflowState(state);
  const workflow = state.workflows!.find((item) => item.id === workflowId && item.botId === botId);
  if (!workflow) throw new WorkflowConflictError(404, "Workflow not found");
  const version = (state.workflowVersions![workflowId] ?? []).find((v) => v.version === (params.versionNumber ?? workflow.currentVersion));
  if (!version) throw new WorkflowConflictError(404, "Workflow version not found");

  // Always revalidate persisted versions before admitting or resuming execution.
  const check = validateWorkflowGraph(version);
  if (!check.ok) throw new WorkflowConflictError(400, check.errors.join(" "));

  // Reuse an existing run for the exact same occurrenceId to prevent duplicate execution.
  // Resume only safe in-progress checkpoints; never replay terminal, waiting, or uncertain writes.
  const existing = state.workflowRuns!.find((r) => r.workflowId === workflowId && r.version === version.version && r.occurrenceId === occurrenceId);
  if (existing) {
    if (existing.status !== "running") return existing;
    if (existing.steps.some((step) => step.status === "uncertain")) {
      existing.status = "interrupted";
      const hostRun = state.runs.find((r) => r.id === existing.runId);
      if (hostRun) {
        emit(state, hostRun.id, { type: "error", code: "interrupted", message: "Workflow paused for reconciliation because a write outcome is uncertain." });
        setStatus(state, hostRun, "interrupted");
      }
      await save();
      return existing;
    }
    for (const step of existing.steps) {
      if (step.status !== "running") continue;
      const node = version.nodes.find((n) => n.id === step.nodeId);
      const isWrite = Boolean(node?.capability && CAPABILITY_BY_ID.get(node.capability)?.requiresApproval);
      if (isWrite) {
        step.status = "uncertain";
        existing.status = "interrupted";
        const hostRun = state.runs.find((r) => r.id === existing.runId);
        if (hostRun) {
          emit(state, hostRun.id, { type: "error", code: "interrupted", message: "Workflow paused for reconciliation because a write step was interrupted." });
          setStatus(state, hostRun, "interrupted");
        }
        await save();
        return existing;
      }
      if (step.attempt >= 3) {
        step.status = "failed";
        step.error = "Step exceeded retry limit during recovery.";
        existing.status = "failed";
        markDependentsSkipped(existing.steps, version.edges, step.nodeId);
        const hostRun = state.runs.find((r) => r.id === existing.runId);
        if (hostRun) {
          emit(state, hostRun.id, { type: "error", code: "provider_error", message: step.error });
          setStatus(state, hostRun, "failed");
        }
        await save();
        return existing;
      }
      step.status = "pending";
    }
    await save();
    return advanceWorkflowSteps({
      state,
      workflow,
      version,
      wfRun: existing,
      order: check.order,
      connections,
      ownerId,
      botId,
      runId: existing.runId,
      save,
      deadline: resolveRunDeadline(existing, maxRuntimeMs),
      sleep,
      random,
    });
  }

  const nowMs = Date.now();
  const wfRun: WorkflowRun = {
    id: randomUUID(),
    workflowId,
    version: version.version,
    botId,
    runId,
    occurrenceId,
    status: "running",
    steps: check.order.map((nodeId) => {
      const node = version.nodes.find((n) => n.id === nodeId)!;
      return {
        nodeId,
        label: node.label,
        status: "pending",
        attempt: 0,
        idempotencyKey: `${occurrenceId}:${workflowId}:v${version.version}:${nodeId}`,
      };
    }),
    createdAt: new Date(nowMs).toISOString(),
    deadlineAt: new Date(nowMs + maxRuntimeMs).toISOString(),
  };
  state.workflowRuns!.push(wfRun);
  workflow.lastRunId = wfRun.id;
  await save();

  return advanceWorkflowSteps({
    state,
    workflow,
    version,
    wfRun,
    order: check.order,
    connections,
    ownerId,
    botId,
    runId,
    save,
    deadline: resolveRunDeadline(wfRun, maxRuntimeMs),
    sleep,
    random,
  });
}

/** Resolve a paused workflow approval gate, executing only its bound write on approve. */
export async function decideWorkflowGate(params: {
  state: OwnerState;
  connections: ConnectionService | undefined;
  ownerId: string;
  botId: string;
  workflowId: string;
  workflowRunId: string;
  approvalId: string;
  approved: boolean;
  save(): Promise<void>;
  maxRuntimeMs?: number;
}): Promise<{ status: StepRun["status"]; workflowRun: WorkflowRun } | null> {
  const { state, connections, ownerId, botId, workflowId, workflowRunId, approvalId, approved, save, maxRuntimeMs = 60_000 } = params;
  ensureWorkflowState(state);
  const wf = state.workflows!.find((w) => w.id === workflowId && w.botId === botId);
  const wfRun = state.workflowRuns!.find((r) => r.id === workflowRunId && r.workflowId === workflowId && r.botId === botId);
  if (!wf || !wfRun || wfRun.status !== "waiting") return null;
  const gate = wfRun.steps.find((s) => s.approvalId === approvalId && s.status === "waiting_approval");
  const version = (state.workflowVersions![workflowId] ?? []).find((v) => v.version === wfRun.version);
  const approval = state.approvals.find((a) => a.id === approvalId && a.runId === wfRun.runId);
  const hostRun = state.runs.find((r) => r.id === wfRun.runId);
  if (!gate || !version || !approval || approval.status !== "pending") return null;

  const check = validateWorkflowGraph(version);
  if (!check.ok) throw new WorkflowConflictError(400, check.errors.join(" "));
  const nodeMap = new Map(version.nodes.map((n) => [n.id, n]));
  const targetStep = gate.targetNodeId ? wfRun.steps.find((s) => s.nodeId === gate.targetNodeId) : undefined;
  const targetNode = gate.targetNodeId ? nodeMap.get(gate.targetNodeId) : undefined;

  if (!approved || hostRun?.status === "cancelled") {
    gate.status = "denied";
    gate.finishedAt = new Date().toISOString();
    approval.status = "denied";
    if (connections && gate.connectionId) {
      await connections.respondApproval(ownerId, approvalId, "deny", wfRun.runId).catch(() => {});
    }
    markDependentsSkipped(wfRun.steps, version.edges, gate.nodeId);
    emit(state, wfRun.runId, { type: "approval", approval: { ...approval } });
    emit(state, wfRun.runId, { type: "text", text: "Workflow step denied; downstream write skipped with zero posts." });
    if (hostRun?.status === "cancelled") {
      wfRun.status = "cancelled";
      wfRun.finishedAt = new Date().toISOString();
      emit(state, wfRun.runId, { type: "workflow", workflow: await hydrateConnections(snapshotFor(state, wf, wfRun.version), connections, ownerId) });
      await save();
      return { status: "denied", workflowRun: wfRun };
    }
    // Keep advancing independent sibling branches (e.g., gate2/gate3 in multi-write DAGs).
    const hasPending = wfRun.steps.some((step) => step.status === "pending");
    if (hasPending) {
      const nextDeadline = resolveRunDeadline(wfRun, maxRuntimeMs) + Math.max(0, Date.now() - (wfRun.approvalStartedAt ?? Date.now()));
      wfRun.deadlineAt = new Date(nextDeadline).toISOString();
      delete wfRun.approvalStartedAt;
      wfRun.status = "running";
      if (hostRun) setStatus(state, hostRun, "running");
      await save();
      const updated = await advanceWorkflowSteps({
        state,
        workflow: wf,
        version,
        wfRun,
        order: check.order,
        connections,
        ownerId,
        botId,
        runId: wfRun.runId,
        save,
        deadline: nextDeadline,
      });
      if (hostRun && updated.status !== "waiting") {
        if (updated.status === "completed") setStatus(state, hostRun, "completed");
        else if (updated.status === "cancelled") setStatus(state, hostRun, "cancelled");
        else if (updated.status === "failed") setStatus(state, hostRun, "failed");
        else setStatus(state, hostRun, "interrupted");
        await save();
      }
      return { status: "denied", workflowRun: updated };
    }
    wfRun.status = "completed";
    wfRun.finishedAt = new Date().toISOString();
    if (hostRun) setStatus(state, hostRun, "completed");
    emit(state, wfRun.runId, { type: "workflow", workflow: await hydrateConnections(snapshotFor(state, wf, wfRun.version), connections, ownerId) });
    await save();
    return { status: "denied", workflowRun: wfRun };
  }

  // Bound mutating write target: execute strictly through ConnectionService.respondApproval.
  const failGate = async (
    status: "stale" | "uncertain" | "failed",
    message: string,
    skipFrom: string,
  ): Promise<{ status: StepRun["status"]; workflowRun: WorkflowRun }> => {
    const runStatus = status === "failed" ? "failed" : "interrupted";
    gate.status = status;
    gate.error = message;
    if (targetStep) targetStep.status = status;
    approval.status = status === "failed" ? "stale" : status;
    wfRun.status = runStatus;
    wfRun.finishedAt = new Date().toISOString();
    markDependentsSkipped(wfRun.steps, version.edges, skipFrom);
    emit(state, wfRun.runId, { type: "approval", approval: { ...approval } });
    emit(state, wfRun.runId, { type: "error", message });
    if (hostRun) setStatus(state, hostRun, runStatus);
    emit(state, wfRun.runId, { type: "workflow", workflow: await hydrateConnections(snapshotFor(state, wf, wfRun.version), connections, ownerId) });
    await save();
    return { status, workflowRun: wfRun };
  };

  // Pausing a watch ends its activation. A later resume must not authorize an older issue.
  const staleReason = () => {
    if (wf.currentVersion !== wfRun.version) return staleVersionMessage(wf.currentVersion);
    if (!version.nodes.some(isIssueTrigger)) return;
    const issue = state.workflowTriggers?.[wfRun.runId]?.issue;
    const watch = state.issueWatches?.[wf.id];
    if (wf.status !== "active" || !issue || !watch || watch.version !== wfRun.version ||
        Date.parse(issue.createdAt) <= watch.startedAt) {
      return "This issue belongs to a previous activation. No action was taken.";
    }
  };
  const stale = staleReason();
  if (stale) return failGate("stale", stale, gate.nodeId);
  const approvalDeadline = approvalDeadlineAt(wfRun);
  const now = Date.now();
  const runDeadline = resolveRunDeadline(wfRun, maxRuntimeMs) + Math.max(0, now - (wfRun.approvalStartedAt ?? now));
  if (now >= approvalDeadline || now >= runDeadline) {
    if (connections) await connections.markApprovalStale(ownerId, approvalId, wfRun.runId).catch(() => {});
    return failGate("failed", "Workflow expired before approval could execute.", gate.nodeId);
  }

  const resumeClock = () => {
    wfRun.deadlineAt = new Date(runDeadline).toISOString();
    delete wfRun.approvalStartedAt;
  };
  if (targetNode && targetStep && targetNode.app && targetNode.capability) {
    if (!connections || !gate.connectionId || !gate.payloadHash || !gate.destination) {
      return failGate("stale", "Approval binding is incomplete or provider is unavailable.", gate.nodeId);
    }

    // Ensure the account still matches the exact connection identity approved by the user.
    const active = (await connections.list(ownerId, targetNode.app)).find((item) => item.id === gate.connectionId && item.status === "connected");
    const changed = staleReason();
    if (changed) return failGate("stale", changed, gate.nodeId);
    if (Date.now() > runDeadline) {
      return failGate("failed", "Workflow expired while validating account status.", gate.nodeId);
    }
    if (!active) {
      return failGate("stale", `${targetNode.app} connection changed or was revoked. Reconnect and request fresh approval.`, gate.nodeId);
    }

    const payload = (gate.input ?? {}) as Record<string, unknown>;
    resumeClock();
    targetStep.startedAt = new Date().toISOString();
    targetStep.input = payload;
    targetStep.attempt += 1;
    targetStep.status = "uncertain";
    wfRun.status = "running";
    if (hostRun) setStatus(state, hostRun, "running");
    await save();

    let adapterResult: unknown;
    let executed = false;
    let blockReason: "stale" | "expired" | undefined;
    let decision: Awaited<ReturnType<typeof connections.respondApproval>>;
    try {
      decision = await connections.respondApproval(
        ownerId,
        approvalId,
        "approve",
        wfRun.runId,
        async (stored, account) => {
          executed = true;
          adapterResult = await invokeAdapter(connections, ownerId, account, stored.capability, payload);
          return adapterResult;
        },
        {
          connectionId: gate.connectionId,
          payloadHash: gate.payloadHash,
          destination: gate.destination,
          capability: targetNode.capability,
          binding: {
            botId,
            occurrenceId: wfRun.occurrenceId,
            workflowId,
            workflowVersion: wfRun.version,
            nodeId: targetNode.id,
          },
        },
        () => {
          if (staleReason()) blockReason = "stale";
          else if (Date.now() > runDeadline) blockReason = "expired";
          return blockReason;
        },
      );
    } catch (error) {
      if (error instanceof ProviderError && error.status === 400) {
        return failGate("failed", error.message, targetNode.id);
      }
      throw error;
    }

    if (blockReason === "expired") {
      return failGate("failed", "Workflow expired immediately before provider dispatch.", targetNode.id);
    }
    if (blockReason === "stale") {
      return failGate("stale", staleReason() ?? "Workflow changed before dispatch.", targetNode.id);
    }

    approval.status = decision.status;
    emit(state, wfRun.runId, { type: "approval", approval: { ...approval } });

    if (decision.status === "approved") {
      gate.status = "completed";
      gate.output = { approved: true };
      gate.finishedAt = new Date().toISOString();
      // Preserve the first concurrent caller's persisted result instead of clobbering with undefined.
      if (executed) targetStep.output = adapterResult;
      targetStep.status = "completed";
      targetStep.finishedAt = new Date().toISOString();
      await save();
    } else if (decision.status === "stale") {
      return failGate("stale", `${targetNode.app} approval is stale; reconnect and request fresh approval.`, targetNode.id);
    } else {
      return failGate("uncertain", "Write outcome uncertain; verify destination before retrying.", targetNode.id);
    }
  } else {
    resumeClock();
    gate.status = "completed";
    gate.output = { approved: true };
    gate.finishedAt = new Date().toISOString();
    approval.status = "approved";
    wfRun.status = "running";
    emit(state, wfRun.runId, { type: "approval", approval: { ...approval } });
    await save();
  }

  // Continue topological steps using the remaining run deadline.
  const updated = await advanceWorkflowSteps({
    state,
    workflow: wf,
    version,
    wfRun,
    order: check.order,
    connections,
    ownerId,
    botId,
    runId: wfRun.runId,
    save,
    deadline: runDeadline,
  });

  if (hostRun && updated.status !== "waiting") {
    if (updated.status === "completed") {
      const receipts = updated.steps.map(step => documentReceipt(nodeMap.get(step.nodeId)?.capability, step.output)).join("");
      emit(state, wfRun.runId, { type: "text", text: "Workflow completed." + receipts });
      setStatus(state, hostRun, "completed");
    } else if (updated.status === "cancelled") {
      setStatus(state, hostRun, "cancelled");
    } else if (updated.status === "failed") {
      const err = updated.steps.find((s) => s.error)?.error ?? "Workflow failed.";
      emit(state, wfRun.runId, { type: "error", code: "provider_error", message: err });
      setStatus(state, hostRun, "failed");
    } else {
      emit(state, wfRun.runId, { type: "text", text: "Workflow paused for reconciliation." });
      setStatus(state, hostRun, "interrupted");
    }
    await save();
  }
  return { status: gate.status, workflowRun: updated };
}
