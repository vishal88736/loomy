/** Convert model-selected catalog operations or arbitrary DAGs into typed drafts with per-write approval gates. */
import type { AppConnectionStatuses, CapabilityId, WorkflowDraftBody, WorkflowEdge, WorkflowNode, WorkflowNodeKind } from "@loomy/contracts";
import { CAPABILITY_BY_ID, isCapabilityId, isGitHubRepository, REAL_APPS } from "@loomy/contracts/apps";
import { describeSchedule } from "@loomy/contracts/schedule";
import { operationFields, operationOutputs, requiredOperationFields, outputReference, parseSheetRowValues, portsForNode, typesCompatible, validateWorkflowGraph } from "@loomy/contracts/workflow";

export type WorkflowRecipe = {
  name?: string;
  cron?: string;
  timezone?: string;
  githubRepository?: string;
  steps: { capability: string; inputs: { field: string; value: string }[] }[];
};

export type WorkflowGraphNodeInput = {
  id: string;
  kind: WorkflowNodeKind;
  label?: string;
  capability?: string;
  inputs?: { field: string; value: string }[];
  config?: Record<string, unknown>;
};

export type WorkflowGraphEdgeInput = {
  id?: string;
  from: string;
  to: string;
  fromOutput?: string;
  toInput?: string;
};

export type WorkflowGraphInput = {
  name?: string;
  cron?: string;
  timezone?: string;
  githubRepository?: string;
  nodes: WorkflowGraphNodeInput[];
  edges?: WorkflowGraphEdgeInput[];
};

