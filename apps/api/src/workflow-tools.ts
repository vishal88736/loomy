/** Planning-only tools and instructions shared by the Bedrock and Sarvam chat harnesses. */
import { createRegistry, defineExtension, defineTool, GenerationTask, hook } from "@earendil-works/pi-durable";
import { arr, map, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { AppConnectionStatuses, AppId } from "@loomy/contracts";
import { WORKFLOW_LIMITS, WORKFLOW_NODE_KINDS } from "@loomy/contracts/workflow";
import { formatCapabilityRegistry, workflowCatalog, type WorkflowBuildInput } from "./workflow-builder.js";

export type WorkflowBridge = {
  planning?: string;
  scope?: AppId[];
  saved(): boolean;
  build(input: WorkflowBuildInput): Promise<string>;
  list(): Promise<string>;
};

const retry = "No workflow was saved. Use workflow_build now with the requested app operations. Correct any tool errors. Leave unknown IDs out. If the goal itself is unclear, ask one specific question.";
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

/** Never mix the instruction to save a graph with ordinary chat or one-off app requests. */
export function workflowInstructions(wf: WorkflowBridge, statuses?: AppConnectionStatuses) {
  const catalog = formatCapabilityRegistry(statuses);
  if (!wf.planning) return catalog +
    "\nAnswer questions about supported apps from the catalog. Only use connected tools for requested one-off actions. Use workflow_build only for an explicit automation request.";
  return catalog + "\n" + [
    "The user wants a saved visual workflow. Identify its sources, transformations, destinations and timing. Call workflow_build this turn. Plain text does not save a workflow.",
    "Use one action node per operation, including disconnected apps. Omit unknown IDs, account details, triggers, names, edges and approvals when unnecessary. The server fills defaults and reports missing inputs on the draft. Never invent targets.",
    'Example shape: {"nodes":[{"id":"files","capability":"drive.search","config":{"query":"budget"}},{"capability":"docs.read","config":{"documentId":"{{files.files.0.id}}"}},{"kind":"summarize"}]}. Use {{nodeId.field}} for scalar outputs. Use workflow_catalog to look up paths. Do not copy the example into unrelated plans.',
    "For independent sources use a summarize node to join their data. Its only output is text. Omit the destination body to use the summary. For dependencies use edges with from and to. The server inserts a private approval before each write. Use a create operation for a new resource. A Gmail write only creates an unsent draft.",
    "For all repositories use github.repos.list feeding github.pulls.list and/or github.issues.list. Only a newly opened GitHub issue can be an event trigger. Use githubRepository for that trigger and {{trigger.title}}, {{trigger.number}}, {{trigger.body}} or {{trigger.url}}.",
    "For unattended monitoring use non-interactive reads and a summary. Never add a write unless the user requested it. Respect explicit timing. Continuous monitoring defaults to hourly. A draft never starts a schedule.",
    ...(wf.scope ? ["The server will add a read for each omitted app in this requested scope: " + wf.scope.join(", ") + ". You may call workflow_build with a name alone for a general digest."] : []),
    "If validation fails, repair the inputs and call workflow_build again. After success stop. Ask a single question only if the underlying goal is unclear or unsupported.",
  ].join("\n");
}

/** Offer read-only discovery and one idempotent draft builder. Retry a prose-only answer once within the same durable turn. */
export function installWorkflowTools(registry: ReturnType<typeof createRegistry>, wf: WorkflowBridge, statuses?: AppConnectionStatuses) {
  const result = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], isError });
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
      defineTool({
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
          const text = await wf.build(payload);
          // The actor renders the saved version. An extra completion can stall the card
          // or claim that a draft was activated before the owner reviewed it.
          return { ...result(text, !wf.saved()), control: { terminate: Boolean(wf.planning && wf.saved()) } };
        },
      }),
    ],
  }));
}
