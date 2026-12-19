/** Owner-scoped visual workflow CRUD, natural-language planner, DAG executor, and schedule integration. */
import { randomUUID } from "node:crypto";
import { CronExpressionParser } from "cron-parser";
import type { AppId, CapabilityId, Workflow, WorkflowEdge, WorkflowNode, WorkflowRun, WorkflowSnapshot, WorkflowStatus, WorkflowVersion, StepRun } from "@loomy/contracts";
import { validateWorkflowGraph } from "@loomy/contracts/workflow";
import { APP_BY_ID, CAPABILITY_BY_ID } from "@loomy/contracts/apps";
import { describeSchedule, describeTimeZone } from "@loomy/contracts/schedule";
import { executeCapability, invokeAdapter, ProviderError, type ConnectionService } from "@loomy/providers";
import { resolveOwnerConnection, stageBoundWrite, validateDestination } from "./tools.js";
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
    : await connections.list(ownerId);
  const connected = new Set(list.filter((c) => c.status === "connected").map((c) => c.app));
  return needed.filter((app) => !connected.has(app));
}

/** Attach missing connection info using cached state first so outages never block drafts or lists. */
export async function hydrateConnections(snapshot: WorkflowSnapshot, connections: ConnectionService | undefined, ownerId: string): Promise<WorkflowSnapshot> {
  return { ...snapshot, missingConnections: await missingAppsForNodes(snapshot.version.nodes, connections, ownerId, { cached: true }) };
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
  input: Omit<WorkflowVersion, "version" | "createdAt"> & { status?: "draft" | "active" },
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
  validateScheduleFields(input.cron, input.timezone);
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
  // Match paired double quotes or whitespace-delimited single quotes so apostrophes (e.g. "today's") are ignored.
  const quoted = /"([^"]{2,100})"|(?:^|\s)'([^']{2,100})'(?=\s|[.,;!?]|$)/.exec(text);
  return (quoted?.[1] ?? quoted?.[2] ?? "").trim();
}

/** Compute ISO UTC bounds for "today" in the given IANA timezone. */
export function dayWindowInTimezone(timeZone: string, now = new Date()): { timeMin: string; timeMax: string; timeZone: string } {
  const safeZone = (() => {
    try { validateTimezone(timeZone); return timeZone; } catch { return "UTC"; }
  })();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const localAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  const offsetMs = localAsUtc - now.getTime();
  const startUtc = new Date(Date.UTC(get("year"), get("month") - 1, get("day"), 0, 0, 0) - offsetMs);
  const endUtc = new Date(startUtc.getTime() + 86_400_000 - 1);
  return { timeMin: startUtc.toISOString(), timeMax: endUtc.toISOString(), timeZone: safeZone };
}

