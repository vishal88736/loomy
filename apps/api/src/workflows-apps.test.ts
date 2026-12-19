import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { AppId, CapabilityId, WorkflowVersion } from "@loomy/contracts";
import { REAL_APPS } from "@loomy/contracts/apps";
import { ConnectionService, FixtureStore } from "@loomy/providers";
import { newOwnerState } from "./state.js";
import { createWorkflow, decideWorkflowGate, executeWorkflowRun } from "./workflows.js";

type AccountBroker = NonNullable<ConstructorParameters<typeof ConnectionService>[1]>;

type ProxyCall = { app: AppId; url: string; method: string; body?: unknown };

function makeMockBroker(state: { revoked: Set<AppId>; calls: ProxyCall[]; drafts: { subject: string; body: string }[] }): AccountBroker {
  return {
    startConnection: async (_owner, app) => ({ providerAccountId: `ca_${app ?? "gmail"}`, connectLink: `https://app.composio.dev/link/${app ?? "gmail"}` }),
    status: async (_owner, _acct, app) => (app && state.revoked.has(app) ? "revoked" : "connected"),
    revoke: async (_owner, _acct, app) => { if (app) state.revoked.add(app); },
    read: async () => [{ subject: "Quarterly update", body: "Metrics look good." }],
    createDraft: async (_owner, _acct, draft) => { state.drafts.push(draft); },
    proxy: async <T>(_owner: string, _acct: string, app: AppId, url: string, method: "GET" | "POST" | "PATCH", body?: unknown): Promise<T> => {
      state.calls.push({ app, url, method, body });
      if (app === "google-drive") {
        return { files: [{ id: "drv-1", name: "Roadmap.docx", mimeType: "application/vnd.google-apps.document" }] } as T;
      }
      if (app === "google-contacts") {
        return { results: [{ person: { names: [{ displayName: "Alex Rivera" }], emailAddresses: [{ value: "alex@example.com" }] } }] } as T;
      }
      if (app === "google-forms") {
        return {
          responses: [
            { responseId: "r1", answers: { q1: { questionId: "q1", textAnswers: { answers: [{ value: "Great" }] } } } },
            { responseId: "r2", answers: { q1: { questionId: "q1", textAnswers: { answers: [{ value: "Good" }] } } } },
          ],
        } as T;
      }
      if (app === "google-photos") {
        if (method === "POST" && url === "https://photospicker.googleapis.com/v1/sessions") {
          return { id: "picker-sess-1", pickerUri: "https://photospicker.google.com/s1" } as T;
        }
        if (method === "GET" && url === "https://photospicker.googleapis.com/v1/sessions/picker-sess-1") {
          return { id: "picker-sess-1", mediaItemsSet: true } as T;
        }
        if (method === "GET" && url.startsWith("https://photospicker.googleapis.com/v1/mediaItems?sessionId=picker-sess-1")) {
          return { mediaItems: [{ id: "photo-wf-1", type: "PHOTO", mediaFile: { filename: "roadmap.png", mimeType: "image/png" } }] } as T;
        }
      }
      if (app === "google-docs") return { documentId: "doc-123", title: "Launch Note" } as T;
      if (app === "google-sheets") return { updates: { updatedRange: "Sheet1!A2:B2", updatedRows: 1 } } as T;
      if (app === "google-slides") return { presentationId: "pres-123", title: "Weekly Deck" } as T;
      if (app === "google-calendar") return { id: "evt-123", htmlLink: "https://calendar.google.com/event?eid=123" } as T;
      if (app === "google-meet") {
        return method === "POST"
          ? { name: "spaces/meet-123", meetingUri: "https://meet.google.com/abc-defg-hij" } as T
          : { name: "spaces/meet-123", meetingUri: "https://meet.google.com/abc-defg-hij" } as T;
      }
      if (app === "google-tasks") return { id: "task-123", title: "Ship release", status: "needsAction" } as T;
      if (app === "google-chat") return { name: "spaces/team1/messages/msg-1" } as T;
      if (app === "slack") return { ok: true, channel: "C01234ABC", ts: "1797690000.000100" } as T;
      if (app === "github") return { number: 77, title: "Follow up", html_url: "https://github.com/acme/repo/issues/77" } as T;
      if (app === "notion") return { results: [{ id: "blk-1" }] } as T;
      throw new Error(`Unexpected app ${app}`);
    },
  };
}

