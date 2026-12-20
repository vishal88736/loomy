import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BrowserService, ConnectionService, FixtureStore, PhotoPickerService, createProviderRouter, ProviderError } from "./index.js";

function status(code: number) {
  return (error: unknown) => error instanceof ProviderError && error.status === code;
}

test("local Chromium takeover, exclusive profile, persisted sign-in and private artifacts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-browser-"));
  const store = new FixtureStore(dir);
  const service = new BrowserService(store);
  let reopened: BrowserService | undefined;
  try {
    const [one, two] = await Promise.allSettled([service.start("alice", "run-1"), service.start("alice", "run-2")]);
    assert.equal(one.status, "fulfilled");
    assert.equal(two.status, "rejected");
    if (one.status !== "fulfilled" || two.status !== "rejected") throw new Error("Unexpected reservation state");
    assert.ok(status(409)(two.reason));
    const id = one.value.id;
    assert.match(await service.readFixture("alice", id), /local test account/);
    await assert.rejects(service.get("bob", id), status(404));
    await assert.rejects(service.signIn("alice", id), status(409));
    // Enqueued automation after takeover must not touch the page.
    const [takeover, automation] = await Promise.allSettled([service.takeOver("alice", id), service.readFixture("alice", id)]);
    assert.equal(takeover.status, "fulfilled");
    assert.equal(automation.status, "rejected");
    if (automation.status === "rejected") assert.ok(status(409)(automation.reason));
    await assert.rejects(service.screenshot("alice", id), status(409));
    await assert.rejects(service.liveView("bob", id), status(404));
    assert.ok((await service.liveView("alice", id)).length > 100);
    await service.signIn("alice", id);
    await service.handBack("alice", id);
    assert.match(await service.readFixture("alice", id), /Signed in/);
    const shot = await service.screenshot("alice", id);
    const bytes = await service.readArtifact("alice", shot.id);
    assert.equal(Buffer.from(bytes.bytes).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    await assert.rejects(service.readArtifact("bob", shot.id), status(404));
    const { replay, session } = await service.close("alice", id);
    assert.equal(session.status, "closed");
    const frames = JSON.parse(Buffer.from((await service.readArtifact("alice", replay.id)).bytes).toString("utf8")).frames;
    assert.ok(frames.length >= 3);
    assert.ok(frames.every((frame: {image: string}) => frame.image.startsWith("iVBOR")));
    await assert.rejects(service.readArtifact("bob", replay.id), status(404));
    await service.shutdown();
    // A previous process may leave an active status on disk after an abrupt stop.
    await store.write("sessions", "orphan", { ownerId: "alice", session: { id: "orphan", runId: "run-3", status: "taken-over" } });
    reopened = new BrowserService(store);
    assert.equal((await reopened.get("alice", "orphan")).status, "expired");
    await assert.rejects(reopened.get("bob", "orphan"), status(404));
    await assert.rejects(reopened.handBack("alice", "orphan"), status(409));
    const second = await reopened.start("alice", "run-3");
    assert.match(await reopened.readFixture("alice", second.id), /Signed in/);
    const differentOwner = await reopened.start("bob", "run-4");
    assert.match(await reopened.readFixture("bob", differentOwner.id), /local test account/);
    await reopened.takeOver("bob", differentOwner.id);
    await reopened.signIn("bob", differentOwner.id);
    // A timeout before the explicit save must not persist a partial login.
    await reopened.expire("bob", differentOwner.id);
    const newBob = await reopened.start("bob", "run-6");
    assert.match(await reopened.readFixture("bob", newBob.id), /local test account/);
    await reopened.expire("alice", second.id);
    assert.equal((await reopened.get("alice", second.id)).status, "expired");
    await assert.rejects(reopened.readFixture("alice", second.id), status(409));
    const third = await reopened.start("alice", "run-5");
    assert.match(await reopened.readFixture("alice", third.id), /Signed in/);
  } finally {
    await service.shutdown().catch(() => {});
    await reopened?.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("connection identity persists across restart, denies writes, rejects stale approvals and deduplicates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-connection-"));
  try {
    const store = new FixtureStore(dir);
    const first = new ConnectionService(store);
    const { id } = await first.connect("alice");
    const denied = await first.requestDraft("alice", id, { operationId: "one", subject: "Test", body: "Denied draft" });
    await assert.rejects(first.respondApproval("bob", denied.id, "approve"), status(404));
    await first.respondApproval("alice", denied.id, "deny");
    assert.equal((await first.read("alice", id)).drafts.length, 0);
    const second = new ConnectionService(store);
    assert.equal((await second.list("alice"))[0]?.id, id);
    await assert.rejects(second.read("bob", id), status(404));
    const payload = { operationId: "two", subject: "Test draft", body: "Approved draft" };
    const approval = await second.requestDraft("alice", id, payload);
    assert.equal((await second.requestDraft("alice", id, payload)).id, approval.id);
    await assert.rejects(second.requestDraft("alice", id, { ...payload, body: "Changed" }), status(409));
    await second.respondApproval("alice", approval.id, "approve");
    await assert.rejects(second.respondApproval("alice", approval.id, "approve"), status(409));
    assert.deepEqual((await second.read("alice", id)).drafts, [payload]);
    const stale = await second.requestDraft("alice", id, { ...payload, operationId: "three" });
    await second.revoke("alice", id);
    await assert.rejects(second.read("alice", id), status(409));
    await assert.rejects(second.respondApproval("alice", stale.id, "approve"), status(409));
    const renewed = await second.connect("alice");
    assert.notEqual(renewed.id, id);
    await assert.rejects(second.respondApproval("alice", stale.id, "approve"), status(409));
    assert.equal((await second.read("alice", renewed.id)).drafts.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bot deletion removes only the specified run approvals and preserves accounts and app drafts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-approval-delete-"));
  try {
    const store = new FixtureStore(dir);
    const connections = new ConnectionService(store);
    const { id } = await connections.connect("alice");
    const draft = { operationId: "delete", subject: "Test", body: "Delete approval" };
    const remove = await connections.requestDraft("alice", id, draft, "run-one");
    const keep = await connections.requestDraft("alice", id, { ...draft, operationId: "keep" }, "run-two");
    await connections.respondApproval("alice", remove.id, "approve", "run-one");
    await connections.forgetRunApprovals("alice", ["run-one"]);
    await connections.forgetRunApprovals("alice", ["run-one"]);
    const restored = new ConnectionService(store);
    await assert.rejects(restored.respondApproval("alice", remove.id, "approve", "run-one"), status(404));
    assert.equal((await restored.respondApproval("alice", keep.id, "deny", "run-two")).status, "denied");
    assert.deepEqual((await restored.read("alice", id)).drafts, [draft]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("router refuses unverified run starts and invalid approvals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-router-"));
  const router = createProviderRouter({ dataDir: dir, browserProvider: "local", toolProvider: "fixture" });
  try {
    const runUrl = "http://localhost/api/loomy/bots/bot/runs/run/browser";
    assert.equal((await router.handle("bob", new Request(runUrl, { method: "POST" })))?.status, 404);
    assert.equal((await router.handle("bob", new Request(runUrl, { method: "POST" }), { runId: "other" }))?.status, 404);
    assert.equal((await router.handle("bob", new Request("http://localhost/api/loomy/artifacts/unknown")))?.status, 404);
    assert.equal(await router.handle("bob", new Request("http://localhost/api/loomy/bots")), null);
    const start = await router.handle("alice", new Request(runUrl, { method: "POST" }), { runId: "run" });
    assert.equal(start?.status, 201);
    const session = await start!.json() as { id: string };
    const base = "http://localhost/api/loomy/browser/" + session.id;
    assert.equal((await router.handle("bob", new Request(base + "/live-view")))?.status, 404);
    const image = await router.handle("alice", new Request(base + "/live-view"));
    assert.equal(image?.headers.get("Content-Type"), "image/png");
    assert.equal(image?.headers.get("Cache-Control"), "private, no-store");
    const response = await router.handle("alice", new Request(base + "/screenshot", { method: "POST" }));
    assert.equal(response?.status, 201);
    const artifact = await response!.json() as { id: string };
    const url = "http://localhost/api/loomy/artifacts/" + artifact.id;
    assert.equal((await router.handle("bob", new Request(url)))?.status, 404);
    assert.equal((await router.handle("alice", new Request(url)))?.status, 200);
    assert.equal((await router.handle("alice", new Request("http://localhost/api/loomy/connections/approvals/unknown", {
      method: "POST", body: JSON.stringify({decision:"unexpected"})
    })))?.status, 400);
  } finally {
    await router.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("C1: legacy migration is idempotent and supports multi-app, multi-owner, concurrent connect and restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-c1-"));
  try {
    const store = new FixtureStore(dir);
    // Seed a legacy v1 record with one pending draft approval.
    const legacyDraft = { operationId: "op-legacy", subject: "Carry me", body: "Preserve this approval" };
    await store.write("accounts", "alice", {
      connection: { id: "legacy-conn-1", app: "fixture-inbox", status: "connected" },
      drafts: [],
      pending: [{
        approval: { id: "legacy-app-1", connectionId: "legacy-conn-1", operationId: "op-legacy", summary: "Create draft: Carry me", status: "pending" },
        draft: legacyDraft,
        runId: "run-legacy",
      }],
    });
    const first = new ConnectionService(store);
    const list1 = await first.list("alice");
    assert.deepEqual(list1, [{ id: "legacy-conn-1", app: "fixture-inbox", status: "connected" }]);

    // Run migration again from a fresh service instance (simulated restart).
    const second = new ConnectionService(store);
    const list2 = await second.list("alice");
    assert.deepEqual(list2, list1);

    // Concurrent connect for the same app deduplicates; different apps coexist.
    const [slackA, slackB, github] = await Promise.all([
      second.connect("alice", "slack"),
      second.connect("alice", "slack"),
      second.connect("alice", "github"),
    ]);
    assert.equal(slackA.id, slackB.id);
    assert.notEqual(slackA.id, github.id);
    assert.equal((await second.list("alice")).length, 3);
    assert.equal((await second.list("alice", "slack")).length, 1);

    // Second owner stays isolated.
    assert.deepEqual(await second.list("bob"), []);
    await assert.rejects(second.get("bob", slackA.id), status(404));

    // Preserved legacy pending draft approval still approves cleanly after migration and restart.
    const decided = await second.respondApproval("alice", "legacy-app-1", "approve", "run-legacy");
    assert.equal(decided.status, "approved");
    assert.equal((await second.read("alice", "legacy-conn-1")).drafts.length, 1);

    // Unknown app IDs are rejected with HTTP 400.
    await assert.rejects(second.connect("alice", "not-an-app" as never), status(400));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("C3: catalog and connection routes preserve bodyless connect, reject unknown apps and explain missing keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-c3-"));
  const unconfigured = createProviderRouter({ dataDir: dir, browserProvider: "local", toolProvider: "none" });
  const configured = createProviderRouter({ dataDir: dir, browserProvider: "local", toolProvider: "fixture" });
  try {
    const disabledCatalog = await unconfigured.handle("alice", new Request("http://localhost/api/loomy/catalog"));
    assert.equal(disabledCatalog?.status, 200);
    const disabledItems = await disabledCatalog!.json() as { id: string; enabled: boolean; disabledReason?: string }[];
    assert.equal(disabledItems.length, 15);
    assert.ok(disabledItems.every((item) => !item.enabled && /COMPOSIO_API_KEY/.test(item.disabledReason ?? "")));
    assert.deepEqual(await (await unconfigured.handle("alice", new Request("http://localhost/api/loomy/connections")))!.json(), []);
    assert.equal((await unconfigured.handle("alice", new Request("http://localhost/api/loomy/connections/connect", { method: "POST" })))?.status, 503);
    assert.equal((await unconfigured.handle("alice", new Request("http://localhost/api/loomy/connections/connect", {
      method: "POST", body: JSON.stringify({ app: "bad-app" }),
    })))?.status, 400);

    // Bodyless connect preserves legacy fixture-inbox identity.
    const bodyless = await configured.handle("alice", new Request("http://localhost/api/loomy/connections/connect", { method: "POST" }));
    assert.equal(bodyless?.status, 201);
    assert.equal((await bodyless!.json() as { app: string }).app, "fixture-inbox");

    // Multi-app connect + status + list filter + revoke.
    const slack = await (await configured.handle("alice", new Request("http://localhost/api/loomy/connections/connect", {
      method: "POST", body: JSON.stringify({ app: "slack" }),
    })))!.json() as { id: string; app: string; status: string };
    assert.equal(slack.app, "slack");
    assert.equal(slack.status, "connected");
    assert.equal((await configured.handle("alice", new Request("http://localhost/api/loomy/connections?app=bad")))?.status, 400);
    assert.equal((await (await configured.handle("alice", new Request("http://localhost/api/loomy/connections?app=slack")))!.json() as unknown[]).length, 1);
    assert.equal((await configured.handle("bob", new Request(`http://localhost/api/loomy/connections/${slack.id}`)))?.status, 404);
    const revoked = await (await configured.handle("alice", new Request(`http://localhost/api/loomy/connections/${slack.id}/revoke`, { method: "POST" })))!.json() as { status: string };
    assert.equal(revoked.status, "revoked");
  } finally {
    await unconfigured.close();
    await configured.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("F04: listCached skips network refreshes and hanging status checks time out without revoking", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-f04-"));
  try {
    let statusCalls = 0;
    let shouldHang = false;
    const broker = {
      startConnection: async () => ({ providerAccountId: "acct-1", connectLink: "https://example.test/connect" }),
      status: async () => {
        statusCalls += 1;
        if (shouldHang) return new Promise<"connected">(() => {});
        return "connected" as const;
      },
      revoke: async () => {},
      read: async () => [],
      createDraft: async () => {},
    };
    const service = new ConnectionService(new FixtureStore(dir), broker, { statusTimeoutMs: 50 });
    const created = await service.connect("alice", "slack");
    assert.equal((await service.get("alice", created.id)).status, "connected");
    const callsBeforeCached = statusCalls;
    shouldHang = true;
    const cached = await service.listCached("alice");
    assert.equal(cached.length, 1);
    assert.equal(cached[0].status, "connected");
    assert.equal(statusCalls, callsBeforeCached);
    await assert.rejects(service.list("alice", "slack"), status(504));
    assert.equal((await service.listCached("alice"))[0].status, "connected");

    // Hold a same-owner live status refresh open and prove listCached returns independently.
    let releaseRefresh!: () => void;
    const gate = new Promise<void>((r) => { releaseRefresh = r; });
    const gatedService = new ConnectionService(new FixtureStore(dir), {
      startConnection: async () => ({ providerAccountId: "acct-1", connectLink: "https://example.test/connect" }),
      status: async () => { await gate; return "connected" as const; },
      revoke: async () => {},
      read: async () => [],
      createDraft: async () => {},
    }, { statusTimeoutMs: 5_000 });
    const pendingRefresh = gatedService.list("alice", "slack");
    // Give the event loop a tick so pendingRefresh holds the per-owner transaction lock.
    await new Promise((r) => setTimeout(r, 10));
    const cachedWhileLocked = await Promise.race([
      gatedService.listCached("alice"),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("listCached blocked behind live status refresh")), 200)),
    ]);
    assert.equal(cachedWhileLocked[0]?.status, "connected");
    releaseRefresh();
    assert.equal((await pendingRefresh)[0]?.status, "connected");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F09: Google Photos Picker routes enforce ownership, cancellation, expiry, revocation and live mediaItemsSet polling", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-photos-"));
  const fixtureRouter = createProviderRouter({ dataDir: dir, browserProvider: "local", toolProvider: "fixture" });
  try {
    const photosConn = await (await fixtureRouter.handle("alice", new Request("http://localhost/api/loomy/connections/connect", {
      method: "POST", body: JSON.stringify({ app: "google-photos" }),
    })))!.json() as { id: string };
    const slackConn = await (await fixtureRouter.handle("alice", new Request("http://localhost/api/loomy/connections/connect", {
      method: "POST", body: JSON.stringify({ app: "slack" }),
    })))!.json() as { id: string };

    // Wrong app rejected with 400.
    const wrongApp = await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${slackConn.id}/photos/sessions`, { method: "POST" }));
    assert.equal(wrongApp?.status, 400);

    // Create picker session and inspect initial pending handoff state.
    const createdRes = await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions`, { method: "POST" }));
    assert.equal(createdRes?.status, 201);
    const created = await createdRes!.json() as { sessionId: string; pickerUri: string; expiresAt: string; status: string };
    assert.equal(created.status, "pending");
    assert.match(created.pickerUri, /^https:\/\//);
    assert.ok(Date.parse(created.expiresAt) > Date.now());

    // Owner and connection isolation enforced.
    assert.equal((await fixtureRouter.handle("bob", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${created.sessionId}`)))?.status, 404);
    assert.equal((await fixtureRouter.handle("bob", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${created.sessionId}/cancel`, { method: "POST" })))?.status, 404);
    assert.equal((await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${slackConn.id}/photos/sessions/${created.sessionId}`)))?.status, 404);

    // Poll while pending, then cancel and confirm selection stays blocked.
    const polledPending = await (await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${created.sessionId}`)))!.json() as { status: string; items?: unknown[] };
    assert.equal(polledPending.status, "pending");
    assert.equal(polledPending.items, undefined);

    const cancelled = await (await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${created.sessionId}/cancel`, { method: "POST" })))!.json() as { status: string };
    assert.equal(cancelled.status, "cancelled");
    assert.equal((await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${created.sessionId}/fixture-complete`, { method: "POST" })))?.status, 409);
    const polledAfterCancel = await (await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${created.sessionId}`)))!.json() as { status: string; items?: unknown[] };
    assert.equal(polledAfterCancel.status, "cancelled");
    assert.equal(polledAfterCancel.items, undefined);

    // Second session: fixture-complete -> poll returns selected items via photos.get_selection.
    const s2 = await (await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions`, { method: "POST" })))!.json() as { sessionId: string };
    assert.equal((await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${s2.sessionId}/fixture-complete`, { method: "POST" })))?.status, 200);
    const ready = await (await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${s2.sessionId}`)))!.json() as { status: string; items?: { id: string; filename: string; type: string }[] };
    assert.equal(ready.status, "ready");
    assert.equal(ready.items?.[0]?.filename, "sample.jpg");
    assert.equal((await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${s2.sessionId}/cancel`, { method: "POST" })))?.status, 409);

    // Third session: expired session fails closed and does not return items.
    const s3 = await (await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions`, { method: "POST" })))!.json() as { sessionId: string };
    assert.equal((await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${s3.sessionId}/fixture-expire`, { method: "POST" })))?.status, 200);
    const expired = await (await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${s3.sessionId}`)))!.json() as { status: string; items?: unknown[] };
    assert.equal(expired.status, "expired");
    assert.equal(expired.items, undefined);

    // Fourth session: revoked connection fails closed with 409 on both create and poll.
    const s4 = await (await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions`, { method: "POST" })))!.json() as { sessionId: string };
    await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/revoke`, { method: "POST" }));
    assert.equal((await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions/${s4.sessionId}`)))?.status, 409);
    assert.equal((await fixtureRouter.handle("alice", new Request(`http://localhost/api/loomy/connections/${photosConn.id}/photos/sessions`, { method: "POST" })))?.status, 409);
  } finally {
    await fixtureRouter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("F09: PhotoPickerService polls mediaItemsSet on live broker, rejects unsafe pickerUri, enforces controlled expiry and hides fixture routes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-photos-live-"));
  try {
    let nowMs = Date.parse("2026-12-19T10:00:00.000Z");
    let mediaItemsSet = false;
    let pickerUri = "https://photospicker.google.com/session-live-1";
    let selectionCalls = 0;
    const broker = {
      startConnection: async () => ({ providerAccountId: "ca_photos", connectLink: "https://example.test/link" }),
      status: async () => "connected" as const,
      revoke: async () => {},
      read: async () => [],
      createDraft: async () => {},
      proxy: async <T>(_owner: string, _acct: string, app: string, url: string, method: string): Promise<T> => {
        assert.equal(app, "google-photos");
        if (method === "POST" && url === "https://photospicker.googleapis.com/v1/sessions") {
          return { id: "live-session-1", pickerUri } as T;
        }
        if (method === "GET" && url === "https://photospicker.googleapis.com/v1/sessions/live-session-1") {
          return { id: "live-session-1", mediaItemsSet } as T;
        }
        if (method === "GET" && url.startsWith("https://photospicker.googleapis.com/v1/mediaItems?sessionId=live-session-1")) {
          selectionCalls += 1;
          return { mediaItems: [{ id: "m1", type: "PHOTO", mediaFile: { filename: "team.png", mimeType: "image/png" } }] } as T;
        }
        throw new Error(`Unexpected proxy call: ${method} ${url}`);
      },
    };
    const store = new FixtureStore(dir);
    const connections = new ConnectionService(store, broker);
    const photos = new PhotoPickerService(store, connections, { now: () => nowMs, ttlMs: 60_000 });
    const conn = await connections.connect("alice", "google-photos");
    await connections.get("alice", conn.id);

    // Unsafe pickerUri rejected with 503.
    pickerUri = "javascript:alert(1)";
    await assert.rejects(photos.create("alice", conn.id), status(503));
    pickerUri = "http://insecure.example.com/pick";
    await assert.rejects(photos.create("alice", conn.id), status(503));

    pickerUri = "https://example.com/fake-google-picker";
    await assert.rejects(photos.create("alice", conn.id), status(503));
    pickerUri = "https://photospicker.google.com.evil.example/session";
    await assert.rejects(photos.create("alice", conn.id), status(503));
    pickerUri = "https://evil.photospicker.google.com/session";
    await assert.rejects(photos.create("alice", conn.id), status(503));
    pickerUri = "https://photospicker.google.com:8443/session";
    await assert.rejects(photos.create("alice", conn.id), status(503));
    pickerUri = "https://user:pass@photospicker.google.com/session";
    await assert.rejects(photos.create("alice", conn.id), status(503));

    // Verified photos.google.com origin is accepted.
    pickerUri = "https://photos.google.com/picker/session-alt";
    const alt = await photos.create("alice", conn.id);
    assert.equal(alt.pickerUri, "https://photos.google.com/picker/session-alt");

    // Safe HTTPS pickerUri polls pending -> ready -> caches result without double fetching.
    pickerUri = "https://photospicker.google.com/session-live-1";
    const s1 = await photos.create("alice", conn.id);
    assert.equal(s1.status, "pending");
    assert.notEqual(s1.sessionId, "live-session-1");
    await assert.rejects(photos.fixtureComplete("alice", conn.id, s1.sessionId), status(404));
    await assert.rejects(photos.fixtureExpire("alice", conn.id, s1.sessionId), status(404));
    assert.equal((await photos.get("alice", conn.id, s1.sessionId)).status, "pending");
    assert.equal(selectionCalls, 0);

    mediaItemsSet = true;
    const ready = await photos.get("alice", conn.id, s1.sessionId);
    assert.equal(ready.status, "ready");
    assert.deepEqual(ready.items, [{ id: "m1", type: "PHOTO", filename: "team.png", mimeType: "image/png" }]);
    assert.equal(selectionCalls, 1);
    const cached = await photos.get("alice", conn.id, s1.sessionId);
    assert.equal(cached.status, "ready");
    assert.equal(selectionCalls, 1);

    // Controlled clock past TTL expires session (including previously cached ready sessions) without calling get_selection.
    const s2 = await photos.create("alice", conn.id);
    nowMs += 61_000;
    const expired = await photos.get("alice", conn.id, s2.sessionId);
    assert.equal(expired.status, "expired");
    const expiredCached = await photos.get("alice", conn.id, s1.sessionId);
    assert.equal(expiredCached.status, "expired");
    assert.equal(expiredCached.items, undefined);
    await assert.rejects(photos.getSelection("alice", s1.sessionId), status(409));
    assert.equal(selectionCalls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F09: PhotoPickerService honors pollingConfig, bounds hanging polls, and releases settled session locks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-photos-poll-"));
  try {
    const baseMs = Date.parse("2026-12-19T10:00:00.000Z");
    let nowMs = baseMs;
    let pollBehavior: "pending" | "hang" | "fail" = "pending";
    const broker = {
      startConnection: async () => ({ providerAccountId: "ca_p2", connectLink: "https://connect.composio.dev/link/p2" }),
      status: async () => "connected" as const,
      revoke: async () => {},
      read: async () => [],
      createDraft: async () => {},
      proxy: async <T>(_owner: string, _acct: string, _app: string, url: string, method: string): Promise<T> => {
        if (method === "POST" && url === "https://photospicker.googleapis.com/v1/sessions") {
          return {
            id: "live-session-poll",
            pickerUri: "https://photospicker.google.com/session-poll",
            expireTime: new Date(baseMs + 30_000).toISOString(),
            pollingConfig: { pollInterval: "3.5s", timeoutIn: "20s" },
          } as T;
        }
        if (method === "GET" && url === "https://photospicker.googleapis.com/v1/sessions/live-session-poll") {
          if (pollBehavior === "hang") return new Promise<T>(() => {});
          if (pollBehavior === "fail") throw new ProviderError(503, "Temporary upstream error");
          return {
            id: "live-session-poll",
            mediaItemsSet: false,
            pollingConfig: { pollInterval: "4s" },
          } as T;
        }
        throw new Error(`Unexpected proxy call: ${method} ${url}`);
      },
    };
    const store = new FixtureStore(dir);
    const connections = new ConnectionService(store, broker);
    const photos = new PhotoPickerService(store, connections, { now: () => nowMs, ttlMs: 120_000, pollTimeoutMs: 40 });
    const conn = await connections.connect("alice", "google-photos");
    await connections.get("alice", conn.id);

    const created = await photos.create("alice", conn.id);
    assert.equal(created.pollIntervalMs, 3500);
    // timeoutIn (20s) tightens expireTime (30s) and ttlMs (120s).
    assert.equal(created.expiresAt, new Date(baseMs + 20_000).toISOString());

    const polled = await photos.get("alice", conn.id, created.sessionId);
    assert.equal(polled.status, "pending");
    assert.equal(polled.pollIntervalMs, 4000);
    assert.equal((photos as unknown as { queues: Map<string, unknown> }).queues.size, 0);

    // Transient poll failure rejects and releases the lock.
    pollBehavior = "fail";
    await assert.rejects(photos.get("alice", conn.id, created.sessionId), status(503));
    assert.equal((photos as unknown as { queues: Map<string, unknown> }).queues.size, 0);

    // Hung upstream poll times out with 504 without blocking another owner connection operation.
    pollBehavior = "hang";
    const hungPoll = photos.get("alice", conn.id, created.sessionId);
    const otherOp = await connections.list("alice", "google-photos");
    assert.equal(otherOp[0]?.status, "connected");
    await assert.rejects(hungPoll, status(504));
    assert.equal((photos as unknown as { queues: Map<string, unknown> }).queues.size, 0);

    // Advancing past timeoutIn expires the session immediately.
    pollBehavior = "pending";
    nowMs += 20_000;
    const expired = await photos.get("alice", conn.id, created.sessionId);
    assert.equal(expired.status, "expired");
    assert.equal((photos as unknown as { queues: Map<string, unknown> }).queues.size, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
