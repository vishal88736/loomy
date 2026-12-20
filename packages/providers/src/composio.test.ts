import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { allowedAlbumRequest, ComposioClient, ComposioGmail, TOOLKIT_ALLOWLIST } from "./composio.js";
import { ConnectionService } from "./connections.js";
import { FixtureStore, ProviderError } from "./store.js";

const status = (code: number) => (error: unknown) => error instanceof ProviderError && error.status === code;

test("owner-bound Gmail connection, explicit approvals and ambiguous draft deduplication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-gmail-"));
  let accountStatus = "INITIATED";
  let loseResponse = false;
  let owned = true;
  let created = 0;
  const accountsPath = "/api/v3.1/connected_accounts";
  const write = { operationId: "run-1", subject: "Résumé", body: "Approval-gated body" };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://backend.composio.dev");
    assert.equal(new Headers(init?.headers).get("x-api-key"), "fake-project-key");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.pathname === "/api/v3.1/tool_router/session") {
      assert.equal(body.user_id, "alice");
      assert.deepEqual(body.toolkits, { enable: ["gmail"] });
      return Response.json({ session_id: "trs_fixture" });
    }
    if (url.pathname === "/api/v3.1/tool_router/session/trs_fixture/link") {
      assert.deepEqual(body, { toolkit: "gmail" });
      return Response.json({
        connected_account_id: "ca_fixture",
        redirect_url: "https://app.composio.dev/link/lt_fixture",
      });
    }
    if (url.pathname === accountsPath) {
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        user_ids: "alice", connected_account_ids: "ca_fixture", toolkit_slugs: "gmail", account_type: "PRIVATE",
      });
      return Response.json({ items: owned ? [{
        id: "ca_fixture", status: accountStatus, toolkit: { slug: "gmail" },
        is_disabled: false, auth_config: { is_disabled: false },
      }] : [] });
    }
    assert.equal(url.pathname, "/api/v3.1/tools/execute/proxy");
    assert.equal(body.user_id, "alice");
    assert.equal(body.connected_account_id, "ca_fixture");
    const endpoint = new URL(body.endpoint);
    assert.equal(endpoint.origin, "https://gmail.googleapis.com");
    if (endpoint.pathname === "/gmail/v1/users/me/messages") {
      assert.equal(body.method, "GET");
      assert.equal(endpoint.searchParams.get("labelIds"), "INBOX");
      return Response.json({ status: 200, data: { messages: [{ id: "id1" }] } });
    }
    if (endpoint.pathname === "/gmail/v1/users/me/messages/id1") {
      assert.equal(body.method, "GET");
      return Response.json({ status: 200, data: {
        snippet: "Read-only snippet", payload: { headers: [{name: "Subject", value: "Latest mail"}] },
      } });
    }
    assert.equal(endpoint.pathname, "/gmail/v1/users/me/drafts");
    assert.equal(body.method, "POST");
    created += 1;
    const mime = Buffer.from(body.body.message.raw, "base64url").toString();
    assert.match(mime, /^Subject: =\?UTF-8\?B\?UsOpc3Vtw6k=\?=\r\n/);
    assert.match(mime, /\r\n\r\nQXBwcm92YWwtZ2F0ZWQgYm9keQ==$/);
    if (loseResponse) throw new Error("simulated lost response after Gmail accepted the write");
    return Response.json({status: 200, data: {id: "draft_id"}});
  };
  const service = () => new ConnectionService(new FixtureStore(dir), new ComposioGmail("fake-project-key", fetcher));
  try {
    const first = service();
    const connection = await first.connect("alice");
    assert.equal(connection.status, "pending");
    assert.ok(connection.connectLink);
    assert.equal((await first.connect("alice")).id, connection.id);
    await assert.rejects(first.read("alice", connection.id), status(409));
    await assert.rejects(first.read("bob", connection.id), status(404));
    assert.deepEqual(await first.list("bob"), []);
    accountStatus = "ACTIVE";

    const second = service();
    assert.deepEqual(await second.list("alice"), [{id: connection.id, app: "gmail", status: "connected"}]);
    assert.deepEqual((await second.read("alice", connection.id)).messages, [{ subject: "Latest mail", body: "Read-only snippet" }]);
    const denied = await second.requestDraft("alice", connection.id, write);
    assert.equal((await second.respondApproval("alice", denied.id, "deny")).status, "denied");
    assert.equal(created, 0);
    const approved = await second.requestDraft("alice", connection.id, {...write, operationId: "run-2"}, "run-2");
    await assert.rejects(second.respondApproval("bob", approved.id, "approve", "run-2"), status(404));
    await assert.rejects(second.respondApproval("alice", approved.id, "approve"), status(404));
    const results = await Promise.all([
      second.respondApproval("alice", approved.id, "approve", "run-2"),
      second.respondApproval("alice", approved.id, "approve", "run-2"),
    ]);
    assert.deepEqual(results.map(item => item.status), ["approved", "approved"]);
    assert.equal(created, 1);

    loseResponse = true;
    const uncertain = await second.requestDraft("alice", connection.id, {...write, operationId: "run-3"}, "run-3");
    assert.equal((await second.respondApproval("alice", uncertain.id, "approve", "run-3")).status, "uncertain");
    assert.equal((await service().respondApproval("alice", uncertain.id, "approve", "run-3")).status, "uncertain");
    assert.equal(created, 2);

    const stale = await second.requestDraft("alice", connection.id, {...write, operationId: "run-4"}, "run-4");
    owned = false; // Composio no longer returns the stored ID under this owner.
    assert.equal((await second.respondApproval("alice", stale.id, "approve", "run-4")).status, "stale");
    assert.equal((await second.list("alice"))[0].status, "revoked");
    assert.equal(created, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("C2: generalized Composio client enforces toolkit allowlist, callback binding, host validation and revocation", async () => {
  let accountStatus = "ACTIVE";
  let returnedToolkit = "slack";
  let redirectUrl = "https://connect.composio.dev/link/slack_1";
  let revoked = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.pathname === "/api/v3.1/tool_router/session") {
      return Response.json({ session_id: "trs_slack" });
    }
    if (url.pathname === "/api/v3.1/tool_router/session/trs_slack/link") {
      return Response.json({ connected_account_id: "ca_slack", redirect_url: redirectUrl });
    }
    if (url.pathname === "/api/v3.1/connected_accounts") {
      const user = url.searchParams.get("user_ids");
      if (user !== "alice") return Response.json({ items: [] });
      return Response.json({
        items: [{ id: "ca_slack", status: accountStatus, toolkit: { slug: returnedToolkit }, is_disabled: false, auth_config: { is_disabled: false } }],
      });
    }
    if (url.pathname === "/api/v3.1/connected_accounts/ca_slack/revoke") {
      revoked += 1;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/api/v3.1/tools/execute/proxy") {
      if (accountStatus !== "ACTIVE") return Response.json({ status: 401, data: { error: "revoked" } });
      return Response.json({ status: 200, data: { ok: true, endpoint: body.endpoint } });
    }
    return new Response(null, { status: 404 });
  };
  const client = new ComposioClient("fake-key", fetcher);

  // All 15 real apps are in the server-owned allowlist; Google Photos uses Picker origin only.
  assert.equal(Object.keys(TOOLKIT_ALLOWLIST).length, 15);
  assert.deepEqual(TOOLKIT_ALLOWLIST["google-photos"]?.allowedOrigins, ["https://photospicker.googleapis.com"]);

  // Reject unsafe redirect host.
  redirectUrl = "https://evil.example/oauth";
  await assert.rejects(client.startConnection("alice", "slack"), status(503));
  redirectUrl = "https://connect.composio.dev/link/slack_1";
  const attempt = await client.startConnection("alice", "slack");
  assert.equal(attempt.providerAccountId, "ca_slack");

  // Callback validation rejects wrong owner, wrong account, mismatched toolkit, and expiry.
  const bound = { ownerId: "alice", app: "slack" as const, providerAccountId: "ca_slack", expiresAt: Date.now() + 60_000 };
  await assert.rejects(client.verifyCallback("bob", bound, { ownerId: "bob", accountId: "ca_slack", toolkitSlug: "slack" }), status(404));
  await assert.rejects(client.verifyCallback("alice", bound, { ownerId: "alice", accountId: "ca_other", toolkitSlug: "slack" }), status(409));
  await assert.rejects(client.verifyCallback("alice", bound, { ownerId: "alice", accountId: "ca_slack", toolkitSlug: "github" }), status(409));
  assert.equal(await client.verifyCallback("alice", { ...bound, expiresAt: Date.now() - 1 }, { ownerId: "alice", accountId: "ca_slack", toolkitSlug: "slack" }), "revoked");
  // Duplicate valid callbacks are idempotent.
  assert.equal(await client.verifyCallback("alice", bound, { ownerId: "alice", accountId: "ca_slack", toolkitSlug: "slack" }), "connected");
  assert.equal(await client.verifyCallback("alice", bound, { ownerId: "alice", accountId: "ca_slack", toolkitSlug: "slack" }), "connected");

  // Mismatched toolkit in /connected_accounts returns undefined.
  returnedToolkit = "github";
  assert.equal(await client.status("alice", "ca_slack", "slack"), undefined);
  returnedToolkit = "slack";
  assert.equal(await client.status("bob", "ca_slack", "slack"), undefined);

  // Proxy enforces allowed origins (SSRF guard) and maps revoked access to 409.
  await assert.rejects(client.proxy("alice", "ca_slack", "slack", "https://attacker.example/steal", "GET"), status(400));
  await assert.rejects(client.proxy("alice", "ca_slack", "google-photos", "https://photoslibrary.googleapis.com/v1/mediaItems", "GET"), status(400));
  await assert.deepEqual(await client.proxy("alice", "ca_slack", "slack", "https://slack.com/api/conversations.replies?channel=C1&ts=1", "GET"), {
    ok: true,
    endpoint: "https://slack.com/api/conversations.replies?channel=C1&ts=1",
  });
  await client.revoke("alice", "ca_slack", "slack");
  assert.equal(revoked, 1);
  accountStatus = "REVOKED";
  await assert.rejects(client.proxy("alice", "ca_slack", "slack", "https://slack.com/api/chat.postMessage", "POST", {}), status(409));
  assert.equal(await client.status("alice", "ca_slack", "slack"), "revoked");
});

