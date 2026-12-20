/** Shared visual workflow graph types and pure DAG validation logic. */
import type { AppId, CapabilityId } from "./apps.js";
import { CAPABILITY_BY_ID, isAppId, isCapabilityId, isGitHubRepository } from "@loomy/contracts/apps";

/** Configuration for the original tools. Newer operations declare inputs in the catalog. */
const baseFields: Partial<Record<CapabilityId, readonly string[]>> = {
  "gmail.draft.create": ["to", "subject", "body"], "drive.search": ["query"],
  "docs.read": ["documentId"], "docs.create": ["title", "text"],
  "sheets.read": ["spreadsheetId", "range"], "sheets.append": ["spreadsheetId", "range", "values"],
  "slides.read": ["presentationId"], "slides.create": ["title"],
  "calendar.list": ["calendarId", "timeMin", "timeMax", "timeZone"], "calendar.create": ["calendarId", "summary", "start", "end", "timeZone"],
  "photos.get_selection": ["sessionId"], "tasks.list": ["taskListId"], "tasks.create": ["taskListId", "title", "notes"],
  "contacts.search": ["query"], "forms.read": ["formId"], "forms.summarize": ["formId"],
  "chat.message.create": ["spaceName", "text"], "slack.thread.read": ["channel", "threadTs"],
  "slack.message.post": ["channel", "text"], "github.repos.list": [], "github.pulls.list": ["repo"], "github.issues.list": ["repo"],
  "github.issue.create": ["repo", "title", "body"], "notion.pages.search": ["query"], "notion.blocks.append": ["pageId", "text"],
};

/** One input list for model drafts, the card editor and the executor. */
export function operationFields(id: CapabilityId): readonly string[] {
  return CAPABILITY_BY_ID.get(id)?.fields ?? baseFields[id] ?? [];
}

const requiredFields: Partial<Record<CapabilityId, readonly string[]>> = {
  "docs.read": ["documentId"], "sheets.read": ["spreadsheetId", "range"],
  "slides.read": ["presentationId"], "contacts.search": ["query"],
  "forms.read": ["formId"], "forms.summarize": ["formId"], "notion.pages.search": ["query"],
  "slack.thread.read": ["channel", "threadTs"],
};

// The graph validator also accepts an upstream value for some of these inputs.
const contextualFields: Partial<Record<CapabilityId, readonly string[]>> = {
  "drive.search": ["query"], "slack.message.post": ["channel"], "notion.blocks.append": ["pageId"],
  "github.issues.list": ["repo"], "github.pulls.list": ["repo"], "github.issue.create": ["repo"],
  "sheets.append": ["spreadsheetId", "range", "values"], "calendar.create": ["start", "end"],
  "chat.message.create": ["spaceName"], "photos.get_selection": ["sessionId"],
};

/** The parameters an isolated step needs before it can run. */
export function requiredOperationFields(id: CapabilityId): readonly string[] {
  return CAPABILITY_BY_ID.get(id)?.fields ?? requiredFields[id] ?? contextualFields[id] ?? [];
}

