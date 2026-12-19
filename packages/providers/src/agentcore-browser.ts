import { randomUUID } from "node:crypto";
import {
  BedrockAgentCoreClient, GetBrowserSessionCommand, SaveBrowserSessionProfileCommand,
  StartBrowserSessionCommand, StopBrowserSessionCommand, UpdateBrowserStreamCommand,
} from "@aws-sdk/client-bedrock-agentcore";
import {
  BedrockAgentCoreControlClient, CreateBrowserProfileCommand, GetBrowserProfileCommand,
} from "@aws-sdk/client-bedrock-agentcore-control";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Browser } from "bedrock-agentcore/browser";
import { chromium } from "playwright";
import type { Artifact, BrowserSession } from "@loomy/contracts";
import { FixtureStore, key, ProviderError } from "./store.js";

type Lease = { id: string; runId: string; until: number; awsId?: string };
type Profile = { id: string; saved: boolean };
type OwnerState = { lease?: Lease; profile?: Profile };
type StoredSession = { ownerId: string; awsId: string; session: BrowserSession; replay?: Artifact };
type StoredArtifact = { ownerId: string; artifact: Artifact } & ({ key: string } | { awsId: string });

const timeoutSeconds = 900;
const viewport = { width: 1280, height: 720 };
const recordingType = "application/vnd.loomy.agentcore-recording+json";
const recordingBatchPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,180}\.ndjson\.gz$/;

function ended(error: unknown) {
  return error instanceof Error && error.name === "ResourceNotFoundException";
}