test("F06: pending attempts expire before promotion, connected accounts survive deadline, and mail rejects non-mail connections", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-f06-"));
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  let statusCalls = 0;
  let nextId = 1;
  const accounts = new Map<string, { ownerId: string; app: string; status: "connected" | "pending" | "revoked" }>();
  const broker = {
    startConnection: async (ownerId: string, app = "gmail") => {
      const id = `acct-${nextId++}`;
      accounts.set(id, { ownerId, app, status: "pending" });
      return { providerAccountId: id, connectLink: `https://connect.composio.dev/link/${id}` };
    },
    status: async (ownerId: string, id: string, app = "gmail") => {
      statusCalls += 1;
      const item = accounts.get(id);
      if (!item || item.ownerId !== ownerId || item.app !== app) return undefined;
      return item.status;
    },
    revoke: async (_ownerId: string, id: string) => {
      const item = accounts.get(id);
      if (item) item.status = "revoked";
    },
    read: async () => [{ subject: "Hi", body: "Gmail ok" }],
    createDraft: async () => {},
  };
  try {
    const service = new ConnectionService(new FixtureStore(dir), broker);
    // Connect Slack before Gmail.
    const slack = await service.connect("alice", "slack");
    accounts.get("acct-1")!.status = "connected";
    assert.equal((await service.get("alice", slack.id)).status, "connected");
    // Mail read/draft rejects a Slack connection ID.
    await assert.rejects(service.read("alice", slack.id), status(400));
    await assert.rejects(service.requestDraft("alice", slack.id, { operationId: "op1", subject: "S", body: "B" }), status(400));

    // Pending Gmail attempt expires at +16 min even if the broker now reports ACTIVE.
    const gmailPending = await service.connect("alice", "gmail");
    assert.equal(gmailPending.status, "pending");
    now += 16 * 60_000;
    accounts.get("acct-2")!.status = "connected";
    const beforeExpiredPoll = statusCalls;
    const afterExpiry = await service.get("alice", gmailPending.id);
    assert.equal(afterExpiry.status, "revoked");
    assert.equal(statusCalls, beforeExpiredPoll);

    // Already-connected Slack account survives past its original attempt deadline.
    assert.equal((await service.get("alice", slack.id)).status, "connected");

    // Reconnect opens a fresh attempt and Gmail filter selects the connected Gmail account, not Slack.
    const gmailFresh = await service.connect("alice", "gmail");
    assert.notEqual(gmailFresh.id, gmailPending.id);
    accounts.get("acct-3")!.status = "connected";
    assert.equal((await service.get("alice", gmailFresh.id)).status, "connected");
    const gmailOnly = await service.list("alice", "gmail");
    assert.equal(gmailOnly.filter((c) => c.status === "connected")[0]?.id, gmailFresh.id);
    assert.equal((await service.read("alice", gmailFresh.id)).messages[0].body, "Gmail ok");

    // Denied/revoked consent fails closed and reconnect creates a fresh connected identity.
    await service.revoke("alice", gmailFresh.id);
    assert.equal((await service.get("alice", gmailFresh.id)).status, "revoked");
    await assert.rejects(service.read("alice", gmailFresh.id), status(409));
    const reconnected = await service.connect("alice", "gmail");
    assert.notEqual(reconnected.id, gmailFresh.id);
    accounts.get("acct-4")!.status = "connected";
    assert.equal((await service.get("alice", reconnected.id)).status, "connected");
    // Cross-owner lookup remains isolated.
    await assert.rejects(service.read("bob", reconnected.id), status(404));
    assert.deepEqual(await service.list("bob", "gmail"), []);

    // Mail check fails fast on non-mail connection without polling network status.
    const callsBeforeSlackMail = statusCalls;
    await assert.rejects(service.read("alice", slack.id), status(400));
    assert.equal(statusCalls, callsBeforeSlackMail);

    // Binding mismatch on respondApproval rejects with 409 and executes zero writes.
    const staged = await service.requestAction("alice", slack.id, {
      operationId: "op-bind-check",
      capability: "slack.message.post",
      destination: "C01234ABC",
      payload: { channel: "C01234ABC", text: "Hi" },
      summary: "Post Hi",
      binding: { botId: "b1", workflowId: "wf1", workflowVersion: 1, nodeId: "s1", occurrenceId: "occ1" },
    }, "run-bind");
    let called = 0;
    await assert.rejects(
      service.respondApproval("alice", staged.id, "approve", "run-bind", async () => { called += 1; }, {
        binding: { botId: "b1", workflowId: "wf1", workflowVersion: 2, nodeId: "s1", occurrenceId: "occ1" },
      }),
      status(409),
    );
    assert.equal(called, 0);
  } finally {
    Date.now = realNow;
    await rm(dir, { recursive: true, force: true });
  }
});

