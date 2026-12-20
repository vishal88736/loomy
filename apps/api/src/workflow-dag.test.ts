/** End-to-end 15-app connected DAG compilation, data handoff, approval-gate, and guardrail tests. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { REAL_APPS, type AppId, type CapabilityId } from "@loomy/contracts/apps";
import { validateWorkflowGraph } from "@loomy/contracts/workflow";
import { ConnectionService, FixtureStore, executeCapability } from "@loomy/providers";
import { compileWorkflowGraph, formatCapabilityRegistry } from "./workflow-builder.js";
import { compileChatWorkflow } from "./workflow-chat.js";
import { createWorkflow, decideWorkflowGate, executeWorkflowRun } from "./workflows.js";
import { resolveWriteRequest, summarizeUpstream } from "./workflow-ports.js";
import { newOwnerState } from "./state.js";

const tempDirs: string[] = [];

async function makeFixtureEnv() {
  const dir = await mkdtemp(join(tmpdir(), "loomy-dag-"));
  tempDirs.push(dir);
  const connections = new ConnectionService(new FixtureStore(dir));
  const ownerId = "owner-15app";
  const botId = "bot-15app";
  for (const app of REAL_APPS) {
    await connections.connect(ownerId, app.id);
  }
  const photos = (await connections.list(ownerId, "google-photos"))[0];
  const picker = await connections.photos.create(ownerId, photos.id);
  await connections.photos.fixtureComplete(ownerId, photos.id, picker.sessionId);
  const state = newOwnerState();
  state.bots.push({ id: botId, name: "All 15 Apps", instructions: "", createdAt: new Date().toISOString() });
  return { connections, ownerId, botId, state, sessionId: picker.sessionId };
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runAllGates(
  env: Awaited<ReturnType<typeof makeFixtureEnv>>,
  workflowId: string,
  runId: string,
  denyNodeId?: string,
) {
  env.state.runs.push({ id: runId, botId: env.botId, prompt: "run", status: "running", createdAt: new Date().toISOString() });
  let wfRun = await executeWorkflowRun({
    state: env.state,
    connections: env.connections,
    ownerId: env.ownerId,
    botId: env.botId,
    runId,
    workflowId,
    occurrenceId: `occ-${runId}`,
    save: async () => {},
  });
  const approvedTargets: string[] = [];
  const deniedTargets: string[] = [];
  let safety = 0;
  while (wfRun.status === "waiting" && safety++ < 10) {
    const gate = wfRun.steps.find((s) => s.status === "waiting_approval");
    expect(gate?.approvalId).toBeTruthy();
    const shouldApprove = gate!.targetNodeId !== denyNodeId;
    if (shouldApprove) approvedTargets.push(gate!.targetNodeId ?? gate!.nodeId);
    else deniedTargets.push(gate!.targetNodeId ?? gate!.nodeId);
    const decided = await decideWorkflowGate({
      state: env.state,
      connections: env.connections,
      ownerId: env.ownerId,
      botId: env.botId,
      workflowId,
      workflowRunId: wfRun.id,
      approvalId: gate!.approvalId!,
      approved: shouldApprove,
      save: async () => {},
    });
    expect(decided).not.toBeNull();
    wfRun = decided!.workflowRun;
  }
  return { wfRun, approvedTargets, deniedTargets };
}

describe("15-app connected DAG compilation and execution matrix", () => {
  const coveredApps = new Set<AppId>();

  test("a generated summary reference delivers actual sheet rows to a gated document", async () => {
    const env = await makeFixtureEnv();
    const request = "Every 3 hours read spreadsheet team_data range Tab!A1:B5 and make a Google Doc.";
    const compile = (text: string) => compileChatWorkflow(request, { nodes: [
      { id: "source", kind: "action", capability: "sheets.read", config: { range: "Tab!A1:B5" } },
      { id: "digest", kind: "summarize" },
      { id: "write", kind: "action", capability: "docs.create", config: { text } },
    ] }, {});
    expect(compile("{{source.unknown}}")).toMatchObject({ ok: false, errors: [expect.stringContaining("values.0.0")] });
    const result = compile("{{digest.values}}");
    if (!result.ok) throw new Error(result.errors.join(" "));
    expect(result.missingInputs).toEqual([]);
    const snap = createWorkflow(env.state, env.botId, result.draft)!;
    const { wfRun, approvedTargets } = await runAllGates(env, snap.workflow.id, "sheet-to-doc");
    expect(approvedTargets).toEqual(["write"]);
    expect(env.state.approvals[0].preview).toContain("Demo row");
    expect(wfRun.status).toBe("completed");
    expect(wfRun.steps.find(step => step.nodeId === "write")?.input).toMatchObject({ text: expect.stringContaining("Demo row") });
  });

  test("a large source cannot crowd later app results out of a bounded digest", () => {
    const text = summarizeUpstream({
      messages: [{ subject: "Inbox " + "x".repeat(4500) }],
      doc: "Document " + "y".repeat(1500),
      tasks: [{ title: "Last source" }],
    });
    expect(text.length).toBeLessThanOrEqual(4000);
    for (const sample of ["Inbox", "Document", "Last source", "…"]) expect(text).toContain(sample);
  });

  test("a failed read does not prevent independent checks or produce a false combined summary", async () => {
    const env = await makeFixtureEnv();
    const result = compileWorkflowGraph({ nodes: [
      { id: "photos", kind: "action", capability: "photos.get_selection", config: { sessionId: "expired_session" } },
      { id: "mail", kind: "action", capability: "gmail.read" },
      { id: "digest", kind: "summarize" },
    ] });
    if (!result.ok) throw new Error(result.errors.join(" "));
    const snap = createWorkflow(env.state, env.botId, result.draft)!;
    const { wfRun } = await runAllGates(env, snap.workflow.id, snap.workflow.id);
    expect(wfRun.status).toBe("failed");
    expect(Object.fromEntries(wfRun.steps.map(s => [s.nodeId, s.status]))).toMatchObject({
      photos: "failed", mail: "completed", digest: "skipped",
    });
  });

  test("one digest can combine the actual results of every app in any order", async () => {
    const env = await makeFixtureEnv();
    const config: Partial<Record<CapabilityId, Record<string, string>>> = {
      "drive.search": { query: "budget" },
      "docs.read": { documentId: "doc_123" },
      "sheets.read": { spreadsheetId: "sheet_123", range: "Sheet1!A1:B2" },
      "slides.read": { presentationId: "deck_123" },
      "meet.read": { spaceId: "abc-defg-hij" },
      "photos.get_selection": { sessionId: env.sessionId },
      "contacts.search": { query: "Demo" },
      "forms.read": { formId: "form_123" },
      "slack.thread.read": { channel: "C012345", threadTs: "12345.123456" },
      "notion.pages.search": { query: "notes" },
    };
    const reads = REAL_APPS.map(app => {
      const cap = app.capabilities.find(c => c.kind === "read" && c.id !== "photos.pick")!;
      return { id: app.id, kind: "action" as const, capability: cap.id, config: config[cap.id] };
    });
    for (const order of [reads, [...reads].reverse()]) {
      const compiled = compileWorkflowGraph({ nodes: [...order, { id: "digest", kind: "summarize" }] });
      expect(compiled.ok ? compiled.missingInputs : compiled.errors).toEqual([]);
      if (!compiled.ok) throw new Error("Expected a connected graph");
      const snap = createWorkflow(env.state, env.botId, compiled.draft)!;
      const { wfRun, approvedTargets } = await runAllGates(env, snap.workflow.id, snap.workflow.id);
      expect(approvedTargets).toEqual([]);
      expect(wfRun.status).toBe("completed");
      for (const app of REAL_APPS) {
        expect(wfRun.steps.find(step => step.nodeId === app.id), app.id).toMatchObject({ status: "completed", attempt: 1 });
      }
      const digest = (wfRun.steps.at(-1)?.output as { text: string }).text;
      for (const sample of [
        "Welcome to the demo inbox", "Project brief", "Sample document content", "Demo row", "Overview",
        "Product roadmap sync", "abc-defg-hij", "sample.jpg", "Review release checklist", "Demo Contact",
        "Satisfaction?", "Demo Team", "Sample Slack thread message.", "acme/demo-repo", "Meeting notes",
      ]) expect(digest, sample).toContain(sample);
    }
  });

  test("several reads feeding a write share a single approval with all source results", async () => {
    const env = await makeFixtureEnv();
    const compiled = compileWorkflowGraph({
      nodes: [
        { id: "inbox", kind: "action", capability: "gmail.read" },
        { id: "drive", kind: "action", capability: "drive.search", config: { query: "profit" } },
        { id: "doc", kind: "action", capability: "docs.create" },
      ],
      edges: [{ from: "inbox", to: "doc" }, { from: "drive", to: "doc" }],
    });
    if (!compiled.ok) throw new Error(compiled.errors.join(" "));
    expect(compiled.draft.nodes.filter(n => n.kind === "approval")).toHaveLength(1);
    const snap = createWorkflow(env.state, env.botId, compiled.draft)!;
    const { wfRun, approvedTargets } = await runAllGates(env, snap.workflow.id, "combined");
    expect(approvedTargets).toEqual(["doc"]);
    const text = (wfRun.steps.find(s => s.nodeId === "doc")?.input as { text: string }).text;
    expect(text).toContain("Welcome to the demo inbox");
    expect(text).toContain("Project brief (profit)");
  });

  test("automatic trigger and approval edges never reuse IDs reserved by the model", () => {
    const result = compileWorkflowGraph({
      nodes: [
        { id: "pages", kind: "action", capability: "notion.pages.search", config: { query: "planning" } },
        { id: "calendar", kind: "action", capability: "calendar.list" },
        { id: "summary", kind: "summarize" },
        { id: "share", kind: "action", capability: "slack.message.post", config: { channel: "C123456" } },
      ],
      edges: [
        { from: "calendar", to: "summary" },
        { id: "e1", from: "pages", to: "summary" },
        { id: "e2_in", from: "summary", to: "share" },
      ],
    });
    if (!result.ok) throw new Error(result.errors.join(" "));
    const { edges, nodes } = result.draft;
    expect(new Set(edges.map(e => e.id)).size).toBe(edges.length);
    expect(edges).toContainEqual(expect.objectContaining({ id: "e1", from: "pages", to: "summary" }));
    const gate = nodes.find(n => n.kind === "approval");
    expect(edges.filter(e => e.to === "share")).toMatchObject([{ from: gate?.id }]);
  });

  test("a missing edge for an explicit output reference binds the correct dependencies", () => {
    const compiled = compileWorkflowGraph({ nodes: [
      { id: "search", kind: "action", capability: "drive.search", config: { query: "report" } },
      { id: "report", kind: "action", capability: "docs.read", config: { documentId: "{{search.files.0.id}}" } },
      { id: "post", kind: "action", capability: "slack.message.post", config: { channel: "C123456", text: "{{report.text}}" } },
    ] });
    if (!compiled.ok) throw new Error(compiled.errors.join(" "));
    expect(compiled.missingInputs).toEqual([]);
    expect(compiled.draft.edges).toContainEqual(expect.objectContaining({ from: "search", to: "report" }));
    expect(compiled.order).toEqual(["trigger", "search", "report", "gate_1", "post"]);
  });

  test("every app can have its own approved action in a single bounded graph", () => {
    const compiled = compileWorkflowGraph({
      nodes: REAL_APPS.map(app => ({
        id: app.id, kind: "action", capability: app.capabilities.find(c => c.requiresApproval)!.id,
      })),
    });
    if (!compiled.ok) throw new Error(compiled.errors.join(" "));
    const gates = compiled.draft.nodes.filter(n => n.kind === "approval");
    expect(gates).toHaveLength(REAL_APPS.length);
    for (const gate of gates) expect(compiled.draft.edges.filter(e => e.from === gate.id)).toHaveLength(1);
  });

  test("Workflow A: GitHub repos -> issues + pulls -> summarize -> Docs + Sheets + Slack (with sibling survival on deny)", async () => {
    const env = await makeFixtureEnv();
    const compiled = compileWorkflowGraph({
      name: "GitHub Daily Digest",
      cron: "0 * * * *",
      timezone: "UTC",
      nodes: [
        { id: "t", kind: "trigger", label: "Hourly" },
        { id: "repos", kind: "action", capability: "github.repos.list" },
        { id: "pulls", kind: "action", capability: "github.pulls.list" },
        { id: "issues", kind: "action", capability: "github.issues.list" },
        { id: "sum", kind: "summarize", label: "Digest" },
        { id: "doc", kind: "action", capability: "docs.create", inputs: [{ field: "title", value: "GH Digest" }] },
        { id: "sheet", kind: "action", capability: "sheets.append", inputs: [{ field: "spreadsheetId", value: "sheet_123" }, { field: "range", value: "Sheet1!A1:B1" }] },
        { id: "slack", kind: "action", capability: "slack.message.post", inputs: [{ field: "channel", value: "C01234ABC" }] },
      ],
      edges: [
        { from: "t", to: "repos" },
        { from: "repos", to: "pulls" },
        { from: "repos", to: "issues" },
        { from: "pulls", to: "sum" },
        { from: "issues", to: "sum" },
        { from: "sum", to: "doc" },
        { from: "sum", to: "sheet" },
        { from: "sum", to: "slack" },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.draft.nodes.filter((n) => n.kind === "approval")).toHaveLength(3);
    expect(compiled.missingInputs).toEqual([]);
    for (const node of compiled.draft.nodes) if (node.app) coveredApps.add(node.app);

    const snap = createWorkflow(env.state, env.botId, compiled.draft)!;
    const { wfRun, approvedTargets, deniedTargets } = await runAllGates(env, snap.workflow.id, "run-a", "sheet");
    expect(wfRun.status).toBe("completed");
    expect(deniedTargets).toEqual(["sheet"]);
    expect(approvedTargets.sort()).toEqual(["doc", "slack"]);
    expect(wfRun.steps.find((s) => s.nodeId === "sheet")?.status).toBe("skipped");
    expect((wfRun.steps.find((s) => s.nodeId === "doc")?.input as { text?: string })?.text).toMatch(/Pull requests|Issues/);
    expect((wfRun.steps.find((s) => s.nodeId === "slack")?.input as { text?: string })?.text).toMatch(/Pull requests|Issues/);
    expect((wfRun.steps.find((s) => s.nodeId === "pulls")?.output as { reposChecked?: string[] })?.reposChecked).toEqual(["acme/demo-repo"]);
    expect((wfRun.steps.find((s) => s.nodeId === "issues")?.output as { reposChecked?: string[] })?.reposChecked).toEqual(["acme/demo-repo"]);
  });

  test("Workflow B: Gmail + Notion -> summarize -> Tasks + Notion + Gmail Draft (drafts only, never sends)", async () => {
    const env = await makeFixtureEnv();
    const compiled = compileWorkflowGraph({
      name: "Inbox Follow-ups",
      cron: "0 9 * * 1-5",
      timezone: "UTC",
      nodes: [
        { id: "t", kind: "trigger", label: "Weekdays 9 AM" },
        { id: "mail", kind: "action", capability: "gmail.read" },
        { id: "notion", kind: "action", capability: "notion.pages.search", inputs: [{ field: "query", value: "Clients" }] },
        { id: "sum", kind: "summarize", label: "Summary" },
        { id: "task", kind: "action", capability: "tasks.create", inputs: [{ field: "title", value: "Reply to client" }] },
        { id: "append", kind: "action", capability: "notion.blocks.append", inputs: [{ field: "pageId", value: "page-123456" }] },
        { id: "draft", kind: "action", capability: "gmail.draft.create", inputs: [{ field: "to", value: "Jane Doe <jane@example.com>" }, { field: "subject", value: "Follow-up" }] },
      ],
      edges: [
        { from: "t", to: "mail" },
        { from: "t", to: "notion" },
        { from: "mail", to: "sum" },
        { from: "notion", to: "sum" },
        { from: "sum", to: "task" },
        { from: "sum", to: "append" },
        { from: "sum", to: "draft" },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.draft.nodes.filter((n) => n.kind === "approval")).toHaveLength(3);
    for (const node of compiled.draft.nodes) if (node.app) coveredApps.add(node.app);

    const snap = createWorkflow(env.state, env.botId, compiled.draft)!;
    const { wfRun, approvedTargets } = await runAllGates(env, snap.workflow.id, "run-b");
    expect(wfRun.status).toBe("completed");
    expect(approvedTargets.sort()).toEqual(["append", "draft", "task"]);
    const draftInput = wfRun.steps.find((s) => s.nodeId === "draft")?.input as { to?: string; body?: string };
    expect(draftInput.to).toBe("Jane Doe <jane@example.com>");
    expect(draftInput.body).toMatch(/Welcome to the demo inbox|Meeting notes/);
    expect((wfRun.steps.find((s) => s.nodeId === "task")?.input as { notes?: string })?.notes).toMatch(/Welcome to the demo inbox/);
    expect((wfRun.steps.find((s) => s.nodeId === "append")?.input as { text?: string })?.text).toMatch(/Meeting notes/);
  });

  test("Workflow C: Calendar + Contacts -> summarize -> Meet + Chat + Calendar update", async () => {
    const env = await makeFixtureEnv();
    const compiled = compileWorkflowGraph({
      name: "Meeting Prep",
      cron: "0 8 * * 1-5",
      timezone: "UTC",
      nodes: [
        { id: "t", kind: "trigger", label: "Daily 8 AM" },
        { id: "cal", kind: "action", capability: "calendar.list" },
        { id: "contacts", kind: "action", capability: "contacts.search", inputs: [{ field: "query", value: "Demo" }] },
        { id: "sum", kind: "summarize", label: "Prep brief" },
        { id: "meet", kind: "action", capability: "meet.create" },
        { id: "chat", kind: "action", capability: "chat.message.create", inputs: [{ field: "spaceId", value: "spaces/demo_team" }] },
        { id: "cal_upd", kind: "action", capability: "calendar.update", inputs: [{ field: "calendarId", value: "primary" }, { field: "eventId", value: "evt_123" }, { field: "summary", value: "Renamed Prep" }] },
      ],
      edges: [
        { from: "t", to: "cal" },
        { from: "t", to: "contacts" },
        { from: "cal", to: "sum" },
        { from: "contacts", to: "sum" },
        { from: "sum", to: "meet" },
        { from: "sum", to: "chat" },
        { from: "sum", to: "cal_upd" },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.draft.nodes.filter((n) => n.kind === "approval")).toHaveLength(3);
    for (const node of compiled.draft.nodes) if (node.app) coveredApps.add(node.app);

    const snap = createWorkflow(env.state, env.botId, compiled.draft)!;
    const { wfRun, approvedTargets } = await runAllGates(env, snap.workflow.id, "run-c");
    expect(wfRun.status).toBe("completed");
    expect(approvedTargets.sort()).toEqual(["cal_upd", "chat", "meet"]);
    const chatInput = wfRun.steps.find((s) => s.nodeId === "chat")?.input as { spaceName?: string; text?: string };
    expect(chatInput.spaceName).toBe("spaces/demo_team");
    expect(chatInput.text).toMatch(/Product roadmap sync|Demo Contact/);
  });

  test("Workflow D: Forms + Drive -> summarize -> Slides + Drive update", async () => {
    const env = await makeFixtureEnv();
    const compiled = compileWorkflowGraph({
      name: "Survey Deck",
      cron: "0 10 * * 1",
      timezone: "UTC",
      nodes: [
        { id: "t", kind: "trigger", label: "Weekly" },
        { id: "forms", kind: "action", capability: "forms.summarize", inputs: [{ field: "formId", value: "form_123" }] },
        { id: "drive", kind: "action", capability: "drive.search", inputs: [{ field: "query", value: "Survey" }] },
        { id: "sum", kind: "summarize", label: "Takeaways" },
        { id: "slides", kind: "action", capability: "slides.create", inputs: [{ field: "title", value: "Survey Takeaways" }] },
        { id: "rename", kind: "action", capability: "drive.update", inputs: [{ field: "fileId", value: "file_123" }, { field: "name", value: "Survey Reviewed" }] },
      ],
      edges: [
        { from: "t", to: "forms" },
        { from: "t", to: "drive" },
        { from: "forms", to: "sum" },
        { from: "drive", to: "sum" },
        { from: "sum", to: "slides" },
        { from: "sum", to: "rename" },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.draft.nodes.filter((n) => n.kind === "approval")).toHaveLength(2);
    for (const node of compiled.draft.nodes) if (node.app) coveredApps.add(node.app);

    const snap = createWorkflow(env.state, env.botId, compiled.draft)!;
    const { wfRun, approvedTargets } = await runAllGates(env, snap.workflow.id, "run-d");
    expect(wfRun.status).toBe("completed");
    expect(approvedTargets.sort()).toEqual(["rename", "slides"]);
    expect((wfRun.steps.find((s) => s.nodeId === "sum")?.output as { text?: string })?.text).toMatch(/2 demo responses|Project brief/);
  });

  test("Workflow E: Google Photos Picker -> summarize -> album create + Docs update (covers all 15 apps)", async () => {
    const env = await makeFixtureEnv();
    const compiled = compileWorkflowGraph({
      name: "Photos Digest",
      nodes: [
        { id: "t", kind: "trigger", label: "Manual" },
        { id: "photos", kind: "action", capability: "photos.get_selection", inputs: [{ field: "sessionId", value: env.sessionId }] },
        { id: "sum", kind: "summarize", label: "Caption summary" },
        { id: "album", kind: "action", capability: "photos.album.create", inputs: [{ field: "title", value: "Trip Highlights" }] },
        { id: "doc", kind: "action", capability: "docs.update", inputs: [{ field: "documentId", value: "doc_123" }] },
      ],
      edges: [
        { from: "t", to: "photos" },
        { from: "photos", to: "sum" },
        { from: "sum", to: "album" },
        { from: "sum", to: "doc" },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.draft.nodes.filter((n) => n.kind === "approval")).toHaveLength(2);
    for (const node of compiled.draft.nodes) if (node.app) coveredApps.add(node.app);

    const snap = createWorkflow(env.state, env.botId, compiled.draft)!;
    const { wfRun, approvedTargets } = await runAllGates(env, snap.workflow.id, "run-e");
    expect(wfRun.status).toBe("completed");
    expect(approvedTargets.sort()).toEqual(["album", "doc"]);
    expect((wfRun.steps.find((s) => s.nodeId === "doc")?.input as { text?: string })?.text).toMatch(/Items|sample\.jpg|photo/i);
    expect(coveredApps.size).toBe(15);
  });

  test("GitHub repos.list fan-out caps at 10 repos", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-fanout-"));
    tempDirs.push(dir);
    const seenUrls: string[] = [];
    const fakeRepos = Array.from({ length: 14 }, (_, i) => ({
      id: i + 1, name: `repo-${i + 1}`, full_name: `acme/repo-${i + 1}`, default_branch: "main",
      html_url: `https://github.com/acme/repo-${i + 1}`, private: false,
    }));
    const broker: NonNullable<ConstructorParameters<typeof ConnectionService>[1]> = {
      startConnection: async () => ({ providerAccountId: "gh-1", connectLink: "https://example.com/gh" }),
      status: async () => "connected",
      revoke: async () => {},
      read: async () => [],
      createDraft: async () => {},
      proxy: async <T>(_o: string, _a: string, _app: AppId, url: string): Promise<T> => {
        seenUrls.push(url);
        if (url.includes("/user/repos")) return fakeRepos as T;
        if (url.includes("/issues?")) return [{ number: 1, title: "Open bug", state: "open", html_url: url }] as T;
        return [] as T;
      },
    };
    const connections = new ConnectionService(new FixtureStore(dir), broker);
    const ownerId = "owner-fanout", botId = "bot-fanout";
    const pending = await connections.connect(ownerId, "github");
    await connections.get(ownerId, pending.id);
    const state = newOwnerState();
    state.bots.push({ id: botId, name: "Fanout", instructions: "", createdAt: "" });
    const compiled = compileWorkflowGraph({
      name: "Top 10 repos",
      nodes: [
        { id: "t", kind: "trigger" },
        { id: "repos", kind: "action", capability: "github.repos.list" },
        { id: "issues", kind: "action", capability: "github.issues.list" },
      ],
      edges: [{ from: "t", to: "repos" }, { from: "repos", to: "issues" }],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const snap = createWorkflow(state, botId, compiled.draft)!;
    state.runs.push({ id: "r1", botId, prompt: "fanout", status: "running", createdAt: new Date().toISOString() });
    const wfRun = await executeWorkflowRun({ state, connections, ownerId, botId, runId: "r1", workflowId: snap.workflow.id, occurrenceId: "o1", save: async () => {} });
    expect(wfRun.status).toBe("completed");
    const issuesOut = wfRun.steps.find((s) => s.nodeId === "issues")?.output as { reposChecked: string[]; issues: unknown[] };
    expect(issuesOut.reposChecked).toHaveLength(10);
    expect(issuesOut.issues).toHaveLength(10);
    expect(seenUrls.filter((url) => url.includes("/issues?"))).toHaveLength(10);
  });
});

describe("guardrails, self-healing validation, and capability registry", () => {
  test("returns actionable errors for cycles and unknown slugs, auto-wires omitted edges/names/triggers, normalizes aliases, and splits shared approval gates", () => {
    expect(compileWorkflowGraph({
      name: "Unknown op",
      nodes: [{ id: "t", kind: "trigger" }, { id: "x", kind: "action", capability: "foo.unknown" }],
      edges: [{ from: "t", to: "x" }],
    })).toMatchObject({ ok: false, errors: [expect.stringMatching(/foo\.unknown/)] });

    // Omitted edges, name, and trigger auto-wire cleanly (while validateWorkflowGraph itself still rejects orphans).
    const orphanDirect = validateWorkflowGraph({
      nodes: [
        { id: "t", kind: "trigger", label: "Manual", config: {} },
        { id: "a", kind: "action", label: "Read Gmail", app: "gmail", capability: "gmail.read", config: {} },
      ],
      edges: [],
    });
    expect(orphanDirect.ok).toBe(false);
    if (!orphanDirect.ok) expect(orphanDirect.errors.join(" ")).toMatch(/unreachable/i);

    const autoWired = compileWorkflowGraph({
      nodes: [
        { id: "repos", kind: "action", capability: "github.repos.list" },
        { id: "prs", kind: "action", capability: "github.prs.list" },
        { id: "issues", kind: "action", capability: "github.issues.list" },
        { id: "doc", kind: "action", capability: "google_docs.create", inputs: [{ field: "title", value: "GitHub Summary" }] },
      ],
    });
    expect(autoWired.ok).toBe(true);
    if (autoWired.ok) {
      expect(autoWired.draft.name).toBe("GitHub → Google Docs");
      expect(autoWired.draft.cron).toBe("0 9 * * *");
      expect(autoWired.draft.nodes.some((n) => n.kind === "trigger")).toBe(true);
      expect(autoWired.draft.nodes.some((n) => n.kind === "summarize")).toBe(true);
      expect(autoWired.draft.nodes.some((n) => n.kind === "approval")).toBe(true);
      expect(autoWired.draft.nodes.some((n) => n.capability === "github.pulls.list")).toBe(true);
      expect(autoWired.draft.nodes.some((n) => n.capability === "docs.create")).toBe(true);
      expect(autoWired.draft.edges.some((e) => e.from === "repos" && e.to === "prs")).toBe(true);
      expect(autoWired.draft.edges.some((e) => e.from === "repos" && e.to === "issues")).toBe(true);
    }

    // gmail.send safely normalizes to gmail.draft.create with an approval gate (never sends).
    const gmailAlias = compileWorkflowGraph({
      nodes: [
        { id: "inbox", kind: "action", capability: "gmail.read" },
        { id: "send", kind: "action", capability: "gmail.send", inputs: [{ field: "subject", value: "Reply" }] },
      ],
    });
    expect(gmailAlias.ok).toBe(true);
    if (gmailAlias.ok) {
      expect(gmailAlias.draft.nodes.find((n) => n.id === "send")?.capability).toBe("gmail.draft.create");
      expect(gmailAlias.draft.nodes.some((n) => n.kind === "approval")).toBe(true);
    }

    expect(compileWorkflowGraph({
      name: "Cycle",
      nodes: [
        { id: "t", kind: "trigger" },
        { id: "a", kind: "action", capability: "gmail.read" },
        { id: "b", kind: "summarize" },
      ],
      edges: [
        { from: "t", to: "a" },
        { from: "a", to: "b" },
        { from: "b", to: "a" },
      ],
    })).toMatchObject({ ok: false, errors: [expect.stringMatching(/cycle/i)] });

    // Shared approval gate feeding two writes must be auto-split into separate unshared gates.
    const split = compileWorkflowGraph({
      name: "Split shared gate",
      nodes: [
        { id: "t", kind: "trigger" },
        { id: "g", kind: "approval" },
        { id: "w1", kind: "action", capability: "docs.create", inputs: [{ field: "title", value: "Doc" }] },
        { id: "w2", kind: "action", capability: "slides.create", inputs: [{ field: "title", value: "Deck" }] },
      ],
      edges: [
        { from: "t", to: "g" },
        { from: "g", to: "w1" },
        { from: "g", to: "w2" },
      ],
    });
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const directGates = split.draft.edges
      .filter((e) => e.to === "w1" || e.to === "w2")
      .map((e) => e.from);
    expect(new Set(directGates).size).toBe(2);
  });

  test("enforces mandatory write approvals at both validateWorkflowGraph and executeCapability for all 15 apps", async () => {
    const env = await makeFixtureEnv();
    for (const app of REAL_APPS) {
      for (const cap of app.capabilities) {
        if (!cap.requiresApproval) continue;
        const ungated = validateWorkflowGraph({
          nodes: [
            { id: "t", kind: "trigger", label: "Manual", config: {} },
            { id: "w", kind: "action", label: cap.label, app: app.id, capability: cap.id as CapabilityId, config: {} },
          ],
          edges: [{ id: "e1", from: "t", fromOutput: "tick", to: "w", toInput: "approved" }],
        });
        expect(ungated.ok, cap.id).toBe(false);
        await expect(executeCapability(env.connections, env.ownerId, app.id, cap.id as CapabilityId, {})).rejects.toMatchObject({ status: 403 });
      }
    }
  });

  test("resolveWriteRequest rejects unresolved placeholders and literal undefined values", () => {
    expect(() => resolveWriteRequest({
      id: "w", kind: "action", label: "Post", app: "slack", capability: "slack.message.post",
      config: { channel: "C01234ABC", text: "Hello {{step1.missing}}" },
    }, "")).toThrow(/unresolved/i);
    expect(() => resolveWriteRequest({
      id: "w", kind: "action", label: "Doc", app: "google-docs", capability: "docs.create",
      config: { title: "undefined" },
    }, "")).toThrow(/missing value/i);
  });

  test("capability registry lists all 15 apps, live statuses, and platform rules", () => {
    const text = formatCapabilityRegistry({ gmail: "revoked", "google-docs": "connected", github: "connected" });
    for (const app of REAL_APPS) expect(text).toContain(`(${app.id})`);
    expect(text).toContain("Gmail (gmail) [revoked]");
    expect(text).toContain("Google Docs (google-docs) [connected]");
    expect(text).toContain("workspace-only");
    expect(text).toContain("unsent drafts ONLY");
    expect(text).toContain("Picker sessions only");
    expect(text).toContain("at most 10 recently updated repos");
  });

  test("minimal partial payloads without name, trigger, or edges auto-wire across all 15 apps", () => {
    const cases: { capability: string; expected: CapabilityId; approval: boolean }[] = [
      { capability: "gmail.send", expected: "gmail.draft.create", approval: true },
      { capability: "google_drive.search", expected: "drive.search", approval: false },
      { capability: "google_docs.create", expected: "docs.create", approval: true },
      { capability: "google_sheets.append", expected: "sheets.append", approval: true },
      { capability: "google_slides.create", expected: "slides.create", approval: true },
      { capability: "google_calendar.list", expected: "calendar.list", approval: false },
      { capability: "google_meet.create", expected: "meet.create", approval: true },
      { capability: "google_photos.pick", expected: "photos.pick", approval: false },
      { capability: "google_tasks.create", expected: "tasks.create", approval: true },
      { capability: "google_contacts.search", expected: "contacts.search", approval: false },
      { capability: "google_forms.summarize", expected: "forms.summarize", approval: false },
      { capability: "google_chat.message.create", expected: "chat.message.create", approval: true },
      { capability: "github.prs.list", expected: "github.pulls.list", approval: false },
      { capability: "slack.post", expected: "slack.message.post", approval: true },
      { capability: "notion.append", expected: "notion.blocks.append", approval: true },
    ];
    for (const item of cases) {
      const compiled = compileWorkflowGraph({
        nodes: [{ id: "op", kind: "action", capability: item.capability }],
      });
      expect(compiled.ok, item.capability).toBe(true);
      if (!compiled.ok) continue;
      expect(compiled.draft.name.length, item.capability).toBeGreaterThan(0);
      expect(compiled.draft.nodes.some((n) => n.kind === "trigger"), item.capability).toBe(true);
      expect(compiled.draft.nodes.find((n) => n.id === "op")?.capability, item.capability).toBe(item.expected);
      expect(compiled.draft.nodes.some((n) => n.kind === "approval"), item.capability).toBe(item.approval);
    }
  });
});
