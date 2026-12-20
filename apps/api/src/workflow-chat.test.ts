/** Test chat intent, catalog coverage and recovery independently of provider wording. */
import { expect, test } from "vitest";
import { REAL_APPS } from "@loomy/contracts/apps";
import { operationFields } from "@loomy/contracts/workflow";
import { formatCapabilityRegistry, workflowCatalog } from "./workflow-builder.js";
import { compileChatWorkflow, extendChatWorkflow, isScopeMonitor, isWorkflowAddition, workflowReceipt } from "./workflow-chat.js";
import { planWorkflowFromChat, requestedWorkflowSchedule, workflowRequest } from "./workflow-planner.js";

test("standing agent requests and handoffs enter planning without hijacking ordinary chat", () => {
  for (const text of [
    "Need a bot that runs 24-7 and checks all the " + REAL_APPS.length + " apps after I go offline",
    "I want an assistant watching all my integrations around the clock",
    "Check all connected apps every 30 minutes",
    "Set up a bot to keep an eye on Gmail and Tasks while I sleep",
    "Monitor GitHub and Slack 24/7",
    "Watch Gmail and post the summary to Slack each morning",
    "Summarize my inbox in a Google Doc using a workflow",
    "Please automate the weekly Google Forms response digest",
    "Build me a workflow between Drive and Sheets",
  ]) expect(workflowRequest(text), text).toBe(text);
  for (const text of [
    "What can all these apps do?", "How would I build a 24/7 assistant?",
    "Show me all connected apps", "Don't create a workflow for Slack", "Read my Gmail now",
    "Can you explain autonomous agents?", "List workflows", "Remind me to check Slack every day",
    "Post this to Slack: \"make a workflow for all apps\"",
  ]) expect(workflowRequest(text), text).toBeUndefined();
});

test("a model can inspect the same catalog, field requirements and outputs used to compile its draft", () => {
  const statuses = { github: "connected", slack: "revoked" } as const;
  const catalog = workflowCatalog(statuses);
  const instructions = formatCapabilityRegistry(statuses);
  expect(catalog.map(app => app.id)).toEqual(REAL_APPS.map(app => app.id));
  for (const app of REAL_APPS) {
    const record = catalog.find(item => item.id === app.id)!;
    expect(record.status).toBe(statuses[app.id as keyof typeof statuses] ?? "disconnected");
    for (const cap of app.capabilities) {
      const operation = record.operations.find(op => op.id === cap.id)!;
      expect(operation).toMatchObject({ description: cap.description, approval: cap.requiresApproval });
      expect(operation.fields).toEqual(operationFields(cap.id));
      expect(operation.outputs.length, cap.id).toBeGreaterThan(0);
      expect(instructions).toContain(cap.id);
    }
  }
  const operations = catalog.flatMap(app => app.operations);
  expect(operations.find(op => op.id === "sheets.read")?.required).toEqual(["spreadsheetId", "range"]);
  expect(operations.find(op => op.id === "slack.message.post")?.required).toContain("channel");
  expect(operations.find(op => op.id === "drive.search")?.outputs).toContain("files.0.id");
});

test("a broad monitoring request covers the catalog without inventing mutations, targets or a daily-only schedule", () => {
  for (const prompt of [
    "Create an autonomous agent to monitor all my apps around the clock",
    "Make an automation that reads every integration 24x7",
    "Run checks across all " + REAL_APPS.length + " apps 24-7",
  ]) {
    for (const input of [undefined, { nodes: [{ id: "mail", kind: "action" as const, capability: "gmail.read" }] }]) {
      const result = compileChatWorkflow(prompt, input, { gmail: "connected" });
      if (!result.ok) throw new Error(result.errors.join(" "));
      expect(result.draft.cron).toBe("0 * * * *");
      expect(result.draft.timezone).toBe("UTC");
      const actions = result.draft.nodes.filter(n => n.kind === "action");
      expect(actions.map(n => n.app).sort()).toEqual(REAL_APPS.map(app => app.id).sort());
      expect(actions.find(n => n.app === "google-photos")?.capability).toBe("photos.albums.list");
      expect(result.draft.nodes.some(n => n.kind === "approval")).toBe(false);
      expect(result.draft.nodes.at(-1)?.kind).toBe("summarize");
      expect(result.missingInputs.join(" ")).toMatch(/documentId/);
      expect(result.missingInputs.join(" ")).toMatch(/threadTs/);
    }
  }
});