const CAPABILITY_ALIASES: Readonly<Record<string, CapabilityId>> = {
  "gmail.send": "gmail.draft.create",
  "gmail.email.send": "gmail.draft.create",
  "gmail.reply": "gmail.draft.create",
  "gmail.message.send": "gmail.draft.create",
  "gmail.draft": "gmail.draft.create",
  "gmail.inbox.read": "gmail.read",
  "gmail.messages.list": "gmail.read",
  "gmail.list": "gmail.read",
  "gmail.draft.edit": "gmail.draft.update",
  "gmail.drafts.update": "gmail.draft.update",
  "google_drive.search": "drive.search",
  "google-drive.search": "drive.search",
  "drive.list": "drive.search",
  "drive.find": "drive.search",
  "google_drive.create": "drive.create",
  "google-drive.create": "drive.create",
  "google_drive.update": "drive.update",
  "google-drive.update": "drive.update",
  "drive.rename": "drive.update",
  "google_docs.read": "docs.read",
  "google-docs.read": "docs.read",
  "googledocs.read": "docs.read",
  "google_docs.create": "docs.create",
  "google-docs.create": "docs.create",
  "googledocs.create": "docs.create",
  "docs.new": "docs.create",
  "google_docs.update": "docs.update",
  "google-docs.update": "docs.update",
  "docs.append": "docs.update",
  "google_sheets.read": "sheets.read",
  "google-sheets.read": "sheets.read",
  "google_sheets.append": "sheets.append",
  "google-sheets.append": "sheets.append",
  "sheets.row.append": "sheets.append",
  "sheets.rows.append": "sheets.append",
  "google_sheets.update": "sheets.update",
  "google-sheets.update": "sheets.update",
  "sheets.cell.update": "sheets.update",
  "google_slides.read": "slides.read",
  "google-slides.read": "slides.read",
  "google_slides.create": "slides.create",
  "google-slides.create": "slides.create",
  "google_slides.update": "slides.update",
  "google-slides.update": "slides.update",
  "slides.replace": "slides.update",
  "google_calendar.list": "calendar.list",
  "google-calendar.list": "calendar.list",
  "calendar.events.list": "calendar.list",
  "calendar.read": "calendar.list",
  "google_calendar.create": "calendar.create",
  "google-calendar.create": "calendar.create",
  "calendar.event.create": "calendar.create",
  "calendar.events.create": "calendar.create",
  "google_calendar.update": "calendar.update",
  "google-calendar.update": "calendar.update",
  "calendar.event.update": "calendar.update",
  "calendar.rename": "calendar.update",
  "google_meet.create": "meet.create",
  "google-meet.create": "meet.create",
  "meet.space.create": "meet.create",
  "google_meet.read": "meet.read",
  "google-meet.read": "meet.read",
  "meet.space.get": "meet.read",
  "google_meet.update": "meet.update",
  "google-meet.update": "meet.update",
  "meet.space.update": "meet.update",
  "google_photos.pick": "photos.pick",
  "google-photos.pick": "photos.pick",
  "photos.picker.create": "photos.pick",
  "photos.select": "photos.pick",
  "google_photos.get_selection": "photos.get_selection",
  "google-photos.get_selection": "photos.get_selection",
  "photos.selection.get": "photos.get_selection",
  "photos.read": "photos.get_selection",
  "google_photos.albums.list": "photos.albums.list",
  "photos.album.list": "photos.albums.list",
  "google_photos.album.create": "photos.album.create",
  "google-photos.album.create": "photos.album.create",
  "photos.create_album": "photos.album.create",
  "google_photos.album.update": "photos.album.update",
  "google-photos.album.update": "photos.album.update",
  "photos.rename_album": "photos.album.update",
  "google_tasks.list": "tasks.list",
  "google-tasks.list": "tasks.list",
  "tasks.read": "tasks.list",
  "google_tasks.create": "tasks.create",
  "google-tasks.create": "tasks.create",
  "task.create": "tasks.create",
  "google_tasks.update": "tasks.update",
  "google-tasks.update": "tasks.update",
  "tasks.rename": "tasks.update",
  "google_contacts.search": "contacts.search",
  "google-contacts.search": "contacts.search",
  "contacts.list": "contacts.search",
  "contacts.find": "contacts.search",
  "google_contacts.create": "contacts.create",
  "google-contacts.create": "contacts.create",
  "contact.create": "contacts.create",
  "google_contacts.update": "contacts.update",
  "google-contacts.update": "contacts.update",
  "contacts.rename": "contacts.update",
  "google_forms.read": "forms.read",
  "google-forms.read": "forms.read",
  "forms.get": "forms.read",
  "google_forms.summarize": "forms.summarize",
  "google-forms.summarize": "forms.summarize",
  "forms.responses.summarize": "forms.summarize",
  "forms.responses.list": "forms.summarize",
  "google_forms.create": "forms.create",
  "google-forms.create": "forms.create",
  "form.create": "forms.create",
  "google_forms.update": "forms.update",
  "google-forms.update": "forms.update",
  "forms.rename": "forms.update",
  "google_chat.spaces.list": "chat.spaces.list",
  "google-chat.spaces.list": "chat.spaces.list",
  "chat.list_spaces": "chat.spaces.list",
  "google_chat.message.create": "chat.message.create",
  "google-chat.message.create": "chat.message.create",
  "chat.send": "chat.message.create",
  "chat.post": "chat.message.create",
  "google_chat.message.update": "chat.message.update",
  "google-chat.message.update": "chat.message.update",
  "chat.edit": "chat.message.update",
  "slack.read": "slack.thread.read",
  "slack.threads.read": "slack.thread.read",
  "slack.post": "slack.message.post",
  "slack.message.create": "slack.message.post",
  "slack.send": "slack.message.post",
  "slack.message.edit": "slack.message.update",
  "slack.edit": "slack.message.update",
  "github.prs.list": "github.pulls.list",
  "github.pr.list": "github.pulls.list",
  "github.pull_requests.list": "github.pulls.list",
  "github.pullrequests.list": "github.pulls.list",
  "github.list_pulls": "github.pulls.list",
  "github.repo.list": "github.repos.list",
  "github.repositories.list": "github.repos.list",
  "github.list_repos": "github.repos.list",
  "github.issue.list": "github.issues.list",
  "github.list_issues": "github.issues.list",
  "github.create_issue": "github.issue.create",
  "github.issues.create": "github.issue.create",
  "github.issues.update": "github.issue.update",
  "github.update_issue": "github.issue.update",
  "notion.search": "notion.pages.search",
  "notion.page.search": "notion.pages.search",
  "notion.pages.list": "notion.pages.search",
  "notion.append": "notion.blocks.append",
  "notion.block.append": "notion.blocks.append",
  "notion.page.append": "notion.blocks.append",
  "notion.block.edit": "notion.block.update",
  "notion.blocks.update": "notion.block.update",
};

/** Normalize obvious LLM capability aliases/typos onto canonical catalog slugs while leaving unknown slugs untouched. */
export function normalizeCapabilitySlug(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (isCapabilityId(key)) return key;
  return CAPABILITY_ALIASES[key] ?? raw.trim();
}