/** Examples of scalar result paths the adapters expose. Indices are zero-based. */
export const operationOutputs: Record<CapabilityId, readonly string[]> = {
  "gmail.read": ["messages.0.subject", "messages.0.body"],
  "gmail.draft.create": ["draftId", "subject"], "gmail.draft.update": ["draftId", "subject"],
  "drive.search": ["files.0.id", "files.0.name", "files.0.webViewLink"],
  "drive.create": ["id", "name"], "drive.update": ["id", "name"],
  "docs.read": ["documentId", "title", "text"], "docs.create": ["documentId", "title", "url"],
  "docs.update": ["documentId", "text"],
  "sheets.read": ["spreadsheetId", "range", "values.0.0"], "sheets.append": ["spreadsheetId", "updatedRows"],
  "sheets.update": ["spreadsheetId", "value"],
  "slides.read": ["presentationId", "slides.0.title"], "slides.create": ["presentationId", "title"],
  "slides.update": ["presentationId", "occurrencesChanged"],
  "calendar.list": ["events.0.id", "events.0.summary", "events.0.start", "events.0.end"],
  "calendar.create": ["id", "summary"], "calendar.update": ["eventId", "summary"],
  "meet.read": ["spaceId", "meetingUri"], "meet.create": ["name", "meetingUri"], "meet.update": ["spaceId", "accessType"],
  "photos.pick": ["sessionId", "pickerUri"], "photos.get_selection": ["items.0.id", "items.0.filename"],
  "photos.albums.list": ["albums.0.id", "albums.0.title"],
  "photos.album.create": ["albumId", "title"], "photos.album.update": ["albumId", "title"],
  "tasks.list": ["tasks.0.id", "tasks.0.title"], "tasks.create": ["id", "title"], "tasks.update": ["taskId", "title"],
  "contacts.search": ["contacts.0.name", "contacts.0.email", "contacts.0.personId"],
  "contacts.create": ["personId", "givenName"], "contacts.update": ["personId", "givenName"],
  "forms.read": ["formId", "questions.0.title"], "forms.summarize": ["summary", "responseCount"],
  "forms.create": ["formId", "title"], "forms.update": ["formId", "title"],
  "chat.spaces.list": ["spaces.0.name", "spaces.0.displayName"],
  "chat.message.create": ["name", "spaceName"], "chat.message.update": ["name", "messageId"],
  "slack.thread.read": ["messages.0.text"], "slack.message.post": ["channel", "ts"], "slack.message.update": ["channel", "ts"],
  "github.repos.list": ["repos.0.full_name"], "github.pulls.list": ["pulls.0.number", "pulls.0.title", "pulls.0.html_url"],
  "github.issues.list": ["issues.0.number", "issues.0.title", "issues.0.html_url"],
  "github.issue.create": ["number", "html_url"], "github.issue.update": ["number", "title"],
  "notion.pages.search": ["pages.0.id", "pages.0.title", "pages.0.url"],
  "notion.blocks.append": ["pageId", "appended"], "notion.block.update": ["blockId", "text"],
};

/** Parse Google Sheets row values from a JSON array or a single RFC-4180 CSV row. */
export function parseSheetRowValues(raw: string, options: { preserveEmpty?: boolean } = {}): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => ["string", "number", "boolean"].includes(typeof item))) {
        return parsed.map((item) => String(item));
      }
    } catch { /* fall through to CSV parsing while editing */ }
  }
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  let wasQuoted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' && current.trim() === "") {
      current = "";
      inQuotes = true;
      wasQuoted = true;
    } else if (ch === ",") {
      fields.push(wasQuoted ? current : current.trim());
      current = "";
      wasQuoted = false;
    } else {
      current += ch;
    }
  }
  if (raw.length > 0 || options.preserveEmpty) {
    fields.push(wasQuoted ? current : current.trim());
  }
  return options.preserveEmpty ? fields : fields.filter((item) => item.length > 0);
}

