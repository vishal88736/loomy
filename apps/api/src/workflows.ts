/** Owner-scoped visual workflow CRUD, natural-language planner, DAG executor, and schedule integration. */
import { randomUUID } from "node:crypto";
import type { AppId, CapabilityId, Workflow, WorkflowEdge, WorkflowNode, WorkflowRun, WorkflowSnapshot, WorkflowStatus, WorkflowVersion, StepRun } from "@loomy/contracts";
import { validateWorkflowGraph } from "@loomy/contracts/workflow";
import { describeSchedule, describeTimeZone } from "@loomy/contracts/schedule";
import { executeCapability, invokeAdapter, ProviderError, type ConnectionService } from "@loomy/providers";
import { emit, type OwnerState, setStatus, validateTimezone } from "./state.js";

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

function snapshotFor(state: OwnerState, workflow: Workflow, versionNumber?: number): WorkflowSnapshot {
  ensureWorkflowState(state);
  const versions = state.workflowVersions![workflow.id] ?? [];
  const version = versions.find((item) => item.version === (versionNumber ?? workflow.currentVersion)) ?? versions.at(-1)!;
  const latestRun = [...state.workflowRuns!]
    .reverse()
    .find((item) => item.workflowId === workflow.id);
  const check = validateWorkflowGraph(version);
  return {
    workflow: { ...workflow },
    version: { ...version, nodes: [...version.nodes], edges: [...version.edges] },
    ...(latestRun ? { latestRun: { ...latestRun, steps: latestRun.steps.map((s) => ({ ...s })) } } : {}),
    missingInputs: check.ok ? check.missingInputs : check.errors,
  };
}

/** Attach missing connection info using the owner's live connection status without mutating state. */
export async function hydrateConnections(snapshot: WorkflowSnapshot, connections: ConnectionService | undefined, ownerId: string): Promise<WorkflowSnapshot> {
  const needed = [...new Set(snapshot.version.nodes.map((n) => n.app).filter((a): a is AppId => Boolean(a)))];
  if (!connections) return { ...snapshot, missingConnections: needed };
  const list = await connections.list(ownerId);
  const connected = new Set(list.filter((c) => c.status === "connected").map((c) => c.app));
  return { ...snapshot, missingConnections: needed.filter((app) => !connected.has(app)) };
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
  return snapshotFor(state, wf, version);
}