function generateWorkflowName(nodes: WorkflowNode[]): string {
  const readApps: string[] = [];
  const writeApps: string[] = [];
  for (const node of nodes) {
    if (node.kind !== "action" || !node.app || !node.capability) continue;
    const cap = CAPABILITY_BY_ID.get(node.capability);
    const label = REAL_APPS.find((app) => app.id === node.app)?.displayName ?? node.app;
    if (cap?.requiresApproval) {
      if (!writeApps.includes(label)) writeApps.push(label);
    } else if (!readApps.includes(label)) {
      readApps.push(label);
    }
  }
  const describeApps = (apps: string[]) => apps.length > 2 ? apps.length + " apps" : apps.join(" & ");
  const left = describeApps(readApps);
  const right = describeApps(writeApps);
  if (left && right) return `${left} → ${right}`.slice(0, 120);
  if (left) return readApps.length > 2 ? "Digest from " + left : `${left} Workflow`.slice(0, 120);
  if (right) return `${right} Workflow`.slice(0, 120);
  return "Automated Workflow";
}

export type WorkflowBuildInput = WorkflowRecipe | WorkflowGraphInput;

export type CompiledWorkflowResult =
  | { ok: true; draft: WorkflowDraftBody; missingInputs: string[]; order: string[] }
  | { ok: false; errors: string[] };

