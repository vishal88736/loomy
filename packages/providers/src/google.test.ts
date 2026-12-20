/** Validate direct Google consent, private grants, renewal and mixed broker routing. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { REAL_APPS } from "@loomy/contracts/apps";
import { ConnectionService } from "./connections.js";
import { GoogleBroker, googleCallback } from "./google.js";
import { FixtureStore } from "./store.js";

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
        scope:body.get("code")==="partial" ? "" : "https://www.googleapis.com/auth/drive.readonly"});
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
