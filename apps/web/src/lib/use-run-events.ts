"use client";
/** Every run subscribes from its own cursor. Reconnect never resends the prompt. */
import { useQueryClient } from "@tanstack/react-query";
import { saveRunEvents } from "./use-chat-history";
import { useEffect, useState } from "react";
import { type ApiClient, followRunEvents, mergeEvents, type StreamConnection } from "./api";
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
  const [connection, setConnection] = useState<StreamConnection>(snapshot.complete ? "connected" : "connecting");
  const [failure, setFailure] = useState<string>();
  useEffect(() => {
    if (snapshot.complete) return;
    const controller = new AbortController();
    const received: RunEvent[] = [];
    void followRunEvents({
      request: api.request,
      botId: run.botId,
      runId: run.id,
      cursor: snapshot.cursor,
      signal: controller.signal,
      onEvents(incoming) {
        received.push(...incoming);
        setEvents((previous) => mergeEvents(previous, incoming));
      },
      onConnection: setConnection,
      onFailure: setFailure,
    });
    return () => {
      controller.abort();
      saveRunEvents(client, run.botId, run.id, received);
    };
  }, [api, client, run.id, run.botId, snapshot]);
  return { events, connection, failure };
}
