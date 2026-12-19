"use client";
/** Every run subscribes from its own cursor. Reconnect never resends the prompt. */
import { useQueryClient } from "@tanstack/react-query";
import { saveRunEvents } from "./use-chat-history";
import { useEffect, useState } from "react";
import { type ApiClient, ApiError, mergeEvents, readEvents, runPath } from "./api";
import type { ChatRun, RunEvent, RunStatus } from "./contracts";
export const terminalStatuses = new Set<RunStatus>(["completed", "failed", "cancelled", "interrupted"]);
export function useRunEvents(api: ApiClient, run: ChatRun) {
  const client = useQueryClient();
  // Subscribe from the cached cursor once per mount, even while history grows at either end.
  const [snapshot] = useState(() => ({
    cursor: run.events?.at(-1)?.id ?? 0,
    complete: !!run.events && terminalStatuses.has(run.status),
  }));
  const [events, setEvents] = useState<RunEvent[]>(run.events ?? []);
  const [connection, setConnection] = useState<"connecting" | "connected" | "reconnecting" | "unavailable">(snapshot.complete ? "connected" : "connecting");
  const [failure, setFailure] = useState<string>();
  useEffect(() => {
    if (snapshot.complete) return;
    const controller = new AbortController();
    const received: RunEvent[] = [];
    let cursor = snapshot.cursor;
    let failures = 0;
    let terminal = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const sleep = (ms: number) => new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(retryTimer);
        controller.signal.removeEventListener("abort", finish);
        resolve();
      };
      retryTimer = setTimeout(finish, ms);
      controller.signal.addEventListener("abort", finish, { once: true });
    });
    async function listen() {
      while (!controller.signal.aborted) {
        try {
          const response = await api.request(`${runPath(run.botId, run.id)}/events?cursor=${cursor}`, {
            signal: controller.signal,
            headers: { Accept: "text/event-stream", "Last-Event-ID": String(cursor) },
          });
          if (controller.signal.aborted) return;
          if (!response.body) throw new Error("Missing event stream.");
          setConnection("connected");
          setFailure(undefined);
          for await (const event of readEvents(response.body)) {
            if (controller.signal.aborted) return;
            if (event.runId !== run.id) throw new Error("Event belongs to another run.");
            if (event.id <= cursor) continue;
            cursor = event.id;
            received.push(event);
            failures = 0;
            setEvents((previous) => mergeEvents(previous, [event]));
            // Browser artifacts and late state updates may be written after a
            // run's terminal text. Consume the entire replay before closing.
            if (event.type === "status" && terminalStatuses.has(event.status)) terminal = true;
          }
          if (terminal) return;
          // A clean EOF without a terminal event is also a disconnect.
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
            setConnection("unavailable"); setFailure(error.message); return;
          }
        }
        setConnection("reconnecting");
        await sleep(Math.min(500 * 2 ** failures++, 6000));
      }
    }
    void listen();
    return () => {
      controller.abort();
      clearTimeout(retryTimer);
      saveRunEvents(client, run.botId, run.id, received);
    };
  }, [api, client, run.id, run.botId, snapshot]);
  return { events, connection, failure };
}
