"use client";
/** Keep a bot's contiguous history, reading position and live updates in the signed-in shell. */
import { useCallback, useEffect, useRef, type RefObject } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { botPath, mergeEvents, type ApiClient } from "./api";
import type { ChatPage, ChatRun, RunEvent } from "./contracts";

type History = ChatPage & { after?: string; scrollTop?: number };
const historyKey = (botId: string) => ["history", botId] as const;
const deletedWorkflowKey = (botId: string, id: string) => ["history", botId, "removed", id] as const;

/** A single workflow can occur in several mounted runs and in cached history pages. */
export function useWorkflowRemoval(botId: string, id: string) {
  const client = useQueryClient();
  const queryKey = deletedWorkflowKey(botId, id);
  const { data: deleted } = useQuery<boolean>({ queryKey, enabled: false, gcTime: Infinity });
  function remove() {
    client.setQueryData(queryKey, true);
    client.setQueryData<History>(historyKey(botId), history => history && ({
      ...history,
      runs: history.runs.map(run => run.events?.some(e => e.type === "workflow" && e.workflow.workflow.id === id)
        ? { ...run, events: run.events.filter(e => e.type !== "workflow" || e.workflow.workflow.id !== id) }
        : run),
    }));
  }
  return { deleted, remove };
}

/** A poll can overlap a local send. Keep the live card and insert any missed turns before it. */
function appendPage(previous: History | undefined, page: ChatPage): History {
  const after = page.runs.at(-1)?.id;
  if (!previous?.runs.length) return { ...page, after };
  if (!after) return previous;
  const { runs } = previous;
  const start = previous.after ? runs.findLastIndex(run => run.id === previous.after) + 1 : 0;
  const local = new Map(runs.slice(start).map(run => [run.id, run]));
  const incoming = page.runs.map(run => {
    const existing = local.get(run.id);
    local.delete(run.id);
    return existing ?? run;
  });
  return {
    before: previous.after ? previous.before : page.before,
    previousCreatedAt: previous.after ? previous.previousCreatedAt : page.previousCreatedAt,
    after,
    scrollTop: previous.scrollTop,
    runs: [...runs.slice(0, start), ...incoming, ...local.values()],
  };
}

/** Save the stream at unmount so switching back can resume without replaying old text. */
export function saveRunEvents(client: QueryClient, botId: string, runId: string, events: RunEvent[]) {
  events = events.filter(e => e.type !== "workflow" || !client.getQueryData(deletedWorkflowKey(botId, e.workflow.workflow.id)));
  if (!events.length) return;
  const status = events.findLast(event => event.type === "status");
  client.setQueryData<History>(historyKey(botId), history => {
    if (!history) return;
    const runs = history.runs.map(row => row.id === runId
      ? { ...row, status: status?.status ?? row.status, events: mergeEvents(row.events ?? [], events) }
      : row);
    return { ...history, runs };
  });
}

/** Refresh only newer turns. Earlier pages can arrive independently of polling or sending. */
export function useChatHistory(api: ApiClient, botId: string, chat: RefObject<HTMLElement | null>) {
  const client = useQueryClient();
  const path = `${botPath(botId)}/history`;
  const key = historyKey(botId);
  const { data, error } = useQuery({
    queryKey: key,
    gcTime: 5 * 60_000,
    refetchInterval: 2200,
    retry: 1,
    // Prepending shifts every array index. Keep the existing row references for memoized cards.
    structuralSharing: false,
    queryFn: async ({ signal }) => {
      const after = client.getQueryData<History>(key)?.after;
      const visible = document.visibilityState === "visible" && document.hasFocus()
        && chat.current && getComputedStyle(chat.current).visibility === "visible";
      const page = await api.json<ChatPage>(after ? `${path}?after=${encodeURIComponent(after)}` : path, {
        signal, headers: visible ? { "X-Loomy-Visible": "1" } : {},
      });
      return appendPage(client.getQueryData<History>(key), page);
    },
  });

  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const older = useMutation({
    gcTime: 0,
    mutationFn: async (before: string) => {
      const controller = new AbortController();
      pending.current = controller;
      try {
        const page = await api.json<ChatPage>(`${path}?before=${encodeURIComponent(before)}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        client.setQueryData<History>(key, current => current?.before === before
          ? { ...current, before: page.before, previousCreatedAt: page.previousCreatedAt, runs: [...page.runs, ...current.runs] }
          : current);
      } finally {
        pending.current = null;
      }
    },
  });
  const rememberPosition = useCallback((scrollTop?: number) => {
    client.setQueryData<History>(historyKey(botId), current => current && { ...current, scrollTop });
  }, [client, botId]);

  function addRun(run: ChatRun) {
    client.setQueryData<History>(key, current => current?.runs.some(item => item.id === run.id)
      ? current : { ...current, runs: [...(current?.runs ?? []), run] });
  }
  function loadOlder() {
    if (data?.before && !pending.current && !older.isPending) older.mutate(data.before);
  }
  return { data, error, addRun, rememberPosition, loadOlder, loadingOlder: older.isPending, olderError: older.error };
}