/** Format row values as an RFC-4180 CSV line so commas and quotes round-trip safely. */
export function formatSheetRowValues(values: unknown[]): string {
  return values.map((item) => {
    const text = String(item ?? "");
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(", ");
}

/** A native schedule can poll for new issues without giving the agent repository write access. */
export function isIssueTrigger(node: WorkflowNode): boolean {
  return node.kind === "trigger" && node.config.event === "github.issue.opened";
}

export type IssueEvent = {
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  createdAt: string;
};

/** Only named scalar outputs are supported. There is no expression evaluation or recursive substitution. */
export const outputReference = /\{\{\s*([\w-]+(?:\.[\w-]+){1,8})\s*\}\}/g;

function validateReferences(nodes: WorkflowNode[], order: string[], incoming: Map<string, WorkflowEdge[]>) {
  const ancestors = new Map<string, Set<string>>();
  for (const id of order) {
    const parents = new Set<string>();
    for (const edge of incoming.get(id) ?? []) {
      parents.add(edge.from);
      for (const parent of ancestors.get(edge.from) ?? []) parents.add(parent);
    }
    ancestors.set(id, parents);
  }
  const errors: string[] = [];
  for (const node of nodes) {
    const values = Object.values(node.config).flat();
    for (const value of values) {
      if (typeof value !== "string" || !value.includes("{{")) continue;
      const remaining = value.replace(outputReference, (_, path: string) => {
        const [source, ...fields] = path.split(".");
        if (!ancestors.get(node.id)?.has(source) || fields.some(field => ["__proto__", "constructor", "prototype"].includes(field))) {
          errors.push('Use a connected earlier step for "' + node.label + '".');
        }
        return "";
      });
      if (remaining.includes("{{")) errors.push('Invalid output reference on "' + node.label + '".');
    }
  }
  return errors;
}

export const WORKFLOW_NODE_KINDS = ["trigger", "action", "summarize", "approval"] as const;
export const WORKFLOW_DATA_TYPES = ["schedule", "events", "files", "items", "text", "approval", "any"] as const;
export const WORKFLOW_DRAFT_STATUSES = ["draft", "active"] as const;

export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number];
export type WorkflowStatus = "draft" | "active" | "paused" | "archived";
export type StepStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "denied"
  | "stale"
  | "uncertain"
  | "skipped";

export type WorkflowNode = {
  id: string;
  kind: WorkflowNodeKind;
  label: string;
  app?: AppId;
  capability?: CapabilityId;
  config: Record<string, unknown>;
  position?: { x: number; y: number };
};

export type WorkflowDataType = (typeof WORKFLOW_DATA_TYPES)[number];
export type PortMap = Readonly<Record<string, WorkflowDataType>>;
export type NodePorts = { inputs: PortMap; outputs: PortMap };

/** Canonical input/output port schema for a node kind or capability. */
export function portsForNode(node: Pick<WorkflowNode, "kind" | "capability">): NodePorts {
  if (node.kind === "trigger") {
    return { inputs: {}, outputs: { tick: "schedule", result: "any" } };
  }
  if (node.kind === "summarize") {
    return {
      inputs: {
        meetings: "events", events: "events", files: "files", items: "items", text: "text",
        input: "any", input1: "any", input2: "any", input3: "any", input4: "any",
        input5: "any", input6: "any", input7: "any", input8: "any", input9: "any",
        input10: "any", input11: "any", input12: "any",
        messages: "items", repos: "items", issues: "items", pulls: "items",
        contacts: "items", tasks: "items", spaces: "items", pages: "items",
        photos: "items", form: "any", doc: "text", sheet: "items", slides: "items",
        values: "items", questions: "items", summary: "text",
      },
      outputs: { text: "text", summary: "text" },
    };
  }
  if (node.kind === "approval") {
    return {
      inputs: { trigger: "schedule", preview: "text", text: "text", input: "any" },
      outputs: { approved: "approval" },
    };
  }
  const cap = node.capability ? CAPABILITY_BY_ID.get(node.capability) : undefined;
  if (cap?.requiresApproval) {
    return {
      inputs: { approved: "approval", content: "approval", gate: "approval" },
      outputs: { result: "any", ok: "text" },
    };
  }
  switch (node.capability) {
    case "gmail.read":
      return { inputs: { trigger: "schedule", input: "any" }, outputs: { messages: "items", items: "items", result: "any" } };
    case "calendar.list":
      return { inputs: { trigger: "schedule", input: "any" }, outputs: { events: "events", result: "any" } };
    case "drive.search":
      return { inputs: { trigger: "schedule", events: "events", query: "text", context: "any", input: "any" }, outputs: { files: "files", result: "any" } };
    case "docs.read":
      return { inputs: { trigger: "schedule", files: "files", input: "any" }, outputs: { text: "text", result: "any" } };
    case "sheets.read":
      return { inputs: { trigger: "schedule", files: "files", input: "any" }, outputs: { values: "items", items: "items", text: "text", result: "any" } };
    case "slides.read":
      return { inputs: { trigger: "schedule", files: "files", input: "any" }, outputs: { slides: "items", items: "items", text: "text", result: "any" } };
    case "forms.read":
      return { inputs: { trigger: "schedule", files: "files", input: "any" }, outputs: { questions: "items", items: "items", text: "text", result: "any" } };
    case "forms.summarize":
      return { inputs: { trigger: "schedule", files: "files", input: "any" }, outputs: { summary: "text", items: "items", text: "text", result: "any" } };
    case "meet.read":
      return { inputs: { trigger: "schedule", input: "any" }, outputs: { space: "any", result: "any" } };
    case "photos.pick":
      return { inputs: { trigger: "schedule", input: "any" }, outputs: { sessionId: "text", pickerUri: "text", result: "any" } };
    case "photos.get_selection":
      return { inputs: { trigger: "schedule", sessionId: "text", input: "any" }, outputs: { items: "items", photos: "items", result: "any" } };
    case "photos.albums.list":
      return { inputs: { trigger: "schedule", input: "any" }, outputs: { albums: "items", result: "any" } };
    case "tasks.list":
      return { inputs: { trigger: "schedule", input: "any" }, outputs: { tasks: "items", items: "items", result: "any" } };
    case "contacts.search":
      return { inputs: { trigger: "schedule", query: "text", input: "any" }, outputs: { contacts: "items", items: "items", result: "any" } };
    case "chat.spaces.list":
      return { inputs: { trigger: "schedule", input: "any" }, outputs: { spaces: "items", items: "items", result: "any" } };
    case "slack.thread.read":
      return { inputs: { trigger: "schedule", input: "any" }, outputs: { messages: "items", items: "items", result: "any" } };
    case "github.repos.list":
      return { inputs: { trigger: "schedule", input: "any" }, outputs: { repos: "items", items: "items", result: "any" } };
    case "github.pulls.list":
      return { inputs: { trigger: "schedule", repos: "items", items: "items", input: "any" }, outputs: { pulls: "items", items: "items", result: "any" } };
    case "github.issues.list":
      return { inputs: { trigger: "schedule", repos: "items", items: "items", input: "any" }, outputs: { issues: "items", items: "items", result: "any" } };
    case "notion.pages.search":
      return { inputs: { trigger: "schedule", query: "text", input: "any" }, outputs: { pages: "items", items: "items", result: "any" } };
    default:
      return { inputs: { trigger: "schedule", query: "text", input: "any" }, outputs: { items: "items", result: "any" } };
  }
}

/** Use the same port compatibility rules for automatic wiring and validation. */
export function typesCompatible(outType: WorkflowDataType, inType: WorkflowDataType, edgeType?: WorkflowDataType): boolean {
  if (edgeType && edgeType !== "any") {
    if (outType !== "any" && outType !== edgeType) return false;
    if (inType !== "any" && inType !== edgeType) return false;
  }
  return outType === "any" || inType === "any" || outType === inType;
}

export type WorkflowEdge = {
  id: string;
  from: string;
  fromOutput: string;
  to: string;
  toInput: string;
  dataType?: WorkflowDataType;
};

export type WorkflowVersion = {
  version: number;
  name: string;
  cron?: string;
  timezone?: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  createdAt: string;
};

export type Workflow = {
  id: string;
  botId: string;
  status: WorkflowStatus;
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
  lastRunId?: string;
};

export type StepRun = {
  nodeId: string;
  label: string;
  status: StepStatus;
  attempt: number;
  idempotencyKey: string;
  startedAt?: string;
  finishedAt?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  approvalId?: string;
  connectionId?: string;
  destination?: string;
  payloadHash?: string;
  targetNodeId?: string;
};

export type WorkflowRun = {
  id: string;
  workflowId: string;
  version: number;
  botId: string;
  runId: string;
  occurrenceId: string;
  status: "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted";
  steps: StepRun[];
  createdAt: string;
  deadlineAt?: string;
  approvalStartedAt?: number;
  finishedAt?: string;
};

export type AppConnectionStatuses = Partial<Record<AppId, "connected" | "revoked" | "disconnected">>;

export type WorkflowSnapshot = {
  workflow: Workflow;
  version: WorkflowVersion;
  latestRun?: WorkflowRun;
  missingConnections?: AppId[];
  connectionStatuses?: AppConnectionStatuses;
  missingInputs?: string[];
};

// Leave room for a trigger, a summary and a dedicated approval for every app's write.
export const WORKFLOW_LIMITS = { maxNodes: 32, maxEdges: 40 } as const;

/** Stable identifiers let the editor target inputs even when two steps share a label. */
export type MissingWorkflowInput = { nodeId: string; fields: string[]; message: string };

export type GraphValidation =
  | { ok: true; order: string[]; missingInputs: string[]; missingFields: MissingWorkflowInput[] }
  | { ok: false; errors: string[] };

/** Validate DAG structure, trigger uniqueness, reachability, limits, capabilities, and required inputs. */
export function validateWorkflowGraph(
  graph: Pick<WorkflowVersion, "nodes" | "edges" | "cron" | "timezone">,
  options: { requireInputs?: boolean } = {},
): GraphValidation {
  const errors: string[] = [];
  const missingFields: MissingWorkflowInput[] = [];
  const { nodes, edges } = graph;

  if (!nodes.length) errors.push("Workflow must have at least one node.");
  if (nodes.length > WORKFLOW_LIMITS.maxNodes) errors.push(`Workflow exceeds ${WORKFLOW_LIMITS.maxNodes} nodes.`);
  if (edges.length > WORKFLOW_LIMITS.maxEdges) errors.push(`Workflow exceeds ${WORKFLOW_LIMITS.maxEdges} edges.`);

  const nodeById = new Map<string, WorkflowNode>();
  for (const node of nodes) {
    if (!node.id || typeof node.id !== "string") errors.push("Every node must have a valid id.");
    else if (nodeById.has(node.id)) errors.push(`Duplicate node id: ${node.id}`);
    else nodeById.set(node.id, node);
  }
  for (const node of nodes) {
    const need = (fields: string[], message: string) => missingFields.push({ nodeId: node.id, fields, message });
    if (!node.label?.trim()) errors.push(`Node ${node.id} must have a label.`);
    if (node.kind === "trigger" && node.config.event !== undefined) {
      if (!isIssueTrigger(node) || node.app !== "github" || node.capability !== "github.issues.list") {
        errors.push("Unknown event trigger or mismatched app.");
      }
      if (!graph.cron || !graph.timezone) errors.push("An issue trigger needs a polling schedule.");
      if (!isGitHubRepository(node.config.repo)) need(["repo"], "GitHub repository for new issues");
    }
    if (node.kind === "action") {
      if (!node.capability || !CAPABILITY_BY_ID.has(node.capability)) {
        errors.push(`Action node ${node.id} has an unknown capability.`);
      } else {
        const cap = CAPABILITY_BY_ID.get(node.capability)!;
        if (!node.app) {
          errors.push(`Action node ${node.id} is missing an app identity.`);
        } else if (node.app !== cap.app) {
          errors.push(`Node ${node.id} capability ${node.capability} does not match app ${node.app}.`);
        }
        for (const field of cap.fields ?? requiredFields[node.capability] ?? []) {
          if (field === "repo" && node.app === "github") continue;
          const value = node.config[field];
          if (typeof value !== "string" || !value.trim()) need([field], `${field} for "${node.label}"`);
        }
        // Check explicit parameters before activating scheduled/live runs.
        const hasDynamicDriveInput = node.capability === "drive.search" && edges.some(
          (edge) => edge.to === node.id && (edge.toInput === "events" || edge.toInput === "query"),
        );
        if (node.capability === "drive.search" && !hasDynamicDriveInput && !String(node.config.query ?? "").trim()) {
          need(["query"], `Drive search query for "${node.label}"`);
        }
        if (node.capability === "slack.message.post" && !String(node.config.channel ?? "").trim()) {
          need(["channel"], `Slack channel ID for "${node.label}"`);
        }
        if (node.capability === "notion.blocks.append" && !String(node.config.pageId ?? "").trim()) {
          need(["pageId"], `Notion page ID for "${node.label}"`);
        }
        const hasDynamicRepoInput = (node.capability === "github.issues.list" || node.capability === "github.pulls.list") &&
          edges.some((edge) => edge.to === node.id && nodeById.get(edge.from)?.capability === "github.repos.list");
        if (node.app === "github" && node.capability !== "github.repos.list" && !hasDynamicRepoInput && !isGitHubRepository(node.config.repo)) {
          need(["repo"], 'GitHub repository for "' + node.label + '" (enter the actual owner and repository)');
        }
        if (node.capability === "sheets.append") {
          if (!String(node.config.spreadsheetId ?? "").trim()) need(["spreadsheetId"], `Sheets spreadsheet ID for "${node.label}"`);
          if (!String(node.config.range ?? "").trim()) need(["range"], `Sheets range for "${node.label}"`);
          const approvalUpstream = edges.filter((edge) => edge.to === node.id).map((edge) => edge.from);
          const hasUpstreamData = approvalUpstream.some((gateId) =>
            edges.some((edge) => edge.to === gateId && nodeById.get(edge.from)?.kind !== "trigger"),
          );
          if (!hasUpstreamData && (!Array.isArray(node.config.values) || node.config.values.length === 0)) {
            need(["values"], `Sheets row values for "${node.label}"`);
          }
        }
        if (node.capability === "calendar.create" && (!String(node.config.start ?? "").trim() || !String(node.config.end ?? "").trim())) {
          need(["start", "end"].filter(field => !String(node.config[field] ?? "").trim()), `Calendar start/end times for "${node.label}"`);
        }
        if (node.capability === "chat.message.create" && !String(node.config.spaceName ?? node.config.space ?? node.config.spaceId ?? "").trim()) {
          need(["spaceName"], `Google Chat space ID for "${node.label}"`);
        }
        if (node.capability === "photos.get_selection") {
          const hasPickerUpstream = edges.some((edge) => edge.to === node.id && nodeById.get(edge.from)?.capability === "photos.pick");
          if (!hasPickerUpstream && !String(node.config.sessionId ?? "").trim()) {
            need(["sessionId"], `Photos Picker session ID for "${node.label}" (select photos with Google Photos Picker first)`);
          }
        }
      }
    }
  }

  const triggers = nodes.filter((node) => node.kind === "trigger");
  if (triggers.length !== 1) errors.push(`Workflow must have exactly one trigger node (found ${triggers.length}).`);

  const edgeIds = new Set<string>();
  const targetPorts = new Set<string>();
  const adjacency = new Map<string, string[]>();
  const incoming = new Map<string, WorkflowEdge[]>();
  const inDegree = new Map<string, number>();
  for (const node of nodes) {
    adjacency.set(node.id, []);
    incoming.set(node.id, []);
    inDegree.set(node.id, 0);
  }

  for (const edge of edges) {
    if (!edge.id || edgeIds.has(edge.id)) errors.push(`Duplicate or missing edge id: ${edge.id}`);
    edgeIds.add(edge.id);
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
    if (!fromNode || !toNode) {
      errors.push(`Edge ${edge.id} references a missing node.`);
      continue;
    }
    if (edge.from === edge.to) {
      errors.push(`Edge ${edge.id} cannot connect node ${edge.from} to itself.`);
      continue;
    }
    if (!edge.fromOutput?.trim() || !edge.toInput?.trim()) {
      errors.push(`Edge ${edge.id} must name both output and input ports.`);
    } else {
      const targetKey = `${edge.to}:${edge.toInput}`;
      if (targetPorts.has(targetKey)) {
        errors.push(`Ambiguous mapping: multiple edges target "${edge.to}.${edge.toInput}".`);
      }
      targetPorts.add(targetKey);
      const outType = portsForNode(fromNode).outputs[edge.fromOutput];
      const inType = portsForNode(toNode).inputs[edge.toInput];
      if (!outType) {
        errors.push(`Unknown output port "${edge.fromOutput}" on node "${fromNode.id}".`);
      } else if (!inType) {
        errors.push(`Unknown input port "${edge.toInput}" on node "${toNode.id}".`);
      } else if (!typesCompatible(outType, inType, edge.dataType)) {
        errors.push(`Incompatible edge type from ${fromNode.id}.${edge.fromOutput} (${outType}) to ${toNode.id}.${edge.toInput} (${inType}).`);
      }
    }
    adjacency.get(edge.from)!.push(edge.to);
    incoming.get(edge.to)!.push(edge);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  // Enforce per-write consent policy from the capability catalog: every mutating
  // action requires a dedicated, directly preceding approval node, and one gate
  // cannot authorize multiple mutating actions.
  const gatedByApproval = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.kind !== "action" || !node.capability) continue;
    const cap = CAPABILITY_BY_ID.get(node.capability);
    if (!cap?.requiresApproval) continue;
    const directApprovals = (incoming.get(node.id) ?? [])
      .map((edge) => nodeById.get(edge.from))
      .filter((source): source is WorkflowNode => source?.kind === "approval");
    if (directApprovals.length !== 1) {
      errors.push(`Mutating action "${node.label}" (${node.capability}) requires exactly one direct approval gate before execution.`);
    } else {
      const gateId = directApprovals[0].id;
      const list = gatedByApproval.get(gateId) ?? [];
      list.push(node.id);
      gatedByApproval.set(gateId, list);
    }
  }
  for (const [gateId, targets] of gatedByApproval.entries()) {
    if (targets.length > 1) {
      errors.push(`Approval gate "${gateId}" cannot authorize multiple mutating actions (${targets.join(", ")}). Add one approval gate per write.`);
    }
  }

  const missingInputs = missingFields.map(item => item.message);
  if (options.requireInputs && missingInputs.length) {
    for (const item of missingInputs) errors.push(`Missing required input: ${item}`);
  }

  if (errors.length) return { ok: false, errors };

  // Topological sort (Kahn's algorithm) detects cycles cleanly.
  const queue = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id);
  const order: string[] = [];
  while (queue.length) {
    const current = queue.shift()!;
    order.push(current);
    for (const next of adjacency.get(current) ?? []) {
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  if (order.length !== nodes.length) {
    return { ok: false, errors: ["Workflow contains a cycle. Dependencies must form a directed acyclic graph."] };
  }

  // Ensure every node is reachable from the single trigger.
  const reachable = new Set<string>([triggers[0].id]);
  const bfs = [triggers[0].id];
  while (bfs.length) {
    const current = bfs.shift()!;
    for (const next of adjacency.get(current) ?? []) {
      if (!reachable.has(next)) {
        reachable.add(next);
        bfs.push(next);
      }
    }
  }
  const unreachable = nodes.filter((node) => !reachable.has(node.id)).map((node) => node.id);
  if (unreachable.length) {
    return { ok: false, errors: [`Unreachable node(s) from trigger: ${unreachable.join(", ")}`] };
  }

  const references = validateReferences(nodes, order, incoming);
  if (references.length) return { ok: false, errors: references };
  return { ok: true, order, missingInputs, missingFields };
}

export const WORKFLOW_INPUT_LIMITS = {
  maxNameLength: 120,
  maxCronLength: 120,
  maxTimezoneLength: 100,
  maxIdLength: 64,
  maxLabelLength: 120,
  maxNodes: WORKFLOW_LIMITS.maxNodes,
  maxEdges: WORKFLOW_LIMITS.maxEdges,
} as const;

export type WorkflowDraftBody = Omit<WorkflowVersion, "version" | "createdAt">;

export type WorkflowDraftInput = WorkflowDraftBody & {
  status?: "draft" | "active";
};

export type WorkflowUpdateInput = WorkflowDraftBody & {
  expectedVersion: number;
};

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => allowed.has(key));
}

