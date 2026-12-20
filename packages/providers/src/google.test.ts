/** Validate direct Google consent, private grants, renewal and mixed broker routing. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CatalogEntry } from "@loomy/contracts";
import { REAL_APPS } from "@loomy/contracts/apps";
import { ConnectionService } from "./connections.js";
import { GoogleBroker, googleCallback } from "./google.js";
import { createProviderRouter, executeApprovedCapability } from "./index.js";
import { FixtureStore, ProviderError } from "./store.js";

test("Google OAuth only grants the requested app to its owner, refreshes and disconnects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-grants-"));
  const store = new FixtureStore(dir);
  const settings = {client:"testclient",secret:"testsecret",origin:"https://example.org",encryptionKey:Buffer.alloc(32,3)};
  let challenge = "";
  let calls = 0;
  const broker = new GoogleBroker("broker", store, settings, async (url, init) => {
    calls++;
    if (String(url) === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(String(init?.body));
      if (body.get("grant_type") === "refresh_token") {
        assert.equal(body.get("refresh_token"),"private");
        return Response.json({access_token:"renewed",expires_in:3600});
      }
      assert.equal(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"),challenge);
      assert.equal(body.get("redirect_uri"), settings.origin + googleCallback);
      return Response.json({access_token:"short",refresh_token:"private",expires_in:30,
        scope:body.get("code")==="partial" ? "" : "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file"});
    }
    assert.equal(new URL(String(url)).origin,"https://www.googleapis.com");
    assert.equal(new Headers(init?.headers).get("Authorization"),"Bearer renewed");
    return Response.json({files:[]});
  });
  const service = new ConnectionService(store,broker);
  try {
    for (const app of REAL_APPS.filter(a=>a.id.startsWith("google-") || a.id==="gmail")) {
      const link = new URL((await broker.startConnection("owner",app.id)).connectLink);
      assert.equal(link.origin,"https://accounts.google.com");
      assert.equal(link.searchParams.get("scope"),app.requiredScopes.join(" "));
      assert.equal(link.searchParams.get("code_challenge_method"),"S256");
      assert.ok(!link.href.includes("testsecret"));
    }
    const connection = await service.connect("owner","google-drive");
    const params = new URL(connection.connectLink!).searchParams;
    challenge = params.get("code_challenge")!;
    const state = params.get("state")!;
    const id = "google:"+state;
    await assert.rejects(service.completeGoogle("other",state,"code"), /expired/);
    assert.equal(calls,0);
    await assert.rejects(service.completeGoogle("owner",state,"partial"), /permissions/);
    await service.completeGoogle("owner",state,"code");
    await assert.rejects(service.completeGoogle("owner",state,"code"), /expired/);
    assert.equal((await service.get("owner",connection.id)).status,"connected");
    assert.equal(await broker.status("other",id,"google-drive"),"revoked");
    assert.equal(await broker.status("owner",id,"google-forms"),"revoked");
    const encrypted = await store.read<string>("google-grants-v1",JSON.stringify(["owner",id]));
    assert.ok(encrypted && !encrypted.includes("private"));
    const target = "https://www.googleapis.com/drive/v3/files";
    await assert.rejects(broker.proxy("owner",id,"google-drive","https://example.org","GET"),/origin/);
    assert.deepEqual(await broker.proxy("owner",id,"google-drive",target,"GET"),{files:[]});
    await service.revoke("owner",connection.id);
    await assert.rejects(broker.proxy("owner",id,"google-drive",target,"GET"), /Reconnect/);
    assert.equal(calls,4);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("Slack, GitHub, Notion and legacy Gmail retain Composio, one unavailable app cannot hide the catalog", async () => {
  const dir = await mkdtemp(join(tmpdir(),"loomy-brokers-"));
  const store = new FixtureStore(dir);
  const broker = new GoogleBroker("fake", store, {client:"id",secret:"test",origin:"https://example.org",encryptionKey:Buffer.alloc(32)}, async (url, init) => {
    const u = new URL(String(url));
    assert.equal(u.host,"backend.composio.dev");
    if (u.pathname.endsWith("/session")) return Response.json({session_id:"s"});
    if (u.pathname.endsWith("/link")) return Response.json({connected_account_id:JSON.parse(String(init?.body)).toolkit,redirect_url:"https://connect.composio.dev/link"});
    const slug = u.searchParams.get("toolkit_slugs");
    if (slug==="slack") return Response.json({}, {status:503});
    return Response.json({items:[{id:slug,toolkit:{slug},status:"ACTIVE",is_disabled:false,auth_config:{is_disabled:false}}]});
  });
  const service = new ConnectionService(store,broker);
  try {
    for (const app of ["slack","github","notion"] as const) await service.connect("owner",app);
    assert.equal(await broker.status("owner","gmail","gmail"),"connected");
    assert.deepEqual((await service.catalog("owner")).map(item=>item.status), ["pending","connected","connected"]);
    await assert.rejects(service.list("owner","slack"),/Composio/);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test("Google OAuth callback checks owner, redirects once, and updates the catalog", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-callback-"));
  const store = new FixtureStore(dir);
  const settings = {client:"testclient",secret:"testsecret",origin:"https://example.org",encryptionKey:Buffer.alloc(32,4)};
  let challenge = "";
  let exchanges = 0;
  const broker = new GoogleBroker("broker", store, settings, async (url, init) => {
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    exchanges++;
    const body = new URLSearchParams(String(init?.body));
    assert.equal(body.get("grant_type"), "authorization_code");
    assert.equal(body.get("code"), "auth-code");
    assert.equal(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"), challenge);
    assert.equal(body.get("redirect_uri"), settings.origin + googleCallback);
    return Response.json({access_token:"access",refresh_token:"refresh",expires_in:3600,scope:"https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file"});
  });
  const service = new ConnectionService(store, broker);
  const router = createProviderRouter({dataDir: dir, toolProvider: "composio", connections: service});
  try {
    const created = await router.handle("owner", new Request(settings.origin + "/api/loomy/connections/connect", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({app: "google-drive"}),
    }));
    assert.equal(created?.status, 201);
    const connection = await created!.json() as {id: string; connectLink: string};
    const params = new URL(connection.connectLink).searchParams;
    challenge = params.get("code_challenge")!;
    const callback = settings.origin + googleCallback + "?state=" + params.get("state")! + "&code=auth-code";

    assert.equal((await router.handle("other", new Request(callback)))?.status, 409);
    assert.equal(exchanges, 0);

    const accepted = await router.handle("owner", new Request(callback));
    assert.equal(accepted?.status, 303);
    assert.equal(accepted?.headers.get("location"), "/bots");

    assert.equal((await router.handle("owner", new Request(callback)))?.status, 409);
    assert.equal(exchanges, 1);

    const catalogRes = await router.handle("owner", new Request(settings.origin + "/api/loomy/catalog"));
    assert.equal(catalogRes?.status, 200);
    const catalog = await catalogRes!.json() as CatalogEntry[];
    const drive = catalog.find(item => item.id === "google-drive");
    assert.equal(drive?.enabled, true);
    assert.deepEqual(drive?.connections.map(item => item.status), ["connected"]);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test("Google access_denied requires owner, closes only that pending attempt, and allows immediate retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-cancel-"));
  const store = new FixtureStore(dir);
  const settings = {client:"testclient",secret:"testsecret",origin:"https://example.org",encryptionKey:Buffer.alloc(32,5)};
  let calls = 0;
  const broker = new GoogleBroker("broker", store, settings, async () => {
    calls++;
    throw new Error("unexpected provider call");
  });
  const service = new ConnectionService(store, broker);
  const router = createProviderRouter({dataDir: dir, toolProvider: "composio", connections: service});
  const connect = async (owner: string, app: string) => {
    const res = await router.handle(owner, new Request(settings.origin + "/api/loomy/connections/connect", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({app}),
    }));
    assert.equal(res?.status, 201);
    return await res!.json() as {id: string; status: string; connectLink: string};
  };
  try {
    const first = await connect("owner", "google-drive");
    const otherApp = await connect("owner", "google-forms");
    const state = new URL(first.connectLink).searchParams.get("state")!;
    const denied = settings.origin + googleCallback + "?state=" + state + "&error=access_denied";

    assert.equal((await router.handle("other", new Request(denied)))?.status, 409);
    assert.equal((await service.get("owner", first.id)).status, "pending");

    assert.equal((await router.handle("owner", new Request(denied)))?.status, 400);
    assert.equal((await service.get("owner", first.id)).status, "revoked");
    assert.equal((await service.get("owner", otherApp.id)).status, "pending");
    assert.equal(await broker.status("owner", "google:" + state, "google-drive"), "revoked");
    assert.equal((await router.handle("owner", new Request(denied)))?.status, 409);
    assert.equal((await router.handle("owner", new Request(settings.origin + googleCallback + "?state=" + state + "&code=late")))?.status, 409);

    const retry = await connect("owner", "google-drive");
    assert.notEqual(retry.id, first.id);
    assert.equal(retry.status, "pending");
    const retryState = new URL(retry.connectLink).searchParams.get("state")!;
    assert.notEqual(retryState, state);
    assert.equal((await service.get("owner", first.id)).status, "revoked");
    assert.equal((await service.get("owner", otherApp.id)).status, "pending");
    assert.equal((await router.handle("owner", new Request(settings.origin + googleCallback + "?state=" + retryState + "&error=access_denied&code=late")))?.status, 400);
    assert.equal((await service.get("owner", retry.id)).status, "revoked");
    assert.equal((await service.get("owner", otherApp.id)).status, "pending");
    assert.equal(calls, 0);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test("GoogleBroker refreshes once on 401, preserves grant on transient refresh outage, revokes and syncs catalog on persistent 401, handles 204 and forwards custom headers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-google-401-"));
  const store = new FixtureStore(join(dir, "store"));
  const settings = { client: "testclient", secret: "testsecret", origin: "https://example.org", encryptionKey: Buffer.alloc(32, 9) };
  let mode: "recover" | "refresh-503" | "persistent-401" | "204" | "headers" = "recover";
  let tokenCalls = 0;
  let apiCalls = 0;
  let seenHeaders: Headers | undefined;
  let revokedEvents: string[] = [];

  const broker = new GoogleBroker("broker", store, settings, async (url, init) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") {
      tokenCalls += 1;
      const body = new URLSearchParams(String(init?.body));
      if (body.get("grant_type") === "authorization_code") {
        return Response.json({
          access_token: "initial-access",
          refresh_token: "keep-me",
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/documents.readonly https://www.googleapis.com/auth/documents",
        });
      }
      if (mode === "refresh-503") return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
      return Response.json({ access_token: "refreshed-access-" + tokenCalls, expires_in: 3600 });
    }
    apiCalls += 1;
    seenHeaders = new Headers(init?.headers);
    if (mode === "headers") return Response.json({ ok: true });
    if (mode === "204") return new Response(null, { status: 204 });
    if (mode === "recover") {
      return seenHeaders.get("authorization") === "Bearer initial-access"
        ? Response.json({ error: "unauth" }, { status: 401 })
        : Response.json({ title: "Recovered Doc" });
    }
    return Response.json({ error: "unauth" }, { status: 401 });
  });
  const service = new ConnectionService(store, broker, {
    onRevoked: (_owner, app) => { revokedEvents.push(app); },
  });
  try {
    const conn = await service.connect("owner", "google-docs");
    const state = new URL(conn.connectLink!).searchParams.get("state")!;
    await service.completeGoogle("owner", state, "code-1");

    // 1. Mid-run 401 triggers one forced refresh + retry and succeeds while keeping connection active.
    const recovered = await service.runWithConnection("owner", conn.id, (acc) =>
      broker.proxy("owner", acc.providerAccountId!, "google-docs", "https://docs.googleapis.com/v1/documents/doc_1", "GET"));
    assert.deepEqual(recovered, { title: "Recovered Doc" });
    assert.equal(tokenCalls, 2);
    assert.equal(apiCalls, 2);
    assert.equal((await service.catalog("owner"))[0].status, "connected");

    // 2. Custom headers are forwarded while caller Authorization cannot override broker token.
    mode = "headers";
    await service.runWithConnection("owner", conn.id, (acc) =>
      broker.proxy("owner", acc.providerAccountId!, "google-docs", "https://docs.googleapis.com/v1/documents/doc_1", "GET", undefined, {
        "X-Custom-Test": "yes",
        Authorization: "Bearer evil",
      }));
    assert.equal(seenHeaders?.get("x-custom-test"), "yes");
    assert.equal(seenHeaders?.get("authorization"), "Bearer refreshed-access-2");

    // 3. 204 No Content returns undefined without SyntaxError.
    mode = "204";
    assert.equal(await service.runWithConnection("owner", conn.id, (acc) =>
      broker.proxy("owner", acc.providerAccountId!, "google-docs", "https://docs.googleapis.com/v1/documents/doc_1", "GET")), undefined);

    // 4. Transient 503 during refresh does not wipe the grant.
    mode = "refresh-503";
    await assert.rejects(
      service.runWithConnection("owner", conn.id, (acc) =>
        broker.proxy("owner", acc.providerAccountId!, "google-docs", "https://docs.googleapis.com/v1/documents/doc_1", "GET")),
      (err: unknown) => err instanceof Error && err.message.includes("Google authorization failed"),
    );
    assert.equal((await service.catalog("owner"))[0].status, "connected");
    assert.deepEqual(revokedEvents, []);

    // 5. Persistent 401 after refresh wipes the grant, updates catalog immediately, and reports revoked app.
    mode = "persistent-401";
    await assert.rejects(
      service.runWithConnection("owner", conn.id, (acc) =>
        broker.proxy("owner", acc.providerAccountId!, "google-docs", "https://docs.googleapis.com/v1/documents/doc_1", "GET")),
      (err: unknown) => err instanceof Error && err.message.includes("reconnect"),
    );
    assert.equal((await service.catalog("owner"))[0].status, "revoked");
    assert.deepEqual(revokedEvents, ["google-docs"]);
    assert.deepEqual(service.drainRevokedApps("owner"), ["google-docs"]);

    // 6. Even if broker.proxy() wipes the grant directly outside ConnectionService, catalog() syncs immediately.
    revokedEvents = [];
    const conn2 = await service.connect("owner", "google-docs");
    const state2 = new URL(conn2.connectLink!).searchParams.get("state")!;
    await service.completeGoogle("owner", state2, "code-2");
    await assert.rejects(
      broker.proxy("owner", "google:" + state2, "google-docs", "https://docs.googleapis.com/v1/documents/doc_1", "GET"),
    );
    const catalogAfterDirectWipe = await service.catalog("owner");
    assert.equal(catalogAfterDirectWipe.find((item) => item.id === conn2.id)?.status, "revoked");
    assert.deepEqual(service.drainRevokedApps("owner"), ["google-docs"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Meet explains a rejected access change and never replays a rejected or uncertain update", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-meet-access-"));
  const store = new FixtureStore(dir);
  const settings = { client: "testclient", secret: "testsecret", origin: "https://example.org", encryptionKey: Buffer.alloc(32, 12) };
  let sent = 0;
  const broker = new GoogleBroker("broker", store, settings, async (url, init) => {
    if (String(url) === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "tok", refresh_token: "ref", expires_in: 3600, scope: "https://www.googleapis.com/auth/meetings.space.created" });
    }
    assert.equal(init?.method, "PATCH");
    sent++;
    if (sent === 2) throw new Error("Lost response");
    return Response.json({ error: {
      status: "FAILED_PRECONDITION", message: "Private upstream detail",
      details: [{ reason: "FEATURE_NOT_AVAILABLE" }],
    } }, { status: 400 });
  });
  const service = new ConnectionService(store, broker);
  try {
    const conn = await service.connect("owner", "google-meet");
    await service.completeGoogle("owner", new URL(conn.connectLink!).searchParams.get("state")!, "code");
    const stage = (run: string) => service.requestAction("owner", conn.id, {
      operationId: run, capability: "meet.update", destination: "space123",
      payload: { spaceId: "space123", accessType: "RESTRICTED" }, summary: "Restrict access",
    }, run);
    const rejected = await stage("rejected");
    const approve = () => executeApprovedCapability(service, "owner", rejected.id, "rejected");
    await assert.rejects(approve(), e => e instanceof ProviderError && e.status === 400 &&
      /Google Meet.*access setting/.test(e.message) && !e.message.includes("Private upstream"));
    assert.equal((await approve()).status, "stale");
    assert.equal(sent, 1);

    const lost = await stage("lost");
    for (let i = 0; i < 2; i++) {
      assert.equal((await executeApprovedCapability(service, "owner", lost.id, "lost")).status, "uncertain");
    }
    assert.equal(sent, 2);
    assert.equal((await service.get("owner", conn.id)).status, "connected");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GoogleBroker returns context-aware 403 error messages without wiping grants", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-google-403-"));
  const store = new FixtureStore(join(dir, "store"));
  const settings = { client: "testclient", secret: "testsecret", origin: "https://example.org", encryptionKey: Buffer.alloc(32, 11) };
  const broker = new GoogleBroker("broker", store, settings, async (url, init) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(String(init?.body));
      const scope = body.get("code") === "drive"
        ? "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file"
        : body.get("code") === "meet"
          ? "https://www.googleapis.com/auth/meetings.space.created"
          : body.get("code") === "chat"
            ? "https://www.googleapis.com/auth/chat.spaces.readonly https://www.googleapis.com/auth/chat.messages.create https://www.googleapis.com/auth/chat.messages"
            : "https://www.googleapis.com/auth/tasks.readonly https://www.googleapis.com/auth/tasks";
      return Response.json({ access_token: "tok", refresh_token: "ref", expires_in: 3600, scope });
    }
    if (u.includes("drive/v3/files")) {
      return Response.json({ error: { errors: [{ reason: "insufficientFilePermissions" }] } }, { status: 403 });
    }
    return Response.json({ error: { status: "PERMISSION_DENIED" } }, { status: 403 });
  });
  const service = new ConnectionService(store, broker);
  try {
    const connectApp = async (app: "google-drive" | "google-meet" | "google-chat" | "google-tasks", code: string) => {
      const conn = await service.connect("owner", app);
      const state = new URL(conn.connectLink!).searchParams.get("state")!;
      await service.completeGoogle("owner", state, code);
      return conn;
    };
    const drive = await connectApp("google-drive", "drive");
    const meet = await connectApp("google-meet", "meet");
    const chat = await connectApp("google-chat", "chat");
    const tasks = await connectApp("google-tasks", "tasks");

    await assert.rejects(
      service.runWithConnection("owner", drive.id, (acc) => broker.proxy("owner", acc.providerAccountId!, "google-drive", "https://www.googleapis.com/drive/v3/files/f1", "PATCH", { name: "x" })),
      /created by or explicitly authorized for Loomy/,
    );
    await assert.rejects(
      service.runWithConnection("owner", meet.id, (acc) => broker.proxy("owner", acc.providerAccountId!, "google-meet", "https://meet.googleapis.com/v2/spaces/s1", "GET")),
      /Google Workspace account with Meet REST API v2/,
    );
    await assert.rejects(
      service.runWithConnection("owner", chat.id, (acc) => broker.proxy("owner", acc.providerAccountId!, "google-chat", "https://chat.googleapis.com/v1/spaces", "GET")),
      /Google Workspace account with the Chat API enabled and space membership/,
    );
    await assert.rejects(
      service.runWithConnection("owner", tasks.id, (acc) => broker.proxy("owner", acc.providerAccountId!, "google-tasks", "https://tasks.googleapis.com/tasks/v1/lists/@default/tasks", "GET")),
      /Check Google permissions and reconnect this app/,
    );
    assert.deepEqual((await service.catalog("owner")).map((c) => c.status), ["connected", "connected", "connected", "connected"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unattended Photos reads use only app-created albums and stay separate from temporary Picker sessions", async () => {
  const { executeCapability } = await import("./adapters.js");
  const dir = await mkdtemp(join(tmpdir(), "loomy-google-albums-"));
  const store = new FixtureStore(dir);
  const settings = { client: "test", secret: "test", origin: "https://example.org", encryptionKey: Buffer.alloc(32, 23) };
  const app = REAL_APPS.find(a => a.id === "google-photos")!;
  let denied = false;
  const calls: string[] = [];
  const broker = new GoogleBroker("broker", store, settings, async (url, options) => {
    if (String(url) === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "test", refresh_token: "test", expires_in: 3600, scope: app.requiredScopes.join(" ") });
    }
    calls.push(options?.method + " " + String(url));
    if (denied) return Response.json({}, { status: 403 });
    return Response.json({ albums: Array.from({ length: 12 }, (_, i) => ({
      id: "album_" + i, title: "Sample " + i, coverPhotoBaseUrl: "sensitive", productUrl: "sensitive",
    })) });
  });
  const service = new ConnectionService(store, broker);
  try {
    const link = await service.connect("owner", "google-photos");
    const consent = new URL(link.connectLink!);
    assert.ok(consent.searchParams.get("scope")!.split(" ").includes("https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata"));
    await service.completeGoogle("owner", consent.searchParams.get("state")!, "test");
    const read = (owner: string) => executeCapability(service, owner, "google-photos", "photos.albums.list", {});
    await assert.rejects(read("someone-else"), /Connect/);
    const result = await read("owner") as { albums: { id: string; title: string }[] };
    assert.deepEqual(calls, ["GET https://photoslibrary.googleapis.com/v1/albums?pageSize=10&excludeNonAppCreatedData=true"]);
    assert.equal(result.albums.length, 10);
    assert.deepEqual(result.albums[0], { id: "album_0", title: "Sample 0" });
    denied = true;
    await assert.rejects(read("owner"), /Reconnect Google Photos/);
    assert.equal((await service.get("owner", link.id)).status, "connected");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
