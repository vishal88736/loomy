/** Convert model-selected catalog operations into an inert, typed draft with explicit approval gates. */
import type { WorkflowDraftBody, WorkflowEdge, WorkflowNode } from "@loomy/contracts";
import { CAPABILITY_BY_ID, isCapabilityId, isGitHubRepository, REAL_APPS } from "@loomy/contracts/apps";
import { operationFields, parseSheetRowValues, validateWorkflowGraph } from "@loomy/contracts/workflow";

export type WorkflowRecipe = {
  name: string;
  cron?: string;
  timezone?: string;
  githubRepository?: string;
  steps: { capability: string; inputs: { field: string; value: string }[] }[];
};

/** Supply operation IDs and their actual fields, including apps that still need connecting. */
export function operationGuide() {
  return REAL_APPS.flatMap(app => app.capabilities.map(cap =>
    cap.id + "(" + operationFields(cap.id).join(", ") + ")",
  )).join("; ");
}

/** App identity, gate placement, links and trigger configuration are server controlled. */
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
    const config: Record<string, unknown> = {};
    for (const { field, value } of step.inputs) {
      if (!fields.includes(field) || Object.hasOwn(config, field)) throw new Error("Unknown or duplicate field on " + cap.id);
      if (!value.trim()) continue;
      if (field === "repo" && !isGitHubRepository(value.trim())) throw new Error("Supply a real GitHub repository.");
      config[field] = field === "values" ? parseSheetRowValues(value) : value.trim();
    }
    if (cap.requiresApproval) append({ id: "gate" + (index + 1), kind: "approval", label: "Approve " + cap.label, config: {} });
    append({ id: "step" + (index + 1), kind: "action", label: cap.label, app: cap.app, capability: cap.id, config });
  }
  const draft = { name: recipe.name, ...(cron ? { cron, timezone } : {}), nodes, edges };
  const check = validateWorkflowGraph(draft);
  if (!check.ok) throw new Error(check.errors.join(" "));
  return draft;
}
