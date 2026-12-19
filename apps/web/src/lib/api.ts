/** Authenticated same-origin API, with bearer refresh from the browser session. */
import { createBrowserClient } from "@supabase/ssr";
import type { ClientAuth } from "./supabase/gate";
import type { RunEvent } from "./contracts";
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

export function message(cause: unknown) { return cause instanceof Error ? cause.message : "Something went wrong."; }
