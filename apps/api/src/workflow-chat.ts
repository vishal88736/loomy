/** Compile a model proposal against the user's app scope, or recover an unambiguous catalog request. */
import type { AppConnectionStatuses, AppId, CapabilityId, WorkflowDraftBody, WorkflowNode, WorkflowSnapshot } from "@loomy/contracts";
import { APP_BY_ID, CAPABILITY_BY_ID, REAL_APPS, type AppDefinition } from "@loomy/contracts/apps";
import { describeSchedule } from "@loomy/contracts/schedule";
import { isIssueTrigger, operationOutputs, outputReference, requiredOperationFields, validateWorkflowGraph } from "@loomy/contracts/workflow";
import {
  buildWorkflowFromInput, compileWorkflowGraph, layoutWorkflowNodes, normalizeCapabilitySlug,
  type CompiledWorkflowResult, type WorkflowBuildInput, type WorkflowGraphNodeInput,
} from "./workflow-builder.js";
import {
  applyNamedInputs, excludesPlanning, extractDriveQuery, extractNotionPage, extractSlackChannel, mentionedApps, repositoryIn,
  requestedAppScope, requestedIssueRepository, requestedWorkflowSchedule, unsupportedWorkflowEvent,
  workflowClarification, workflowIntent, workflowSetupQuestion,
} from "./workflow-planner.js";

const invalid = (message: string): CompiledWorkflowResult => ({ ok: false, errors: [message] });

/** Select a non-interactive read with the fewest prerequisites, never a mutation or a new picker. */
function monitoringStep(app: AppDefinition): WorkflowGraphNodeInput {
  const [read] = app.capabilities.filter(cap => cap.kind === "read" && !cap.interactive && !cap.requiresApproval)
    .sort((a, b) => requiredOperationFields(a.id).length - requiredOperationFields(b.id).length);
  return { id: app.id, kind: "action", capability: read.id, label: app.displayName + " · " + read.label };
}