function extractPortValue(node: WorkflowNode | undefined, rawOutput: unknown, port: string): unknown {
  if (rawOutput === null || typeof rawOutput !== "object" || Array.isArray(rawOutput)) return rawOutput;
  const record = rawOutput as Record<string, unknown>;
  if (port in record) return record[port];
  if (node?.kind === "trigger" && port === "tick") return rawOutput;
  if (node?.kind === "approval" && port === "approved") return Boolean(record.approved);
  if (port === "result" || port === "items" || port === "input") return rawOutput;
  return undefined;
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
    const pageId = extractNotionPage(text);
    const nodes = latest.version.nodes.map((node) =>
      node.app === "slack"
        ? {
            ...node,
            label: "Notion page append",
            app: "notion" as const,
            capability: "notion.blocks.append" as const,
            config: pageId ? { pageId } : {},
          }
        : node,
    );
    const notionId = nodes.find((n) => n.app === "notion")?.id;
    const edges = latest.version.edges.map((edge) =>
      edge.to === notionId
        ? { ...edge, toInput: "content" }
        : edge,
    );
    const missingText = pageId ? "" : " Provide the target Notion page ID before activating or running.";
    return {
      kind: "update",
      workflowId: latest.workflow.id,
      expectedVersion: latest.workflow.currentVersion,
      draft: { name: latest.version.name, cron: latest.version.cron, timezone: latest.version.timezone, nodes, edges },
      reply: `Replaced Slack with **Notion page append**${pageId ? ` (${pageId})` : ""} in **${latest.version.name}** (v${latest.workflow.currentVersion + 1}).${missingText}`,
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

/** Single draft/save/hydrate/emit path shared by fixture chat turns and model workflow tools. */
export async function draftAndEmitWorkflow(params: {
  state: OwnerState;
  connections: ConnectionService | undefined;
  ownerId: string;
  botId: string;
  runId: string;
  prompt: string;
  save(): Promise<void>;
}): Promise<{ workflow: WorkflowSnapshot; reply: string } | null> {
  const { state, connections, ownerId, botId, runId, prompt, save } = params;
  const latest = listWorkflows(state, botId)?.at(-1);
  const plan = planWorkflowFromChat(prompt, latest);
  if (!plan) return null;
  const saved = plan.kind === "create"
    ? createWorkflow(state, botId, plan.draft)
    : updateWorkflow(state, botId, plan.workflowId, plan.expectedVersion, plan.draft);
  if (!saved) return null;
  const hydrated = await hydrateConnections(saved, connections, ownerId);
  emit(state, runId, { type: "workflow", workflow: hydrated });
  await save();
  return { workflow: hydrated, reply: plan.reply };
}

function summarizeUpstream(upstream: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(upstream)) {
    const events = Array.isArray(value) && (key === "meetings" || key === "events")
      ? value
      : value && typeof value === "object" && "events" in value && Array.isArray((value as { events: unknown[] }).events)
        ? (value as { events: unknown[] }).events
        : undefined;
    const files = Array.isArray(value) && key === "files"
      ? value
      : value && typeof value === "object" && "files" in value && Array.isArray((value as { files: unknown[] }).files)
        ? (value as { files: unknown[] }).files
        : undefined;
    if (events) {
      const titles = events.map((e) => (e && typeof e === "object" && "summary" in e ? String((e as { summary?: string }).summary ?? "Untitled") : "Untitled")).join(", ");
      parts.push(`Meetings (${key}): ${titles || "None"}`);
    } else if (files) {
      const names = files.map((f) => (f && typeof f === "object" && "name" in f ? String((f as { name?: string }).name ?? "File") : "File")).join(", ");
      parts.push(`Files (${key}): ${names || "None"}`);
    } else if (value !== undefined) {
      parts.push(`${key}: ${(JSON.stringify(value) ?? "").slice(0, 300)}`);
    }
  }
  return parts.join("\n") || "No upstream items returned.";
}

function resolveWriteRequest(node: WorkflowNode, summaryText: string): { destination: string; payload: Record<string, unknown> } {
  const cap = node.capability!;
  const app = node.app!;
  switch (cap) {
    case "slack.message.post": {
      const channel = validateDestination(app, String(node.config.channel ?? ""));
      return { destination: channel, payload: { ...node.config, channel, text: String(node.config.text ?? summaryText) } };
    }
    case "notion.blocks.append": {
      const pageId = validateDestination(app, String(node.config.pageId ?? ""));
      return { destination: pageId, payload: { ...node.config, pageId, text: String(node.config.text ?? summaryText) } };
    }
    case "gmail.draft.create":
      return { destination: "drafts", payload: { subject: String(node.config.subject ?? node.label), body: String(node.config.body ?? summaryText) } };
    case "github.issue.create": {
      const repo = validateDestination(app, String(node.config.repo ?? ""));
      return { destination: repo, payload: { ...node.config, repo, title: String(node.config.title ?? node.label), body: String(node.config.body ?? summaryText) } };
    }
    case "chat.message.create": {
      const spaceName = validateDestination(app, String(node.config.spaceName ?? ""));
      return { destination: spaceName, payload: { ...node.config, spaceName, text: String(node.config.text ?? summaryText) } };
    }
    case "docs.create":
      return { destination: "new", payload: { ...node.config, title: String(node.config.title ?? node.label) } };
    case "slides.create":
      return { destination: "new", payload: { ...node.config, title: String(node.config.title ?? node.label) } };
    case "meet.create":
      return { destination: "new", payload: { ...node.config } };
    case "sheets.append": {
      const spreadsheetId = validateDestination(app, String(node.config.spreadsheetId ?? ""));
      return { destination: spreadsheetId, payload: { ...node.config, spreadsheetId } };
    }
    case "tasks.create": {
      const taskListId = validateDestination(app, String(node.config.taskListId ?? "@default"));
      return { destination: taskListId, payload: { ...node.config, taskListId, title: String(node.config.title ?? node.label) } };
    }
    case "calendar.create": {
      const calendarId = validateDestination(app, String(node.config.calendarId ?? "primary"));
      return { destination: calendarId, payload: { ...node.config, calendarId, summary: String(node.config.summary ?? node.label) } };
    }
    default: {
      const rawDest = String(node.config.spreadsheetId ?? node.config.taskListId ?? node.config.calendarId ?? node.app ?? "default");
      const destination = validateDestination(app, rawDest === "google-calendar" ? "primary" : rawDest);
      return { destination, payload: { ...node.config } };
    }
  }
}

function formatApprovalPreview(app: AppId, destination: string, connectionId: string, payload: Record<string, unknown>) {
  const label = APP_BY_ID.get(app)?.displayName ?? app;
  const headerLines = [
    ...(typeof payload.subject === "string" && payload.subject ? [`Subject: ${payload.subject}`] : []),
    ...(typeof payload.title === "string" && payload.title ? [`Title: ${payload.title}`] : []),
  ];
  const content = typeof payload.text === "string"
    ? payload.text
    : typeof payload.body === "string"
      ? payload.body
      : JSON.stringify(payload);
  return [`App: ${label}`, `Account: ${connectionId}`, `Destination: ${destination}`, ...headerLines, "", content].join("\n");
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
}): Promise<WorkflowRun> {
  const { state, workflow, version, wfRun, order, connections, ownerId, botId, runId, save, deadline } = params;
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
      step.output = { occurrenceId: wfRun.occurrenceId, cron: version.cron, timezone: version.timezone };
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
      const targetEdge = (outgoingEdges.get(node.id) ?? []).find((edge) => {
        const target = nodeMap.get(edge.to);
        return target?.kind === "action" && target.capability && CAPABILITY_BY_ID.get(target.capability)?.requiresApproval;
      });
      const targetNode = targetEdge ? nodeMap.get(targetEdge.to) : undefined;
      const summaryText = typeof inputObj.preview === "string"
        ? inputObj.preview
        : typeof (inputObj.preview as { text?: string } | undefined)?.text === "string"
          ? (inputObj.preview as { text: string }).text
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
          const active = await resolveOwnerConnection(connections, ownerId, targetNode.app);
          const resolved = resolveWriteRequest(targetNode, summaryText);
          const operationId = `${wfRun.occurrenceId}:${wfRun.workflowId}:v${wfRun.version}:${targetNode.id}`;
          const preview = formatApprovalPreview(targetNode.app, resolved.destination, active.id, resolved.payload);
          const summary = `Approve ${targetNode.label} (${resolved.destination})`;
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
          step.status = "waiting_approval";
          step.approvalId = staged.id;
          step.connectionId = active.id;
          step.destination = resolved.destination;
          step.payloadHash = staged.payloadHash;
          step.targetNodeId = targetNode.id;
          step.input = resolved.payload;
          state.approvals.push({ id: staged.id, runId, summary: staged.summary, preview, status: "pending" });
          emit(state, runId, { type: "approval", approval: { id: staged.id, runId, summary: staged.summary, preview, status: "pending" } });
          wfRun.status = "waiting";
          if (hostRun) setStatus(state, hostRun, "waiting");
          await save();
          break;
        } catch (error) {
          step.status = error instanceof ProviderError && error.status === 409 ? "stale" : "failed";
          step.error = error instanceof ProviderError ? error.message : "Could not stage approval.";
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
      wfRun.status = "waiting";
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
        const actionArgs: Record<string, unknown> = { ...node.config };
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
        step.input = actionArgs;
        // Bounded retry for safe read-only steps on transient 429/503 responses.
        let result: unknown;
        let lastErr: unknown;
        for (let retry = 0; retry < 2; retry++) {
          if (state.runs.find((r) => r.id === runId)?.status === "cancelled") break;
          if (Date.now() > deadline) throw new ProviderError(408, "Workflow runtime limit exceeded.");
          try {
            result = await executeCapability(connections, ownerId, node.app, node.capability, actionArgs);
            lastErr = undefined;
            break;
          } catch (err) {
            lastErr = err;
            const retryable = err instanceof ProviderError && (err.status === 429 || err.status === 503);
            if (!retryable || retry === 1) break;
          }
        }
        if (lastErr !== undefined) throw lastErr;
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
        step.error = error instanceof ProviderError ? error.message : "Step execution failed.";
        step.finishedAt = new Date().toISOString();
        wfRun.status = "failed";
        markDependentsSkipped(wfRun.steps, version.edges, nodeId);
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
}): Promise<WorkflowRun> {
  const { state, connections, ownerId, botId, runId, workflowId, occurrenceId, save, maxRuntimeMs = 60_000 } = params;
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
    deadline: Date.now() + maxRuntimeMs,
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
    wfRun.status = hostRun?.status === "cancelled" ? "cancelled" : "completed";
    wfRun.finishedAt = new Date().toISOString();
    emit(state, wfRun.runId, { type: "approval", approval: { ...approval } });
    emit(state, wfRun.runId, { type: "text", text: "Workflow step denied; downstream write skipped with zero posts." });
    if (hostRun && hostRun.status !== "cancelled") setStatus(state, hostRun, "completed");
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

  // Enforce superseded-version check and the original run deadline before and after async validation.
  if (wf.currentVersion !== wfRun.version) {
    return failGate("stale", `Workflow was updated to v${wf.currentVersion}; request a fresh approval before running.`, gate.nodeId);
  }
  const runDeadline = resolveRunDeadline(wfRun, maxRuntimeMs);
  if (Date.now() > runDeadline) {
    return failGate("failed", "Workflow expired before approval could execute.", gate.nodeId);
  }

  if (targetNode && targetStep && targetNode.app && targetNode.capability) {
    if (!connections || !gate.connectionId || !gate.payloadHash || !gate.destination) {
      return failGate("stale", "Approval binding is incomplete or provider is unavailable.", gate.nodeId);
    }

    // Ensure the account still matches the exact connection identity approved by the user.
    const active = (await connections.list(ownerId, targetNode.app)).find((item) => item.id === gate.connectionId && item.status === "connected");
    if (wf.currentVersion !== wfRun.version) {
      return failGate("stale", `Workflow was updated to v${wf.currentVersion}; request a fresh approval before running.`, gate.nodeId);
    }
    if (Date.now() > runDeadline) {
      return failGate("failed", "Workflow expired while validating account status.", gate.nodeId);
    }
    if (!active) {
      return failGate("stale", `${targetNode.app} connection changed or was revoked. Reconnect and request fresh approval.`, gate.nodeId);
    }

    const payload = (gate.input ?? {}) as Record<string, unknown>;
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
    const decision = await connections.respondApproval(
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
        if (wf.currentVersion !== wfRun.version) blockReason = "stale";
        else if (Date.now() > runDeadline) blockReason = "expired";
        return blockReason;
      },
    );

    if (blockReason === "expired") {
      return failGate("failed", "Workflow expired immediately before provider dispatch.", targetNode.id);
    }
    if (blockReason === "stale") {
      return failGate("stale", `Workflow was updated to v${wf.currentVersion}; request a fresh approval before running.`, targetNode.id);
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
      emit(state, wfRun.runId, { type: "text", text: "Workflow completed." });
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