test("only catalog digests with known timing can use the narrower read tool", () => {
  expect(isScopeMonitor("Check every connected app every hour even if chat is closed.")).toBe(true);
  expect(isScopeMonitor('Every morning, check all apps and search Drive for "send to Slack".')).toBe(true);
  for (const text of [
    "Check all apps weekly and post the summary to Slack",
    "Every hour, check all apps and filter out old items",
    "Every morning, check all apps if there are overdue tasks",
    "Check all apps on the first business day of each quarter",
    "When a new GitHub issue opens, check all apps",
  ]) expect(isScopeMonitor(text), text).toBe(false);
});

test("scope, exclusions and explicit schedules come from this request and owner", () => {
  const statuses = { gmail: "connected", github: "connected", slack: "revoked", "google-tasks": "disconnected" } as const;
  for (const [prompt, apps, cron] of [
    ["Monitor every connected app every 20 minutes in India", ["gmail", "github"], "*/20 * * * *"],
    ["Build a workflow to check all connected apps except Gmail every two hours", ["github"], "0 */2 * * *"],
    ["Create an agent to watch Gmail and Tasks every Friday at 3:30 PM UTC", ["gmail", "google-tasks"], "30 15 * * 5"],
    ["Monitor Gmail around the clock", ["gmail"], "0 * * * *"],
    ["Keep checking Google Docs in the background", ["google-docs"], "0 * * * *"],
    ["Check every connected app 24 hours a day without sending email", ["gmail", "github"], "0 * * * *"],
  ] as const) {
    const result = compileChatWorkflow(prompt, undefined, statuses);
    if (!result.ok) throw new Error(result.errors.join(" "));
    expect(result.draft.nodes.filter(n => n.app).map(n => n.app).sort()).toEqual([...apps].sort());
    expect(result.draft.cron).toBe(cron);
    expect(result.draft.timezone).toBe(prompt.includes("India") ? "Asia/Kolkata" : "UTC");
  }
  expect(compileChatWorkflow("Check all connected apps every hour", undefined, {})).toMatchObject({ ok: false });
  expect(compileChatWorkflow("Create a workflow", undefined, statuses)).toMatchObject({ ok: false });
  expect(compileChatWorkflow("Build a workflow for all apps every 10 seconds", undefined, statuses)).toMatchObject({ ok: false });
});

test("the model cannot pass off an empty graph, a fake field, or an invented write as a monitoring workflow", () => {
  const text = "Monitor all connected apps continuously";
  const statuses = { gmail: "connected", slack: "connected" } as const;
  const write = compileChatWorkflow(text, { nodes: [{ id: "post", kind: "action", capability: "slack.message.post" }] }, statuses);
  expect(write.ok).toBe(false);
  const invalid = compileChatWorkflow("Build a workflow to check my inbox", {
    nodes: [{ id: "mail", kind: "action", capability: "gmail.read", inputs: [{ field: "folder", value: "private" }] }],
  }, statuses);
  expect(invalid.ok).toBe(false);
  expect(compileChatWorkflow("Make a workflow to inspect Gmail", {
    nodes: [{ id: "start", kind: "trigger" }],
  }, statuses).ok).toBe(false);
});

test("catalog monitoring asks for one read per app unless the user requests the extra operations", () => {
  const statuses = { github: "connected", "google-forms": "connected" } as const;
  const nodes = ["github.repos.list", "github.pulls.list", "github.issues.list"].map((capability, i) => ({
    kind: "action" as const, capability, id: "source" + i,
  }));
  const monitor = "Check every connected app hourly";
  expect(compileChatWorkflow(monitor, { nodes }, statuses).ok).toBe(false);
  const detailed = monitor + " including GitHub issues and pull requests across my repos";
  const result = compileChatWorkflow(detailed, { nodes }, statuses);
  expect(result.ok && result.draft.nodes.filter(n => n.app === "github")).toHaveLength(3);
  const extra = ["forms.read", "forms.summarize"].map((capability, i) => ({
    kind: "action" as const, capability, id: "form" + i,
  }));
  expect(compileChatWorkflow(detailed, { nodes: [...nodes, ...extra] }, statuses).ok).toBe(false);
});

