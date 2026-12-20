import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppId, CapabilityId } from "@loomy/contracts";
import { executeApprovedCapability, executeCapability, invokeAdapter } from "./adapters.js";
import { ComposioClient, TOOLKIT_ALLOWLIST } from "./composio.js";
import { ConnectionService } from "./connections.js";
import { FixtureStore, ProviderError } from "./store.js";

const status = (code: number) => (error: unknown) => error instanceof ProviderError && error.status === code;

test("GitHub example repositories never reach an adapter or an approval", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-github-target-"));
  try {
    const service = new ConnectionService(new FixtureStore(dir));
    const connection = await service.connect("alice", "github");
    const account = { connection, drafts: [], pending: [] };
    const args = { repo: "Owner/Repo", title: "A real issue", issueNumber: "7" };
    for (const capability of ["github.issues.list", "github.issue.create", "github.issue.update"] as const) {
      if (capability === "github.issues.list") {
        await assert.rejects(invokeAdapter(service, "alice", account, capability, args), status(400));
      } else {
        await assert.rejects(invokeAdapter(service, "alice", account, capability, args), status(403));
      }
    }
    await assert.rejects(service.requestAction("alice", connection.id, {
      operationId: "mismatch", capability: "github.issue.create", destination: "acme/loomy",
      payload: args, summary: "Create issue",
    }, "run-1"), status(400));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

type Case = {
  app: AppId;
  capability: CapabilityId;
  args: Record<string, unknown>;
  expectUrl: string;
  expectMethod: "GET" | "POST" | "PATCH";
  mockData: unknown;
  writeCap?: { capability: CapabilityId; destination: string; args: Record<string, unknown>; expectUrl: string; expectMethod: "POST" | "PATCH"; mockData: unknown };
};

const cases: Case[] = [
  {
    app: "gmail", capability: "gmail.read", args: {},
    expectUrl: "https://gmail.googleapis.com/gmail/v1/users/me/messages", expectMethod: "GET",
    mockData: { messages: [] },
    writeCap: { capability: "gmail.draft.create", destination: "drafts", args: { subject: "Hi", body: "Draft" }, expectUrl: "https://gmail.googleapis.com/gmail/v1/users/me/drafts", expectMethod: "POST", mockData: { id: "d1" } },
  },
  {
    app: "google-drive", capability: "drive.search", args: { query: "roadmap" },
    expectUrl: "https://www.googleapis.com/drive/v3/files", expectMethod: "GET",
    mockData: { files: [{ id: "f1", name: "Roadmap", webViewLink: "https://drive.google.com/file/d/f1/view" }] },
  },
  {
    app: "google-docs", capability: "docs.read", args: { documentId: "doc_12345" },
    expectUrl: "https://docs.googleapis.com/v1/documents/doc_12345", expectMethod: "GET",
    mockData: { title: "Spec", body: { content: [{ paragraph: { elements: [{ textRun: { content: "Hello" } }] } }] } },
    writeCap: { capability: "docs.create", destination: "new", args: { title: "Notes" }, expectUrl: "https://docs.googleapis.com/v1/documents", expectMethod: "POST", mockData: { documentId: "doc_new", title: "Notes" } },
  },
  {
    app: "google-sheets", capability: "sheets.read", args: { spreadsheetId: "sheet_123", range: "Sheet1!A1:B2" },
    expectUrl: "https://sheets.googleapis.com/v4/spreadsheets/sheet_123/values/", expectMethod: "GET",
    mockData: { range: "Sheet1!A1:B2", values: [["A", "B"]] },
    writeCap: { capability: "sheets.append", destination: "sheet_123", args: { spreadsheetId: "sheet_123", range: "Sheet1!A1:B2", values: ["x", "y"] }, expectUrl: ":append", expectMethod: "POST", mockData: { updates: { updatedRange: "Sheet1!A3:B3", updatedRows: 1 } } },
  },
  {
    app: "google-slides", capability: "slides.read", args: { presentationId: "pres_123" },
    expectUrl: "https://slides.googleapis.com/v1/presentations/pres_123", expectMethod: "GET",
    mockData: { title: "Deck", slides: [{ objectId: "s1", pageElements: [{ shape: { placeholder: { type: "TITLE" }, text: { textElements: [{ textRun: { content: "Intro" } }] } } }] }] },
    writeCap: { capability: "slides.create", destination: "new", args: { title: "Pitch" }, expectUrl: "https://slides.googleapis.com/v1/presentations", expectMethod: "POST", mockData: { presentationId: "pres_new", title: "Pitch" } },
  },
  {
    app: "google-calendar", capability: "calendar.list", args: { timeMin: "2026-12-19T00:00:00Z", timeMax: "2026-12-20T00:00:00Z" },
    expectUrl: "https://www.googleapis.com/calendar/v3/calendars/primary/events", expectMethod: "GET",
    mockData: { items: [{ id: "e1", summary: "Sync", start: { dateTime: "2026-12-19T04:00:00Z" }, end: { dateTime: "2026-12-19T04:30:00Z" } }] },
    writeCap: { capability: "calendar.create", destination: "primary", args: { summary: "Review", start: "2026-12-19T06:00:00Z", end: "2026-12-19T06:30:00Z" }, expectUrl: "https://www.googleapis.com/calendar/v3/calendars/primary/events", expectMethod: "POST", mockData: { id: "e2", htmlLink: "https://calendar.google.com/event?eid=e2" } },
  },
  {
    app: "google-meet", capability: "meet.read", args: { spaceId: "meet123" },
    expectUrl: "https://meet.googleapis.com/v2/spaces/meet123", expectMethod: "GET",
    mockData: { name: "spaces/meet123", meetingUri: "https://meet.google.com/abc-defg-hij", config: { accessType: "TRUSTED" } },
    writeCap: { capability: "meet.create", destination: "new", args: {}, expectUrl: "https://meet.googleapis.com/v2/spaces", expectMethod: "POST", mockData: { name: "spaces/meet123", meetingUri: "https://meet.google.com/abc-defg-hij" } },
  },
  {
    app: "google-photos", capability: "photos.pick", args: {},
    expectUrl: "https://photospicker.googleapis.com/v1/sessions", expectMethod: "POST",
    mockData: { id: "sess_123", pickerUri: "https://photospicker.google.com/sess_123" },
  },
  {
    app: "google-tasks", capability: "tasks.list", args: {},
    expectUrl: "https://tasks.googleapis.com/tasks/v1/lists/%40default/tasks", expectMethod: "GET",
    mockData: { items: [{ id: "t1", title: "Ship release", status: "needsAction" }] },
    writeCap: { capability: "tasks.create", destination: "@default", args: { title: "Follow up" }, expectUrl: "https://tasks.googleapis.com/tasks/v1/lists/%40default/tasks", expectMethod: "POST", mockData: { id: "t2", title: "Follow up", status: "needsAction" } },
  },
  {
    app: "google-contacts", capability: "contacts.search", args: { query: "Alice" },
    expectUrl: "https://people.googleapis.com/v1/people:searchContacts", expectMethod: "GET",
    mockData: { results: [{ person: { names: [{ displayName: "Alice" }], emailAddresses: [{ value: "alice@example.com" }] } }] },
  },
  {
    app: "google-forms", capability: "forms.read", args: { formId: "form_123" },
    expectUrl: "https://forms.googleapis.com/v1/forms/form_123", expectMethod: "GET",
    mockData: { formId: "form_123", info: { title: "Feedback" }, items: [{ title: "Rating?", questionItem: {} }] },
  },
  {
    app: "google-chat", capability: "chat.spaces.list", args: {},
    expectUrl: "https://chat.googleapis.com/v1/spaces", expectMethod: "GET",
    mockData: { spaces: [{ name: "spaces/AAA111", displayName: "Eng" }] },
    writeCap: { capability: "chat.message.create", destination: "spaces/AAA111", args: { spaceName: "spaces/AAA111", text: "Hello team" }, expectUrl: "https://chat.googleapis.com/v1/spaces/AAA111/messages", expectMethod: "POST", mockData: { name: "spaces/AAA111/messages/m1" } },
  },
  {
    app: "slack", capability: "slack.thread.read", args: { channel: "C01234ABC", threadTs: "179768.001" },
    expectUrl: "https://slack.com/api/conversations.replies", expectMethod: "GET",
    mockData: { ok: true, messages: [{ user: "U1", text: "Bug report" }] },
    writeCap: { capability: "slack.message.post", destination: "C01234ABC", args: { channel: "C01234ABC", text: "Daily brief" }, expectUrl: "https://slack.com/api/chat.postMessage", expectMethod: "POST", mockData: { ok: true, ts: "179769.002", channel: "C01234ABC" } },
  },
  {
    app: "github", capability: "github.issues.list", args: { repo: "acme/loomy" },
    expectUrl: "https://api.github.com/repos/acme/loomy/issues", expectMethod: "GET",
    mockData: [{ number: 7, title: "Fix timeout", html_url: "https://github.com/acme/loomy/issues/7" }],
    writeCap: { capability: "github.issue.create", destination: "acme/loomy", args: { repo: "acme/loomy", title: "New bug", body: "Details" }, expectUrl: "https://api.github.com/repos/acme/loomy/issues", expectMethod: "POST", mockData: { number: 8, title: "New bug", html_url: "https://github.com/acme/loomy/issues/8" } },
  },
  {
    app: "notion", capability: "notion.pages.search", args: { query: "notes" },
    expectUrl: "https://api.notion.com/v1/search", expectMethod: "POST",
    mockData: { results: [{ id: "page-1234", url: "https://notion.so/page-1234" }] },
    writeCap: { capability: "notion.blocks.append", destination: "page-1234", args: { pageId: "page-1234", text: "Summary line" }, expectUrl: "https://api.notion.com/v1/blocks/page-1234/children", expectMethod: "PATCH", mockData: { results: [{ id: "blk-1" }] } },
  },
];

test("C5: all 15 adapters execute real REST shapes, verify Meet read-back, enforce owner/revoked/approval/lost-response safety", async () => {
  assert.equal(cases.length, 15);
  const dir = await mkdtemp(join(tmpdir(), "loomy-c5-"));
  try {
    for (const entry of cases) {
      const slug = TOOLKIT_ALLOWLIST[entry.app]!.slug;
      let revoked = false;
      let loseWrite = false;
      let writeCount = 0;
      const seenUrls: string[] = [];
      const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (url.pathname === "/api/v3.1/tool_router/session") return Response.json({ session_id: `trs_${slug}` });
        if (url.pathname.endsWith("/link")) {
          return Response.json({ connected_account_id: `ca_${slug}`, redirect_url: `https://connect.composio.dev/link/${slug}` });
        }
        if (url.pathname === "/api/v3.1/connected_accounts") {
          const user = url.searchParams.get("user_ids");
          if (user !== "alice") return Response.json({ items: [] });
          return Response.json({
            items: [{ id: `ca_${slug}`, status: "ACTIVE", toolkit: { slug }, is_disabled: false, auth_config: { is_disabled: false } }],
          });
        }
        assert.equal(url.pathname, "/api/v3.1/tools/execute/proxy");
        seenUrls.push(`${body.method} ${body.endpoint}`);
        if (entry.app === "notion") {
          assert.ok(Array.isArray(body.parameters) && body.parameters.some((p: { name: string; value: string; type?: string; in?: string }) => p.name === "Notion-Version" && p.value === "2022-06-28" && p.type === "header" && !("in" in p)));
        }
        if (revoked) return Response.json({ status: 401, data: { error: "revoked" } });
        if (entry.writeCap && body.endpoint.includes(entry.writeCap.expectUrl) && body.method === entry.writeCap.expectMethod) {
          if (entry.app === "google-sheets") {
            assert.match(body.endpoint, /valueInputOption=RAW/);
          }
          writeCount += 1;
          if (loseWrite) throw new Error("simulated lost write response");
          return Response.json({ status: 200, data: entry.writeCap.mockData });
        }
        return Response.json({ status: 200, data: entry.mockData });
      };

      const store = new FixtureStore(join(dir, entry.app));
      const service = new ConnectionService(store, new ComposioClient("fake-key", fetcher));
      const conn = await service.connect("alice", entry.app);
      assert.equal((await service.list("alice", entry.app))[0].status, "connected");

      // Wrong owner rejected (409/404).
      await assert.rejects(executeCapability(service, "bob", entry.app, entry.capability, entry.args), status(409));

      // Mocked success call hits expected REST endpoint & method.
      const res = await executeCapability(service, "alice", entry.app, entry.capability, entry.args);
      assert.ok(res);
      assert.ok(seenUrls.some((item) => item.startsWith(`${entry.expectMethod} `) && item.includes(entry.expectUrl)), `${entry.app}: expected ${entry.expectMethod} ${entry.expectUrl}, got ${seenUrls.join(", ")}`);
      if (entry.app === "google-meet") {
        assert.equal((res as { accessType?: string }).accessType, "TRUSTED");
      }

      // Write approval checks where app has a write capability.
      if (entry.writeCap) {
        const w = entry.writeCap;
        const denied = await service.requestAction("alice", conn.id, {
          operationId: `${entry.app}-deny`, capability: w.capability, destination: w.destination, payload: w.args, summary: `Deny ${entry.app}`,
        }, "run-1");
        assert.equal((await service.respondApproval("alice", denied.id, "deny", "run-1", (p, acc) => invokeAdapter(service, "alice", acc, p.capability, w.args))).status, "denied");
        assert.equal(writeCount, 0);

        const approved = await service.requestAction("alice", conn.id, {
          operationId: `${entry.app}-ok`, capability: w.capability, destination: w.destination, payload: w.args, summary: `Approve ${entry.app}`,
        }, "run-1");
        const dup = await Promise.all([
          service.respondApproval("alice", approved.id, "approve", "run-1", (p, acc) => invokeAdapter(service, "alice", acc, p.capability, w.args)),
          service.respondApproval("alice", approved.id, "approve", "run-1", (p, acc) => invokeAdapter(service, "alice", acc, p.capability, w.args)),
        ]);
        assert.deepEqual(dup.map((item) => item.status), ["approved", "approved"]);
        assert.equal(writeCount, 1);
        if (entry.app === "google-meet") {
          assert.ok(seenUrls.filter((item) => item.startsWith("GET https://meet.googleapis.com/v2/spaces/meet123")).length >= 2);
        }

        loseWrite = true;
        const uncertain = await service.requestAction("alice", conn.id, {
          operationId: `${entry.app}-lost`, capability: w.capability, destination: w.destination, payload: w.args, summary: `Lost ${entry.app}`,
        }, "run-1");
        assert.equal((await service.respondApproval("alice", uncertain.id, "approve", "run-1", (p, acc) => invokeAdapter(service, "alice", acc, p.capability, w.args))).status, "uncertain");
        assert.equal(writeCount, 2);
        loseWrite = false;
      }

      // Revoked access throws 409 reconnect error.
      revoked = true;
      await assert.rejects(executeCapability(service, "alice", entry.app, entry.capability, entry.args), status(409));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("C5: Google Photos selection uses Picker API only and fixture adapters work offline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-c5-fix-"));
  try {
    const service = new ConnectionService(new FixtureStore(dir));
    const connection = await service.connect("alice", "google-photos");
    const picked = await executeCapability(service, "alice", "google-photos", "photos.pick", {}) as { sessionId: string; pickerUri: string; status: string };
    assert.equal(picked.status, "pending");
    assert.notEqual(picked.sessionId, "demo-picker-session");
    assert.ok(picked.pickerUri.includes("photospicker"));
    const select = (ownerId: string, sessionId: string) =>
      executeCapability(service, ownerId, "google-photos", "photos.get_selection", { sessionId });
    await assert.rejects(select("alice", picked.sessionId), status(409));
    await assert.rejects(select("bob", picked.sessionId), status(404));
    await service.photos.fixtureComplete("alice", connection.id, picked.sessionId);
    const items = await select("alice", picked.sessionId) as { items: unknown[] };
    assert.equal(items.items.length, 1);
    const cancelled = await service.photos.create("alice", connection.id);
    await service.photos.cancel("alice", connection.id, cancelled.sessionId);
    await assert.rejects(select("alice", cancelled.sessionId), status(409));
    await service.revoke("alice", connection.id);
    await assert.rejects(select("alice", picked.sessionId), status(409));
    await assert.rejects(service.photos.get("alice", connection.id, picked.sessionId), status(409));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("review fixes: calendar.create honors calendarId and invokeAdapter rejects mismatched app", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-cal-id-"));
  const seenEndpoints: string[] = [];
  try {
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v3.1/tool_router/session") return Response.json({ session_id: "trs_c" });
      if (url.pathname.endsWith("/link")) return Response.json({ connected_account_id: "ca_c", redirect_url: "https://connect.composio.dev/link/c" });
      if (url.pathname === "/api/v3.1/connected_accounts") {
        return Response.json({ items: [{ id: "ca_c", status: "ACTIVE", toolkit: { slug: "googlecalendar" }, is_disabled: false, auth_config: { is_disabled: false } }] });
      }
      const body = JSON.parse(String(init?.body)) as { endpoint: string };
      seenEndpoints.push(body.endpoint);
      return Response.json({ status: 200, data: { id: "evt_custom", htmlLink: "https://calendar.google.com/event?eid=c" } });
    };
    const svc = new ConnectionService(new FixtureStore(dir), new ComposioClient("fake-key", fetcher));
    const calConn = await svc.connect("alice", "google-calendar");
    await svc.list("alice", "google-calendar");
    const calArgs = {
      calendarId: "team@example.com",
      summary: "Standup",
      start: "2026-12-20T09:00:00Z",
      end: "2026-12-20T09:30:00Z",
    };
    // Direct executeCapability must refuse mutating operations without an approval context.
    await assert.rejects(executeCapability(svc, "alice", "google-calendar", "calendar.create", calArgs), status(403));
    const calApproval = await svc.requestAction("alice", calConn.id, {
      operationId: "cal-op-1", capability: "calendar.create", destination: "team@example.com", payload: calArgs, summary: "Create Standup",
    }, "run-cal");
    const approvedCal = await executeApprovedCapability(svc, "alice", calApproval.id, "run-cal");
    assert.equal(approvedCal.status, "approved");
    const created = approvedCal.result as { calendarId: string };
    assert.equal(created.calendarId, "team@example.com");
    assert.ok(seenEndpoints[0]?.includes("/calendars/team%40example.com/events"));
    await assert.rejects(executeCapability(svc, "alice", "google-calendar", "slack.message.post", { channel: "C01234ABC", text: "Hi" }), status(400));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F09: forms.summarize aggregates actual response answers instead of returning only a count", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-forms-sum-"));
  try {
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v3.1/tool_router/session") return Response.json({ session_id: "trs_f" });
      if (url.pathname.endsWith("/link")) return Response.json({ connected_account_id: "ca_f", redirect_url: "https://connect.composio.dev/link/f" });
      if (url.pathname === "/api/v3.1/connected_accounts") {
        return Response.json({ items: [{ id: "ca_f", status: "ACTIVE", toolkit: { slug: "googleforms" }, is_disabled: false, auth_config: { is_disabled: false } }] });
      }
      return Response.json({
        status: 200,
        data: {
          responses: [
            { responseId: "r1", answers: { q1: { questionId: "q1", textAnswers: { answers: [{ value: "Great" }] } } } },
            { responseId: "r2", answers: { q1: { questionId: "q1", textAnswers: { answers: [{ value: "Great" }] } } } },
            { responseId: "r3", answers: { q1: { questionId: "q1", textAnswers: { answers: [{ value: "Good" }] } } } },
          ],
        },
      });
    };
    const svc = new ConnectionService(new FixtureStore(dir), new ComposioClient("fake-key", fetcher));
    await svc.connect("alice", "google-forms");
    const summary = await executeCapability(svc, "alice", "google-forms", "forms.summarize", { formId: "form_123" }) as { responseCount: number; summary: string; answeredQuestions?: Record<string, Record<string, number>> };
    assert.equal(summary.responseCount, 3);
    assert.match(summary.summary, /Great/);
    assert.match(summary.summary, /Good/);
    assert.deepEqual(summary.answeredQuestions?.q1, { Great: 2, Good: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("empty provider receipts never confirm Sheets or Notion writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-write-"));
  try {
    for (const app of ["google-sheets", "notion"] as const) {
      const write = cases.find(item => item.app === app)!.writeCap!;
      for (const data of [{}, {results:[], updates:{updatedRows:0}}]) {
        const broker = new ComposioClient("test", async () => Response.json({status:200, data}));
        broker.startConnection = async () => ({ providerAccountId: "id", connectLink: "https://connect.composio.dev/receipt" });
        broker.status = async () => "connected";
        const service = new ConnectionService(new FixtureStore(dir), broker);
        const conn = await service.connect("user", app);
        const approval = await service.requestAction("user", conn.id, {
          operationId: `${app}-${Math.random()}`, capability: write.capability, destination: write.destination, payload: write.args, summary: "Test",
        }, "run-receipt");
        let caught: unknown;
        await service.respondApproval("user", approval.id, "approve", "run-receipt", async (pending, account) => {
          try { await invokeAdapter(service, "user", account, pending.capability, write.args); }
          catch (err) { caught = err; throw err; }
        });
        assert.ok(status(503)(caught));
      }
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("Docs creation writes the approved body with real paragraph headings and verifies the saved document", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-docs-create-"));
  const calls: { url: string; method: string; body: unknown }[] = [];
  const service = new ConnectionService(new FixtureStore(dir), {
    proxy: async (_owner, _id, _app, url, method, body) => {
      calls.push({ url, method, body });
      if (method === "GET") return { documentId: "doc_123", body: { content: [
        { paragraph: { paragraphStyle: { namedStyleType: "HEADING_1" }, elements: [{ textRun: { content: "Issue\n" } }] } },
        { paragraph: { elements: [{ textRun: { content: "🍀 Details\n" } }] } },
        { paragraph: { paragraphStyle: { namedStyleType: "HEADING_2" }, elements: [{ textRun: { content: "Source\n" } }] } },
        { paragraph: { elements: [{ textRun: { content: "Link\n" } }] } },
      ] } } as never;
      if (url.includes(":batchUpdate")) return { documentId: "doc_123", replies: [{}, {}, {}] } as never;
      return { documentId: "doc_123" } as never;
    },
    startConnection: async () => ({ providerAccountId: "ca_test", connectLink: "https://connect.composio.dev/test" }),
    read: async () => [], status: async () => "connected", revoke: async () => {}, createDraft: async () => {},
  });
  try {
    const conn = await service.connect("owner", "google-docs");
    const args = { title: "New issue", text: "# Issue\n🍀 Details\n## Source\nLink" };
    const approval = await service.requestAction("owner", conn.id, {
      operationId: "docs-op-1", capability: "docs.create", destination: "new", payload: args, summary: "Create doc",
    }, "run-docs");
    const { status: decisionStatus, result } = await executeApprovedCapability(service, "owner", approval.id, "run-docs");
    assert.equal(decisionStatus, "approved");
    assert.deepEqual(calls.map(c => c.method), ["POST", "POST", "GET"]);
    assert.deepEqual(calls[0].body, { title: "New issue" });
    assert.match(calls[1].url, /doc_123:batchUpdate$/);
    const { requests } = calls[1].body as { requests: { insertText?: { text: string }; updateParagraphStyle?: { range: { startIndex: number }; paragraphStyle: { namedStyleType: string } } }[] };
    assert.equal(requests[0].insertText?.text, "Issue\n🍀 Details\nSource\nLink");
    assert.equal(requests[1].updateParagraphStyle?.paragraphStyle.namedStyleType, "HEADING_1");
    assert.equal(requests[2].updateParagraphStyle?.range.startIndex, 1 + "Issue\n🍀 Details\n".length);
    assert.equal((result as { verified: boolean }).verified, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("write capabilities fail closed across executeCapability, runWithConnection, and tampered approvals even in fixture mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-write-guard-"));
  try {
    const service = new ConnectionService(new FixtureStore(dir));
    const conn = await service.connect("alice", "github");
    const args = { repo: "acme/app", title: "Bypassed?", body: "Nope" };
    await assert.rejects(executeCapability(service, "alice", "github", "github.issue.create", args), status(403));
    await assert.rejects(
      service.runWithConnection("alice", conn.id, (acc) => invokeAdapter(service, "alice", acc, "github.issue.create", args)),
      status(403),
    );
    await assert.rejects(
      invokeAdapter(service, "alice", { connection: conn, drafts: [], pending: [] }, "github.issue.create", args),
      status(403),
    );
    const approval = await service.requestAction("alice", conn.id, {
      operationId: "tamper-1", capability: "github.issue.create", destination: "acme/app", payload: args, summary: "Create issue",
    }, "run-tamper");
    let caught: unknown;
    await service.respondApproval("alice", approval.id, "approve", "run-tamper", async (pending, acc) => {
      try {
        await invokeAdapter(service, "alice", acc, pending.capability, { ...args, title: "Tampered!" });
      } catch (err) {
        caught = err;
        throw err;
      }
    });
    assert.ok(status(403)(caught));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