const READ_CASES: { app: AppId; capability: CapabilityId; config: Record<string, unknown>; check: (out: unknown) => void }[] = [
  {
    app: "google-drive",
    capability: "drive.search",
    config: { query: "Roadmap" },
    check: (out) => expect((out as { files: { name: string }[] }).files[0]?.name).toBe("Roadmap.docx"),
  },
  {
    app: "google-contacts",
    capability: "contacts.search",
    config: { query: "Alex" },
    check: (out) => expect((out as { contacts: { email: string }[] }).contacts[0]?.email).toBe("alex@example.com"),
  },
  {
    app: "google-forms",
    capability: "forms.summarize",
    config: { formId: "form_12345" },
    check: (out) => {
      const res = out as { responseCount: number; summary: string; answeredQuestions: Record<string, Record<string, number>> };
      expect(res.responseCount).toBe(2);
      expect(res.answeredQuestions.q1).toEqual({ Great: 1, Good: 1 });
      expect(res.summary).toMatch(/Great \(1\)/);
    },
  },
  {
    app: "google-photos",
    capability: "photos.pick",
    config: {},
    check: (out) => expect((out as { pickerUri: string }).pickerUri).toMatch(/^https:\/\/photospicker\.google\.com\//),
  },
];

const WRITE_CASES: {
  app: AppId;
  capability: CapabilityId;
  config: Record<string, unknown>;
  assertCalls: (calls: ProxyCall[], drafts: { subject: string; body: string }[]) => void;
}[] = [
  {
    app: "gmail",
    capability: "gmail.draft.create",
    config: { subject: "Weekly recap", body: "Summary text" },
    assertCalls: (_calls, drafts) => {
      expect(drafts).toHaveLength(1);
      expect(drafts[0]).toEqual({ subject: "Weekly recap", body: "Summary text" });
    },
  },
  {
    app: "google-docs",
    capability: "docs.create",
    config: { title: "Launch Note" },
    assertCalls: (calls) => expect(calls.filter((c) => c.method === "POST" && c.url.includes("docs.googleapis.com"))).toHaveLength(1),
  },
  {
    app: "google-sheets",
    capability: "sheets.append",
    config: { spreadsheetId: "sheet_12345", range: "Sheet1!A:B", values: ["2026-12-19", "Done"] },
    assertCalls: (calls) => expect(calls.filter((c) => c.method === "POST" && c.url.includes("sheets.googleapis.com"))).toHaveLength(1),
  },
  {
    app: "google-slides",
    capability: "slides.create",
    config: { title: "Weekly Deck" },
    assertCalls: (calls) => expect(calls.filter((c) => c.method === "POST" && c.url.includes("slides.googleapis.com"))).toHaveLength(1),
  },
  {
    app: "google-calendar",
    capability: "calendar.create",
    config: { calendarId: "team@group.calendar.google.com", summary: "Review", start: "2026-12-20T09:00:00Z", end: "2026-12-20T09:30:00Z" },
    assertCalls: (calls) => {
      const posts = calls.filter((c) => c.method === "POST" && c.url.includes("calendar"));
      expect(posts).toHaveLength(1);
      expect(posts[0].url).toContain(encodeURIComponent("team@group.calendar.google.com"));
    },
  },
  {
    app: "google-meet",
    capability: "meet.create",
    config: {},
    assertCalls: (calls) => {
      const meetCalls = calls.filter((c) => c.app === "google-meet");
      expect(meetCalls.map((c) => c.method)).toEqual(["POST", "GET"]);
    },
  },
  {
    app: "google-tasks",
    capability: "tasks.create",
    config: { title: "Ship release", taskListId: "@default" },
    assertCalls: (calls) => expect(calls.filter((c) => c.method === "POST" && c.url.includes("tasks.googleapis.com"))).toHaveLength(1),
  },
  {
    app: "google-chat",
    capability: "chat.message.create",
    config: { spaceName: "spaces/team1", text: "Hello team" },
    assertCalls: (calls) => expect(calls.filter((c) => c.method === "POST" && c.url.includes("chat.googleapis.com"))).toHaveLength(1),
  },
  {
    app: "slack",
    capability: "slack.message.post",
    config: { channel: "C01234ABC", text: "Standup update" },
    assertCalls: (calls) => expect(calls.filter((c) => c.method === "POST" && c.url.includes("chat.postMessage"))).toHaveLength(1),
  },
  {
    app: "github",
    capability: "github.issue.create",
    config: { repo: "acme/repo", title: "Follow up", body: "Action items" },
    assertCalls: (calls) => expect(calls.filter((c) => c.method === "POST" && c.url.includes("api.github.com"))).toHaveLength(1),
  },
  {
    app: "notion",
    capability: "notion.blocks.append",
    config: { pageId: "page-123456", text: "Appended notes" },
    assertCalls: (calls) => expect(calls.filter((c) => c.method === "PATCH" && c.url.includes("api.notion.com"))).toHaveLength(1),
  },
];

function buildReadDraft(app: AppId, capability: CapabilityId, config: Record<string, unknown>): Omit<WorkflowVersion, "version" | "createdAt"> {
  return {
    name: `${app} read workflow`,
    nodes: [
      { id: "trigger", kind: "trigger", label: "Manual", config: {} },
      { id: "read", kind: "action", label: `${app} read`, app, capability, config },
    ],
    edges: [{ id: "e1", from: "trigger", fromOutput: "tick", to: "read", toInput: "trigger", dataType: "schedule" }],
  };
}

function buildWriteDraft(app: AppId, capability: CapabilityId, config: Record<string, unknown>): Omit<WorkflowVersion, "version" | "createdAt"> {
  return {
    name: `${app} write workflow`,
    nodes: [
      { id: "trigger", kind: "trigger", label: "Manual", config: {} },
      { id: "approval", kind: "approval", label: "Approval", config: {} },
      { id: "write", kind: "action", label: `${app} write`, app, capability, config },
    ],
    edges: [
      { id: "e1", from: "trigger", fromOutput: "tick", to: "approval", toInput: "trigger", dataType: "schedule" },
      { id: "e2", from: "approval", fromOutput: "approved", to: "write", toInput: "content", dataType: "approval" },
    ],
  };
}

describe("F09: all 15 real app workflows execute against mocked AccountBroker REST proxy", () => {
  test("covers every app defined in REAL_APPS exactly once", () => {
    const covered = [...READ_CASES.map((c) => c.app), ...WRITE_CASES.map((c) => c.app)].sort();
    const expected = REAL_APPS.map((a) => a.id).sort();
    expect(covered).toEqual(expected);
  });

  for (const item of READ_CASES) {
    test(`read app ${item.app} (${item.capability}): succeeds when connected and fails closed when revoked`, async () => {
      const dir = await mkdtemp(join(tmpdir(), `loomy-wf-${item.app}-`));
      try {
        const mock = { revoked: new Set<AppId>(), calls: [] as ProxyCall[], drafts: [] as { subject: string; body: string }[] };
        const connections = new ConnectionService(new FixtureStore(dir), makeMockBroker(mock));
        const conn = await connections.connect("alice", item.app);
        await connections.get("alice", conn.id);

        const state = newOwnerState();
        state.bots.push({ id: "bot-1", name: "Apps", instructions: "", createdAt: new Date().toISOString() });
        const snap = createWorkflow(state, "bot-1", buildReadDraft(item.app, item.capability, item.config))!;
        state.runs.push({ id: "run-ok", botId: "bot-1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
        const wfRun = await executeWorkflowRun({
          state, botId: "bot-1", workflowId: snap.workflow.id, runId: "run-ok", occurrenceId: "occ-ok",
          connections, ownerId: "alice", save: async () => {},
        });
        expect(wfRun.status).toBe("completed");
        item.check(wfRun.steps.find((s) => s.nodeId === "read")?.output);

        // Revoke access and confirm subsequent execution fails closed with zero new proxy calls.
        mock.revoked.add(item.app);
        const callsBefore = mock.calls.length;
        state.runs.push({ id: "run-rev", botId: "bot-1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
        const revokedRun = await executeWorkflowRun({
          state, botId: "bot-1", workflowId: snap.workflow.id, runId: "run-rev", occurrenceId: "occ-rev",
          connections, ownerId: "alice", save: async () => {},
        });
        expect(revokedRun.status).toBe("failed");
        expect(mock.calls.length).toBe(callsBefore);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  for (const item of WRITE_CASES) {
    test(`write app ${item.app} (${item.capability}): deny=0 writes, approve=1 write, revoked=0 writes`, async () => {
      const dir = await mkdtemp(join(tmpdir(), `loomy-wf-${item.app}-`));
      try {
        const mock = { revoked: new Set<AppId>(), calls: [] as ProxyCall[], drafts: [] as { subject: string; body: string }[] };
        const connections = new ConnectionService(new FixtureStore(dir), makeMockBroker(mock));
        const conn = await connections.connect("alice", item.app);
        await connections.get("alice", conn.id);

        const state = newOwnerState();
        state.bots.push({ id: "bot-1", name: "Apps", instructions: "", createdAt: new Date().toISOString() });
        const snap = createWorkflow(state, "bot-1", buildWriteDraft(item.app, item.capability, item.config))!;

        // 1. Deny -> 0 writes.
        state.runs.push({ id: "run-deny", botId: "bot-1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
        const denyRun = await executeWorkflowRun({
          state, botId: "bot-1", workflowId: snap.workflow.id, runId: "run-deny", occurrenceId: "occ-deny",
          connections, ownerId: "alice", save: async () => {},
        });
        expect(denyRun.status).toBe("waiting");
        const denyApprovalId = denyRun.steps.find((s) => s.nodeId === "approval")!.approvalId!;
        await decideWorkflowGate({ state, botId: "bot-1", workflowId: snap.workflow.id, workflowRunId: denyRun.id, approvalId: denyApprovalId, approved: false, connections, ownerId: "alice", save: async () => {} });
        expect(denyRun.steps.find((s) => s.nodeId === "approval")?.status).toBe("denied");
        expect(denyRun.steps.find((s) => s.nodeId === "write")?.status).toBe("skipped");
        expect(denyRun.status).toBe("completed");
        expect(mock.calls).toHaveLength(0);
        expect(mock.drafts).toHaveLength(0);

        // 2. Approve -> exact write executed once (and Meet read-back verified).
        state.runs.push({ id: "run-ok", botId: "bot-1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
        const okRun = await executeWorkflowRun({
          state, botId: "bot-1", workflowId: snap.workflow.id, runId: "run-ok", occurrenceId: "occ-ok",
          connections, ownerId: "alice", save: async () => {},
        });
        expect(okRun.status).toBe("waiting");
        const okApprovalId = okRun.steps.find((s) => s.nodeId === "approval")!.approvalId!;
        await decideWorkflowGate({ state, botId: "bot-1", workflowId: snap.workflow.id, workflowRunId: okRun.id, approvalId: okApprovalId, approved: true, connections, ownerId: "alice", save: async () => {} });
        expect(okRun.status).toBe("completed");
        item.assertCalls(mock.calls, mock.drafts);

        // 3. Revoked before approval dispatch -> stale/interrupted, 0 additional writes.
        const callsAfterOk = mock.calls.length;
        const draftsAfterOk = mock.drafts.length;
        state.runs.push({ id: "run-rev", botId: "bot-1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
        const revRun = await executeWorkflowRun({
          state, botId: "bot-1", workflowId: snap.workflow.id, runId: "run-rev", occurrenceId: "occ-rev",
          connections, ownerId: "alice", save: async () => {},
        });
        expect(revRun.status).toBe("waiting");
        const revApprovalId = revRun.steps.find((s) => s.nodeId === "approval")!.approvalId!;
        mock.revoked.add(item.app);
        await decideWorkflowGate({ state, botId: "bot-1", workflowId: snap.workflow.id, workflowRunId: revRun.id, approvalId: revApprovalId, approved: true, connections, ownerId: "alice", save: async () => {} });
        expect(revRun.status).toBe("interrupted");
        expect(mock.calls.length).toBe(callsAfterOk);
        expect(mock.drafts.length).toBe(draftsAfterOk);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  test("google-photos workflow opens a Picker session and retrieves the same selection items", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-wf-photos-chain-"));
    try {
      const mock = { revoked: new Set<AppId>(), calls: [] as ProxyCall[], drafts: [] as { subject: string; body: string }[] };
      const connections = new ConnectionService(new FixtureStore(dir), makeMockBroker(mock));
      const conn = await connections.connect("alice", "google-photos");
      await connections.get("alice", conn.id);

      const state = newOwnerState();
      state.bots.push({ id: "bot-1", name: "Photos", instructions: "", createdAt: new Date().toISOString() });
      const snap = createWorkflow(state, "bot-1", {
        name: "Photos pick and retrieve",
        nodes: [
          { id: "trigger", kind: "trigger", label: "Manual", config: {} },
          { id: "pick", kind: "action", label: "Open picker", app: "google-photos", capability: "photos.pick", config: {} },
          { id: "select", kind: "action", label: "Get selection", app: "google-photos", capability: "photos.get_selection", config: {} },
        ],
        edges: [
          { id: "e1", from: "trigger", fromOutput: "tick", to: "pick", toInput: "trigger", dataType: "schedule" },
          { id: "e2", from: "pick", fromOutput: "sessionId", to: "select", toInput: "sessionId", dataType: "text" },
        ],
      })!;
      state.runs.push({ id: "run-photos", botId: "bot-1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const wfRun = await executeWorkflowRun({
        state, botId: "bot-1", workflowId: snap.workflow.id, runId: "run-photos", occurrenceId: "occ-photos",
        connections, ownerId: "alice", save: async () => {},
      });
      expect(wfRun.status).toBe("completed");
      const picked = wfRun.steps.find((s) => s.nodeId === "pick")?.output as { sessionId: string };
      const selected = wfRun.steps.find((s) => s.nodeId === "select")?.output as { sessionId: string; items: unknown[] };
      expect(picked.sessionId).not.toBe("picker-sess-1");
      expect(selected.sessionId).toBe(picked.sessionId);
      expect(selected.items).toEqual([{ id: "photo-wf-1", type: "PHOTO", filename: "roadmap.png", mimeType: "image/png" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