test("a smaller scope, quoted payload, or informational request cannot silently expand permissions", () => {
  const read = { id: "mail", kind: "action" as const, capability: "gmail.read" };
  for (const prompt of ["How can I monitor Gmail daily?", "Show me my workflows", "Please don't save a workflow."]) {
    expect(compileChatWorkflow(prompt, { nodes: [read] }, {}).ok, prompt).toBe(false);
  }
  expect(compileChatWorkflow("Monitor all 3 apps hourly", undefined, {}).ok).toBe(false);
  const named = compileChatWorkflow("Monitor all 2 apps, Gmail and Slack every hour", undefined, {});
  expect(named.ok && named.draft.nodes.flatMap(n => n.app ?? []).sort()).toEqual(["gmail", "slack"]);
  const google = compileChatWorkflow("Monitor all my Google apps daily", undefined, {});
  expect(google.ok && google.draft.nodes.flatMap(n => n.app ?? []).sort()).toEqual(
    REAL_APPS.map(a => a.id).filter(id => id.startsWith("google-") || id === "gmail").sort(),
  );
  const result = compileChatWorkflow('Monitor Drive for "send to Slack every minute" every 2 hours', undefined, {});
  expect(result.ok && result.draft.cron).toBe("0 */2 * * *");
  expect(result.ok && result.draft.nodes.flatMap(n => n.app ?? [])).toEqual(["google-drive"]);
  const incomplete = compileChatWorkflow("Build a workflow to read Gmail and post to Slack", { nodes: [read] }, {});
  expect(incomplete).toMatchObject({ ok: false, errors: [expect.stringMatching(/Slack/)] });
});

test("an unattended draft neither invents a target nor substitutes an unrelated event", () => {
  const proposed = { nodes: [{ id: "doc", kind: "action" as const, capability: "docs.read", config: { documentId: "guessed_id" } }] };
  const unknown = compileChatWorkflow("Monitor all apps hourly", proposed, {});
  expect(unknown.ok).toBe(false);
  const trigger = { id: "t", kind: "trigger" as const, config: { event: "github.issue.opened", repo: "wrong/repo" } };
  const issue = compileChatWorkflow("On every new GitHub issue in acme/notes create a Google Doc", {
    nodes: [trigger, { id: "doc", kind: "action", capability: "docs.create" }],
  }, {});
  expect(issue.ok && issue.draft.nodes[0].config.repo).toBe("acme/notes");
  const manual = compileChatWorkflow("Create a manual workflow to read Gmail only when I run it", {
    cron: "* * * * *", nodes: [{ id: "mail", kind: "action", capability: "gmail.read" }],
  }, {});
  expect(manual.ok && manual.draft.cron).toBeUndefined();
  expect(manual.ok && manual.draft.nodes[0].config).toEqual({});
});

test("a named monitor cannot be mistaken for a meeting brief with a Slack write", () => {
  const prompt = "Monitor Calendar, Drive, Gmail and Slack 24/7";
  expect(planWorkflowFromChat(prompt)).toBeUndefined();
  const result = compileChatWorkflow(prompt, undefined, {});
  expect(result.ok && result.draft.nodes.flatMap(n => n.app ?? []).sort()).toEqual(["gmail", "google-calendar", "google-drive", "slack"]);
  expect(result.ok && result.draft.nodes.some(node => node.kind === "approval")).toBe(false);
});