export function createWorkflow(
  state: OwnerState,
  botId: string,
  input: Omit<WorkflowVersion, "version" | "createdAt"> & { status?: "draft" | "active" },
): WorkflowSnapshot | null {
  if (!state.bots.some((bot) => bot.id === botId)) return null;
  const requireInputs = input.status === "active";
  const validation = validateWorkflowGraph(input, { requireInputs });
  if (!validation.ok) throw new WorkflowConflictError(400, validation.errors.join(" "));
  if (input.timezone) validateTimezone(input.timezone);
  ensureWorkflowState(state);
  const now = new Date().toISOString();
  const id = randomUUID();
  const version: WorkflowVersion = {
    version: 1,
    name: input.name.trim().slice(0, 120) || "Untitled workflow",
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
  return snapshotFor(state, workflow);
}

export function updateWorkflow(
  state: OwnerState,
  botId: string,
  workflowId: string,
  expectedVersion: number,
  input: Omit<WorkflowVersion, "version" | "createdAt">,
): WorkflowSnapshot | null {
  ensureWorkflowState(state);
  const workflow = state.workflows!.find((item) => item.botId === botId && item.id === workflowId);
  if (!workflow) return null;
  if (workflow.currentVersion !== expectedVersion) {
    throw new WorkflowConflictError(409, `Workflow version mismatch (expected ${expectedVersion}, current ${workflow.currentVersion}).`);
  }
  const validation = validateWorkflowGraph(input, { requireInputs: workflow.status === "active" });
  if (!validation.ok) throw new WorkflowConflictError(400, validation.errors.join(" "));
  if (input.timezone) validateTimezone(input.timezone);
  const nextVersion = workflow.currentVersion + 1;
  const version: WorkflowVersion = {
    version: nextVersion,
    name: input.name.trim().slice(0, 120) || "Untitled workflow",
    ...(input.cron ? { cron: input.cron } : {}),
    ...(input.timezone ? { timezone: input.timezone } : {}),
    nodes: input.nodes,
    edges: input.edges,
    createdAt: new Date().toISOString(),
  };
  (state.workflowVersions![workflowId] ??= []).push(version);
  workflow.currentVersion = nextVersion;
  workflow.updatedAt = version.createdAt;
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
  workflow.updatedAt = new Date().toISOString();
  return snapshotFor(state, workflow);
}

const timeRe = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i;

function parseTime(text: string): { hour: number; minute: number } | undefined {
  const m = timeRe.exec(text);
  if (!m) return undefined;
  const rawHour = Number(m[1]);
  const minute = Number(m[2] ?? "0");
  const period = m[3].toLowerCase();
  if (rawHour < 1 || rawHour > 12 || minute > 59) return undefined;
  return { hour: (rawHour % 12) + (period === "pm" ? 12 : 0), minute };
}

function parseZone(text: string): string {
  if (/asia\/kolkata|india(?:n standard)?|\bist\b/i.test(text)) return "Asia/Kolkata";
  if (/\butc\b/i.test(text)) return "UTC";
  const match = /\b([A-Za-z_]+\/[A-Za-z_+-]+)\b/.exec(text);
  if (match) {
    try { validateTimezone(match[1]); return match[1]; } catch { /* ignore */ }
  }
  return "Asia/Kolkata";
}

function extractSlackChannel(text: string): string | undefined {
  const m = /\b([CGD][A-Z0-9]{4,32})\b/.exec(text);
  return m?.[1];
}

function extractNotionPage(text: string): string | undefined {
  const m = /\bpage\s+([A-Za-z0-9-]{8,64})\b/i.exec(text);
  return m?.[1];
}

function extractDriveQuery(text: string): string {
  const quoted = /["']([^"']{2,100})["']/.exec(text);
  if (quoted) return quoted[1];
  if (/meeting/i.test(text)) return "meeting notes";
  return "";
}

/** Deterministic planner translating the canonical workflow prompt and follow-up edits into validated graphs. */
export function planWorkflowFromChat(
  prompt: string,
  latest?: WorkflowSnapshot,
):
  | { kind: "create"; draft: Omit<WorkflowVersion, "version" | "createdAt">; reply: string }
  | { kind: "update"; workflowId: string; expectedVersion: number; draft: Omit<WorkflowVersion, "version" | "createdAt">; reply: string }
  | undefined {
  const text = prompt.trim();

  // Follow-up edit 1: "move this to 10 AM" / "change time to 10:30 AM"
  if (latest && /\b(?:move|change|reschedule)\b.*\bto\b/i.test(text) && timeRe.test(text)) {
    const t = parseTime(text);
    if (!t) return undefined;
    const prevCron = (latest.version.cron ?? "0 9 * * 1-5").split(/\s+/);
    const nextCron = `${t.minute} ${t.hour} ${prevCron[2] ?? "*"} ${prevCron[3] ?? "*"} ${prevCron[4] ?? "1-5"}`;
    const tz = latest.version.timezone ?? "Asia/Kolkata";
    const friendly = `${describeSchedule(nextCron)} (${describeTimeZone(tz)})`;
    const nodes = latest.version.nodes.map((node) =>
      node.kind === "trigger"
        ? { ...node, label: friendly, config: { ...node.config, cron: nextCron, timezone: tz } }
        : node,
    );
    return {
      kind: "update",
      workflowId: latest.workflow.id,
      expectedVersion: latest.workflow.currentVersion,
      draft: { name: latest.version.name, cron: nextCron, timezone: tz, nodes, edges: latest.version.edges },
      reply: `Updated workflow **${latest.version.name}** (v${latest.workflow.currentVersion + 1}) to run ${friendly}.`,
    };
  }

  // Follow-up edit 2: "replace Slack with a Notion page"
  if (latest && /\breplace\s+slack\s+with\b.*\bnotion\b/i.test(text)) {
    const pageId = extractNotionPage(text) ?? "demo-page-1";
    const nodes = latest.version.nodes.map((node) =>
      node.app === "slack"
        ? {
            ...node,
            label: "Notion page append",
            app: "notion" as const,
            capability: "notion.blocks.append" as const,
            config: { pageId },
          }
        : node,
    );
    const edges = latest.version.edges.map((edge) =>
      edge.to === nodes.find((n) => n.app === "notion")?.id
        ? { ...edge, toInput: "content" }
        : edge,
    );
    return {
      kind: "update",
      workflowId: latest.workflow.id,
      expectedVersion: latest.workflow.currentVersion,
      draft: { name: latest.version.name, cron: latest.version.cron, timezone: latest.version.timezone, nodes, edges },
      reply: `Replaced Slack with **Notion page append** (${pageId}) in **${latest.version.name}** (v${latest.workflow.currentVersion + 1}).`,
    };
  }

  // Creation: multi-app connected workflow (Calendar + Drive -> Summary -> Approval -> Slack/Notion)
  const hasCalendar = /\bcalendar\b|\bmeeting/i.test(text);
  const hasDrive = /\bdrive\b|\bfiles?\b/i.test(text);
  const hasOutput = /\bslack\b|\bnotion\b/i.test(text);
  if (hasCalendar && hasDrive && hasOutput) {
    const t = parseTime(text) ?? { hour: 9, minute: 0 };
    const weekdays = /weekday/i.test(text) ? "1-5" : "*";
    const cron = `${t.minute} ${t.hour} * * ${weekdays}`;
    const timezone = parseZone(text);
    const friendly = `${describeSchedule(cron)} (${describeTimeZone(timezone)})`;
    const query = extractDriveQuery(text);
    const useNotion = /\bnotion\b/i.test(text) && !/\bslack\b/i.test(text);
    const channel = extractSlackChannel(text);
    const pageId = extractNotionPage(text);

    const nodes: WorkflowNode[] = [
      { id: "trigger", kind: "trigger", label: friendly, config: { cron, timezone }, position: { x: 12, y: 100 } },
      { id: "calendar", kind: "action", label: "Calendar events", app: "google-calendar", capability: "calendar.list", config: {}, position: { x: 162, y: 24 } },
      { id: "drive", kind: "action", label: "Drive search", app: "google-drive", capability: "drive.search", config: query ? { query } : {}, position: { x: 162, y: 176 } },
      { id: "summary", kind: "summarize", label: "Summary", config: {}, position: { x: 316, y: 100 } },
      { id: "approval", kind: "approval", label: "Approval", config: {}, position: { x: 468, y: 100 } },
      useNotion
        ? { id: "output", kind: "action", label: "Notion page append", app: "notion", capability: "notion.blocks.append", config: pageId ? { pageId } : {}, position: { x: 620, y: 100 } }
        : { id: "output", kind: "action", label: "Slack post", app: "slack", capability: "slack.message.post", config: channel ? { channel } : {}, position: { x: 620, y: 100 } },
    ];
    const edges: WorkflowEdge[] = [
      { id: "e1", from: "trigger", fromOutput: "tick", to: "calendar", toInput: "trigger", dataType: "schedule" },
      { id: "e2", from: "trigger", fromOutput: "tick", to: "drive", toInput: "trigger", dataType: "schedule" },
      { id: "e3", from: "calendar", fromOutput: "events", to: "summary", toInput: "meetings", dataType: "events" },
      { id: "e4", from: "drive", fromOutput: "files", to: "summary", toInput: "files", dataType: "files" },
      { id: "e5", from: "summary", fromOutput: "text", to: "approval", toInput: "preview", dataType: "text" },
      { id: "e6", from: "approval", fromOutput: "approved", to: "output", toInput: "content", dataType: "approval" },
    ];
    const missing = validateWorkflowGraph({ nodes, edges, cron, timezone });
    const missingText = missing.ok && missing.missingInputs.length
      ? ` Before activation, provide: ${missing.missingInputs.join("; ")}.`
      : "";
    return {
      kind: "create",
      draft: { name: "Weekday meeting brief", cron, timezone, nodes, edges },
      reply: `Created workflow draft **Weekday meeting brief** (v1) scheduled for ${friendly}. Calendar events and Drive search both feed Summary, gated by Approval before ${useNotion ? "Notion" : "Slack"}.${missingText}`,
    };
  }
  return undefined;
}

function summarizeUpstream(upstream: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(upstream)) {
    if (value && typeof value === "object" && "events" in value && Array.isArray((value as { events: unknown[] }).events)) {
      const titles = (value as { events: { summary?: string }[] }).events.map((e) => e.summary ?? "Untitled").join(", ");
      parts.push(`Meetings (${key}): ${titles || "None"}`);
    } else if (value && typeof value === "object" && "files" in value && Array.isArray((value as { files: unknown[] }).files)) {
      const names = (value as { files: { name?: string }[] }).files.map((f) => f.name ?? "File").join(", ");
      parts.push(`Files (${key}): ${names || "None"}`);
    } else {
      parts.push(`${key}: ${JSON.stringify(value).slice(0, 300)}`);
    }
  }
  return parts.join("\n") || "No upstream items returned.";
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
}): Promise<WorkflowRun> {
  const { state, connections, ownerId, botId, runId, workflowId, occurrenceId, save, maxRuntimeMs = 60_000 } = params;
  ensureWorkflowState(state);
  const workflow = state.workflows!.find((item) => item.id === workflowId && item.botId === botId);
  if (!workflow) throw new WorkflowConflictError(404, "Workflow not found");
  const version = (state.workflowVersions![workflowId] ?? []).find((v) => v.version === (params.versionNumber ?? workflow.currentVersion));
  if (!version) throw new WorkflowConflictError(404, "Workflow version not found");

  // Reuse an existing run for the exact same occurrenceId to prevent duplicate execution.
  const existing = state.workflowRuns!.find((r) => r.workflowId === workflowId && r.version === version.version && r.occurrenceId === occurrenceId);
  if (existing) return existing;

  const check = validateWorkflowGraph(version);
  if (!check.ok) throw new WorkflowConflictError(400, check.errors.join(" "));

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
    createdAt: new Date().toISOString(),
  };
  state.workflowRuns!.push(wfRun);
  workflow.lastRunId = wfRun.id;
  await save();

  const nodeMap = new Map(version.nodes.map((n) => [n.id, n]));
  const stepMap = new Map(wfRun.steps.map((s) => [s.nodeId, s]));
  const incomingEdges = new Map<string, WorkflowEdge[]>();
  for (const edge of version.edges) {
    const list = incomingEdges.get(edge.to) ?? [];
    list.push(edge);
    incomingEdges.set(edge.to, list);
  }

  const deadline = Date.now() + maxRuntimeMs;
  for (const nodeId of check.order) {
    const node = nodeMap.get(nodeId)!;
    const step = stepMap.get(nodeId)!;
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
      await save();
      break;
    }

    // Collect named upstream outputs into typed input object.
    const inputObj: Record<string, unknown> = {};
    for (const edge of deps) {
      inputObj[edge.toInput] = stepMap.get(edge.from)?.output;
    }
    step.input = inputObj;
    step.startedAt = new Date().toISOString();
    step.status = "running";
    step.attempt += 1;
    await save();

    if (node.kind === "trigger") {
      step.output = { occurrenceId, cron: version.cron, timezone: version.timezone };
      step.status = "completed";
      step.finishedAt = new Date().toISOString();
      await save();
      continue;
    }

    if (node.kind === "summarize") {
      step.output = { text: summarizeUpstream(inputObj) };
      step.status = "completed";
      step.finishedAt = new Date().toISOString();
      await save();
      continue;
    }

    if (node.kind === "approval") {
      // Stage downstream write approvals or emit a workflow approval gate pausing the branch cleanly.
      const preview = typeof (inputObj.preview as { text?: string } | undefined)?.text === "string"
        ? (inputObj.preview as { text: string }).text
        : summarizeUpstream(inputObj);
      const approvalId = randomUUID();
      step.status = "waiting_approval";
      step.approvalId = approvalId;
      state.approvals.push({ id: approvalId, runId, summary: `Approve workflow step: ${node.label}`, preview, status: "pending" });
      emit(state, runId, { type: "approval", approval: { id: approvalId, runId, summary: `Approve workflow step: ${node.label}`, preview, status: "pending" } });
      wfRun.status = "waiting";
      const hostRun = state.runs.find((r) => r.id === runId);
      if (hostRun) setStatus(state, hostRun, "waiting");
      await save();
      break;
    }

    if (node.kind === "action" && node.app && node.capability) {
      if (!connections) {
        step.status = "failed";
        step.error = "Connected apps are not configured on the server.";
        wfRun.status = "failed";
        await save();
        break;
      }
      try {
        const result = await executeCapability(connections, ownerId, node.app, node.capability, { ...node.config });
        step.output = result;
        step.status = "completed";
        step.finishedAt = new Date().toISOString();
        await save();
      } catch (error) {
        step.status = "failed";
        step.error = error instanceof ProviderError ? error.message : "Step execution failed.";
        step.finishedAt = new Date().toISOString();
        wfRun.status = "failed";
        for (const remaining of wfRun.steps) {
          if (remaining.status === "pending") remaining.status = "skipped";
        }
        await save();
        break;
      }
    }
  }

  if (wfRun.status === "running") {
    wfRun.status = "completed";
    wfRun.finishedAt = new Date().toISOString();
  }
  emit(state, runId, { type: "workflow", workflow: await hydrateConnections(snapshotFor(state, workflow, version.version), connections, ownerId) });
  await save();
  return wfRun;
}