test("F06: ConnectionService and ComposioClient enforce callback identity, replay idempotency, and expiry during slow polling", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-f06-combined-"));
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  let accountStatus = "INITIATED";
  let returnedToolkit = "slack";
  let advanceDuringPoll = false;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v3.1/tool_router/session") return Response.json({ session_id: "trs_f06" });
    if (url.pathname.endsWith("/link")) {
      return Response.json({ connected_account_id: "ca_f06", redirect_url: "https://connect.composio.dev/link/f06" });
    }
    if (url.pathname === "/api/v3.1/connected_accounts") {
      if (advanceDuringPoll) t.mock.timers.tick(16 * 60_000);
      const user = url.searchParams.get("user_ids");
      if (user !== "alice") return Response.json({ items: [] });
      return Response.json({
        items: [{ id: "ca_f06", status: accountStatus, toolkit: { slug: returnedToolkit }, is_disabled: false, auth_config: { is_disabled: false } }],
      });
    }
    return new Response(null, { status: 404 });
  };
  try {
    const client = new ComposioClient("fake-key", fetcher);
    const service = new ConnectionService(new FixtureStore(dir), client);
    const pending = await service.connect("alice", "slack");
    assert.equal(pending.status, "pending");

    // Callback identity checks against the pending attempt.
    const attempt = { ownerId: "alice", app: "slack" as const, providerAccountId: "ca_f06", expiresAt: Date.now() + 15 * 60_000 };
    await assert.rejects(client.verifyCallback("bob", attempt, { ownerId: "bob", accountId: "ca_f06", toolkitSlug: "slack" }), status(404));
    await assert.rejects(client.verifyCallback("alice", attempt, { ownerId: "alice", accountId: "ca_wrong", toolkitSlug: "slack" }), status(409));
    await assert.rejects(client.verifyCallback("alice", attempt, { ownerId: "alice", accountId: "ca_f06", toolkitSlug: "github" }), status(409));

    // Duplicate callback replay returns consistent state.
    accountStatus = "ACTIVE";
    assert.equal(await client.verifyCallback("alice", attempt, { ownerId: "alice", accountId: "ca_f06", toolkitSlug: "slack" }), "connected");
    assert.equal(await client.verifyCallback("alice", attempt, { ownerId: "alice", accountId: "ca_f06", toolkitSlug: "slack" }), "connected");

    // Mismatched toolkit returned by Composio fails closed during ConnectionService refresh.
    returnedToolkit = "github";
    const badToolkit = await service.get("alice", pending.id);
    assert.equal(badToolkit.status, "pending");
    returnedToolkit = "slack";

    // Crossing attemptExpiresAt DURING an in-flight status poll must revoke instead of promoting.
    advanceDuringPoll = true;
    const expiredMidPoll = await service.get("alice", pending.id);
    assert.equal(expiredMidPoll.status, "revoked");
  } finally {
    t.mock.timers.reset();
    await rm(dir, { recursive: true, force: true });
  }
});