test("omitted inputs are recovered from the user's words and later edits keep the same draft", () => {
  const text = "Every 2 hours read spreadsheet team_data range Tab!A1:B5 and turn the rows into a Google Doc.";
  for (const proposal of [undefined, { nodes: [
    { id: "read", kind: "action" as const, capability: "sheets.read", config: { range: "Tab!A1:B5" } },
    { id: "write", kind: "action" as const, capability: "docs.create" },
  ] }]) {
    const result = compileChatWorkflow(text, proposal, {});
    if (!result.ok) throw new Error(result.errors.join(" "));
    expect(result.missingInputs).toEqual([]);
    expect(result.draft.nodes.find(n => n.app === "google-sheets")?.config).toEqual({ spreadsheetId: "team_data", range: "Tab!A1:B5" });
    expect(result.draft.nodes.find(n => n.app === "google-docs")?.capability).toBe("docs.create");
    expect(result.draft.nodes.filter(n => n.kind === "approval")).toHaveLength(1);
  }
  const result = compileChatWorkflow("Monitor every integration around the clock", undefined, {});
  if (!result.ok) throw new Error(result.errors.join(" "));
  const saved = {
    workflow: { id: "wf", botId: "bot", status: "draft" as const, currentVersion: 2, createdAt: "", updatedAt: "" },
    version: { ...result.draft, version: 2, createdAt: "" },
  };
  const edit = planWorkflowFromChat("Use document ID doc_XYZ, spreadsheetId=table_abc, range Data!A2:D5 and Slack channel C012345", saved);
  expect(edit).toMatchObject({ kind: "update", workflowId: "wf", expectedVersion: 2 });
  expect(edit?.draft.nodes.find(n => n.app === "google-docs")?.config.documentId).toBe("doc_XYZ");
  expect(edit?.draft.nodes.find(n => n.app === "google-sheets")?.config).toEqual({ spreadsheetId: "table_abc", range: "Data!A2:D5" });
  expect(edit?.draft.nodes.find(n => n.app === "slack")?.config.channel).toBe("C012345");
  expect(edit?.draft.edges).toEqual(saved.version.edges);
  expect(planWorkflowFromChat("Use Slack channel C999999 to post a message now", saved)).toBeUndefined();
});

test("named monitors enforce the requested scope and use non-interactive reads, including linear proposals", () => {
  const prompt = "Monitor Gmail weekly";
  const inbox = { id: "inbox", kind: "action" as const, capability: "gmail.read" };
  for (const capability of ["gmail.draft.create", "slack.thread.read", "photos.pick"]) {
    const extra = { id: "different", kind: "action" as const, capability };
    expect(compileChatWorkflow(prompt, { nodes: [inbox, extra] }, {}).ok, capability).toBe(false);
  }
  for (const input of [undefined, { nodes: [inbox] }, { steps: [{ capability: inbox.capability, inputs: [] }] }]) {
    const result = compileChatWorkflow(prompt, input, {});
    if (!result.ok) throw new Error(result.errors.join(" "));
    expect(result.draft.cron).toBe("0 9 * * 1");
    expect(result.draft.nodes.map(node => node.kind)).toEqual(["trigger", "action", "summarize"]);
  }
  expect(compileChatWorkflow("Check Google Photos hourly", { nodes: [
    { id: "session", kind: "action", capability: "photos.get_selection" },
  ] }, {}).ok).toBe(false);
  const named = compileChatWorkflow("Save a workflow to check all connected apps without sending messages every week on Friday", undefined, { gmail: "connected" });
  expect(named.ok && named.draft.cron).toBe("0 9 * * 5");
});

test("a broad summary with an explicit destination cannot become a read-only success", () => {
  const prompt = "Check every connected app every hour and post a digest to Slack C01234";
  const statuses = { gmail: "connected", slack: "connected" } as const;
  const justReads = { nodes: [{ id: "first", kind: "action" as const, capability: "gmail.read" }] };
  expect(compileChatWorkflow(prompt, justReads, statuses).ok).toBe(false);
  const recovered = compileChatWorkflow(prompt, undefined, statuses);
  if (!recovered.ok) throw new Error(recovered.errors.join(" "));
  expect(recovered.draft.nodes.map(n => n.capability ?? n.kind)).toEqual(["trigger", "gmail.read", "summarize", "approval", "slack.message.post"]);
  expect(recovered.draft.nodes.at(-1)?.config.channel).toBe("C01234");
  expect(compileChatWorkflow("Monitor Gmail and send a digest to Slack C01234", {
    nodes: [...justReads.nodes, { id: "second", kind: "action", capability: "slack.thread.read" }],
  }, {}).ok).toBe(false);
});