/** Normalize a few common LLM/UI parameter aliases onto the exact adapter field names. */
export function normalizeCapabilityConfig(capability: CapabilityId, raw: Record<string, unknown>): Record<string, unknown> {
  const config: Record<string, unknown> = { ...raw };
  if (capability === "chat.message.create") {
    const space = config.spaceName ?? config.space ?? config.spaceId;
    if (typeof space === "string" && space.trim()) config.spaceName = space.trim();
    delete config.space;
    delete config.spaceId;
  }
  if (capability === "chat.message.update") {
    const space = config.space ?? config.spaceName ?? config.spaceId;
    if (typeof space === "string" && space.trim()) config.space = space.trim();
    delete config.spaceName;
    delete config.spaceId;
  }
  if (capability === "slides.update") {
    if (config.find === undefined && typeof config.findText === "string") config.find = config.findText;
    if (config.replacement === undefined && typeof config.replaceText === "string") config.replacement = config.replaceText;
    delete config.findText;
    delete config.replaceText;
  }
  if (capability === "contacts.create" || capability === "contacts.update") {
    if (capability === "contacts.update" && config.personId === undefined && typeof config.resourceName === "string") {
      config.personId = config.resourceName.trim().replace(/^people\//, "");
    }
    delete config.resourceName;
    if (typeof config.name === "string" && config.name.trim()) {
      const parts = config.name.trim().split(/\s+/);
      if (!String(config.givenName ?? "").trim()) config.givenName = parts[0];
      if (!String(config.familyName ?? "").trim()) config.familyName = parts.slice(1).join(" ") || parts[0];
    }
    delete config.name;
  }
  if (capability === "sheets.append" && typeof config.values === "string") {
    config.values = parseSheetRowValues(config.values);
  }
  return config;
}

/** Project the catalog for a model without provider accounts, tokens or user data. */
export function workflowCatalog(statuses?: AppConnectionStatuses) {
  return REAL_APPS.map(app => ({
    id: app.id, name: app.displayName,
    status: statuses?.[app.id] ?? "disconnected",
    workspaceOnly: app.workspaceOnly ?? false,
    limitations: app.limitations,
    operations: app.capabilities.map(cap => ({
      id: cap.id, description: cap.description, kind: cap.kind, approval: cap.requiresApproval,
      interactive: cap.interactive ?? false,
      fields: operationFields(cap.id), required: requiredOperationFields(cap.id),
      outputs: operationOutputs[cap.id],
    })),
  }));
}

/** Keep all operations visible on every turn. The lookup tool includes the full field and result details. */
export function formatCapabilityRegistry(statuses?: AppConnectionStatuses, compact = false): string {
  const lines = [
    "App catalog. Each operation lists inputs (* required unless supplied upstream). Writes need approval. Disconnected apps are available for drafts.",
  ];
  for (const app of workflowCatalog(statuses)) {
    const ops = app.operations.map(op => {
      const fields = op.fields.map(field => field + (op.required.includes(field) ? "*" : "")).join(",");
      const signature = op.id + "(" + fields + ") [" + op.kind + (op.interactive ? ", interactive" : "") + "]";
      return compact ? signature : signature + " " + op.description;
    });
    lines.push("- " + app.name + " (" + app.id + ") [" + app.status + (app.workspaceOnly ? ", workspace-only" : "") + "] " + ops.join(" | "));
  }
  lines.push(
    "Gmail creates unsent drafts ONLY. Drive edits Loomy-authorized files only. Photos item reads use temporary Picker sessions only. For unattended checks use photos.albums.list for Loomy-created albums. Meet and Chat require Google Workspace and Chat requires space membership. A GitHub repository list feeds at most 10 recently updated repos into issues and pull requests.",
  );
  return lines.join("\n");
}

function defaultPortsForEdge(
  fromNode: WorkflowNode,
  toNode: WorkflowNode,
  usedInputs: Set<string>,
  requestedOut?: string,
  requestedIn?: string,
): { fromOutput: string; toInput: string } {
  const outPorts = portsForNode(fromNode).outputs;
  const inPorts = portsForNode(toNode).inputs;
  const fromOutput = requestedOut && Object.hasOwn(outPorts, requestedOut)
    ? requestedOut
    : fromNode.kind === "trigger" ? "tick"
      : fromNode.kind === "approval" ? "approved"
        : fromNode.kind === "summarize" ? "text"
          : Object.keys(outPorts)[0];
  const available = (port: string) => Object.hasOwn(inPorts, port) && !usedInputs.has(port) &&
    typesCompatible(outPorts[fromOutput], inPorts[port]);
  if (requestedIn && available(requestedIn)) return { fromOutput, toInput: requestedIn };
  if (available(fromOutput)) return { fromOutput, toInput: fromOutput };
  if (fromNode.kind === "trigger" && available("trigger")) return { fromOutput, toInput: "trigger" };
  if (toNode.kind === "approval" && outPorts[fromOutput] === "text" && available("preview")) {
    return { fromOutput, toInput: "preview" };
  }
  // For repeated fields (two message lists, for example), keep the source object's
  // own keys. Assigning the next unused semantic port would relabel or lose data.
  const generic = Object.keys(inPorts).find(port => inPorts[port] === "any" && !usedInputs.has(port));
  if (generic) return {
    fromOutput: !requestedOut && outPorts.result ? "result" : fromOutput, toInput: generic,
  };
  return { fromOutput, toInput: Object.keys(inPorts).find(available) ?? "input" };
}

/** Assign clean layered topological (x, y) coordinates so arbitrary fan-out/fan-in graphs never overlap. */
export function layoutWorkflowNodes(nodes: WorkflowNode[], edges: WorkflowEdge[], order: string[]): WorkflowNode[] {
  const depth = new Map<string, number>();
  const incoming = new Map<string, string[]>();
  for (const node of nodes) {
    depth.set(node.id, 0);
    incoming.set(node.id, []);
  }
  for (const edge of edges) incoming.get(edge.to)?.push(edge.from);
  for (const id of order) {
    const parents = incoming.get(id) ?? [];
    const maxParent = parents.reduce((max, parent) => Math.max(max, (depth.get(parent) ?? 0) + 1), 0);
    depth.set(id, maxParent);
  }
  const layers = new Map<number, string[]>();
  for (const id of order) {
    const col = depth.get(id) ?? 0;
    const list = layers.get(col) ?? [];
    list.push(id);
    layers.set(col, list);
  }
  const positions = new Map<string, { x: number; y: number }>();
  const maxLayerSize = Math.max(1, ...[...layers.values()].map((list) => list.length));
  const canvasMidY = Math.max(96, ((maxLayerSize - 1) * 86) / 2 + 24);
  for (const [col, ids] of layers.entries()) {
    const totalHeight = (ids.length - 1) * 86;
    const startY = Math.max(24, Math.round(canvasMidY - totalHeight / 2));
    ids.forEach((id, row) => {
      positions.set(id, { x: 16 + col * 168, y: startY + row * 86 });
    });
  }
  return nodes.map((node) => ({ ...node, position: positions.get(node.id) ?? node.position ?? { x: 16, y: 72 } }));
}

function isGraphInput(input: WorkflowBuildInput): input is WorkflowGraphInput {
  return "nodes" in input && Array.isArray(input.nodes);
}

/**
 * Compile an arbitrary multi-node DAG across all 15 apps with auto-spliced per-write approval gates.
 * Returns structured validation errors so the LLM can self-correct within the same turn.
 */
export function compileWorkflowGraph(input: WorkflowGraphInput): CompiledWorkflowResult {
  const errors: string[] = [];
  if (!Array.isArray(input.nodes) || input.nodes.length === 0) errors.push("Include at least one node in nodes[].");
  const cronInput = input.cron?.trim();
  const timezoneInput = input.timezone?.trim() || (cronInput ? "UTC" : undefined);
  const watchRepo = input.githubRepository;
  if (watchRepo && !isGitHubRepository(watchRepo)) {
    errors.push(`Invalid githubRepository "${watchRepo}". Supply an actual owner/repo or leave it empty.`);
  }
  if (errors.length) return { ok: false, errors };

  const rawNodes: WorkflowNode[] = [];
  const seenIds = new Set<string>();
  for (const item of input.nodes) {
    const id = item.id?.trim();
    if (!id) {
      errors.push("Every node must include a non-empty id.");
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`Duplicate node id "${id}".`);
      continue;
    }
    seenIds.add(id);

    if (item.kind === "trigger") {
      const cfg: Record<string, unknown> = { ...(item.config ?? {}) };
      for (const pair of item.inputs ?? []) {
        if (pair.value.trim()) cfg[pair.field] = pair.value.trim();
      }
      if (cfg.event && cfg.event !== "github.issue.opened") {
        errors.push("Only github.issue.opened is supported as an event. For a scheduled check use cron and timezone.");
        continue;
      }
      const isIssue = cfg.event === "github.issue.opened" || watchRepo !== undefined;
      const cron = cronInput ?? (typeof cfg.cron === "string" ? cfg.cron : isIssue ? "*/15 * * * *" : "0 9 * * *");
      const timezone = timezoneInput ?? (typeof cfg.timezone === "string" ? cfg.timezone : "UTC");
      const repo = watchRepo ?? (typeof cfg.repo === "string" ? cfg.repo.trim() : undefined);
      if (repo && !isGitHubRepository(repo)) {
        errors.push(`Invalid trigger repository "${repo}".`);
        continue;
      }
      rawNodes.push({
        id,
        kind: "trigger",
        label: isIssue ? "New GitHub issue" : describeSchedule(cron),
        ...(isIssue ? { app: "github" as const, capability: "github.issues.list" as const } : {}),
        config: {
          ...(cron ? { cron, timezone } : {}),
          ...(isIssue ? { event: "github.issue.opened", ...(repo ? { repo } : {}) } : {}),
        },
      });
      continue;
    }

    if (item.kind === "summarize" || item.kind === "approval") {
      rawNodes.push({
        id,
        kind: item.kind,
        label: item.label?.trim() || (item.kind === "summarize" ? "Summarize" : "Approval"),
        config: {},
      });
      continue;
    }

    if (item.kind === "action") {
      const resolvedSlug = normalizeCapabilitySlug(String(item.capability ?? ""));
      if (!resolvedSlug || !isCapabilityId(resolvedSlug)) {
        errors.push(`Unknown capability "${String(item.capability ?? "")}" on node "${id}". Choose a capability slug from the registry.`);
        continue;
      }
      const cap = CAPABILITY_BY_ID.get(resolvedSlug)!;
      const rawCfg: Record<string, unknown> = { ...(item.config ?? {}) };
      for (const pair of item.inputs ?? []) {
        if (pair.value.trim()) rawCfg[pair.field] = pair.value.trim();
      }
      const config = normalizeCapabilityConfig(cap.id, rawCfg);
      const fields = operationFields(cap.id);
      if (Object.keys(config).some(field => !fields.includes(field))) {
        errors.push(`Unexpected input on ${cap.id}. ${fields.length ? "Use only " + fields.join(", ") : "Omit inputs for this operation"}.`);
        continue;
      }
      if (typeof config.repo === "string" && config.repo.trim() && !isGitHubRepository(config.repo.trim())) {
        errors.push(`Invalid GitHub repository "${config.repo}" on node "${id}".`);
        continue;
      }
      rawNodes.push({
        id,
        kind: "action",
        label: item.label?.trim() || cap.label,
        app: cap.app,
        capability: cap.id,
        config,
      });
      continue;
    }

    errors.push(`Unsupported node kind "${String(item.kind)}" on node "${id}".`);
  }
  if (errors.length) return { ok: false, errors };

  if (!rawNodes.some(n => n.kind === "action")) {
    return { ok: false, errors: ["Include at least one app action from workflow_catalog."] };
  }

  // Auto-insert a default trigger when the model omitted one.
  if (!rawNodes.some((node) => node.kind === "trigger")) {
    const isIssue = watchRepo !== undefined;
    const triggerId = seenIds.has("trigger") ? "trigger_auto" : "trigger";
    seenIds.add(triggerId);
    const defaultCron = cronInput ?? (isIssue ? "*/15 * * * *" : "0 9 * * *");
    const defaultTz = timezoneInput ?? "UTC";
    rawNodes.unshift({
      id: triggerId,
      kind: "trigger",
      label: isIssue ? "New GitHub issue" : describeSchedule(defaultCron),
      ...(isIssue ? { app: "github" as const, capability: "github.issues.list" as const } : {}),
      config: {
        cron: defaultCron,
        timezone: defaultTz,
        ...(isIssue ? { event: "github.issue.opened", ...(watchRepo ? { repo: watchRepo } : {}) } : {}),
      },
    });
  }

  const nodeMap = new Map(rawNodes.map((n) => [n.id, n]));
  const workingEdges: WorkflowEdge[] = [];
  const usedInputs = new Map<string, Set<string>>();
  const ensureUsed = (nodeId: string) => {
    let set = usedInputs.get(nodeId);
    if (!set) { set = new Set(); usedInputs.set(nodeId, set); }
    return set;
  };
  // Reserve even late explicit IDs before adding trigger, join and approval edges.
  const edgeIds = new Set(input.edges?.map(edge => edge.id?.trim()).filter(Boolean));
  let edgeSeq = 1;
  const allocateEdgeId = (suffix = "") => {
    let id: string;
    do { id = `e${edgeSeq++}${suffix}`; } while (edgeIds.has(id));
    edgeIds.add(id);
    return id;
  };
  const connect = (fromNode: WorkflowNode, toNode: WorkflowNode, requestedOut?: string, requestedIn?: string, id?: string) => {
    const { fromOutput, toInput } = defaultPortsForEdge(fromNode, toNode, ensureUsed(toNode.id), requestedOut, requestedIn);
    ensureUsed(toNode.id).add(toInput);
    workingEdges.push({
      id: id?.trim() || allocateEdgeId(),
      from: fromNode.id,
      fromOutput,
      to: toNode.id,
      toInput,
    });
  };
  for (const rawEdge of input.edges ?? []) {
    const fromNode = nodeMap.get(rawEdge.from);
    const toNode = nodeMap.get(rawEdge.to);
    if (!fromNode || !toNode) {
      errors.push(`Edge references missing node(s): ${rawEdge.from} -> ${rawEdge.to}.`);
      continue;
    }
    connect(fromNode, toNode, rawEdge.fromOutput, rawEdge.toInput, rawEdge.id);
  }
  if (errors.length) return { ok: false, errors };

  // Auto-wire missing or partial edges cleanly across all 15 apps (never touching explicit cycles).
  const triggerNodeInit = rawNodes.find((node) => node.kind === "trigger")!;
  const hasIncoming = (id: string) => workingEdges.some((edge) => edge.to === id);
  const hasOutgoing = (id: string) => workingEdges.some((edge) => edge.from === id);
  const readNodes = rawNodes.filter((n) => n.kind === "action" && n.capability && !CAPABILITY_BY_ID.get(n.capability)?.requiresApproval);
  const writeNodes = rawNodes.filter((n) => n.kind === "action" && n.capability && CAPABILITY_BY_ID.get(n.capability)?.requiresApproval);
  const reposNode = readNodes.find((n) => n.capability === "github.repos.list");
  const pickerNode = readNodes.find((n) => n.capability === "photos.pick");

  // A reference is also a dependency. Do not add shortcuts across explicit
  // mappings or approval gates. The validator still rejects cycles and unknown ids.
  for (const node of [...readNodes, ...writeNodes]) {
    if (hasIncoming(node.id)) continue;
    const refs = new Set(Object.values(node.config).flat().flatMap(value =>
      typeof value === "string" ? Array.from(value.matchAll(outputReference), match => match[1].split(".")[0]) : [],
    ));
    for (const id of refs) {
      const source = nodeMap.get(id);
      if (source) connect(source, node);
    }
  }

  for (const node of readNodes) {
    if (hasIncoming(node.id)) continue;
    if (reposNode && (node.capability === "github.issues.list" || node.capability === "github.pulls.list") && !String(node.config.repo ?? "").trim()) {
      connect(reposNode, node);
    } else if (pickerNode && node.capability === "photos.get_selection" && !String(node.config.sessionId ?? "").trim()) {
      connect(pickerNode, node);
    } else {
      connect(triggerNodeInit, node);
    }
  }

  let summarizeNode = rawNodes.find((n) => n.kind === "summarize");
  const leafReads = readNodes.filter((n) => !hasOutgoing(n.id));
  const unconnectedWrites = writeNodes.filter((n) => !hasIncoming(n.id));
  if (!summarizeNode && leafReads.length >= 2 && unconnectedWrites.length > 0) {
    const sumId = seenIds.has("summarize") ? "summarize_auto" : "summarize";
    seenIds.add(sumId);
    summarizeNode = { id: sumId, kind: "summarize", label: "Summarize", config: {} };
    rawNodes.push(summarizeNode);
    nodeMap.set(sumId, summarizeNode);
  }
  if (summarizeNode) {
    for (const read of leafReads) {
      if (!workingEdges.some((e) => e.from === read.id && e.to === summarizeNode!.id)) {
        connect(read, summarizeNode);
      }
    }
    if (!hasIncoming(summarizeNode.id)) connect(triggerNodeInit, summarizeNode);
    for (const write of unconnectedWrites) connect(summarizeNode, write);
  } else {
    const upstream = leafReads[0] ?? triggerNodeInit;
    for (const write of unconnectedWrites) connect(upstream, write);
  }
  for (const node of rawNodes) {
    if (node.kind === "approval" && !hasIncoming(node.id)) connect(triggerNodeInit, node);
  }

  // Auto-splice dedicated, unshared approval gates on every edge into a mutating action.
  // If a model connected a single approval gate to multiple writes, replace it with one private gate per write.
  const gateUsage = new Map<string, number>();
  for (const edge of workingEdges) {
    const fromNode = nodeMap.get(edge.from)!;
    if (fromNode.kind === "approval") {
      gateUsage.set(fromNode.id, (gateUsage.get(fromNode.id) ?? 0) + 1);
    }
  }
  const sharedGateIds = new Set([...gateUsage.entries()].filter(([, count]) => count > 1).map(([id]) => id));
  const incomingByNode = new Map<string, WorkflowEdge[]>();
  for (const edge of workingEdges) {
    const list = incomingByNode.get(edge.to) ?? [];
    list.push(edge);
    incomingByNode.set(edge.to, list);
  }
  const finalNodes = rawNodes.filter((node) => !sharedGateIds.has(node.id));
  const finalEdges: WorkflowEdge[] = [];
  let gateSeq = 1;
  const allocatedGateId = () => {
    while (nodeMap.has(`gate_${gateSeq}`)) gateSeq++;
    return `gate_${gateSeq++}`;
  };
  const splicedWriteTargets = new Set<string>();
  for (const edge of workingEdges) {
    if (sharedGateIds.has(edge.to)) continue;
    const toNode = nodeMap.get(edge.to)!;
    const cap = toNode.kind === "action" && toNode.capability ? CAPABILITY_BY_ID.get(toNode.capability) : undefined;
    if (!cap?.requiresApproval) {
      if (sharedGateIds.has(edge.from)) {
        for (const parent of incomingByNode.get(edge.from) ?? []) {
          finalEdges.push({ ...parent, id: allocateEdgeId(), to: edge.to, toInput: edge.toInput });
        }
      } else {
        finalEdges.push(edge);
      }
      continue;
    }
    // Process a write just once, even if the model drew several incoming edges.
    // Combine its parents before staging the preview so no input bypasses consent.
    if (splicedWriteTargets.has(toNode.id)) continue;
    splicedWriteTargets.add(toNode.id);
    const incoming = incomingByNode.get(toNode.id)!;
    const dedicated = incoming.filter(e => nodeMap.get(e.from)?.kind === "approval" && !sharedGateIds.has(e.from));
    if (dedicated.length > 1) return { ok: false, errors: [`Use one approval gate for "${toNode.label}".`] };
    const gateId = dedicated[0]?.from ?? allocatedGateId();
    if (!dedicated.length) {
      const gate: WorkflowNode = { id: gateId, kind: "approval", label: ("Approve " + toNode.label).slice(0, 120), config: {} };
      nodeMap.set(gateId, gate);
      finalNodes.push(gate);
    }
    const parents = incoming.filter(e => e.from !== gateId).flatMap(e =>
      sharedGateIds.has(e.from) ? incomingByNode.get(e.from) ?? [] : [e],
    );
    const addInput = (source: WorkflowNode, target: WorkflowNode, requestedOut?: string) => {
      const used = ensureUsed(target.id);
      const ports = defaultPortsForEdge(source, target, used, requestedOut);
      used.add(ports.toInput);
      finalEdges.push({ id: allocateEdgeId("_in"), from: source.id, to: target.id, ...ports });
    };
    const gate = nodeMap.get(gateId)!;
    if (parents.length > 1) {
      let joinId = "summary_" + gateSeq++;
      while (nodeMap.has(joinId)) joinId = "summary_" + gateSeq++;
      const join: WorkflowNode = { id: joinId, kind: "summarize", label: "Summarize", config: {} };
      finalNodes.push(join);
      nodeMap.set(joinId, join);
      for (const parent of parents) addInput(nodeMap.get(parent.from)!, join);
      addInput(join, gate);
    } else if (parents.length) {
      addInput(nodeMap.get(parents[0].from)!, gate, parents[0].fromOutput);
    }
    finalEdges.push({
      id: dedicated[0]?.id ?? allocateEdgeId("_out"),
      from: gateId, fromOutput: "approved", to: toNode.id, toInput: "approved",
    });
  }

  const triggerNode = finalNodes.find((n) => n.kind === "trigger");
  const cron = cronInput ?? (typeof triggerNode?.config.cron === "string" ? triggerNode.config.cron : undefined);
  const timezone = timezoneInput ?? (typeof triggerNode?.config.timezone === "string" ? triggerNode.config.timezone : undefined);
  const name = input.name?.trim() || generateWorkflowName(finalNodes);

  const check = validateWorkflowGraph({ nodes: finalNodes, edges: finalEdges, cron, timezone }, { requireInputs: false });
  if (!check.ok) return { ok: false, errors: check.errors };

  const laidOut = layoutWorkflowNodes(check.order.map(id => nodeMap.get(id)!), finalEdges, check.order);
  const draft: WorkflowDraftBody = {
    name,
    ...(cron ? { cron } : {}),
    ...(timezone ? { timezone } : {}),
    nodes: laidOut,
    edges: finalEdges,
  };
  return { ok: true, draft, missingInputs: check.missingInputs, order: check.order };
}