test("F06: verifyCallback rechecks expiry after async status lookup without breaking connected accounts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-f06-cb-exp-"));
  const start = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let nextAcct = 1;
  let tickOnStatus = false;
  const statuses = new Map<string, string>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v3.1/tool_router/session") return Response.json({ session_id: `trs_${nextAcct}` });
    if (url.pathname.endsWith("/link")) {
      const id = `ca_${nextAcct++}`;
      statuses.set(id, "INITIATED");
      return Response.json({ connected_account_id: id, redirect_url: `https://connect.composio.dev/link/${id}` });
    }
    if (url.pathname === "/api/v3.1/connected_accounts") {
      const id = url.searchParams.get("connected_account_ids") ?? "";
      const toolkit = url.searchParams.get("toolkit_slugs") ?? "";
      if (tickOnStatus && id === "ca_2") t.mock.timers.tick(16 * 60_000);
      return Response.json({
        items: statuses.has(id)
          ? [{ id, status: statuses.get(id), toolkit: { slug: toolkit }, is_disabled: false, auth_config: { is_disabled: false } }]
          : [],
      });
    }
    if (url.pathname === "/api/v3.1/tools/execute/proxy") {
      const body = JSON.parse(String(init?.body)) as { endpoint: string };
      return Response.json({ status: 200, data: { ok: true, endpoint: body.endpoint } });
    }
    return new Response(null, { status: 404 });
  };
  try {
    const client = new ComposioClient("fake-key", fetcher);
    const service = new ConnectionService(new FixtureStore(dir), client);

    // Account 1 (Slack) completes authorization and becomes connected.
    const slack = await service.connect("alice", "slack");
    statuses.set("ca_1", "ACTIVE");
    assert.equal((await service.get("alice", slack.id)).status, "connected");

    // Account 2 (GitHub) crosses expiry DURING the awaited status call in verifyCallback.
    const github = await service.connect("alice", "github");
    assert.equal(github.status, "pending");
    statuses.set("ca_2", "ACTIVE");
    tickOnStatus = true;
    const cbState = await client.verifyCallback(
      "alice",
      { ownerId: "alice", app: "github", providerAccountId: "ca_2", expiresAt: start + 15 * 60_000 },
      { ownerId: "alice", accountId: "ca_2", toolkitSlug: "github" },
    );
    assert.equal(cbState, "revoked");
    tickOnStatus = false;

    // Separate production polling path confirms the expired pending attempt revokes, while Slack stays usable.
    assert.equal((await service.get("alice", github.id)).status, "revoked");
    assert.equal((await service.get("alice", slack.id)).status, "connected");
    const proxyRes = await service.runWithConnection("alice", slack.id, (account) =>
      client.proxy("alice", account.providerAccountId!, "slack", "https://slack.com/api/conversations.replies?channel=C1&ts=1", "GET"));
    assert.deepEqual(proxyRes, { ok: true, endpoint: "https://slack.com/api/conversations.replies?channel=C1&ts=1" });
  } finally {
    t.mock.timers.reset();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Photos Library access is limited to the bounded app album list, album creation and title changes", () => {
  const target = new URL("https://photoslibrary.googleapis.com/v1/albums");
  assert.equal(allowedAlbumRequest("google-photos", target, "POST"), true);
  assert.equal(allowedAlbumRequest("google-photos", target, "GET"), false);
  const list = new URL(target.href + "?pageSize=10&excludeNonAppCreatedData=true");
  assert.equal(allowedAlbumRequest("google-photos", list, "GET"), true);
  assert.equal(allowedAlbumRequest("google-drive", list, "GET"), false);
  assert.equal(allowedAlbumRequest("google-photos", list, "POST"), false);
  list.searchParams.set("excludeNonAppCreatedData", "false");
  assert.equal(allowedAlbumRequest("google-photos", list, "GET"), false);
  const title = new URL(target.href + "/album_1?updateMask=title");
  assert.equal(allowedAlbumRequest("google-photos", title, "PATCH"), true);
  assert.equal(allowedAlbumRequest("google-drive", title, "PATCH"), false);
  title.search = "?updateMask=coverPhotoMediaItemId";
  assert.equal(allowedAlbumRequest("google-photos", title, "PATCH"), false);
});

