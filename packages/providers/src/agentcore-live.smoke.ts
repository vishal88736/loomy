/** Explicit smoke against a recording-enabled AWS AgentCore Browser using synthetic session state. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { BedrockAgentCoreClient, StopBrowserSessionCommand } from "@aws-sdk/client-bedrock-agentcore";
import { BedrockAgentCoreControlClient, DeleteBrowserProfileCommand } from "@aws-sdk/client-bedrock-agentcore-control";
import { Browser } from "bedrock-agentcore/browser";
import { chromium } from "playwright";
import { visualRecordingEvents } from "./agentcore-recording.js";
import { createAgentCoreBrowser } from "./agentcore-browser.js";
import { FixtureStore, ProviderError } from "./store.js";

const region = process.env.AWS_REGION;
const identifier = process.env.LOOMY_AGENTCORE_BROWSER_IDENTIFIER;
if (process.env.LOOMY_AGENTCORE_SMOKE !== "1" || !region || !identifier) {
  throw new Error("Set LOOMY_AGENTCORE_SMOKE=1, AWS_REGION and the required Browser and artifact settings");
}
const directory = await mkdtemp(join(tmpdir(), "loomy-agentcore-smoke-"));
const store = new FixtureStore(directory);
const service = createAgentCoreBrowser(store);
const data = new BedrockAgentCoreClient({ region });
const control = new BedrockAgentCoreControlClient({ region });
const owner = `agentcore-smoke-${randomUUID()}`;
const sessionIds = new Set<string>();

async function open(run: string) {
  const session = await service.start(owner, run);
  const record = await store.read<{ awsId: string }>("agentcore-sessions", session.id);
  assert.ok(record);
  sessionIds.add(record.awsId);
  return { ...session, awsId: record.awsId };
}

async function withBrowser(sessionId: string, use: (browser: Awaited<ReturnType<typeof chromium.connectOverCDP>>) => Promise<void>) {
  const signer = new Browser({ region, identifier });
  signer.attachSession(sessionId);
  const { url, headers } = await signer.generateWebSocketUrl();
  // Avoid printing Playwright transport diagnostics containing signed headers.
  const browser = await chromium.connectOverCDP(url, { headers, timeout: 8000 }).catch(() => {
    throw new Error("Smoke could not open the signed automation stream");
  });
  try { await use(browser); }
  finally { await browser.close().catch(() => {}); }
}

try {
  const first = await open("first-run");
  assert.equal((await service.start(owner, "first-run")).id, first.id);
  await assert.rejects(service.start(owner, "second-run"), { status: 409 });
  await assert.rejects(service.get("another-owner", first.id), { status: 404 });
  await withBrowser(first.awsId, async browser => {
    const context = browser.contexts()[0];
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto("https://example.com/", { timeout: 10000 });
    await context.addCookies([{ url: "https://example.com/", name: "loomy_smoke", value: "synthetic" }]);
  });
  assert.equal((await service.takeOver(owner, first.id)).status, "taken-over");
  await assert.rejects(service.liveView("another-owner", first.id), { status: 404 });
  const { url } = await service.liveView(owner, first.id);
  assert.equal(new URL(url).searchParams.get("X-Amz-Expires"), "60");
  await assert.rejects(service.screenshot(owner, first.id), { status: 409 });
  assert.equal((await service.handBack(owner, first.id)).status, "automating");
  const image = await service.screenshot(owner, first.id);
  await assert.rejects(service.readArtifact("another-owner", image.id), { status: 404 });
  const content = await service.readArtifact(owner, image.id);
  assert.deepEqual([...content.bytes.subarray(0, 4)], [137, 80, 78, 71]);
  const { replay } = await service.close(owner, first.id);
  sessionIds.delete(first.awsId);
  console.log("AgentCore session, owner checks, signed Live View grant, takeover, hand-back and private screenshot passed.");

  const second = await open("second-run");
  await withBrowser(second.awsId, async browser => {
    assert.equal((await browser.contexts()[0].cookies("https://example.com/")).find(cookie => cookie.name === "loomy_smoke")?.value, "synthetic");
  });
  await service.close(owner, second.id);
  sessionIds.delete(second.awsId);
  console.log("The second session restored the synthetic cookie from the saved profile.");

  await assert.rejects(service.readArtifact("another-owner", replay.id), { status: 404 });
  let recording: Awaited<ReturnType<typeof service.readArtifact>> | undefined;
  for (let attempt = 0; attempt < 20 && !recording; attempt++) {
    recording = await service.readArtifact(owner, replay.id).catch(error => {
      if (error instanceof ProviderError && error.status === 409) return undefined;
      throw error;
    });
    if (!recording) await wait(1500);
  }
  assert.ok(recording, "AgentCore did not deliver recording batches in time");
  const { batches } = JSON.parse(Buffer.from(recording.bytes).toString()) as { batches: string[] };
  assert.ok(batches.length > 0);
  const batch = await service.readArtifact(owner, replay.id, batches[0]);
  assert.deepEqual([...batch.bytes.subarray(0, 2)], [31, 139]);
  assert.ok(visualRecordingEvents(batch.bytes).some(event => event.type === 2), "Native batch did not contain a browser snapshot");
  console.log("Native recording batches contain replayable visual events and are readable by the owner in private S3.");
} finally {
  for (const sessionId of sessionIds) {
    await data.send(new StopBrowserSessionCommand({ browserIdentifier: identifier, sessionId }))
      .catch((error: Error) => { if (error.name !== "ResourceNotFoundException") console.error("Smoke session cleanup failed:", error.name); });
  }
  const state = await store.read<{ profile?: { id: string } }>("agentcore-owners", owner);
  if (state?.profile) {
    await control.send(new DeleteBrowserProfileCommand({ profileId: state.profile.id }))
      .catch((error: Error) => { if (error.name !== "ResourceNotFoundException") console.error("Smoke profile cleanup failed:", error.name); });
  }
  await service.shutdown();
  data.destroy();
  control.destroy();
  await rm(directory, { recursive: true, force: true });
}
