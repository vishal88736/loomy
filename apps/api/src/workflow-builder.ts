/** Convert model-selected catalog operations or arbitrary DAGs into typed drafts with per-write approval gates. */
import type { AppId, CapabilityId, WorkflowDraftBody, WorkflowEdge, WorkflowNode, WorkflowNodeKind } from "@loomy/contracts";
import { CAPABILITY_BY_ID, isCapabilityId, isGitHubRepository, REAL_APPS } from "@loomy/contracts/apps";
import { operationFields, parseSheetRowValues, portsForNode, validateWorkflowGraph } from "@loomy/contracts/workflow";

export type AppConnectionStatus = "connected" | "revoked" | "disconnected";

export type WorkflowRecipe = {
  name: string;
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
  name: string;
  cron?: string;
  timezone?: string;
  githubRepository?: string;
  nodes: WorkflowGraphNodeInput[];
  edges: WorkflowGraphEdgeInput[];
};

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

/** Supply operation IDs and their actual fields, including apps that still need connecting. */
export function operationGuide() {
  return REAL_APPS.flatMap(app => app.capabilities.map(cap =>
    cap.id + "(" + operationFields(cap.id).join(", ") + ")",
  )).join("; ");
}

/** Build a compact, authoritative 15-app capability registry injected into live model instructions. */
export function formatCapabilityRegistry(statuses?: Partial<Record<AppId, AppConnectionStatus>>): string {
  const lines = [
    "Authoritative 15-app capability registry (global rule: writes ALWAYS require user approval; gates are auto-spliced per write):",
  ];
  for (const app of REAL_APPS) {
    const status = statuses?.[app.id] ?? "disconnected";
    const flags = [
      status,
      ...(app.workspaceOnly ? ["workspace-only"] : []),
    ].join(", ");
    const ops = app.capabilities.map((cap) => {
      const required = cap.fields ?? [];
      const allFields = operationFields(cap.id);
      const optional = allFields.filter((field) => !required.includes(field));
      const fieldText = [
        ...required.map((field) => `${field}*`),
        ...optional.map((field) => `${field}?`),
      ].join(",");
      return `${cap.id}[${cap.kind}${cap.requiresApproval ? ",approval" : ""}](${fieldText})`;
    }).join(" | ");
    const note = app.limitations ? ` — Note: ${app.limitations}` : "";
    lines.push(`- ${app.displayName} (${app.id}) [${flags}]: ${ops}${note}`);
  }
  lines.push(
    "Platform rules: Gmail creates unsent drafts ONLY (never send; convert email/reply requests to gmail.draft.create and explain sending is disabled). Google Drive only edits Loomy-authorized files (drive.file). Google Photos uses Picker sessions only (never broad library listing). Google Meet and Google Chat require Google Workspace (Chat also requires space membership). GitHub github.repos.list fans out to at most 10 recently updated repos when chained into github.issues.list or github.pulls.list.",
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
  const fromOutput = requestedOut && outPorts[requestedOut]
    ? requestedOut
    : fromNode.kind === "trigger" ? "tick"
      : fromNode.kind === "approval" ? "approved"
        : fromNode.kind === "summarize" ? "text"
          : Object.keys(outPorts).find((port) => port !== "result") ?? "result";

  if (requestedIn && inPorts[requestedIn] && !usedInputs.has(requestedIn)) {
    return { fromOutput, toInput: requestedIn };
  }
  if (toNode.kind === "approval") {
    const pick = ["preview", "text", "input", "trigger"].find((port) => !usedInputs.has(port));
    return { fromOutput, toInput: fromNode.kind === "trigger" ? "trigger" : (pick ?? "input") };
  }
  if (toNode.kind === "summarize") {
    const preferred = [fromOutput, "events", "files", "messages", "repos", "issues", "pulls", "tasks", "contacts", "spaces", "pages", "photos", "items", "text", "input"];
    for (const candidate of preferred) {
      if (inPorts[candidate] && !usedInputs.has(candidate)) {
        return { fromOutput, toInput: candidate };
      }
    }
    for (let i = 1; i <= 12; i++) {
      const slot = `input${i}`;
      if (inPorts[slot] && !usedInputs.has(slot)) return { fromOutput, toInput: slot };
    }
  }
  const exactMatch = Object.keys(inPorts).find((port) => port === fromOutput && !usedInputs.has(port));
  if (exactMatch) return { fromOutput, toInput: exactMatch };
  if (fromNode.kind === "approval" && inPorts.approved && !usedInputs.has("approved")) {
    return { fromOutput, toInput: "approved" };
  }
  if (fromNode.kind === "trigger" && inPorts.trigger && !usedInputs.has("trigger")) {
    return { fromOutput, toInput: "trigger" };
  }
  const fallbackIn = Object.keys(inPorts).find((port) => !usedInputs.has(port)) ?? "input";
  return { fromOutput, toInput: fallbackIn };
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
  const name = input.name?.trim();
  if (!name) errors.push("Provide a non-empty workflow name.");
  if (!Array.isArray(input.nodes) || input.nodes.length === 0) errors.push("Include at least one node in nodes[].");
  if (Boolean(input.cron) !== Boolean(input.timezone)) errors.push("Include both cron and timezone when scheduling.");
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
      const isIssue = cfg.event === "github.issue.opened" || watchRepo !== undefined;
      const cron = input.cron ?? (typeof cfg.cron === "string" ? cfg.cron : isIssue ? "*/15 * * * *" : undefined);
      const timezone = input.timezone ?? (typeof cfg.timezone === "string" ? cfg.timezone : isIssue ? "UTC" : undefined);
      const repo = typeof cfg.repo === "string" && cfg.repo.trim() ? cfg.repo.trim() : watchRepo;
      if (repo && !isGitHubRepository(repo)) {
        errors.push(`Invalid trigger repository "${repo}".`);
        continue;
      }
      rawNodes.push({
        id,
        kind: "trigger",
        label: item.label?.trim() || (isIssue ? "New GitHub issue" : cron ? "Schedule" : "Manual run"),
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
      if (!item.capability || !isCapabilityId(item.capability)) {
        errors.push(`Unknown capability "${String(item.capability ?? "")}" on node "${id}". Choose a capability slug from the registry.`);
        continue;
      }
      const cap = CAPABILITY_BY_ID.get(item.capability)!;
      const rawCfg: Record<string, unknown> = { ...(item.config ?? {}) };
      for (const pair of item.inputs ?? []) {
        if (pair.value.trim()) rawCfg[pair.field] = pair.value.trim();
      }
      const config = normalizeCapabilityConfig(cap.id, rawCfg);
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

  const nodeMap = new Map(rawNodes.map((n) => [n.id, n]));
  const workingEdges: WorkflowEdge[] = [];
  const usedInputs = new Map<string, Set<string>>();
  const ensureUsed = (nodeId: string) => {
    let set = usedInputs.get(nodeId);
    if (!set) { set = new Set(); usedInputs.set(nodeId, set); }
    return set;
  };
  let edgeSeq = 1;
  for (const rawEdge of input.edges ?? []) {
    const fromNode = nodeMap.get(rawEdge.from);
    const toNode = nodeMap.get(rawEdge.to);
    if (!fromNode || !toNode) {
      errors.push(`Edge references missing node(s): ${rawEdge.from} -> ${rawEdge.to}.`);
      continue;
    }
    const { fromOutput, toInput } = defaultPortsForEdge(fromNode, toNode, ensureUsed(toNode.id), rawEdge.fromOutput, rawEdge.toInput);
    ensureUsed(toNode.id).add(toInput);
    workingEdges.push({
      id: rawEdge.id?.trim() || `e${edgeSeq++}`,
      from: fromNode.id,
      fromOutput,
      to: toNode.id,
      toInput,
    });
  }
  if (errors.length) return { ok: false, errors };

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
  const usedGateOnce = new Set<string>();
  const splicedWriteTargets = new Set<string>();
  for (const edge of workingEdges) {
    // Drop edges that terminate at a shared approval node; its upstream parents are wired into each split gate below.
    if (sharedGateIds.has(edge.to)) continue;
    const fromNode = nodeMap.get(edge.from)!;
    const toNode = nodeMap.get(edge.to)!;
    const cap = toNode.kind === "action" && toNode.capability ? CAPABILITY_BY_ID.get(toNode.capability) : undefined;
    if (!cap?.requiresApproval) {
      if (sharedGateIds.has(edge.from)) {
        const parents = incomingByNode.get(edge.from) ?? [];
        for (const parentEdge of parents) {
          finalEdges.push({ ...parentEdge, id: `${parentEdge.id}_${edge.id}`, to: edge.to, toInput: edge.toInput });
        }
      } else {
        finalEdges.push(edge);
      }
      continue;
    }
    const alreadyDedicatedGate = fromNode.kind === "approval" && !sharedGateIds.has(fromNode.id) && !usedGateOnce.has(fromNode.id);
    if (alreadyDedicatedGate) {
      usedGateOnce.add(fromNode.id);
      finalEdges.push({ ...edge, fromOutput: "approved", toInput: "approved" });
      continue;
    }
    // Splice a new private approval gate between the upstream node (or shared gate's parent) and the write action.
    const gateId = allocatedGateId();
    const gateNode: WorkflowNode = {
      id: gateId,
      kind: "approval",
      label: `Approve ${toNode.label}`,
      config: {},
    };
    nodeMap.set(gateId, gateNode);
    finalNodes.push(gateNode);
    if (splicedWriteTargets.has(toNode.id)) continue;
    splicedWriteTargets.add(toNode.id);
    const parentEdges = sharedGateIds.has(fromNode.id) ? (incomingByNode.get(fromNode.id) ?? []) : [edge];
    const gateUsedInputs = new Set<string>();
    for (const parentEdge of parentEdges) {
      const parentNode = nodeMap.get(parentEdge.from)!;
      const upstreamPort = parentNode.kind === "trigger"
        ? (gateUsedInputs.has("trigger") ? "input" : "trigger")
        : (["preview", "text", "input"].find((p) => !gateUsedInputs.has(p)) ?? "input");
      gateUsedInputs.add(upstreamPort);
      finalEdges.push({
        id: `${parentEdge.id}_${gateId}_in`,
        from: parentNode.id,
        fromOutput: parentEdge.fromOutput,
        to: gateId,
        toInput: upstreamPort,
      });
    }
    finalEdges.push({
      id: `${edge.id}_out`,
      from: gateId,
      fromOutput: "approved",
      to: toNode.id,
      toInput: "approved",
    });
  }

  const triggerNode = finalNodes.find((n) => n.kind === "trigger");
  const cron = input.cron ?? (typeof triggerNode?.config.cron === "string" ? triggerNode.config.cron : undefined);
  const timezone = input.timezone ?? (typeof triggerNode?.config.timezone === "string" ? triggerNode.config.timezone : undefined);

  const check = validateWorkflowGraph({ nodes: finalNodes, edges: finalEdges, cron, timezone }, { requireInputs: false });
  if (!check.ok) return { ok: false, errors: check.errors };

  const laidOut = layoutWorkflowNodes(finalNodes, finalEdges, check.order);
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
  const timezone = recipe.timezone ?? (watch ? "UTC" : undefined);
  if (Boolean(cron) !== Boolean(timezone)) throw new Error("Include a timezone with the schedule.");
  if (!recipe.name.trim() || !recipe.steps.length || recipe.steps.length > 12) throw new Error("Choose a name and 1 to 12 actions.");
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
    if (!isCapabilityId(step.capability)) throw new Error("Choose an operation from the app catalog.");
    const cap = CAPABILITY_BY_ID.get(step.capability)!;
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
  const draft = { name: recipe.name, ...(cron ? { cron, timezone } : {}), nodes, edges };
  const check = validateWorkflowGraph(draft);
  if (!check.ok) throw new Error(check.errors.join(" "));
  return draft;
}