function readBoundedString(value: unknown, label: string, max: number, trim = false): ParseResult<string> {
  if (typeof value !== "string") return { ok: false, error: `Invalid ${label}` };
  const normalized = trim ? value.trim() : value;
  if (!normalized || normalized.length > max) return { ok: false, error: `Invalid ${label}` };
  return { ok: true, value: normalized };
}

const DRAFT_KEYS = new Set(["name", "cron", "timezone", "status", "nodes", "edges"]);
const UPDATE_KEYS = new Set(["name", "cron", "timezone", "expectedVersion", "nodes", "edges"]);
const NODE_KEYS = new Set(["id", "kind", "label", "app", "capability", "config", "position"]);
const EDGE_KEYS = new Set(["id", "from", "fromOutput", "to", "toInput", "dataType"]);
const POSITION_KEYS = new Set(["x", "y"]);
const NODE_KIND_SET = new Set<string>(WORKFLOW_NODE_KINDS);
const DATA_TYPE_SET = new Set<string>(WORKFLOW_DATA_TYPES);
const DRAFT_STATUS_SET = new Set<string>(WORKFLOW_DRAFT_STATUSES);

function parseWorkflowBody(record: Record<string, unknown>): ParseResult<WorkflowDraftBody> {
  const name = readBoundedString(record.name, "workflow name", WORKFLOW_INPUT_LIMITS.maxNameLength, true);
  if (!name.ok) return name;

  let cron: string | undefined;
  if (record.cron !== undefined) {
    const parsed = readBoundedString(record.cron, "cron", WORKFLOW_INPUT_LIMITS.maxCronLength, true);
    if (!parsed.ok) return parsed;
    cron = parsed.value;
  }

  let timezone: string | undefined;
  if (record.timezone !== undefined) {
    const parsed = readBoundedString(record.timezone, "timezone", WORKFLOW_INPUT_LIMITS.maxTimezoneLength, true);
    if (!parsed.ok) return parsed;
    timezone = parsed.value;
  }

  if (!Array.isArray(record.nodes) || record.nodes.length < 1 || record.nodes.length > WORKFLOW_INPUT_LIMITS.maxNodes) {
    return { ok: false, error: "Invalid workflow nodes" };
  }
  const nodes: WorkflowNode[] = [];
  for (const rawNode of record.nodes) {
    if (!isPlainObject(rawNode) || !hasOnlyKeys(rawNode, NODE_KEYS)) return { ok: false, error: "Invalid workflow node" };
    const id = readBoundedString(rawNode.id, "node id", WORKFLOW_INPUT_LIMITS.maxIdLength);
    if (!id.ok) return id;
    if (typeof rawNode.kind !== "string" || !NODE_KIND_SET.has(rawNode.kind)) return { ok: false, error: "Invalid node kind" };
    const label = readBoundedString(rawNode.label, "node label", WORKFLOW_INPUT_LIMITS.maxLabelLength, true);
    if (!label.ok) return label;
    if (rawNode.app !== undefined && !isAppId(rawNode.app)) return { ok: false, error: "Unknown app" };
    if (rawNode.capability !== undefined && !isCapabilityId(rawNode.capability)) return { ok: false, error: "Unknown capability" };
    let config: Record<string, unknown> = {};
    if (rawNode.config !== undefined) {
      if (!isPlainObject(rawNode.config)) return { ok: false, error: "Invalid node config" };
      config = rawNode.config;
    }
    let position: { x: number; y: number } | undefined;
    if (rawNode.position !== undefined) {
      if (!isPlainObject(rawNode.position) || !hasOnlyKeys(rawNode.position, POSITION_KEYS) ||
          typeof rawNode.position.x !== "number" || !Number.isFinite(rawNode.position.x) ||
          typeof rawNode.position.y !== "number" || !Number.isFinite(rawNode.position.y)) {
        return { ok: false, error: "Invalid node position" };
      }
      position = { x: rawNode.position.x, y: rawNode.position.y };
    }
    nodes.push({
      id: id.value,
      kind: rawNode.kind as WorkflowNodeKind,
      label: label.value,
      ...(rawNode.app !== undefined ? { app: rawNode.app } : {}),
      ...(rawNode.capability !== undefined ? { capability: rawNode.capability } : {}),
      config,
      ...(position ? { position } : {}),
    });
  }

  if (!Array.isArray(record.edges) || record.edges.length > WORKFLOW_INPUT_LIMITS.maxEdges) {
    return { ok: false, error: "Invalid workflow edges" };
  }
  const edges: WorkflowEdge[] = [];
  for (const rawEdge of record.edges) {
    if (!isPlainObject(rawEdge) || !hasOnlyKeys(rawEdge, EDGE_KEYS)) return { ok: false, error: "Invalid workflow edge" };
    const id = readBoundedString(rawEdge.id, "edge id", WORKFLOW_INPUT_LIMITS.maxIdLength);
    if (!id.ok) return id;
    const from = readBoundedString(rawEdge.from, "edge from", WORKFLOW_INPUT_LIMITS.maxIdLength);
    if (!from.ok) return from;
    const fromOutput = readBoundedString(rawEdge.fromOutput, "edge fromOutput", WORKFLOW_INPUT_LIMITS.maxIdLength);
    if (!fromOutput.ok) return fromOutput;
    const to = readBoundedString(rawEdge.to, "edge to", WORKFLOW_INPUT_LIMITS.maxIdLength);
    if (!to.ok) return to;
    const toInput = readBoundedString(rawEdge.toInput, "edge toInput", WORKFLOW_INPUT_LIMITS.maxIdLength);
    if (!toInput.ok) return toInput;
    if (rawEdge.dataType !== undefined && (typeof rawEdge.dataType !== "string" || !DATA_TYPE_SET.has(rawEdge.dataType))) {
      return { ok: false, error: "Invalid edge dataType" };
    }
    edges.push({
      id: id.value,
      from: from.value,
      fromOutput: fromOutput.value,
      to: to.value,
      toInput: toInput.value,
      ...(rawEdge.dataType !== undefined ? { dataType: rawEdge.dataType as WorkflowDataType } : {}),
    });
  }

  return {
    ok: true,
    value: {
      name: name.value,
      ...(cron !== undefined ? { cron } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      nodes,
      edges,
    },
  };
}

/** Shared strict parser for creating a workflow draft or active workflow. */
export function parseWorkflowDraftInput(raw: unknown): ParseResult<WorkflowDraftInput> {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, DRAFT_KEYS)) return { ok: false, error: "Invalid workflow payload" };
  if (raw.status !== undefined && (typeof raw.status !== "string" || !DRAFT_STATUS_SET.has(raw.status))) {
    return { ok: false, error: "Invalid workflow status" };
  }
  const base = parseWorkflowBody(raw);
  if (!base.ok) return base;
  return {
    ok: true,
    value: {
      ...base.value,
      ...(raw.status !== undefined ? { status: raw.status as "draft" | "active" } : {}),
    },
  };
}

/** Shared strict parser for updating a workflow version with optimistic concurrency. */
export function parseWorkflowUpdateInput(raw: unknown): ParseResult<WorkflowUpdateInput> {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, UPDATE_KEYS)) return { ok: false, error: "Invalid workflow update payload" };
  if (typeof raw.expectedVersion !== "number" || !Number.isSafeInteger(raw.expectedVersion) || raw.expectedVersion < 1) {
    return { ok: false, error: "Invalid expectedVersion" };
  }
  const base = parseWorkflowBody(raw);
  if (!base.ok) return base;
  return {
    ok: true,
    value: {
      ...base.value,
      expectedVersion: raw.expectedVersion,
    },
  };
}
