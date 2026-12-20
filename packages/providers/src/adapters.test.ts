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

test("GitHub open issues remain visible when pull requests fill the first page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-issue-pages-"));
  try {
    const pulls = Array.from({ length: 100 }, (_, i) => ({ number: 200 - i, title: "PR", pull_request: {} }));
    const issues = Array.from({ length: 16 }, (_, i) => ({ number: 100 - i, title: "Bug " + i }));
    let source: unknown[] | null = [...pulls, ...issues];
    const pages: number[] = [];
    const broker = new ComposioClient("test", async (_request, init) => {
      const { endpoint, method } = JSON.parse(String(init?.body));
      const url = new URL(endpoint);
      assert.equal(method, "GET");
      assert.equal(url.pathname, "/repos/acme/app/issues");
      assert.equal(url.searchParams.get("state"), "open");
      const page = Number(url.searchParams.get("page") ?? 1);
      const size = Number(url.searchParams.get("per_page"));
      pages.push(page);
      const rows = source?.slice((page - 1) * size, page * size) ?? { error: "bad listing" };
      return Response.json({ status: 200, data: rows });
    });
    broker.startConnection = async () => ({ providerAccountId: "id", connectLink: "https://connect.composio.dev/github" });
    broker.status = async () => "connected";
    const service = new ConnectionService(new FixtureStore(dir), broker);
    await service.connect("alice", "github");
    const list = () => executeCapability(service, "alice", "github", "github.issues.list", { repo: "acme/app" }) as Promise<{ issues: { number: number }[] }>;
    const result = await list();
    assert.deepEqual(result.issues.map(issue => issue.number), issues.slice(0, 15).map(issue => issue.number));
    assert.deepEqual(pages.splice(0), [1, 2]);
    source = [...issues, ...pulls];
    assert.equal((await list()).issues.length, 15);
    assert.deepEqual(pages.splice(0), [1]);
    source = pulls.slice(0, 12);
    assert.deepEqual((await list()).issues, []);
    assert.deepEqual(pages.splice(0), [1]);
    source = Array(5).fill(pulls).flat();
    await assert.rejects(list(), status(409));
    assert.deepEqual(pages.splice(0), [1, 2, 3, 4, 5]);
    source = null;
    await assert.rejects(list(), status(503));
    source = [{ number: 1 }];
    await assert.rejects(list(), status(503));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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

test("Batch 2 adapter regressions: GitHub PR/number, Slides 0-match, Meet OPEN, Calendar, Docs, Sheets Unicode, Gmail, Notion, Slack", async () => {
  const { RANGE_RE } = await import("./adapter-input.js");
  assert.equal(RANGE_RE.test("売上!A1"), true);
  assert.equal(RANGE_RE.test("'Q4 売上'!A1:C10"), true);
  assert.equal(RANGE_RE.test("Sheet1!A:B"), true);
  assert.equal(RANGE_RE.test("../etc/passwd!A1"), false);
  assert.equal(RANGE_RE.test("Sheet1!A1;DROP"), false);

  const dir = await mkdtemp(join(tmpdir(), "loomy-b2-adapters-"));
  const calls: { app: AppId; url: string; method: string; body?: unknown }[] = [];
  const drafts: { subject: string; body: string; to?: string }[] = [];
  let failDocsBatch = false;
  try {
    const broker = {
      startConnection: async (_o: string, app: AppId = "gmail") => ({ providerAccountId: `p-${app}`, connectLink: `https://connect.composio.dev/${app}` }),
      status: async () => "connected" as const,
      revoke: async () => {},
      read: async () => [],
      createDraft: async (_o: string, _a: string, draft: { subject: string; body: string; to?: string }) => { drafts.push(draft); },
      proxy: async <T>(_o: string, _a: string, app: AppId, url: string, method: string, body?: unknown): Promise<T> => {
        calls.push({ app, url, method, body });
        if (app === "github" && method === "GET") {
          return [{ number: 1, title: "Issue 1" }, { number: 2, title: "PR 2", pull_request: {} }] as T;
        }
        if (app === "github" && method === "PATCH") {
          return { number: 42, title: "Updated", state: "open", html_url: "https://github.com/acme/app/issues/42" } as T;
        }
        if (app === "google-slides") return { presentationId: "pres_1", replies: [{ replaceAllText: {} }] } as T;
        if (app === "google-meet") return { name: "spaces/meet123", config: { accessType: "OPEN" } } as T;
        if (app === "google-calendar" && method === "GET") return { items: [] } as T;
        if (app === "google-calendar" && method === "POST") return { id: "evt_all", htmlLink: "https://cal" } as T;
        if (app === "google-docs" && method === "GET" && url.includes("bigdoc")) {
          return { title: "Big", body: { content: [{ paragraph: { elements: [{ textRun: { content: "x".repeat(6000) } }] } }] } } as T;
        }
        if (app === "google-docs" && method === "GET" && url.includes("doc_append")) {
          return { documentId: "doc_append", body: { content: [{ paragraph: { elements: [{ textRun: { content: "Existing line" } }] } }] } } as T;
        }
        if (app === "google-docs" && method === "POST" && !url.includes(":batchUpdate")) {
          return { documentId: failDocsBatch ? "doc_orphan" : "doc_empty", title: "Empty" } as T;
        }
        if (app === "google-docs" && url.includes("doc_orphan:batchUpdate")) throw new Error("boom");
        if (app === "google-docs" && url.includes("doc_append:batchUpdate")) return { documentId: "doc_append", replies: [{}] } as T;
        if (app === "gmail" && method === "PUT") {
          return { id: "draft_1", message: { id: "msg_1", labelIds: ["DRAFT"] } } as T;
        }
        if (app === "notion") {
          return { results: [{ id: "12345678-1234-1234-1234-123456789012", url: "https://notion.so/p", properties: { Name: { type: "title", title: [{ plain_text: "Roadmap " }, { plain_text: "2026" }] } } }] } as T;
        }
        if (app === "slack" && method === "GET") return { ok: false, error: "not_in_channel" } as T;
        if (app === "slack" && method === "POST") return { ok: false, error: "channel_not_found" } as T;
        return {} as T;
      },
    };
    const svc = new ConnectionService(new FixtureStore(dir), broker);
    const conns = new Map<AppId, string>();
    for (const app of ["github", "google-slides", "google-meet", "google-calendar", "google-docs", "gmail", "notion", "slack"] as const) {
      conns.set(app, (await svc.connect("alice", app)).id);
    }
    const runApproved = async (app: AppId, capability: CapabilityId, destination: string, payload: Record<string, unknown>) => {
      const approval = await svc.requestAction("alice", conns.get(app)!, {
        operationId: `${app}-${capability}-${Math.random()}`, capability, destination, payload, summary: "Test",
      }, "run-b2");
      let caught: unknown;
      let out: unknown;
      await svc.respondApproval("alice", approval.id, "approve", "run-b2", async (pending, account) => {
        try { out = await invokeAdapter(svc, "alice", account, pending.capability, payload); }
        catch (err) { caught = err; throw err; }
      });
      if (caught) throw caught;
      return out;
    };

    // 1. GitHub PR filter + numeric issueNumber
    const ghList = await executeCapability(svc, "alice", "github", "github.issues.list", { repo: "acme/app" }) as { issues: { number: number }[] };
    assert.deepEqual(ghList.issues.map((i) => i.number), [1]);
    assert.equal((await runApproved("github", "github.issue.update", "acme/app", { repo: "acme/app", issueNumber: 42, title: "Updated" }) as { number: number }).number, 42);
    for (const bad of [0, -1, "abc", 42.5]) {
      await assert.rejects(runApproved("github", "github.issue.update", "acme/app", { repo: "acme/app", issueNumber: bad, title: "Updated" }), status(400));
    }

    // 2. Slides omitted occurrencesChanged -> 0
    assert.deepEqual(await runApproved("google-slides", "slides.update", "pres_1", { presentationId: "pres_1", find: "missing", replacement: "new" }), {
      presentationId: "pres_1", find: "missing", replacement: "new", occurrencesChanged: 0, updated: false,
    });

    // 3. Meet OPEN
    assert.equal((await runApproved("google-meet", "meet.update", "meet123", { spaceId: "meet123", accessType: "OPEN" }) as { accessType: string }).accessType, "OPEN");
    await assert.rejects(runApproved("google-meet", "meet.update", "meet123", { spaceId: "meet123", accessType: "PUBLIC" }), status(400));

    // 4. Calendar calendarId/timeZone/RFC3339 + all-day date
    await assert.rejects(executeCapability(svc, "alice", "google-calendar", "calendar.list", { timeMin: "not-a-date" }), status(400));
    await executeCapability(svc, "alice", "google-calendar", "calendar.list", {
      calendarId: "team@example.com", timeMin: "2026-12-20T00:00:00Z", timeMax: "2026-12-21T00:00:00Z", timeZone: "Asia/Kolkata",
    });
    const calGetUrl = calls.find((c) => c.app === "google-calendar" && c.method === "GET")!.url;
    assert.ok(calGetUrl.includes("/calendars/team%40example.com/events"));
    assert.ok(calGetUrl.includes("timeZone=Asia%2FKolkata"));
    await runApproved("google-calendar", "calendar.create", "primary", { summary: "Holiday", start: "2026-12-25", end: "2026-12-26" });
    assert.deepEqual(calls.find((c) => c.app === "google-calendar" && c.method === "POST")!.body, {
      summary: "Holiday", start: { date: "2026-12-25" }, end: { date: "2026-12-26" },
    });
    await assert.rejects(runApproved("google-calendar", "calendar.create", "primary", { summary: "Bad", start: "2026-12-25", end: "2026-12-26T10:00:00Z" }), status(400));

    // 5. Docs truncation, empty create, orphan error context, append newline
    const big = await executeCapability(svc, "alice", "google-docs", "docs.read", { documentId: "bigdoc" }) as { text: string; truncated?: boolean; totalLength?: number };
    assert.equal(big.text.length, 5000);
    assert.equal(big.truncated, true);
    assert.equal(big.totalLength, 6000);
    const emptyCreated = await runApproved("google-docs", "docs.create", "new", { title: "Empty", text: "" }) as { documentId: string };
    assert.equal(emptyCreated.documentId, "doc_empty");
    assert.equal(calls.some((c) => c.url.includes("doc_empty:batchUpdate")), false);
    failDocsBatch = true;
    await assert.rejects(runApproved("google-docs", "docs.create", "new", { title: "Orphan", text: "Hello" }), /doc_orphan/);
    failDocsBatch = false;
    await runApproved("google-docs", "docs.update", "doc_append", { documentId: "doc_append", text: "New line" });
    assert.equal((calls.find((c) => c.url.includes("doc_append:batchUpdate"))!.body as { requests: { insertText: { text: string } }[] }).requests[0].insertText.text, "\nNew line");

    // 7. Gmail draft create with to & update with display-name mailbox
    await runApproved("gmail", "gmail.draft.create", "drafts", { to: "Jane Doe <jane@example.com>", subject: "Hi", body: "Hello" });
    assert.equal(drafts[0].to, "Jane Doe <jane@example.com>");
    await runApproved("gmail", "gmail.draft.update", "drafts", { draftId: "draft_1", to: "Jane Doe <jane@example.com>", subject: "Updated", body: "Body" });
    await assert.rejects(runApproved("gmail", "gmail.draft.update", "drafts", { draftId: "draft_1", to: "bad@a.com <evil@b.com>", subject: "S", body: "B" }), status(400));

    // 8. Notion title extraction
    const pages = await executeCapability(svc, "alice", "notion", "notion.pages.search", { query: "Roadmap" }) as { pages: { title: string }[] };
    assert.equal(pages.pages[0].title, "Roadmap 2026");

    // 9. Slack error code propagation
    await assert.rejects(executeCapability(svc, "alice", "slack", "slack.thread.read", { channel: "C12345", threadTs: "1.1" }), /not_in_channel/);
    await assert.rejects(runApproved("slack", "slack.message.post", "C12345", { channel: "C12345", text: "Hi" }), /channel_not_found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitHub repos.list caps at 10 recent repos and pulls.list returns normalized pull requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-gh-repos-"));
  const seenUrls: string[] = [];
  const broker: NonNullable<ConstructorParameters<typeof ConnectionService>[1]> = {
    startConnection: async () => ({ providerAccountId: "gh-1", connectLink: "https://example.com/gh" }),
    status: async () => "connected",
    revoke: async () => {},
    read: async () => [],
    createDraft: async () => {},
    proxy: async <T>(_o: string, _a: string, _app: AppId, url: string): Promise<T> => {
      seenUrls.push(url);
      if (url.includes("/user/repos")) {
        return Array.from({ length: 12 }, (_, i) => ({
          id: i + 1, name: `r${i + 1}`, full_name: `acme/r${i + 1}`, default_branch: "main",
          html_url: `https://github.com/acme/r${i + 1}`, private: false,
        })) as T;
      }
      if (url.includes("/pulls?")) {
        return [{ number: 7, title: "Add tests", state: "open", html_url: "https://github.com/acme/r1/pull/7", user: { login: "alice" } }] as T;
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  };
  try {
    const svc = new ConnectionService(new FixtureStore(dir), broker);
    const pending = await svc.connect("alice", "github");
    await svc.get("alice", pending.id);
    const repos = await executeCapability(svc, "alice", "github", "github.repos.list", {}) as { repos: { full_name: string }[] };
    assert.equal(repos.repos.length, 10);
    assert.equal(repos.repos[0].full_name, "acme/r1");
    assert.equal(seenUrls[0], "https://api.github.com/user/repos?sort=updated&direction=desc&per_page=10");
    const pulls = await executeCapability(svc, "alice", "github", "github.pulls.list", { repo: "acme/r1" }) as {
      repo: string; pulls: { number: number; title: string; state: string; html_url: string; user: string }[];
    };
    assert.equal(pulls.repo, "acme/r1");
    assert.deepEqual(pulls.pulls, [{ number: 7, title: "Add tests", state: "open", html_url: "https://github.com/acme/r1/pull/7", user: "alice" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("60-tool trace fixes: strict taskListId, gmail draftId, slack ok:true, and pre-flight 400 marked stale", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-trace-fixes-"));
  const seenUrls: { app: AppId; url: string; method: string }[] = [];
  const broker: NonNullable<ConstructorParameters<typeof ConnectionService>[1]> = {
    startConnection: async (_o, app = "gmail") => ({ providerAccountId: `p-${app}`, connectLink: `https://connect.composio.dev/${app}` }),
    status: async () => "connected",
    revoke: async () => {},
    read: async () => [],
    createDraft: async () => ({ id: "draft_99" }),
    proxy: async <T>(_o: string, _a: string, app: AppId, url: string, method: string): Promise<T> => {
      seenUrls.push({ app, url, method });
      if (app === "google-tasks" && method === "GET") return { items: [] } as T;
      if (app === "google-tasks" && method === "POST") return { id: "t_1", title: "Task", status: "needsAction" } as T;
      if (app === "slack") return {} as T;
      throw new Error(`Unexpected ${app} ${method} ${url}`);
    },
  };
  try {
    const svc = new ConnectionService(new FixtureStore(dir), broker);
    const tasksConn = await svc.connect("alice", "google-tasks");
    await svc.get("alice", tasksConn.id);
    const gmailConn = await svc.connect("alice", "gmail");
    await svc.get("alice", gmailConn.id);
    const slackConn = await svc.connect("alice", "slack");
    await svc.get("alice", slackConn.id);
    const sheetsConn = await svc.connect("alice", "google-sheets");
    await svc.get("alice", sheetsConn.id);

    // Fix 2: tasks.list and tasks.create default only when omitted/blank; invalid taskListId rejects with 400 and 0 calls.
    await executeCapability(svc, "alice", "google-tasks", "tasks.list", {});
    await executeCapability(svc, "alice", "google-tasks", "tasks.list", { taskListId: "   " });
    assert.equal(seenUrls.filter((c) => c.app === "google-tasks").every((c) => c.url.includes("/lists/%40default/tasks")), true);
    const beforeBadTasks = seenUrls.length;
    for (const badId of ["../bad", "bad/id"]) {
      await assert.rejects(executeCapability(svc, "alice", "google-tasks", "tasks.list", { taskListId: badId }), status(400));
      const badCreate = await svc.requestAction("alice", tasksConn.id, {
        operationId: `task-bad-${badId}`, capability: "tasks.create", destination: "@default",
        payload: { title: "Bad task", taskListId: badId }, summary: "Bad task",
      }, "run-tasks-bad");
      await assert.rejects(executeApprovedCapability(svc, "alice", badCreate.id, "run-tasks-bad"), status(400));
      assert.equal((await svc.respondApproval("alice", badCreate.id, "approve", "run-tasks-bad")).status, "stale");
    }
    assert.equal(seenUrls.length, beforeBadTasks);

    // Fix 3: gmail.draft.create includes draftId additively.
    const draftApproval = await svc.requestAction("alice", gmailConn.id, {
      operationId: "gmail-draft-id", capability: "gmail.draft.create", destination: "drafts",
      payload: { to: "Jane Doe <jane@example.com>", subject: "Hi", body: "Hello" }, summary: "Draft",
    }, "run-gmail-id");
    const draftRes = await executeApprovedCapability(svc, "alice", draftApproval.id, "run-gmail-id");
    assert.deepEqual(draftRes.result, { created: true, draftId: "draft_99", subject: "Hi", to: "Jane Doe <jane@example.com>" });

    // Fix 4: slack.thread.read fails closed when ok is omitted.
    await assert.rejects(executeCapability(svc, "alice", "slack", "slack.thread.read", { channel: "C12345", threadTs: "1.1" }), status(503));

    // Fix 5: pre-flight ProviderError(400) marks approval stale (not uncertain) with zero outbound proxy calls.
    const beforeBadSheets = seenUrls.length;
    const badSheets = await svc.requestAction("alice", sheetsConn.id, {
      operationId: "sheets-bad-range", capability: "sheets.update", destination: "sheet_123",
      payload: { spreadsheetId: "sheet_123", range: "bad", values: [["x"]] }, summary: "Bad update",
    }, "run-sheets-bad");
    await assert.rejects(executeApprovedCapability(svc, "alice", badSheets.id, "run-sheets-bad"), status(400));
    assert.equal((await svc.respondApproval("alice", badSheets.id, "approve", "run-sheets-bad")).status, "stale");
    assert.equal(seenUrls.length, beforeBadSheets);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
