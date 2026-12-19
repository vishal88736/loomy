/** Shared visual workflow graph types and pure DAG validation logic. */
import type { AppId, CapabilityId } from "./apps.js";
import { CAPABILITY_BY_ID } from "@loomy/contracts/apps";

export type WorkflowNodeKind = "trigger" | "action" | "summarize" | "approval";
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

export type WorkflowDataType = "schedule" | "events" | "files" | "items" | "text" | "approval" | "any";
export type PortMap = Readonly<Record<string, WorkflowDataType>>;
export type NodePorts = { inputs: PortMap; outputs: PortMap };

/** Canonical input/output port schema for a node kind or capability. */
export function portsForNode(node: Pick<WorkflowNode, "kind" | "capability">): NodePorts {
  if (node.kind === "trigger") {
    return { inputs: {}, outputs: { tick: "schedule" } };
  }
  if (node.kind === "summarize") {
    return {
      inputs: { meetings: "events", events: "events", files: "files", items: "items", text: "text", input: "any" },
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
    case "calendar.list":
      return { inputs: { trigger: "schedule" }, outputs: { events: "events", result: "any" } };
    case "drive.search":
      return { inputs: { trigger: "schedule", events: "events", query: "text", context: "any" }, outputs: { files: "files", result: "any" } };
    case "docs.read":
      return { inputs: { trigger: "schedule", files: "files", input: "any" }, outputs: { text: "text", result: "any" } };
    case "sheets.read":
    case "slides.read":
    case "forms.read":
    case "forms.summarize":
      return { inputs: { trigger: "schedule", files: "files", input: "any" }, outputs: { items: "items", text: "text", result: "any" } };
    default:
      return { inputs: { trigger: "schedule", query: "text", input: "any" }, outputs: { items: "items", result: "any" } };
  }
}

function typesCompatible(outType: WorkflowDataType, inType: WorkflowDataType, edgeType?: WorkflowDataType): boolean {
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
  finishedAt?: string;
};

export type WorkflowSnapshot = {
  workflow: Workflow;
  version: WorkflowVersion;
  latestRun?: WorkflowRun;
  missingConnections?: AppId[];
  missingInputs?: string[];
};

export const WORKFLOW_LIMITS = { maxNodes: 25, maxEdges: 40 } as const;

export type GraphValidation =
  | { ok: true; order: string[]; missingInputs: string[] }
  | { ok: false; errors: string[] };

/** Validate DAG structure, trigger uniqueness, reachability, limits, capabilities, and required inputs. */
export function validateWorkflowGraph(
  graph: Pick<WorkflowVersion, "nodes" | "edges" | "cron" | "timezone">,
  options: { requireInputs?: boolean } = {},
): GraphValidation {
  const errors: string[] = [];
  const missingInputs: string[] = [];
  const { nodes, edges } = graph;

  if (!nodes.length) errors.push("Workflow must have at least one node.");
  if (nodes.length > WORKFLOW_LIMITS.maxNodes) errors.push(`Workflow exceeds ${WORKFLOW_LIMITS.maxNodes} nodes.`);
  if (edges.length > WORKFLOW_LIMITS.maxEdges) errors.push(`Workflow exceeds ${WORKFLOW_LIMITS.maxEdges} edges.`);

  const nodeById = new Map<string, WorkflowNode>();
  for (const node of nodes) {
    if (!node.id || typeof node.id !== "string") errors.push("Every node must have a valid id.");
    else if (nodeById.has(node.id)) errors.push(`Duplicate node id: ${node.id}`);
    else nodeById.set(node.id, node);

    if (!node.label?.trim()) errors.push(`Node ${node.id} must have a label.`);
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
        // Check explicit parameters before activating scheduled/live runs.
        const hasDynamicDriveInput = node.capability === "drive.search" && edges.some(
          (edge) => edge.to === node.id && (edge.toInput === "events" || edge.toInput === "query"),
        );
        if (node.capability === "drive.search" && !hasDynamicDriveInput && !String(node.config.query ?? "").trim()) {
          missingInputs.push(`Drive search query for "${node.label}"`);
        }
        if (node.capability === "slack.message.post" && !String(node.config.channel ?? "").trim()) {
          missingInputs.push(`Slack channel ID for "${node.label}"`);
        }
        if (node.capability === "notion.blocks.append" && !String(node.config.pageId ?? "").trim()) {
          missingInputs.push(`Notion page ID for "${node.label}"`);
        }
        if (node.capability === "github.issue.create" && !String(node.config.repo ?? "").trim()) {
          missingInputs.push(`GitHub repo (owner/repo) for "${node.label}"`);
        }
        if (node.capability === "sheets.append") {
          if (!String(node.config.spreadsheetId ?? "").trim()) missingInputs.push(`Sheets spreadsheet ID for "${node.label}"`);
          if (!String(node.config.range ?? "").trim()) missingInputs.push(`Sheets range for "${node.label}"`);
          if (!Array.isArray(node.config.values) || node.config.values.length === 0) missingInputs.push(`Sheets row values for "${node.label}"`);
        }
        if (node.capability === "calendar.create" && (!String(node.config.start ?? "").trim() || !String(node.config.end ?? "").trim())) {
          missingInputs.push(`Calendar start/end times for "${node.label}"`);
        }
        if (node.capability === "chat.message.create" && !String(node.config.spaceName ?? "").trim()) {
          missingInputs.push(`Google Chat space ID for "${node.label}"`);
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

  return { ok: true, order, missingInputs };
}