/** Separate instructions to save the workflow from instructions to modify app data. */
function requestedChanges(intent: string) {
  const actions = intent
    .replace(/\bsave (?:an? |the |this |my )?(?:workflow|automation|agent|bot|draft)\b/gi, " ")
    .replace(/\b(?:do not|don['’]t|never|without)\s+(?:post|send|writ|shar|notif|publish|edit|updat|creat|sav)\w*\b[^.;,\n]*/gi, " ")
    // Normalize a directed handoff, but leave "read the digest in ..." as a read.
    .replace(/\b(?:posts?|sends?|publishes|publish|shares?|saves?|writes?|appends?)\s+(?:it|(?:an? |the |my )?(?:summary|digest|brief|report|results?|output))\s+(?:in|on|into|to)\s+/gi, "post to ");
  const write = /\b(?:append|posts?|publish|sends?|notify|reply|edit|rename|update|replace|writes?|add|share|upload|save)\b/i.test(actions) ||
    /\b(?:creates?|make|draft|to|into)\s+(?:(?:an?|the|new|my|google)\s+)*(?:doc(?:ument)?s?|files?|forms?|tasks?|decks?|slides?|messages?|sheets?|emails?|issues?|events?|slack|notion|contacts?|albums?|meetings?)\b/i.test(actions);
  const targets = new Set<AppId>();
  if (write) {
    // Infer a destination only with an explicit direction. Other requests need a model proposal.
    for (const match of actions.matchAll(/\b(?:to|into|posts?|notify|append|creates?|make|write|save|add|(?:post|publish|write|save)\s+(?:it\s+)?(?:in|on))\s+(?:(?:to|in|on|an?|the|my|new|google|a row to)\s+)*(slack|notion|docs?|documents?|sheets?|google chat|tasks?)\b/gi)) {
      const app = mentionedApps(match[1])[0];
      if (app) targets.add(app.id);
    }
  }
  return { actions, write, targets };
}

/** Find the scope on the server even if the model returns only a subset, or a short scope-only proposal. */
export function workflowScope(text: string, statuses: AppConnectionStatuses) {
  return requestedAppScope(text, REAL_APPS.filter(app => statuses[app.id] === "connected").map(app => app.id));
}

/** Narrow simple catalog digests to reads. Keep the graph builder for triggers, transformations and destinations. */
export function isScopeMonitor(text: string) {
  const intent = workflowIntent(text);
  return !!requestedWorkflowSchedule(text) && !requestedChanges(intent).write && requestedIssueRepository(intent) === undefined &&
    !/\b(?:(?<!even )if|unless|filter|branch|condition|transform|format|template|depend(?:s|ency|encies)?)\b/i.test(intent);
}

const sourceLead = /^((?:(?:can|could|would) you )?(?:please )?(?:also )?)(?:include|add|incorporate|bring in|pull in)\s+/i;

/** Route an explicit follow-up to the preceding card. Ordinary app commands keep their own tools. */
export function isWorkflowAddition(text: string) {
  const intent = workflowIntent(text);
  if (excludesPlanning(intent)) return false;
  const lead = sourceLead.exec(intent);
  if (!lead || /\b(?:new|another|separate) (?:workflow|digest|automation|agent)\b/i.test(intent)) return false;
  const reference = /\b(?:(?:this|that|the|my|same|our) (?:workflow|summary|digest|report|brief|draft|automation)|(?:to|in|into) (?:it|that|this))\b/i;
  if (reference.test(intent)) return true;
  // "Add a task" is a one-off action. A short "add <app>" must name just the source.
  const source = intent.slice(lead[0].length).replace(/\s+(?:too|as well)\b[.!?]*$/i, "").replace(/[.!?]+$/, "");
  return mentionedApps(source).some(app =>
    [app.id, app.displayName, app.displayName.replace(/^Google /, "")].some(name => name.toLowerCase() === source.toLowerCase()));
}

/** Merge only new, unattended reads into one saved digest. Keep all original inputs, approvals and links. */
export function extendChatWorkflow(
  current: WorkflowDraftBody, text: string, input: WorkflowBuildInput | undefined, statuses: AppConnectionStatuses,
): CompiledWorkflowResult {
  if (!isWorkflowAddition(text) || current.nodes.filter(n => n.kind === "summarize").length !== 1 || current.nodes.some(isIssueTrigger)) {
    return invalid("Choose a draft with one summary to add a source.");
  }
  const request = text.trim().replace(sourceLead, "Include ");
  const intent = workflowIntent(request);
  if (requestedWorkflowSchedule(request) !== undefined || requestedChanges(intent).write ||
      /\b(?:remove|replace|exclude|except|instead|without|do not|don['’]t|never|activate|start|run)\b/i.test(intent)) {
    return invalid("Add the sources for this summary first. Request changes to timing or destinations separately.");
  }
  if (input && (input.githubRepository !== undefined || input.cron || input.timezone ||
      ("nodes" in input && (input.edges?.length || input.nodes.some(n => n.kind !== "action" && n.kind !== "summarize"))))) {
    return invalid("Supply just the new read operations. The draft already has its own trigger and links.");
  }
  const proposal = compileChatWorkflow("Summarize " + request, input, statuses);
  if (!proposal.ok) return proposal;
  const additions: WorkflowNode[] = [];
  const ids = new Set(current.nodes.map(n => n.id));
  const capabilities = new Set(current.nodes.map(n => n.capability));
  const named = mentionedApps(intent);
  const scope = workflowScope(request, statuses);
  for (const node of proposal.draft.nodes) {
    if (node.kind !== "action") continue;
    const cap = node.capability && CAPABILITY_BY_ID.get(node.capability);
    if (!cap || cap.kind !== "read" || cap.requiresApproval || cap.interactive || cap.id === "photos.get_selection") {
      return invalid("Only unattended reads can be added to this summary.");
    }
    if (!scope && named.length && !named.some(app => app.id === cap.app)) return invalid("Use only the newly requested apps.");
    if (Object.values(node.config).some(value => typeof value !== "string" || value.includes("{{") || !text.includes(value))) {
      return invalid("Leave unknown settings blank. Use only inputs from the current message.");
    }
    if (capabilities.has(cap.id)) continue;
    capabilities.add(cap.id);
    let id = "source" + (additions.length + 1);
    while (ids.has(id)) id += "_";
    ids.add(id);
    additions.push({ ...node, id, label: cap.label });
  }
  if (!additions.length) return invalid("Which new source should I add? The existing draft is unchanged.");
  if (!scope && !named.length && additions.length > 1) return invalid("Name the apps to include in this summary.");
  // Reuse the compiler's port matching and GitHub fan-out. Take only links for the new sources
  // so auto-wiring can never rewrite the owner's existing graph or turn manual runs into schedules.
  const { name, cron, timezone, nodes, edges } = current;
  const combined = compileWorkflowGraph({ name, cron, timezone, nodes: [...nodes, ...additions], edges });
  if (!combined.ok) return combined;
  const added = new Set(additions.map(n => n.id));
  const draft = {
    name, cron, timezone, nodes: [...nodes, ...additions],
    edges: [...edges, ...combined.draft.edges.filter(e => added.has(e.from) || added.has(e.to))],
  };
  const check = validateWorkflowGraph(draft);
  if (!check.ok) return check;
  draft.nodes = layoutWorkflowNodes(draft.nodes, draft.edges, check.order);
  return { ...check, draft };
}

/** Preserve explicit inputs for the small, unambiguous subset of instructions that needs no model. */
function fallbackNodes(text: string, scope: AppDefinition[] | undefined, changes: ReturnType<typeof requestedChanges>): WorkflowGraphNodeInput[] {
  const apps = scope ?? mentionedApps(changes.actions);
  const intent = workflowIntent(text);
  const explicit = intent.toLowerCase().split(/[^a-z0-9_.]+/).map(token => CAPABILITY_BY_ID.get(token.replace(/\.$/, "") as CapabilityId));
  const steps: WorkflowGraphNodeInput[] = [];
  const add = (capability: CapabilityId, config?: Record<string, string>) => {
    steps.push({ id: "step" + (steps.length + 1), kind: "action", capability, config });
  };
  for (const cap of explicit) if (cap) add(cap.id);
  if (steps.length) return steps;
  const watchIssue = requestedIssueRepository(intent) !== undefined;
  const { write, targets } = changes;
  if (write && (!targets.size || /\b(?:edit|rename|update|replace|delete|existing)\b/i.test(intent))) return [];
  for (const app of apps) {
    if (targets.has(app.id)) continue;
    if (app.id === "github") {
      if (watchIssue) continue;
      const repo = repositoryIn(intent);
      if (!repo) add("github.repos.list");
      if (/\b(?:pull requests?|prs?|pr requests?)\b/i.test(intent)) add("github.pulls.list", repo ? { repo } : {});
      if (/\bissues?\b/i.test(intent)) add("github.issues.list", repo ? { repo } : {});
      if (repo && !steps.some(step => step.capability?.startsWith("github."))) return [];
    } else if (app.id === "google-drive") {
      const query = extractDriveQuery(text);
      add("drive.search", query ? { query } : {});
    } else if (app.id === "google-forms" && /\bresponses?\b/i.test(intent)) {
      add("forms.summarize");
    } else {
      steps.push(monitoringStep(app));
    }
  }
  if (steps.length && (!targets.size || /\b(?:summari[sz]e|summary|brief|digest|report)\b/i.test(text))) {
    steps.push({ id: "summary", kind: "summarize" });
  }
  for (const target of targets) {
    const app = APP_BY_ID.get(target)!;
    const creates = app.capabilities.filter(cap => cap.kind === "write" && !cap.id.endsWith(".update"));
    if (creates.length !== 1) return [];
    const channel = target === "slack" && extractSlackChannel(intent);
    const pageId = target === "notion" && extractNotionPage(intent);
    add(creates[0].id, channel ? { channel } : pageId ? { pageId } : {});
  }
  return steps;
}

/** A generated reference has to address an actual scalar output, not a port name or array. */
function checkReferences(nodes: WorkflowNode[]) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  for (const node of nodes) {
    if (node.kind !== "action") continue;
    for (const [field, input] of Object.entries(node.config)) {
      const values = Array.isArray(input) ? [...input] : [input];
      for (const [index, value] of values.entries()) {
        if (typeof value !== "string" || !value.includes("{{")) continue;
        for (const [token, path] of value.matchAll(outputReference)) {
          const [id, ...keys] = path.split(".");
          const source = byId.get(id)!; // The graph validator already proved ancestry.
          const name = keys.map(key => /^\d+$/.test(key) ? "0" : key).join(".");
          if (source.kind === "summarize" && /^(?:text|body|notes)$/.test(field) &&
              /^(?:summary|content|result|values|output)$/.test(name)) {
            // A digest has just one scalar. A destination body always wants that text.
            values[index] = String(values[index]).replace(token, "{{" + id + ".text}}");
            continue;
          }
          const outputs = source.kind === "summarize" ? ["text"]
            : isIssueTrigger(source) ? ["repo", "number", "title", "body", "url", "createdAt"]
            : source.kind === "trigger" ? ["occurrenceId", "cron", "timezone"]
            : source.capability ? operationOutputs[source.capability] : [];
          if (!outputs.includes(name)) {
            return "Unknown output " + path + ". Use a field from " + id + " such as " + outputs.join(", ") + ".";
          }
        }
      }
      node.config[field] = Array.isArray(input) ? values : values[0];
    }
  }
}

/** Apply request constraints before any draft is persisted. A failed proposal can be repaired in the same turn. */
export function compileChatWorkflow(
  text: string, input: WorkflowBuildInput | undefined, statuses: AppConnectionStatuses,
): CompiledWorkflowResult {
  if (excludesPlanning(text)) return invalid("Answer the user's question without creating a draft.");
  const intent = workflowIntent(text);
  const scope = workflowScope(text, statuses);
  if (scope && !scope.length) return invalid("I couldn't match that set of apps. Name the apps to include or check your connections in Apps.");
  const schedule = requestedWorkflowSchedule(text);
  if (schedule === null) return invalid("Choose a supported interval in minutes or hours, or specify a day and time.");
  const issueRepo = requestedIssueRepository(intent);
  const unsupported = unsupportedWorkflowEvent(intent);
  if (unsupported) return invalid(unsupported);
  const clarification = !input && workflowClarification(intent);
  if (input?.githubRepository !== undefined && issueRepo === undefined) {
    return invalid("Only use githubRepository when watching newly opened issues. Put a repository for a normal read on the action instead.");
  }
  if (!input && clarification && !scope && !schedule && !/\b(?:summary|summari[sz]e|digest|prs?|pull requests?)\b/i.test(text)) {
    return invalid(clarification);
  }
  const constraints = {
    ...(issueRepo !== undefined ? { githubRepository: issueRepo } : {}),
    ...schedule,
  };
  const changes = requestedChanges(intent);
  const named = mentionedApps(changes.actions);
  const monitor = !changes.write && issueRepo === undefined && Boolean(scope || (named.length &&
    (schedule || /\b(?:watch|monitor|check|track|digest|summary|summari[sz]e)\b/i.test(intent))));
  let proposal: WorkflowBuildInput;
  if (input && "steps" in input && !scope && !monitor) {
    proposal = { ...input, ...constraints };
  } else {
    const nodes: WorkflowGraphNodeInput[] = !input ? fallbackNodes(text, scope, changes)
      : "nodes" in input ? [...input.nodes]
        : input.steps.map((step, i) => ({ ...step, id: "step" + (i + 1), kind: "action" }));
    if (scope || monitor) {
      const allowed = new Set((scope ?? named).map(app => app.id));
      const covered = new Set<AppId>();
      for (const node of nodes) {
        if (node.kind !== "action" || !node.capability) continue;
        const cap = CAPABILITY_BY_ID.get(normalizeCapabilitySlug(node.capability) as CapabilityId);
        if (!cap) continue;
        if (!allowed.has(cap.app)) return invalid("Use only apps in the requested scope. Remove " + cap.id + ".");
        if (cap.id === "photos.get_selection" && (schedule || !/\b(?:picker|selected photos|photo selection)\b/i.test(intent))) {
          return invalid("Picker sessions are temporary. Use photos.albums.list for background checks.");
        }
        if (cap.interactive || (monitor && cap.requiresApproval)) {
          return invalid("Use non-interactive reads only for monitoring. Remove " + cap.id + ".");
        }
        if (input && scope && monitor) {
          if (covered.has(cap.app) && !named.some(app => app.id === cap.app) &&
              !(cap.app === "github" && /\b(?:pull requests?|prs?|issues?)\b/i.test(intent)) &&
              !/\b(?:all|every|multiple) (?:reads?|operations?)\b/i.test(intent)) {
            return invalid("Select one read for " + APP_BY_ID.get(cap.app)!.displayName + ". Omit any extra operations.");
          }
          const args = [...Object.values(node.config ?? {}), ...(node.inputs ?? []).map(pair => pair.value)];
          if (args.some(arg => typeof arg === "string" && arg.trim() && !text.includes(arg.trim()) && !arg.includes("{{"))) {
            return invalid("Remove guessed inputs from " + cap.id + ". Leave unknown settings blank for the owner.");
          }
        }
        covered.add(cap.app);
      }
      for (const app of scope ?? []) {
        if (covered.has(app.id)) continue;
        const step = monitoringStep(app);
        while (nodes.some(n => n.id === step.id)) step.id += "_";
        nodes.push(step);
      }
      if (monitor && nodes.some(n => n.kind === "action") && !nodes.some(n => n.kind === "summarize")) {
        let id = "summary";
        while (nodes.some(n => n.id === id)) id += "_";
        nodes.push({ id, kind: "summarize" });
      }
    }
    if (!nodes.length) return invalid("Which apps should I use, and what should I read or change?");
    proposal = { ...input, ...constraints, nodes };
  }
  const compiled = buildWorkflowFromInput(proposal);
  if (!compiled.ok) return compiled;
  const referenceError = checkReferences(compiled.draft.nodes);
  if (referenceError) return invalid(referenceError);
  const trigger = compiled.draft.nodes.find(isIssueTrigger);
  if (trigger) {
    if (issueRepo === undefined) return invalid("This request did not specify a new GitHub issue trigger.");
    const watched = issueRepo.toLowerCase();
    if (compiled.draft.nodes.some(node => {
      const target = String(node.config.repo ?? "").toLowerCase();
      return node.capability === "github.issue.create" && (!target || !watched || target === watched);
    })) return invalid("The issue trigger cannot create an issue in the same watched repository (infinite loop). Choose a different target.");
  }
  if (!scope) {
    const covered = new Set(compiled.draft.nodes.map(node => node.app));
    const missing = named.filter(app => !covered.has(app.id));
    if (missing.length) return invalid("Include the requested operations for " + missing.map(a => a.displayName).join(", ") + ".");
  }
  for (const app of changes.targets) {
    if (!compiled.draft.nodes.some(n => n.app === app && n.capability && CAPABILITY_BY_ID.get(n.capability)?.requiresApproval)) {
      return invalid("Include the requested write to " + APP_BY_ID.get(app)!.displayName + " with its destination.");
    }
  }
  if (changes.targets.size && compiled.draft.nodes.some(n => n.app && n.capability &&
      CAPABILITY_BY_ID.get(n.capability)?.kind === "write" && !changes.targets.has(n.app) && !named.some(app => app.id === n.app))) {
    return invalid("Keep writes limited to the requested destinations.");
  }
  if (scope && changes.write && !compiled.draft.nodes.some(n => n.kind === "approval")) {
    return invalid("Specify which action and destination to use for the requested write.");
  }
  if (!trigger && /\b(?:manual(?:ly)?|only (?:when|on) (?:i |my )?(?:run|request|demand)|no schedule)\b/i.test(intent)) {
    delete compiled.draft.cron;
    delete compiled.draft.timezone;
    compiled.draft.nodes = compiled.draft.nodes.map(node => node.kind === "trigger"
      ? { ...node, label: "Manual run", config: {} } : node);
  }
  const nodes = applyNamedInputs(text, compiled.draft.nodes);
  for (const node of nodes) {
    if (node.kind !== "action") continue;
    for (const [field, value] of Object.entries(node.config)) {
      if (!/(?:Id|^channel|^repo|^threadTs|^spaceName|^to)$/.test(field) || typeof value !== "string" || !value) continue;
      if (value.includes("{{") || intent.includes(value) || value === "primary" || value === "@default") continue;
      return invalid("Use only user-supplied identifiers or output references. Omit " + field + " on " + node.capability + ".");
    }
  }
  if (nodes !== compiled.draft.nodes) {
    const draft = { ...compiled.draft, nodes };
    const check = validateWorkflowGraph(draft);
    if (!check.ok) return check;
    return { ...check, draft };
  }
  return compiled;
}

/** Report only persisted facts. Leave the editable list of missing inputs on the card. */
export function workflowReceipt(snapshot: WorkflowSnapshot): string {
  const { workflow, version, missingConnections = [], missingInputs = [] } = snapshot;
  const apps = new Set(version.nodes.flatMap(n => n.app ? [n.app] : []));
  const action = version.version > 1 ? "Updated your workflow draft to v" + version.version : "Saved a workflow draft";
  const notes = [workflow.status === "active" ? "Updated the active workflow." : action + " for " + apps.size + (apps.size === 1 ? " app." : " apps.")];
  if (version.cron && workflow.status === "draft") {
    notes.push("After activation it runs in the background, even with chat closed. " + describeSchedule(version.cron) + " (" + version.timezone + ").");
  }
  if (version.nodes.some(n => n.kind === "approval")) notes.push("Each write needs your approval.");
  if (version.nodes.some(n => n.capability === "gmail.draft.create")) notes.push("Gmail creates unsent drafts only.");
  if (version.nodes.some(n => n.capability === "photos.albums.list")) notes.push("Photos checks only albums created by Loomy.");
  if (missingConnections.length) notes.push("Connect " + missingConnections.length + (missingConnections.length === 1 ? " app" : " apps") + " in Apps.");
  if (missingInputs.length) notes.push(workflowSetupQuestion(version));
  return notes.join(" ");
}
