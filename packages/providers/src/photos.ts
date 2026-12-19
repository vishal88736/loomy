/** Owner-scoped Google Photos Picker session management (handoff, polling, cancellation, and expiry). */
import { randomUUID } from "node:crypto";
import { invokeAdapter } from "./adapters.js";
import type { ConnectionService, StoredAccount } from "./connections.js";
import { FixtureStore, ProviderError } from "./store.js";

export type PhotoPickerStatus = "pending" | "ready" | "cancelled" | "expired";

export type PhotoPickerItem = {
  id: string;
  type: string;
  filename: string;
  mimeType?: string;
};

export type PhotoPickerSessionView = {
  sessionId: string;
  pickerUri: string;
  expiresAt: string;
  status: PhotoPickerStatus;
  items?: PhotoPickerItem[];
  demo?: boolean;
};

type StoredPhotoSession = PhotoPickerSessionView & {
  ownerId: string;
  connectionId: string;
  providerSessionId: string;
  fixtureReady?: boolean;
};

const NAMESPACE = "photos-sessions";
const DEFAULT_TTL_MS = 10 * 60_000;

function safeHttpsUri(link: unknown): string {
  if (typeof link !== "string") throw new ProviderError(503, "Google Photos Picker did not return a valid URL");
  try {
    const parsed = new URL(link);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      throw new Error("Unsafe URI");
    }
    return parsed.href;
  } catch {
    throw new ProviderError(503, "Google Photos Picker returned an unsafe URL");
  }
}

function toView(session: StoredPhotoSession): PhotoPickerSessionView {
  return {
    sessionId: session.sessionId,
    pickerUri: session.pickerUri,
    expiresAt: session.expiresAt,
    status: session.status,
    ...(session.items ? { items: session.items } : {}),
    ...(session.demo ? { demo: true } : {}),
  };
}

function requirePhotosApp(account: StoredAccount) {
  if (account.connection.app !== "google-photos") {
    throw new ProviderError(400, "Selected connection is not a Google Photos account.");
  }
}

export class PhotoPickerService {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(
    private readonly store: FixtureStore,
    private readonly connections: ConnectionService,
    options?: { now?: () => number; ttlMs?: number },
  ) {
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
  }

  private withLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(sessionId) ?? Promise.resolve()).then(task, task);
    this.queues.set(sessionId, next.catch(() => {}));
    return next.finally(() => {
      if (this.queues.get(sessionId) === next) this.queues.delete(sessionId);
    });
  }

  private async loadOwned(ownerId: string, connectionId: string, sessionId: string): Promise<StoredPhotoSession> {
    const session = await this.store.read<StoredPhotoSession>(NAMESPACE, sessionId);
    if (!session || session.ownerId !== ownerId || session.connectionId !== connectionId) {
      throw new ProviderError(404, "Picker session not found");
    }
    return session;
  }

  private async expireIfPast(session: StoredPhotoSession): Promise<boolean> {
    if (session.status !== "pending") return session.status === "expired";
    if (this.now() <= Date.parse(session.expiresAt)) return false;
    session.status = "expired";
    session.fixtureReady = false;
    delete session.items;
    await this.store.write(NAMESPACE, session.sessionId, session);
    return true;
  }

  async create(ownerId: string, connectionId: string): Promise<PhotoPickerSessionView> {
    return this.connections.runWithConnection(ownerId, connectionId, async (account) => {
      requirePhotosApp(account);
      const raw = await invokeAdapter(this.connections, ownerId, account, "photos.pick", {}) as {
        sessionId?: string;
        pickerUri?: string;
        demo?: boolean;
      };
      if (!raw.sessionId) throw new ProviderError(503, "Google Photos Picker did not return a session");
      const pickerUri = safeHttpsUri(raw.pickerUri);
      const sessionId = randomUUID();
      const record: StoredPhotoSession = {
        sessionId,
        providerSessionId: raw.sessionId,
        ownerId,
        connectionId,
        pickerUri,
        expiresAt: new Date(this.now() + this.ttlMs).toISOString(),
        status: "pending",
        ...(raw.demo ? { demo: true } : {}),
      };
      await this.store.write(NAMESPACE, sessionId, record);
      return toView(record);
    });
  }

  async get(ownerId: string, connectionId: string, sessionId: string): Promise<PhotoPickerSessionView> {
    return this.withLock(sessionId, async () => {
      const session = await this.loadOwned(ownerId, connectionId, sessionId);
      if (session.status === "cancelled" || session.status === "expired") return toView(session);
      if (await this.expireIfPast(session)) return toView(session);
      if (session.status === "ready") return toView(session);

      return this.connections.runWithConnection(ownerId, connectionId, async (account) => {
        requirePhotosApp(account);
        if (await this.expireIfPast(session)) return toView(session);
        const broker = this.connections.broker;
        const isLive = Boolean(broker?.proxy && account.providerAccountId);
        let readyToFetch = Boolean(session.fixtureReady);
        if (isLive) {
          const polled = await broker!.proxy!<{ mediaItemsSet?: boolean; expireTime?: string }>(
            ownerId,
            account.providerAccountId!,
            "google-photos",
            `https://photospicker.googleapis.com/v1/sessions/${encodeURIComponent(session.providerSessionId)}`,
            "GET",
          );
          if (polled.expireTime && Number.isFinite(Date.parse(polled.expireTime))) {
            const upstreamExp = Date.parse(polled.expireTime);
            if (upstreamExp < Date.parse(session.expiresAt)) session.expiresAt = new Date(upstreamExp).toISOString();
            if (await this.expireIfPast(session)) return toView(session);
          }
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
        if (await this.expireIfPast(session)) return toView(session);
        session.status = "ready";
        session.fixtureReady = false;
        session.items = (selection.items ?? []).slice(0, 25);
        await this.store.write(NAMESPACE, session.sessionId, session);
        return toView(session);
      });
    });
  }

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