/** Resolve a paused workflow approval gate, executing remaining downstream write nodes only on approve. */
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
}): Promise<{ status: StepRun["status"]; workflowRun: WorkflowRun } | null> {
  const { state, connections, ownerId, botId, workflowId, workflowRunId, approvalId, approved, save } = params;
  ensureWorkflowState(state);
  const wf = state.workflows!.find((w) => w.id === workflowId && w.botId === botId);
  const wfRun = state.workflowRuns!.find((r) => r.id === workflowRunId && r.workflowId === workflowId && r.botId === botId);
  if (!wf || !wfRun || wfRun.status !== "waiting") return null;
  const gate = wfRun.steps.find((s) => s.approvalId === approvalId && s.status === "waiting_approval");
  const version = (state.workflowVersions![workflowId] ?? []).find((v) => v.version === wfRun.version);
  const approval = state.approvals.find((a) => a.id === approvalId && a.runId === wfRun.runId);
  if (!gate || !version || !approval || approval.status !== "pending") return null;

  const nodeMap = new Map(version.nodes.map((n) => [n.id, n]));
  const stepMap = new Map(wfRun.steps.map((s) => [s.nodeId, s]));
  const incoming = new Map<string, WorkflowEdge[]>();
  for (const edge of version.edges) {
    const list = incoming.get(edge.to) ?? [];
    list.push(edge);
    incoming.set(edge.to, list);
  }

  if (!approved) {
    gate.status = "denied";
    gate.finishedAt = new Date().toISOString();
    approval.status = "denied";
    for (const step of wfRun.steps) {
      if (step.status === "pending") step.status = "skipped";
    }
    wfRun.status = "completed";
    wfRun.finishedAt = new Date().toISOString();
    emit(state, wfRun.runId, { type: "approval", approval: { ...approval } });
    emit(state, wfRun.runId, { type: "text", text: "Workflow step denied; downstream write skipped with zero posts." });
    const hostRun = state.runs.find((r) => r.id === wfRun.runId);
    if (hostRun) setStatus(state, hostRun, "completed");
    emit(state, wfRun.runId, { type: "workflow", workflow: await hydrateConnections(snapshotFor(state, wf, wfRun.version), connections, ownerId) });
    await save();
    return { status: "denied", workflowRun: wfRun };
  }

  gate.status = "completed";
  gate.output = { approved: true };
  gate.finishedAt = new Date().toISOString();
  approval.status = "approved";
  emit(state, wfRun.runId, { type: "approval", approval: { ...approval } });
  wfRun.status = "running";
  await save();

  const summaryText = typeof (gate.input as { preview?: { text?: string } } | undefined)?.preview?.text === "string"
    ? (gate.input as { preview: { text: string } }).preview.text
    : summarizeUpstream((gate.input as Record<string, unknown>) ?? {});

  for (const step of wfRun.steps) {
    if (step.status !== "pending") continue;
    const node = nodeMap.get(step.nodeId)!;
    const deps = incoming.get(step.nodeId) ?? [];
    if (deps.some((edge) => stepMap.get(edge.from)?.status !== "completed")) {
      step.status = "skipped";
      await save();
      continue;
    }
    if (node.kind === "action" && node.app && node.capability) {
      step.startedAt = new Date().toISOString();
      step.status = "running";
      step.attempt += 1;
      await save();
      if (!connections) {
        step.status = "failed";
        step.error = "Connected apps are not configured on the server.";
        wfRun.status = "failed";
        await save();
        break;
      }
      const list = await connections.list(ownerId, node.app);
      const active = list.find((c) => c.status === "connected");
      if (!active) {
        step.status = "stale";
        step.error = `${node.app} is disconnected. Reconnect before retrying.`;
        wfRun.status = "interrupted";
        await save();
        break;
      }
      const payload: Record<string, unknown> = node.capability === "slack.message.post"
        ? { ...node.config, text: summaryText }
        : node.capability === "notion.blocks.append"
          ? { ...node.config, text: summaryText }
          : { ...node.config };
      step.input = payload;
      try {
        // Persist uncertainty before the non-idempotent upstream call.
        step.status = "uncertain";
        await save();
        const result = await connections.runWithConnection(ownerId, active.id, (account) =>
          invokeAdapter(connections, ownerId, account, node.capability as CapabilityId, payload));
        step.output = result;
        step.status = "completed";
        step.finishedAt = new Date().toISOString();
        await save();
      } catch (error) {
        step.error = error instanceof ProviderError ? error.message : "Write outcome uncertain; verify destination before retrying.";
        wfRun.status = "interrupted";
        await save();
        break;
      }
    }
  }

  if (wfRun.status === "running") {
    wfRun.status = "completed";
    wfRun.finishedAt = new Date().toISOString();
  }
  const hostRun = state.runs.find((r) => r.id === wfRun.runId);
  if (hostRun) {
    emit(state, wfRun.runId, { type: "text", text: wfRun.status === "completed" ? "Workflow completed." : "Workflow paused for reconciliation." });
    setStatus(state, hostRun, wfRun.status === "completed" ? "completed" : "interrupted");
  }
  emit(state, wfRun.runId, { type: "workflow", workflow: await hydrateConnections(snapshotFor(state, wf, wfRun.version), connections, ownerId) });
  await save();
  return { status: gate.status, workflowRun: wfRun };
}
