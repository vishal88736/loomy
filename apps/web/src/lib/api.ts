/** Authenticated same-origin API, with bearer refresh from the browser session. */
import { createBrowserClient } from "@supabase/ssr";
import type { ClientAuth } from "./supabase/gate";
import { TERMINAL_RUN_STATUSES } from "@loomy/contracts";
import type { PhotoPickerSessionView } from "@loomy/contracts/apps";
import type { Run, RunEvent, RunStatus } from "./contracts";
export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export function createApi(auth: ClientAuth) {
  const supabase = auth.mode === "supabase" ? createBrowserClient(auth.config.url, auth.config.key) : null;
  async function request(path: string, options: RequestInit = {}) {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error("Invalid API path.");
    const headers = new Headers(options.headers);
    if (auth.mode === "fixture") {
      headers.set("Authorization", `Bearer ${auth.token}`);
    } else if (auth.mode === "supabase") {
      const token = (await supabase!.auth.getSession()).data.session?.access_token;
      if (!token) throw new ApiError(401, "Sign in again to continue.");
      headers.set("Authorization", `Bearer ${token}`);
    }
    if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
    const response = await fetch(`/api/loomy${path}`, { ...options, headers, credentials: "same-origin", cache: "no-store" });
    if (!response.ok) {
      const body = await response.json().catch(() => undefined) as { error?: unknown } | undefined;
      throw new ApiError(response.status, typeof body?.error === "string" ? body.error : `Request failed (${response.status}).`);
    }
    return response;
  }
  return {
    request,
    async json<T>(path: string, options?: RequestInit): Promise<T> {
      const response = await request(path, options);
      if (response.status === 204) return undefined as T;
      return response.json() as Promise<T>;
    },
  };
}
export type ApiClient = ReturnType<typeof createApi>;
export const botPath = (id: string) => `/bots/${encodeURIComponent(id)}`;
export const runPath = (bot: string, run: string) => `${botPath(bot)}/runs/${encodeURIComponent(run)}`;
export const post = (body?: unknown): RequestInit => ({ method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
export const patch = (body: unknown): RequestInit => ({ method: "PATCH", body: JSON.stringify(body) });

/** SSE frames may be split anywhere across network chunks. Comments/heartbeats are ignored. */
export async function* readEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<RunEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: RegExpExecArray | null;
      while ((end = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, end.index);
        buffer = buffer.slice(end.index + end[0].length);
        const serialized = frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        if (!serialized) continue;
        const event = JSON.parse(serialized) as RunEvent;
        if (!Number.isSafeInteger(event.id) || event.id < 1 || typeof event.runId !== "string") throw new Error("Invalid stream cursor.");
        yield event;
      }
      if (buffer.length > 2_000_000) throw new Error("Stream frame is too large.");
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
export function mergeEvents(previous: RunEvent[], incoming: RunEvent[]): RunEvent[] {
  const byId = new Map(previous.map((event) => [event.id, event]));
  for (const event of incoming) if (!byId.has(event.id)) byId.set(event.id, event);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

export const terminalRunStatuses = new Set<RunStatus>(TERMINAL_RUN_STATUSES);

export type StreamConnection = "connecting" | "connected" | "reconnecting" | "unavailable";

export type FollowOptions = {
  request(path: string, options?: RequestInit): Promise<Response>;
  botId: string;
  runId: string;
  cursor: number;
  signal: AbortSignal;
  stallTimeoutMs?: number;
  snapshotTimeoutMs?: number;
  maxSnapshotRetries?: number;
  retryBaseMs?: number;
  onEvents(events: RunEvent[]): void;
  onConnection(state: StreamConnection): void;
  onFailure(message?: string): void;
};

/** Stream SSE events and fall back to bounded JSON journal snapshots when a stream stalls or drops. */
export async function followRunEvents(options: FollowOptions): Promise<void> {
  const {
    request, botId, runId, signal,
    stallTimeoutMs = 15_000,
    snapshotTimeoutMs = 10_000,
    maxSnapshotRetries = 5,
    retryBaseMs = 500,
    onEvents, onConnection, onFailure,
  } = options;
  let cursor = options.cursor;
  let failures = 0;
  let snapshotRetries = 0;
  let terminal = false;

  const sleep = (ms: number) => new Promise<void>((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });

  const acceptBatch = (incoming: RunEvent[]) => {
    const fresh: RunEvent[] = [];
    for (const event of incoming) {
      if (event.runId !== runId) throw new Error("Event belongs to another run.");
      if (event.id <= cursor) continue;
      cursor = event.id;
      fresh.push(event);
      if (event.type === "status" && terminalRunStatuses.has(event.status)) terminal = true;
    }
    if (fresh.length) {
      failures = 0;
      snapshotRetries = 0;
      onEvents(mergeEvents([], fresh));
    }
    return fresh.length;
  };

  async function recoverSnapshot(): Promise<"done" | "continue" | "unavailable"> {
    const snapAbort = new AbortController();
    const snapTimer = setTimeout(() => snapAbort.abort(), snapshotTimeoutMs);
    snapTimer.unref?.();
    try {
      const response = await request(`${runPath(botId, runId)}/events?cursor=${cursor}&format=json`, {
        signal: AbortSignal.any([signal, snapAbort.signal]),
        headers: { Accept: "application/json", "Last-Event-ID": String(cursor) },
      });
      if (signal.aborted) return "done";
      if (snapAbort.signal.aborted) throw new DOMException("Snapshot timed out", "AbortError");
      const data = await response.json() as { run?: Run; events?: RunEvent[] };
      if (data.run && data.run.id !== runId) throw new Error("Snapshot belongs to another run.");
      if (Array.isArray(data.events)) acceptBatch(data.events);
      // A valid snapshot proves the run is reachable; never exhaust error retries on quiet queued/waiting runs.
      snapshotRetries = 0;
      failures = 0;
      onConnection("connected");
      onFailure(undefined);
      if (terminal || (data.run && terminalRunStatuses.has(data.run.status))) {
        if (!terminal && data.run) {
          // Ensure the UI sees the terminal status even if the journal snapshot omitted it.
          onEvents([{ id: cursor + 1, runId, at: new Date().toISOString(), type: "status", status: data.run.status }]);
        }
        return "done";
      }
      return "continue";
    } catch (error) {
      if (signal.aborted) return "done";
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        onConnection("unavailable");
        onFailure(error.message);
        return "unavailable";
      }
      snapshotRetries += 1;
      if (snapshotRetries > maxSnapshotRetries) {
        onConnection("unavailable");
        onFailure("Unable to reconnect to this reply. Refresh to check the latest status.");
        return "unavailable";
      }
      return "continue";
    } finally {
      clearTimeout(snapTimer);
    }
  }

  while (!signal.aborted) {
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let activeBody: ReadableStream<Uint8Array> | null = null;
    const attempt = new AbortController();
    const combined = AbortSignal.any([signal, attempt.signal]);
    const stopAttempt = () => {
      attempt.abort();
      void activeBody?.cancel().catch(() => undefined);
    };
    const resetStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        stopAttempt();
      }, stallTimeoutMs);
    };
    try {
      resetStall();
      const response = await request(`${runPath(botId, runId)}/events?cursor=${cursor}`, {
        signal: combined,
        headers: { Accept: "text/event-stream", "Last-Event-ID": String(cursor) },
      });
      if (signal.aborted) return;
      if (!response.body) throw new Error("Missing event stream.");
      activeBody = response.body;
      onConnection("connected");
      onFailure(undefined);
      for await (const event of readEvents(response.body)) {
        if (signal.aborted || attempt.signal.aborted) break;
        if (acceptBatch([event]) > 0) resetStall();
      }
      if (terminal) return;
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        onConnection("unavailable");
        onFailure(error.message);
        return;
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      stopAttempt();
    }
    if (signal.aborted) return;
    onConnection("reconnecting");
    if (stalled || failures >= 0) {
      const recovery = await recoverSnapshot();
      if (recovery !== "continue") return;
    }
    await sleep(Math.min(retryBaseMs * 2 ** failures++, 6000));
  }
}