/** Accept either a universal DAG payload or a legacy linear steps[] recipe. */
export function buildWorkflowFromInput(input: WorkflowBuildInput): CompiledWorkflowResult {
  if (isGraphInput(input)) return compileWorkflowGraph(input);
  try {
    const draft = buildWorkflowDraft(input);
    const check = validateWorkflowGraph(draft, { requireInputs: false });
    if (!check.ok) return { ok: false, errors: check.errors };
    return { ok: true, draft, missingInputs: check.missingInputs, order: check.order };
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : "Invalid workflow definition."] };
  }
}

/** App identity, gate placement, links and trigger configuration are server controlled for linear recipes. */
export function buildWorkflowDraft(recipe: WorkflowRecipe): WorkflowDraftBody {
  const watch = recipe.githubRepository !== undefined;
  const cron = recipe.cron ?? (watch ? "*/15 * * * *" : undefined);
  const timezone = recipe.timezone ?? (cron ? "UTC" : undefined);
  if (!recipe.steps.length || recipe.steps.length > 12) throw new Error("Choose 1 to 12 actions.");
  const repo = recipe.githubRepository;
  if (repo && !isGitHubRepository(repo)) throw new Error("Use the repository supplied by the user.");
  const nodes: WorkflowNode[] = [{
    id: "trigger", kind: "trigger", label: watch ? "New GitHub issue" : cron ? "Schedule" : "Manual run",
    ...(watch ? { app: "github", capability: "github.issues.list" } : {}),
    config: {
      ...(cron ? { cron, timezone } : {}),
      ...(watch ? { event: "github.issue.opened", ...(repo ? { repo } : {}) } : {}),
    },
    position: { x: 12, y: 72 },
  }];
  const edges: WorkflowEdge[] = [];
  const append = (node: WorkflowNode) => {
    const from = nodes[nodes.length - 1];
    const gate = from.kind === "approval";
    const tick = from.kind === "trigger" && !watch;
    edges.push({
      id: "link" + nodes.length, from: from.id, to: node.id,
      fromOutput: gate ? "approved" : tick ? "tick" : "result",
      toInput: gate ? "approved" : tick ? "trigger" : "input",
    });
    nodes.push({ ...node, position: { x: 12 + nodes.length * 152, y: 72 } });
  };
  for (const [index, step] of recipe.steps.entries()) {
    const slug = normalizeCapabilitySlug(step.capability);
    if (!isCapabilityId(slug)) throw new Error(`Unknown capability "${step.capability}". Choose an operation from the app catalog.`);
    const cap = CAPABILITY_BY_ID.get(slug)!;
    const fields = operationFields(cap.id);
    const rawConfig: Record<string, unknown> = {};
    for (const { field, value } of step.inputs) {
      if (!fields.includes(field) || Object.hasOwn(rawConfig, field)) throw new Error("Unknown or duplicate field on " + cap.id);
      if (!value.trim()) continue;
      if (field === "repo" && !isGitHubRepository(value.trim())) throw new Error("Supply a real GitHub repository.");
      rawConfig[field] = field === "values" ? parseSheetRowValues(value) : value.trim();
    }
    const config = normalizeCapabilityConfig(cap.id, rawConfig);
    if (cap.requiresApproval) append({ id: "gate" + (index + 1), kind: "approval", label: "Approve " + cap.label, config: {} });
    append({ id: "step" + (index + 1), kind: "action", label: cap.label, app: cap.app, capability: cap.id, config });
  }
  const name = recipe.name?.trim() || generateWorkflowName(nodes);
  const draft = { name, ...(cron ? { cron, timezone } : {}), nodes, edges };
  const check = validateWorkflowGraph(draft);
  if (!check.ok) throw new Error(check.errors.join(" "));
  return draft;
}