test("a summary sent in or on an app keeps the read, destination and approval even without a model proposal", () => {
  for (const [prompt, read, write] of [
    ["Build a workflow to search Notion and post the digest in Slack channel C012345", "notion.pages.search", "slack.message.post"],
    ["Create a workflow that reads Slack and saves the summary in Notion page project_123", "slack.thread.read", "notion.blocks.append"],
    ["Make a workflow to read Calendar and publish a brief on Google Chat", "calendar.list", "chat.message.create"],
    ["Set up a workflow that reads Gmail and writes the report into Google Docs", "gmail.read", "docs.create"],
  ]) {
    const result = compileChatWorkflow(prompt, undefined, {});
    if (!result.ok) throw new Error(prompt + " — " + result.errors.join(" "));
    expect(result.draft.nodes.map(n => n.capability ?? n.kind)).toEqual(["trigger", read, "summarize", "approval", write]);
  }
  const readsOnly = compileChatWorkflow("Build a workflow to search Notion and post the digest in Slack", {
    nodes: [
      { id: "source", kind: "action", capability: "notion.pages.search" },
      { id: "destination", kind: "action", capability: "slack.thread.read" },
    ],
  }, {});
  expect(readsOnly).toMatchObject({ ok: false, errors: [expect.stringMatching(/write to Slack/)] });
  for (const text of [
    "Monitor Gmail and read the digest in Slack",
    "Monitor Notion but do not post the summary in Slack",
    'Monitor Drive for "post the report in Slack" every hour',
  ]) {
    const result = compileChatWorkflow(text, undefined, {});
    expect(result.ok && result.draft.nodes.every(n => n.kind !== "approval"), text).toBe(true);
  }
});

test("a search term stays with its source and cannot set the schedule or redirect the digest", () => {
  const prompt = "Create a workflow that searches Notion for weekly updates, summarizes the pages and posts the summary in Slack channel C012345 after I approve it.";
  const result = compileChatWorkflow(prompt, undefined, {});
  if (!result.ok) throw new Error(result.errors.join(" "));
  expect(result.draft.nodes.find(n => n.app === "notion")?.config.query).toBe("weekly updates");
  expect(result.draft.nodes.at(-1)?.config.channel).toBe("C012345");
  expect(result.missingInputs).toEqual([]);
  expect(requestedWorkflowSchedule(prompt)).toBeUndefined();
  const defaultSchedule = compileChatWorkflow("Build a workflow to search Notion and post a digest to Slack", undefined, {});
  expect(result.draft.cron).toBe(defaultSchedule.ok && defaultSchedule.draft.cron);
  expect(workflowRequest("Search Notion for weekly updates", [])).toBeUndefined();
  const multi = compileChatWorkflow('Every two hours search Drive for "briefs" and search Notion for "send to Slack every minute"', undefined, {});
  if (!multi.ok) throw new Error(multi.errors.join(" "));
  expect(multi.draft.cron).toBe("0 */2 * * *");
  expect(multi.draft.nodes.flatMap(n => n.app ? [[n.app, n.config.query]] : [])).toEqual([
    ["google-drive", "briefs"], ["notion", "send to Slack every minute"],
  ]);
  const unrelated = compileChatWorkflow('Monitor Drive and search Notion for "Release notes" every hour', undefined, {});
  if (!unrelated.ok) throw new Error(unrelated.errors.join(" "));
  expect(unrelated.draft.nodes.find(n => n.app === "google-drive")?.config.query).toBeUndefined();
  expect(unrelated.draft.nodes.find(n => n.app === "notion")?.config.query).toBe("Release notes");
});

