/** Planning-only tools and instructions shared by the Bedrock and Sarvam chat harnesses. */
import { createRegistry, defineExtension, defineTool, GenerationTask, hook } from "@earendil-works/pi-durable";
import { arr, map, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { AppConnectionStatuses, AppId } from "@loomy/contracts";
import { WORKFLOW_LIMITS, WORKFLOW_NODE_KINDS } from "@loomy/contracts/workflow";
import { formatCapabilityRegistry, workflowCatalog, type WorkflowBuildInput } from "./workflow-builder.js";

export type WorkflowBridge = {
  planning?: string;
  scope?: AppId[];
  monitor?: boolean;
  addition?: { version: number; operations: string[] };
  saved(): boolean;
  build(input: WorkflowBuildInput): Promise<string>;
  list(): Promise<string>;
};

const identifier = str({ minLength: 1, maxLength: 64 });
const inputs = arr(obj({ field: identifier, value: str({ maxLength: 4000 }) }), { maxItems: 12 });
const buildParameters = obj({
  name: opt(str({ maxLength: 120 })),
  cron: opt(str({ maxLength: 120, description: "Five-field schedule. Omit when unspecified." })),
  timezone: opt(str({ maxLength: 100, description: "IANA timezone, e.g. Asia/Kolkata." })),
  githubRepository: opt(str({ maxLength: 145, description: "Only for a NEW GitHub issue trigger. Use an empty string if no repository was provided." })),
  nodes: opt(arr(obj({
    id: opt(identifier),
    kind: opt(oneOf(WORKFLOW_NODE_KINDS)),
    label: opt(str({ maxLength: 120 })),
    capability: opt(str({ maxLength: 64, description: "Exact operation id from workflow_catalog. For example drive.search." })),
    inputs: opt(inputs),
    config: opt(map(str({ maxLength: 4000 }), { description: "Named input strings. Use either config or inputs." })),
  }), { maxItems: WORKFLOW_LIMITS.maxNodes })),
  edges: opt(arr(obj({
    id: opt(identifier), from: identifier, to: identifier, fromOutput: opt(identifier), toInput: opt(identifier),
  }), { maxItems: WORKFLOW_LIMITS.maxEdges })),
  steps: opt(arr(obj({ capability: identifier, inputs: opt(inputs) }), { minItems: 1, maxItems: 12 })),
});

/** Derive both the model hints and the allowed tool values from the same unattended operations. */
function sourceCatalog(statuses?: AppConnectionStatuses) {
  return workflowCatalog(statuses).map(app => ({
    ...app,
    operations: app.operations.filter(op => op.kind === "read" && !op.approval && !op.interactive && op.id !== "photos.get_selection"),
  }));
}

/** Group alternatives so a broad digest does not fan out across every operation on the account. */
function sourceGroups(scope?: AppId[]) {
  return sourceCatalog().filter(app => !scope?.length || scope.includes(app.id))
    .map(app => app.operations.sort((a, b) => a.required.length - b.required.length).map(op => op.id));
}

function monitorChoices(scope?: AppId[]) {
  return "Choose one read per app. Use the first option unless the user asks for something more specific.\n" +
    sourceGroups(scope).map(choices => choices.join(" OR ")).join("\n");
}

function sourceNodes(wf: WorkflowBridge) {
  const fields = { capability: oneOf(sourceGroups(wf.scope).flat()), config: opt(map(str({ maxLength: 4000 }))) };
  // Models sometimes reuse a previous graph's local IDs when editing. Accept the label, never the target.
  const node = wf.addition ? obj({ ...fields, id: opt(identifier) }) : obj(fields);
  return arr(node, { minItems: 1, maxItems: WORKFLOW_LIMITS.maxNodes });
}

/** Never mix the instruction to save a graph with ordinary chat or one-off app requests. */
export function workflowInstructions(wf: WorkflowBridge, statuses?: AppConnectionStatuses) {
  if (wf.addition) {
    // Keep previous settings, identifiers and provider data out of the edit instructions.
    const reads = sourceCatalog(statuses).map(app => app.name + " [" + app.status + "]: " + app.operations
      .map(op => op.id + "(" + op.fields.join(",") + ") " + op.description).join(" | "));
    return [
      "Edit the current summary draft v" + wf.addition.version + ". Already included: " + wf.addition.operations.join(", ") + ".",
      "Call workflow_add_sources with ONLY the newly requested reads in nodes, each with capability and optional config. The server preserves all previous steps, links, approvals and timing and joins these new sources to the summary.",
      "Only include config when the current message supplies a value. Omit default or guessed identifiers. No trigger, edges, writes, schedule or summary node. Repair validation errors and stop after success.",
      ...reads,
    ].join("\n");
  }
  // Broad drafts need room for a tool call with many nodes. Keep all signatures, with prose available on demand.
  const catalog = formatCapabilityRegistry(statuses, !!wf.scope?.length);
  if (!wf.planning) return catalog +
    "\nAnswer questions about supported apps from the catalog. Only use connected tools for requested one-off actions. Use workflow_build only for an explicit automation request.";
  if (wf.monitor) return [
    catalog,
    "Call workflow_build now. Save an inactive digest with one read per requested app, including disconnected apps.",
    monitorChoices(wf.scope),
    'Tool argument format: {"nodes":[{"capability":"operation.id"}]}. Replace operation.id with an eligible operation. Omit config unless the user supplied values.',
    "Loomy supplies the trigger, timing and summary. Correct any errors by resubmitting only valid reads. Stop after success.",
  ].join("\n");
  if (wf.scope?.length) return [
    "You plan inactive workflows for Loomy's background scheduler. The owner reviews and activates them separately.",
    catalog,
    "Call workflow_build now for these apps: " + wf.scope.join(", ") + ". Include disconnected accounts.",
    'Example tool arguments: {"nodes":[{"capability":"drive.search"},{"kind":"summarize"}]}. Choose the relevant operations for this request. Use config only for values supplied by the user. Omit unknown inputs.',
    "For monitoring, choose unattended reads. The server fills in a default read for each remaining app, adds a summary and sets the requested timing (hourly for continuous monitoring). Only include writes if explicitly requested. They require approval.",
    "Plain text cannot save the workflow. Repair tool errors, then stop after success.",
  ].join("\n");
  return catalog + "\n" + [
    "The user wants a saved visual workflow. Identify its sources, transformations, destinations and timing. Call workflow_build this turn. Plain text does not save a workflow.",
    "Use one action node per operation, including disconnected apps. Omit unknown IDs, account details, triggers, names, edges and approvals when unnecessary. The server fills defaults and reports missing inputs on the draft. Never invent targets.",
    'Example shape: {"nodes":[{"id":"files","capability":"drive.search","config":{"query":"budget"}},{"capability":"docs.read","config":{"documentId":"{{files.files.0.id}}"}},{"kind":"summarize"}]}. Use {{nodeId.field}} for scalar outputs. Use workflow_catalog to look up paths. Do not copy the example into unrelated plans.',
    "For independent sources use a summarize node to join their data. Its only output is text. Omit the destination body to use the summary. For dependencies use edges with from and to. The server inserts a private approval before each write. Use a create operation for a new resource. A Gmail write only creates an unsent draft.",
    "For all repositories use github.repos.list feeding github.pulls.list and/or github.issues.list. Only a newly opened GitHub issue can be an event trigger. Use githubRepository for that trigger and {{trigger.title}}, {{trigger.number}}, {{trigger.body}} or {{trigger.url}}.",
    "For unattended monitoring use non-interactive reads and a summary. Never add a write unless the user requested it. Respect explicit timing. Continuous monitoring defaults to hourly. A draft never starts a schedule.",
    "If validation fails, repair the inputs and call workflow_build again. After success stop. Ask a single question only if the underlying goal is unclear or unsupported.",
  ].join("\n");
}

/** Offer read-only discovery and one idempotent draft builder. Retry a prose-only answer once within the same durable turn. */
export function installWorkflowTools(registry: ReturnType<typeof createRegistry>, wf: WorkflowBridge, statuses?: AppConnectionStatuses) {
  const result = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], isError });
  const retry = wf.addition ? "Use workflow_add_sources now with just the new reads. Leave unknown inputs blank."
    : wf.monitor ? "No draft was saved. Call workflow_build now with only read nodes. Omit unknown inputs. " + monitorChoices(wf.scope)
    : wf.scope?.length
      ? "No draft was saved. Use the workflow_build tool with the requested action nodes now. Do not print the call in chat. The owner will connect apps and supply missing settings later."
      : "No workflow was saved. Use workflow_build now with the requested app operations. Correct any tool errors. Leave unknown IDs out. If the goal itself is unclear, ask one specific question.";
  const save = async (payload: WorkflowBuildInput) => {
    const text = await wf.build(payload);
    // The actor renders the saved version. A second completion can incorrectly claim activation.
    return { ...result(text, !wf.saved()), control: { terminate: Boolean(wf.planning && wf.saved()) } };
  };
  registry.install(defineExtension({
    name: "loomy-workflows",
    hooks: wf.planning ? [hook(GenerationTask, {
      async onYield(_answer, api, ctx) {
        if (wf.saved()) return;
        // onYield resets the harness turn count. Bound retries using its persisted continuation, including after restart.
        const recent = await api.entries({ order: "descending" }, 32, undefined, ctx);
        const lastUser = recent.items.flatMap(entry => entry.model ?? []).find(message => message.role === "user");
        if (lastUser && lastUser.content !== retry) return { kind: "continue" as const, continue: retry };
      },
    })] : [],
    tools: [
      defineTool({
        name: "workflow_catalog",
        description: "Inspect supported apps, account status, available read/write operations, inputs, restrictions and example output paths. Optional app name or id. This performs no external action.",
        parameters: obj({ app: opt(str({ maxLength: 80 })) }), replay: "safe",
        execute: async ({ app }) => {
          const key = app?.trim().toLowerCase();
          const catalog = workflowCatalog(statuses);
          const selected = key ? catalog.filter(item => item.id === key || item.name.toLowerCase() === key ||
            item.operations.some(op => op.id === key || op.id.split(".")[0] === key)) : catalog;
          return selected.length ? result(JSON.stringify(selected)) : result("Choose an app from " + catalog.map(item => item.id).join(", "), true);
        },
      }),
      defineTool({
        name: "workflow_list", description: "List this bot's saved visual workflows.", parameters: obj({}), replay: "safe",
        execute: async () => result(await wf.list()),
      }),
      wf.addition || wf.monitor ? defineTool({
        name: wf.addition ? "workflow_add_sources" : "workflow_build",
        description: wf.addition
          ? "Add only the new reads requested for the existing summary. Never runs or activates the draft."
          : "Save an inactive monitoring workflow. Supply one read capability per app. The server joins the results and applies the requested schedule.",
        parameters: obj({ nodes: sourceNodes(wf), name: opt(str({ maxLength: 120 })) }), replay: "safe",
        execute: async ({ nodes, name }) => save({
          name: wf.addition ? undefined : name,
          nodes: nodes.map(({ capability, config }, index) => ({ capability, config, kind: "action", id: "source" + (index + 1) })),
        }),
      }) : defineTool({
        name: "workflow_build",
        description: "Save one inactive workflow draft. Supply nodes with capability and optional config. Defaults to action nodes and automatic links. Include kind=summarize to combine results. Repair validation errors and retry. Never performs an app action.",
        parameters: buildParameters, replay: "safe",
        execute: async ({ nodes, edges, steps, ...options }) => {
          if (nodes?.length && steps?.length) return result("Use nodes or steps, not both.", true);
          if (nodes?.some(n => n.inputs?.length && n.config)) return result("Use either config or inputs for each action.", true);
          const payload: WorkflowBuildInput = steps?.length ? {
            ...options, steps: steps.map(step => ({ ...step, inputs: step.inputs ?? [] })),
          } : {
            ...options, edges, nodes: (nodes ?? []).map((node, index) => ({
              ...node, id: node.id ?? "step" + (index + 1), kind: node.kind ?? "action",
            })),
          };
          return save(payload);
        },
      }),
    ],
  }));
}