export type PhotoPollOptions = {
  request(path: string, options?: RequestInit): Promise<Response>;
  connectionId: string;
  sessionId: string;
  expiresAt: string;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  maxAttempts?: number;
  maxErrorRetries?: number;
  retryBaseMs?: number;
  immediate?: boolean;
  signal: AbortSignal;
  onSession(next: PhotoPickerSessionView): void;
  onError(message?: string): void;
  onExpired(): void;
};

const RETRYABLE_POLL_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** Poll one pending Google Photos Picker session with bounded timeouts, provider pacing, and transient retries. */
export async function pollPhotoPickerSession(options: PhotoPollOptions): Promise<void> {
  const {
    request, connectionId, sessionId, signal,
    pollTimeoutMs = 10_000,
    maxAttempts = 120,
    maxErrorRetries = 5,
    retryBaseMs = options.pollIntervalMs ?? 1_500,
    immediate = false,
    onSession, onError, onExpired,
  } = options;
  let deadline = Date.parse(options.expiresAt);
  if (!Number.isFinite(deadline)) deadline = Number.POSITIVE_INFINITY;
  let intervalMs = options.pollIntervalMs ?? 1_500;
  let attempts = 0;
  let errorRetries = 0;
  const path = `/connections/${encodeURIComponent(connectionId)}/photos/sessions/${encodeURIComponent(sessionId)}`;

  const sleep = (ms: number) => new Promise<void>((resolve) => {
    if (signal.aborted || ms <= 0) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });

  if (Date.now() >= deadline) {
    if (!signal.aborted) onExpired();
    return;
  }

  let delayNext = !immediate;
  while (!signal.aborted) {
    if (delayNext) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) { onExpired(); return; }
      await sleep(Math.min(intervalMs, remaining));
      if (signal.aborted) return;
    }
    delayNext = true;
    if (Date.now() >= deadline || attempts >= maxAttempts) {
      onExpired();
      return;
    }
    attempts += 1;

    const pollAbort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      pollAbort.abort();
    }, pollTimeoutMs);
    timer.unref?.();
    try {
      const response = await request(path, { signal: AbortSignal.any([signal, pollAbort.signal]) });
      if (signal.aborted) return;
      if (timedOut) throw new DOMException("Google Photos Picker status check timed out.", "AbortError");
      const next = await response.json() as PhotoPickerSessionView;
      if (signal.aborted) return;
      if (timedOut) throw new DOMException("Google Photos Picker status check timed out.", "AbortError");
      errorRetries = 0;
      onError(undefined);
      if (next.pollIntervalMs && Number.isFinite(next.pollIntervalMs) && next.pollIntervalMs > 0) {
        intervalMs = next.pollIntervalMs;
      }
      if (next.expiresAt && Number.isFinite(Date.parse(next.expiresAt))) {
        deadline = Date.parse(next.expiresAt);
      }
      onSession(next);
      if (next.status !== "pending") return;
      if (Date.now() >= deadline) { onExpired(); return; }
    } catch (cause) {
      if (signal.aborted) return;
      const permanent = cause instanceof ApiError && !RETRYABLE_POLL_STATUSES.has(cause.status);
      const errText = timedOut ? "Google Photos Picker status check timed out." : message(cause);
      if (permanent) {
        onError(errText);
        return;
      }
      errorRetries += 1;
      onError(errText);
      if (errorRetries > maxErrorRetries) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) { onExpired(); return; }
      const backoffMs = Math.min(30_000, retryBaseMs * 2 ** (errorRetries - 1));
      await sleep(Math.min(backoffMs, remaining));
      delayNext = false;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function message(cause: unknown) { return cause instanceof Error ? cause.message : "Something went wrong."; }