test("quoted search data and negative clauses do not grant extra destinations or name a channel", () => {
  const prompt = 'Monitor Notion for "channel C012345" and post the digest to Slack';
  const draft = compileChatWorkflow(prompt, undefined, {});
  expect(draft.ok && draft.draft.nodes.at(-1)?.config.channel).toBeUndefined();
  const reads = [{ id: "source", kind: "action" as const, capability: "notion.pages.search" }];
  const post = { id: "post", kind: "action" as const, capability: "slack.message.post" };
  expect(compileChatWorkflow(prompt, { nodes: [...reads, { ...post, config: { channel: "C012345" } }] }, {}).ok).toBe(false);
  expect(compileChatWorkflow(prompt, { nodes: [...reads, post, { id: "extra", kind: "action", capability: "docs.create" }] }, {}).ok).toBe(false);
  const monitor = compileChatWorkflow("Monitor Gmail but do not post the summary in Slack", undefined, {});
  expect(monitor.ok && monitor.draft.nodes.flatMap(node => node.app ?? [])).toEqual(["gmail"]);
});

test("cadence edits preserve the workflow and do not invent a channel from an uppercase word", () => {
  const result = compileChatWorkflow("Monitor Slack DAILY at 11:30 UTC", undefined, {});
  if (!result.ok) throw new Error(result.errors.join(" "));
  expect(result.draft.nodes.find(node => node.app === "slack")?.config).not.toHaveProperty("channel");
  const saved = {
    workflow: { id: "wf", botId: "bot", status: "draft" as const, currentVersion: 2, createdAt: "", updatedAt: "" },
    version: { ...result.draft, version: 2, createdAt: "" },
  };
  const edit = planWorkflowFromChat("Change it to every Saturday", saved);
  expect(edit).toMatchObject({ kind: "update", workflowId: "wf", draft: { cron: "30 11 * * 6" } });
  expect(edit?.draft.edges).toEqual(saved.version.edges);
});

test("follow-up source requests are distinct from unrelated questions, one-off actions and new drafts", () => {
  for (const text of [
    "Also include Google Tasks in this digest.", "Can you add GitHub pulls to it?",
    "Add Calendar too", "Add Google Tasks", "Please pull in my upcoming meetings for the same report",
    "Could you also include Slack?", "Include the latest form responses in that summary.",
  ]) expect(isWorkflowAddition(text), text).toBe(true);
  for (const text of [
    "Add a Google Task", "Add a meeting to Calendar too", "What does the summary include?",
    "Don't add Gmail to the summary", "Include Gmail in a new workflow", "Make a new digest",
    'Post "add Gmail to this digest" to Slack', "Read the latest email", "Change this to hourly",
  ]) expect(isWorkflowAddition(text), text).toBe(false);
});

test("each app can join every other app in a digest without a write or a schedule change", () => {
  for (const first of REAL_APPS) {
    const plan = compileChatWorkflow("Summarize " + first.displayName + " every two hours", undefined, {});
    if (!plan.ok) throw new Error(first.id + ": " + plan.errors.join(", "));
    for (const second of REAL_APPS) {
      if (second.id === first.id) continue;
      const pair = first.id + " + " + second.id;
      const result = extendChatWorkflow(plan.draft, "Also include " + second.displayName + " in that summary.", undefined, {});
      if (!result.ok) throw new Error(pair + ": " + result.errors.join(", "));
      const { nodes, edges, cron } = result.draft;
      const summary = nodes.find(n => n.kind === "summarize");
      expect(nodes.flatMap(n => n.app ?? []).sort(), pair).toEqual([first.id, second.id].sort());
      expect(edges.filter(e => e.to === summary?.id), pair).toHaveLength(2);
      expect(nodes.some(n => n.kind === "approval"), pair).toBe(false);
      expect(cron, pair).toBe(plan.draft.cron);
    }
  }
});

