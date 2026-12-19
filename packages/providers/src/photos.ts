/** Owner-scoped Google Photos Picker session management (handoff, polling, cancellation, and expiry). */
import { randomUUID } from "node:crypto";
import type { PhotoPickerItem, PhotoPickerPollingConfig, PhotoPickerSessionView, PhotoPickerStatus } from "@loomy/contracts";
import { validatePhotoPickerUri } from "@loomy/contracts/apps";
import { invokeAdapter } from "./adapters.js";
import type { ConnectionService, StoredAccount } from "./connections.js";
import { FixtureStore, ProviderError, withTimeout } from "./store.js";

export type { PhotoPickerItem, PhotoPickerPollingConfig, PhotoPickerSessionView, PhotoPickerStatus };

type StoredPhotoSession = PhotoPickerSessionView & {
  ownerId: string;
  connectionId: string;
  providerSessionId: string;
  fixtureReady?: boolean;
};

const NAMESPACE = "photos-sessions";
const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_POLL_TIMEOUT_MS = 10_000;
const MIN_POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 30_000;

function parseDurationMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (!match) return undefined;
  const ms = Math.round(Number(match[1]) * 1000);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function clampPollIntervalMs(ms: number | undefined): number | undefined {
  if (ms === undefined) return undefined;
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, ms));
}

function applyPollingGuidance(
  session: StoredPhotoSession,
  nowMs: number,
  expireTime?: string,
  pollingConfig?: PhotoPickerPollingConfig,
) {
  const intervalMs = clampPollIntervalMs(parseDurationMs(pollingConfig?.pollInterval));
  if (intervalMs !== undefined) session.pollIntervalMs = intervalMs;
  const timeoutMs = parseDurationMs(pollingConfig?.timeoutIn);
  const currentExp = Date.parse(session.expiresAt);
  let nextExp = currentExp;
  if (expireTime && Number.isFinite(Date.parse(expireTime))) {
    nextExp = Math.min(nextExp, Date.parse(expireTime));
  }
  if (timeoutMs !== undefined) {
    nextExp = Math.min(nextExp, nowMs + timeoutMs);
  }
  if (nextExp < currentExp) session.expiresAt = new Date(nextExp).toISOString();
}

function requirePickerUri(link: unknown): string {
  const valid = validatePhotoPickerUri(link);
  if (!valid) throw new ProviderError(503, "Google Photos Picker returned an unsafe URL");
  return valid;
}

function toView(session: StoredPhotoSession): PhotoPickerSessionView {
  const pickerUri = requirePickerUri(session.pickerUri);
  return {
    sessionId: session.sessionId,
    pickerUri,
    expiresAt: session.expiresAt,
    status: session.status,
    ...(session.pollIntervalMs !== undefined ? { pollIntervalMs: session.pollIntervalMs } : {}),
    ...(session.items ? { items: session.items } : {}),
    ...(session.demo ? { demo: true } : {}),
  };
}

function requirePhotosApp(account: StoredAccount) {
  if (account.connection.app !== "google-photos") {
    throw new ProviderError(400, "Selected connection is not a Google Photos account.");
  }
}

/** Owner- and connection-scoped Google Photos Picker session manager. */
export class PhotoPickerService {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly pollTimeoutMs: number;

  constructor(
    private readonly store: FixtureStore,
    private readonly connections: ConnectionService,
    options?: { now?: () => number; ttlMs?: number; pollTimeoutMs?: number },
  ) {
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
    this.pollTimeoutMs = options?.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  }