/** The single-host browser adapter keeps owner/session bindings on EBS and bytes in private S3. */
export class AgentCoreBrowserService {
  private readonly data: BedrockAgentCoreClient;
  private readonly control: BedrockAgentCoreControlClient;
  private readonly s3: S3Client;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly store: FixtureStore,
    private readonly options: { region: string; identifier: string; bucket: string; prefix: string },
  ) {
    const { region } = options;
    this.data = new BedrockAgentCoreClient({ region });
    this.control = new BedrockAgentCoreControlClient({ region });
    this.s3 = new S3Client({ region });
  }

  /** All profile writes and control changes for an owner run in a single queue. */
  private serial<T>(ownerId: string, task: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(ownerId) ?? Promise.resolve()).catch(() => {}).then(task);
    this.queues.set(ownerId, result);
    const release = () => { if (this.queues.get(ownerId) === result) this.queues.delete(ownerId); };
    void result.then(release, release);
    return result;
  }

  private async readOwner(ownerId: string): Promise<OwnerState> {
    return await this.store.read<OwnerState>("agentcore-owners", ownerId) ?? {};
  }

  private writeOwner(ownerId: string, state: OwnerState) {
    return this.store.write("agentcore-owners", ownerId, state);
  }

  private writeSession(record: StoredSession) {
    return this.store.write("agentcore-sessions", record.session.id, record);
  }

  private async sessionFor(ownerId: string, id: string) {
    const record = await this.store.read<StoredSession>("agentcore-sessions", id);
    if (!record || record.ownerId !== ownerId) throw new ProviderError(404, "Browser session not found");
    return record;
  }

  private input(awsId: string) {
    return { browserIdentifier: this.options.identifier, sessionId: awsId };
  }

  /** Remote status is authoritative after expiry or an interrupted handoff. */
  private async refresh(record: StoredSession): Promise<BrowserSession> {
    if (record.session.status === "closed" || record.session.status === "expired") return record.session;
    const remote = await this.data.send(new GetBrowserSessionCommand(this.input(record.awsId))).catch(error => {
      if (ended(error)) return undefined;
      throw error;
    });
    const status: BrowserSession["status"] = remote?.status === "READY"
      ? remote.streams?.automationStream?.streamStatus === "DISABLED" ? "taken-over" : "automating"
      : "expired";
    if (status !== record.session.status) {
      record.session = { ...record.session, status };
      await this.writeSession(record);
    }
    return record.session;
  }

  async start(ownerId: string, runId: string): Promise<BrowserSession> {
    return this.serial(ownerId, async () => {
      const state = await this.readOwner(ownerId);
      let lease = state.lease;
      if (lease?.awsId) {
        const record = await this.sessionFor(ownerId, lease.id);
        const { status } = await this.refresh(record);
        if (status === "automating" || status === "taken-over") {
          if (lease.runId === runId) return record.session;
          throw new ProviderError(409, "Browser profile already in use");
        }
        lease = undefined;
      }
      if (lease && lease.until <= Date.now()) lease = undefined;
      if (lease && lease.runId !== runId) throw new ProviderError(409, "Browser profile already in use");

      // Persist the idempotency token before ever calling AWS. A retry after
      // a process or networking failure can recover the same session.
      if (!lease) {
        lease = { id: randomUUID(), runId, until: Date.now() + (timeoutSeconds + 60) * 1000 };
        await this.writeOwner(ownerId, { ...state, lease });
      }
      const id = lease.id;
      const { sessionId } = await this.data.send(new StartBrowserSessionCommand({
        browserIdentifier: this.options.identifier,
        name: `loomy-${id}`,
        clientToken: id,
        sessionTimeoutSeconds: timeoutSeconds,
        viewPort: viewport,
        profileConfiguration: state.profile?.saved ? { profileIdentifier: state.profile.id } : undefined,
      }));
      if (!sessionId) throw new ProviderError(503, "Browser session did not start");
      const session: BrowserSession = { id, runId, status: "automating", provider: "agentcore" };
      await this.writeSession({ ownerId, awsId: sessionId, session });
      await this.writeOwner(ownerId, { ...state, lease: { ...lease, awsId: sessionId } });
      return session;
    });
  }

  get(ownerId: string, id: string) {
    return this.serial(ownerId, async () => this.refresh(await this.sessionFor(ownerId, id)));
  }

  private withActive<T>(ownerId: string, id: string, task: (record: StoredSession) => Promise<T>) {
    return this.serial(ownerId, async () => {
      const record = await this.sessionFor(ownerId, id);
      const { status } = await this.refresh(record);
      if (status !== "automating" && status !== "taken-over") {
        throw new ProviderError(409, "Browser session ended; start from saved profile");
      }
      return task(record);
    });
  }

  private stream(record: StoredSession, status: "ENABLED" | "DISABLED") {
    return this.data.send(new UpdateBrowserStreamCommand({
      ...this.input(record.awsId), streamUpdate: { automationStreamUpdate: { streamStatus: status } },
    }));
  }

  async takeOver(ownerId: string, id: string) {
    return this.withActive(ownerId, id, async record => {
      if (record.session.status === "taken-over") return record.session;
      await this.stream(record, "DISABLED");
      return this.refresh(record);
    });
  }

  async handBack(ownerId: string, id: string) {
    return this.withActive(ownerId, id, async record => {
      if (record.session.status === "automating") return record.session;
      await this.save(record);
      await this.stream(record, "ENABLED");
      return this.refresh(record);
    });
  }

  private async save(record: StoredSession) {
    const state = await this.readOwner(record.ownerId);
    let profile = state.profile;
    if (!profile) {
      const ownerHash = key(record.ownerId);
      const { profileId } = await this.control.send(new CreateBrowserProfileCommand({
        name: `loomy_${ownerHash.slice(0, 32)}`,
        clientToken: ownerHash,
      }));
      if (!profileId) throw new ProviderError(503, "Browser profile could not be created");
      profile = { id: profileId, saved: false };
      await this.writeOwner(record.ownerId, { ...state, profile });
    }
    await this.data.send(new SaveBrowserSessionProfileCommand({
      ...this.input(record.awsId), profileIdentifier: profile.id,
    }));
    // AgentCore can finish persisting a profile asynchronously.
    for (let attempt = 0; attempt < 20; attempt++) {
      const info = await this.control.send(new GetBrowserProfileCommand({ profileId: profile.id }));
      if (info.status === "READY" && info.lastSavedBrowserSessionId === record.awsId) {
        await this.writeOwner(record.ownerId, { ...state, profile: { ...profile, saved: true } });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new ProviderError(503, "Browser profile is still saving; try again shortly");
  }

  private signer(awsId: string) {
    const browser = new Browser({ region: this.options.region, identifier: this.options.identifier });
    browser.attachSession(awsId);
    return browser;
  }

  /** Signed remote control is issued only after the owner disables automation. */
  async liveView(ownerId: string, id: string): Promise<{ url: string; width: number; height: number }> {
    return this.withActive(ownerId, id, async record => {
      if (record.session.status !== "taken-over") throw new ProviderError(409, "Take over the browser first");
      return { url: await this.signer(record.awsId).generateLiveViewUrl(60), ...viewport };
    });
  }

  private async capture(record: StoredSession) {
    if (record.session.status !== "automating") throw new ProviderError(409, "Automation paused during takeover");
    const { url, headers } = await this.signer(record.awsId).generateWebSocketUrl();
    const browser = await chromium.connectOverCDP(url, { headers, timeout: 8000 }).catch(() => {
      // Playwright's error can contain AWS authentication headers.
      throw new ProviderError(503, "Browser automation stream unavailable");
    });
    try {
      const context = browser.contexts()[0];
      const page = context?.pages().at(-1);
      if (!page) throw new ProviderError(409, "The browser has no open tab");
      return await page.screenshot({ timeout: 5000 });
    } finally { await browser.close().catch(() => {}); }
  }

  preview(ownerId: string, id: string) {
    return this.withActive(ownerId, id, record => this.capture(record));
  }

  screenshot(ownerId: string, id: string): Promise<Artifact> {
    return this.withActive(ownerId, id, async record => {
      const artifact: Artifact = { id: randomUUID(), runId: record.session.runId, kind: "screenshot", contentType: "image/png" };
      const objectKey = `${this.options.prefix}${key(ownerId)}/${artifact.id}.png`;
      await this.s3.send(new PutObjectCommand({
        Bucket: this.options.bucket, Key: objectKey, ContentType: artifact.contentType, Body: await this.capture(record),
      }));
      await this.store.write<StoredArtifact>("agentcore-artifacts", artifact.id, { ownerId, artifact, key: objectKey });
      return artifact;
    });
  }

  async close(ownerId: string, id: string): Promise<{ session: BrowserSession; replay: Artifact }> {
    return this.serial(ownerId, async () => {
      const record = await this.sessionFor(ownerId, id);
      const { status } = await this.refresh(record);
      if (status === "expired" && !record.replay) throw new ProviderError(409, "Browser session expired");
      if (status !== "closed" && status !== "expired") {
        await this.save(record);
        record.replay ??= { id: randomUUID(), runId: record.session.runId, kind: "replay", contentType: recordingType };
        await this.store.write<StoredArtifact>("agentcore-artifacts", record.replay.id, { ownerId, artifact: record.replay, awsId: record.awsId });
        await this.writeSession(record);
        await this.data.send(new StopBrowserSessionCommand(this.input(record.awsId))).catch(error => {
          if (!ended(error)) throw error;
        });
      }
      if (!record.replay) throw new ProviderError(409, "Browser session has no recording");
      record.session = { ...record.session, status: "closed" };
      await this.writeSession(record);
      return { session: record.session, replay: record.replay };
    });
  }

  async readArtifact(ownerId: string, id: string, batch?: string) {
    const stored = await this.store.read<StoredArtifact>("agentcore-artifacts", id);
    if (!stored || stored.ownerId !== ownerId) throw new ProviderError(404, "Artifact not found");
    const { artifact } = stored;
    if ("key" in stored) {
      if (batch) throw new ProviderError(404, "Recording batch not found");
      return { artifact, bytes: await this.getObject(stored.key) };
    }
    const prefix = `loomy/recordings/${stored.awsId}/`;
    if (batch) {
      if (!recordingBatchPattern.test(batch)) throw new ProviderError(404, "Recording batch not found");
      return {
        artifact: { ...artifact, contentType: "application/gzip" },
        bytes: await this.getObject(prefix + batch),
        download: batch,
      };
    }
    const result = await this.s3.send(new ListObjectsV2Command({ Bucket: this.options.bucket, Prefix: prefix }));
    const batches = (result.Contents ?? []).flatMap(item => {
      const name = item.Key?.slice(prefix.length);
      return name && recordingBatchPattern.test(name) ? [name] : [];
    });
    if (batches.length === 0) throw new ProviderError(409, "Recording is being finalized; try again shortly");
    return { artifact, bytes: Buffer.from(JSON.stringify({ batches })) };
  }

  private async getObject(objectKey: string): Promise<Uint8Array> {
    try {
      const { Body } = await this.s3.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: objectKey }));
      if (!Body) throw new ProviderError(404, "Artifact not found");
      return await Body.transformToByteArray();
    } catch (error) {
      if (error instanceof Error && error.name === "NoSuchKey") throw new ProviderError(404, "Artifact not found");
      throw error;
    }
  }

  /** Native sessions own their TTL and remain recoverable across API restarts. */
  async shutdown() {
    await Promise.allSettled(this.queues.values());
    this.data.destroy();
    this.control.destroy();
    this.s3.destroy();
  }
}

export function createAgentCoreBrowser(store: FixtureStore) {
  const region = process.env.AWS_REGION;
  const identifier = process.env.LOOMY_AGENTCORE_BROWSER_IDENTIFIER;
  const bucket = process.env.LOOMY_ARTIFACTS_BUCKET;
  if (!region || !identifier || !bucket) throw new Error("AgentCore region, identifier and artifacts bucket are required");
  return new AgentCoreBrowserService(store, {
    region, identifier, bucket, prefix: process.env.LOOMY_ARTIFACTS_PREFIX ?? "loomy/artifacts/",
  });
}