test("the model can select a new read without replacing manual timing, user inputs or approval links", () => {
  const base = compileChatWorkflow('Build a manual workflow to search Drive for "briefs" and post the digest to Slack channel C012345', undefined, {});
  if (!base.ok) throw new Error(base.errors.join(" "));
  const before = structuredClone(base.draft);
  const result = extendChatWorkflow(base.draft, "Include upcoming meetings in that summary", {
    nodes: [{ id: "trigger", kind: "action", capability: "calendar.list" }],
  }, {});
  if (!result.ok) throw new Error(result.errors.join(" "));
  expect(base.draft).toEqual(before);
  expect(result.draft.name).toBe(before.name);
  expect(result.draft.cron).toBeUndefined();
  expect(result.draft.edges.slice(0, before.edges.length)).toEqual(before.edges);
  for (const { position: _, ...node } of before.nodes) expect(result.draft.nodes.find(n => n.id === node.id)).toMatchObject(node);
  const source = result.draft.nodes.find(n => n.capability === "calendar.list")!;
  const summary = result.draft.nodes.find(n => n.kind === "summarize")!;
  expect(result.draft.edges).toContainEqual(expect.objectContaining({ from: source.id, to: summary.id }));
  expect(result.draft.nodes.filter(n => n.kind === "approval")).toHaveLength(1);
  expect(result.missingInputs).toEqual([]);
});

test("chat asks for one missing setting at a time and accepts answers without interpreting quoted instructions", () => {
  const result = compileChatWorkflow("Monitor Drive and Notion every two hours", undefined, {});
  if (!result.ok) throw new Error(result.errors.join(" "));
  const first = {
    workflow: { id: "wf", botId: "bot", status: "draft" as const, currentVersion: 1, createdAt: "", updatedAt: "" },
    version: { ...result.draft, version: 1, createdAt: "" }, missingInputs: result.missingInputs,
  };
  expect(workflowReceipt(first)).toContain("Set the Google Drive query");
  const next = planWorkflowFromChat('Set the Google Drive query to "send to Slack every minute"', first);
  expect(next).toMatchObject({ kind: "update", workflowId: "wf", expectedVersion: 1, draft: { cron: "0 */2 * * *" } });
  expect(next!.reply).toContain("Set the Notion query");
  const second = {
    workflow: { ...first.workflow, currentVersion: 2 },
    version: { ...next!.draft, version: 2, createdAt: "" },
  };
  const finished = planWorkflowFromChat("Set the Notion query to weekly reports", second);
  expect(finished?.reply).toContain("Review the card");
  expect(finished?.draft.nodes.flatMap(n => n.app ? [[n.app, n.config.query]] : [])).toEqual([
    ["google-drive", "send to Slack every minute"], ["notion", "weekly reports"],
  ]);
  expect(finished?.draft.edges).toEqual(first.version.edges);
  expect(planWorkflowFromChat('Set the Notion query to "{{trigger.cron}}"', second)).toBeUndefined();
});

test("a source edit rejects writes, unexpected sources, duplicate reads, temporary pickers and invented inputs", () => {
  const base = compileChatWorkflow("Monitor Gmail every hour", undefined, {});
  if (!base.ok) throw new Error(base.errors.join(" "));
  for (const [app, capability, config] of [
    ["Calendar", "calendar.create"], ["Calendar", "tasks.list"], ["Gmail", "gmail.read"],
    ["Photos", "photos.pick"], ["Photos", "photos.get_selection"], ["Docs", "docs.read", { documentId: "imagined" }],
    ["Drive", "drive.search", { query: "secret" }],
  ] as const) {
    const result = extendChatWorkflow(base.draft, "Include " + app + " in this digest", {
      nodes: [{ id: "extra", kind: "action", capability, config }],
    }, {});
    expect(result.ok, capability).toBe(false);
  }
  for (const text of [
    "Include Tasks in this digest and send it to Slack", "Add Tasks to this workflow and run it now",
    "Add Tasks to this workflow every five minutes", "Also include Tasks in this digest instead of Gmail",
  ]) expect(extendChatWorkflow(base.draft, text, undefined, {}).ok, text).toBe(false);
  const proposed = extendChatWorkflow(base.draft, "Include Calendar in this digest", {
    cron: "* * * * *", nodes: [{ id: "extra", kind: "action", capability: "calendar.list" }],
  }, {});
  expect(proposed.ok).toBe(false);
  const recovered = extendChatWorkflow(base.draft, "Add Tasks too", undefined, {});
  expect(recovered.ok && recovered.draft.nodes.map(n => n.capability).filter(Boolean)).toEqual(["gmail.read", "tasks.list"]);
});