test("Composio proxy maps TOOL_AUTH_BadConnectedAccountState HTTP 422 to recoverable 409", async () => {
  const cases = [
    {
      http: 422,
      body: { error: { slug: "TOOL_AUTH_BadConnectedAccountState", status: 422 } },
      expectedStatus: 409,
    },
    {
      http: 422,
      body: { error: { slug: "OTHER_VALIDATION_ERROR", status: 422 } },
      expectedStatus: 503,
    },
  ];
  for (const item of cases) {
    const client = new ComposioClient("fake-key", async () =>
      Response.json(item.body, { status: item.http }),
    );
    await assert.rejects(
      client.proxy("alice", "ca_notion", "notion", "https://api.notion.com/v1/search", "POST", {}),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.status === item.expectedStatus &&
        (item.expectedStatus === 409 ? error.message.includes("Reconnect Notion") : true),
    );
  }
});

test("ComposioClient.status treats omitted is_disabled as enabled and explicit true as revoked", async () => {
  const cases = [
    { item: { id: "ca_1", status: "ACTIVE", toolkit: { slug: "github" } }, expected: "connected" },
    { item: { id: "ca_1", status: "ACTIVE", toolkit: { slug: "github" }, auth_config: {} }, expected: "connected" },
    { item: { id: "ca_1", status: "ACTIVE", toolkit: { slug: "github" }, is_disabled: false, auth_config: { is_disabled: false } }, expected: "connected" },
    { item: { id: "ca_1", status: "ACTIVE", toolkit: { slug: "github" }, is_disabled: true, auth_config: { is_disabled: false } }, expected: "revoked" },
    { item: { id: "ca_1", status: "ACTIVE", toolkit: { slug: "github" }, is_disabled: false, auth_config: { is_disabled: true } }, expected: "revoked" },
  ] as const;
  for (const entry of cases) {
    const client = new ComposioClient("fake-key", async () => Response.json({ items: [entry.item] }));
    assert.equal(await client.status("alice", "ca_1", "github"), entry.expected);
  }
});