  private withLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(sessionId) ?? Promise.resolve()).then(task, task);
    const settled = next.catch(() => {});
    this.queues.set(sessionId, settled);
    return next.finally(() => {
      if (this.queues.get(sessionId) === settled) this.queues.delete(sessionId);
    });
  }

  private pollUpstreamSession(
    ownerId: string,
    providerAccountId: string,
    providerSessionId: string,
  ): Promise<{ mediaItemsSet?: boolean; expireTime?: string; pollingConfig?: PhotoPickerPollingConfig }> {
    return withTimeout(
      this.connections.broker!.proxy!<{ mediaItemsSet?: boolean; expireTime?: string; pollingConfig?: PhotoPickerPollingConfig }>(
        ownerId,
        providerAccountId,
        "google-photos",
        `https://photospicker.googleapis.com/v1/sessions/${encodeURIComponent(providerSessionId)}`,
        "GET",
      ),
      this.pollTimeoutMs,
      "Google Photos Picker status check timed out. Try again shortly.",
      504,
    );
  }

  private async loadOwned(ownerId: string, connectionId: string | undefined, sessionId: string): Promise<StoredPhotoSession> {
    const session = await this.store.read<StoredPhotoSession>(NAMESPACE, sessionId);
    if (!session || session.ownerId !== ownerId || (connectionId !== undefined && session.connectionId !== connectionId)) {
      throw new ProviderError(404, "Picker session not found");
    }
    return session;
  }

  private async expireIfPast(session: StoredPhotoSession): Promise<boolean> {
    if (session.status === "cancelled") return false;
    if (session.status === "expired") return true;
    if (this.now() < Date.parse(session.expiresAt)) return false;
    session.status = "expired";
    session.fixtureReady = false;
    delete session.items;
    await this.store.write(NAMESPACE, session.sessionId, session);
    return true;
  }

  /** Create a new pending Google Photos Picker session for an owned Google Photos connection. */
  async create(ownerId: string, connectionId: string): Promise<PhotoPickerSessionView> {
    const account = await this.connections.requireAccount(ownerId, connectionId);
    requirePhotosApp(account);
    const raw = await invokeAdapter(this.connections, ownerId, account, "photos.pick", {}) as {
      sessionId?: string;
      pickerUri?: string;
      expireTime?: string;
      pollingConfig?: PhotoPickerPollingConfig;
      demo?: boolean;
    };
    if (!raw.sessionId) throw new ProviderError(503, "Google Photos Picker did not return a session");
    const pickerUri = requirePickerUri(raw.pickerUri);
    const sessionId = randomUUID();
    const nowMs = this.now();
    const record: StoredPhotoSession = {
      sessionId,
      providerSessionId: raw.sessionId,
      ownerId,
      connectionId,
      pickerUri,
      expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
      status: "pending",
      ...(raw.demo ? { demo: true } : {}),
    };
    applyPollingGuidance(record, nowMs, raw.expireTime, raw.pollingConfig);
    await this.store.write(NAMESPACE, sessionId, record);
    return toView(record);
  }

  private async refreshSession(ownerId: string, session: StoredPhotoSession): Promise<PhotoPickerSessionView> {
    if (session.status === "cancelled" || session.status === "expired") return toView(session);
    // Validate the connection quickly without holding the per-owner lock across slow Picker HTTP polls.
    const account = await this.connections.requireAccount(ownerId, session.connectionId);
    requirePhotosApp(account);
    if (await this.expireIfPast(session)) return toView(session);
    if (session.status === "ready") return toView(session);

    const broker = this.connections.broker;
    const isLive = Boolean(broker?.proxy && account.providerAccountId);
    let readyToFetch = Boolean(session.fixtureReady);
    if (isLive) {
      const polled = await this.pollUpstreamSession(ownerId, account.providerAccountId!, session.providerSessionId);
      applyPollingGuidance(session, this.now(), polled.expireTime, polled.pollingConfig);
      if (await this.expireIfPast(session)) return toView(session);
      readyToFetch = Boolean(polled.mediaItemsSet);
    }
    if (!readyToFetch) {
      await this.store.write(NAMESPACE, session.sessionId, session);
      return toView(session);
    }
    const selection = await invokeAdapter(
      this.connections,
      ownerId,
      account,
      "photos.get_selection",
      { sessionId: session.providerSessionId },
    ) as { items?: PhotoPickerItem[] };
    // Re-check connection status after upstream reads so revocation blocks saving or returning items.
    await this.connections.requireAccount(ownerId, session.connectionId);
    if (await this.expireIfPast(session)) return toView(session);
    session.status = "ready";
    session.fixtureReady = false;
    session.items = (selection.items ?? []).slice(0, 25);
    await this.store.write(NAMESPACE, session.sessionId, session);
    return toView(session);
  }

  /** Poll an owned Picker session and return its current status, guidance, and items when ready. */
  async get(ownerId: string, connectionId: string, sessionId: string): Promise<PhotoPickerSessionView> {
    return this.withLock(sessionId, async () => {
      const session = await this.loadOwned(ownerId, connectionId, sessionId);
      return this.refreshSession(ownerId, session);
    });
  }

  /** Retrieve selected media items through the same owner- and connection-scoped session lifecycle. */
  async getSelection(ownerId: string, sessionId: string): Promise<{ sessionId: string; items: PhotoPickerItem[]; demo?: boolean }> {
    return this.withLock(sessionId, async () => {
      const session = await this.loadOwned(ownerId, undefined, sessionId);
      if (session.status === "cancelled") {
        throw new ProviderError(409, "Picker session was cancelled");
      }
      if (await this.expireIfPast(session)) {
        throw new ProviderError(409, "Picker session expired");
      }
      const view = await this.refreshSession(ownerId, session);
      if (view.status === "cancelled") throw new ProviderError(409, "Picker session was cancelled");
      if (view.status === "expired") throw new ProviderError(409, "Picker session expired");
      if (view.status !== "ready") throw new ProviderError(409, "Photo selection is not complete yet");
      return {
        sessionId: view.sessionId,
        items: view.items ?? [],
        ...(view.demo ? { demo: true } : {}),
      };
    });
  }

  /** Cancel a pending Picker session so later polls or tool reads cannot return items. */
  async cancel(ownerId: string, connectionId: string, sessionId: string): Promise<PhotoPickerSessionView> {
    return this.withLock(sessionId, async () => {
      const session = await this.loadOwned(ownerId, connectionId, sessionId);
      if (session.status === "cancelled") return toView(session);
      if (await this.expireIfPast(session)) return toView(session);
      if (session.status === "ready") {
        throw new ProviderError(409, "Selection already completed");
      }
      session.status = "cancelled";
      session.fixtureReady = false;
      delete session.items;
      await this.store.write(NAMESPACE, session.sessionId, session);
      return toView(session);
    });
  }

  /** Local fixture-only transition simulating completion in the Google Photos Picker tab. */
  async fixtureComplete(ownerId: string, connectionId: string, sessionId: string): Promise<PhotoPickerSessionView> {
    if (this.connections.broker) throw new ProviderError(404, "Picker action not found");
    return this.withLock(sessionId, async () => {
      const session = await this.loadOwned(ownerId, connectionId, sessionId);
      if (await this.expireIfPast(session)) throw new ProviderError(409, "Picker session expired");
      if (session.status !== "pending") throw new ProviderError(409, "Picker session is no longer pending");
      session.fixtureReady = true;
      await this.store.write(NAMESPACE, session.sessionId, session);
      return toView(session);
    });
  }

  /** Local fixture-only transition simulating an expired Picker session. */
  async fixtureExpire(ownerId: string, connectionId: string, sessionId: string): Promise<PhotoPickerSessionView> {
    if (this.connections.broker) throw new ProviderError(404, "Picker action not found");
    return this.withLock(sessionId, async () => {
      const session = await this.loadOwned(ownerId, connectionId, sessionId);
      if (session.status !== "pending") throw new ProviderError(409, "Picker session is no longer pending");
      session.expiresAt = new Date(this.now() - 1000).toISOString();
      session.status = "expired";
      session.fixtureReady = false;
      delete session.items;
      await this.store.write(NAMESPACE, session.sessionId, session);
      return toView(session);
    });
  }
}