test("ComposioClient.createDraft returns id and pre-flight 400 rejects cleanly without uncertain state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-draft-400-"));
  try {
    const client = new ComposioClient("fake-key", async () => Response.json({ status: 200, data: { id: "draft_123" } }));
    const created = await client.createDraft("alice", "ca_1", { subject: "Hello", body: "World", to: "Jane <jane@example.com>" });
    assert.deepEqual(created, { id: "draft_123" });

    const service = new ConnectionService(new FixtureStore(dir), {
      startConnection: async () => ({ providerAccountId: "ca_1", connectLink: "https://connect.composio.dev/gmail" }),
      status: async () => "connected",
      revoke: async () => {},
      read: async () => [],
      createDraft: async () => { throw new ProviderError(400, "Invalid recipient"); },
    });
    const conn = await service.connect("alice", "gmail");
    await service.get("alice", conn.id);
    await assert.rejects(
      service.requestDraft("alice", conn.id, { operationId: "op-bad-to", subject: "Hi", body: "Body", to: "not-an-email" }),
      status(400),
    );
    const pending = await service.requestDraft("alice", conn.id, { operationId: "op-400", subject: "Hi", body: "Body" }, "run-400");
    await assert.rejects(service.respondApproval("alice", pending.id, "approve", "run-400"), status(400));
    assert.equal((await service.respondApproval("alice", pending.id, "approve", "run-400")).status, "stale");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
