"use client";
/** Google Photos Picker handoff, bounded polling, cancellation, expiry, and selection display. */
import { useCallback, useEffect, useRef, useState } from "react";
import { type ApiClient, message, post } from "@/lib/api";
import { Button } from "./ui/button";

type PickerItem = { id: string; type: string; filename: string; mimeType?: string };
type PickerSession = {
  sessionId: string;
  pickerUri: string;
  expiresAt: string;
  status: "pending" | "ready" | "cancelled" | "expired";
  items?: PickerItem[];
  demo?: boolean;
};

function safeHttpsUri(link?: string) {
  if (!link) return undefined;
  try {
    const parsed = new URL(link);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : undefined;
  } catch { return undefined; }
}

export function PhotosPickerPanel({ api, connectionId, fixture }: { api: ApiClient; connectionId: string; fixture: boolean }) {
  const [session, setSession] = useState<PickerSession>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pollAbortRef = useRef<AbortController | undefined>(undefined);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const stopPolling = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    pollAbortRef.current?.abort();
    pollAbortRef.current = undefined;
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const sessionId = session?.sessionId;
  const sessionStatus = session?.status;
  const expiresAt = session?.expiresAt;
  const basePath = `/connections/${encodeURIComponent(connectionId)}/photos/sessions`;

  useEffect(() => {
    if (!sessionId || sessionStatus !== "pending") {
      stopPolling();
      return;
    }
    const deadline = expiresAt ? Date.parse(expiresAt) : Number.POSITIVE_INFINITY;
    let active = true;
    let attempts = 0;

    async function poll() {
      if (!active) return;
      if (Date.now() > deadline || attempts >= 120) {
        setSession((prev) => prev && prev.sessionId === sessionId ? { ...prev, status: "expired" } : prev);
        return;
      }
      attempts += 1;
      const controller = new AbortController();
      pollAbortRef.current = controller;
      try {
        const next = await api.json<PickerSession>(`${basePath}/${encodeURIComponent(sessionId!)}`, { signal: controller.signal });
        if (!active || controller.signal.aborted) return;
        setSession(next);
        setError(undefined);
        if (next.status === "pending") {
          timerRef.current = setTimeout(() => void poll(), 1500);
        }
      } catch (cause) {
        if (!active || controller.signal.aborted) return;
        setError(message(cause));
      }
    }

    timerRef.current = setTimeout(() => void poll(), 1500);
    const onFocus = () => {
      if (document.visibilityState === "visible" && active) {
        stopPolling();
        void poll();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      stopPolling();
    };
  }, [api, basePath, expiresAt, sessionId, sessionStatus, stopPolling]);

  async function start() {
    stopPolling();
    setBusy(true);
    setError(undefined);
    try {
      const created = await api.json<PickerSession>(basePath, post());
      setSession(created);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  async function runSessionAction(action: "cancel" | "fixture-complete" | "fixture-expire") {
    if (!session) return;
    stopPolling();
    setBusy(true);
    setError(undefined);
    try {
      const url = `${basePath}/${encodeURIComponent(session.sessionId)}/${action}`;
      if (action === "cancel") {
        setSession(await api.json<PickerSession>(url, post()));
      } else {
        await api.json<PickerSession>(url, post());
        // Read the authoritative session state back so photos.get_selection runs on completion.
        setSession(await api.json<PickerSession>(`${basePath}/${encodeURIComponent(session.sessionId)}`));
      }
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  const pickerUri = safeHttpsUri(session?.pickerUri);

  return <div className="mt-3 rounded-xl border bg-muted/40 p-3 text-xs">
    {!session && <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-muted-foreground">Select specific photos via Google Photos Picker.</p>
      <Button size="sm" variant="secondary" className="h-8 rounded-full px-3" disabled={busy} onClick={() => void start()}>
        Select photos
      </Button>
    </div>}

    {session && <div className="space-y-2" data-testid="photos-picker-status" data-status={session.status}>
      <div className="flex flex-wrap items-center gap-2">
        {session.status === "pending" && <>
          <span role="status" className="font-medium">Waiting for photo selection…</span>
          {pickerUri && <Button asChild size="sm" className="h-8 rounded-full px-3">
            <a href={pickerUri} target="_blank" rel="noopener noreferrer">Open Google Photos Picker</a>
          </Button>}
          {fixture && <>
            <Button size="sm" variant="outline" className="h-8 rounded-full px-3" disabled={busy} onClick={() => void runSessionAction("fixture-complete")}>
              Complete demo selection
            </Button>
            <Button size="sm" variant="outline" className="h-8 rounded-full px-3" disabled={busy} onClick={() => void runSessionAction("fixture-expire")}>
              Expire demo session
            </Button>
          </>}
          <Button size="sm" variant="ghost" className="h-8" disabled={busy} onClick={() => void runSessionAction("cancel")}>
            Cancel selection
          </Button>
        </>}
        {session.status === "cancelled" && <>
          <span role="status" className="text-muted-foreground">Selection cancelled.</span>
          <Button size="sm" variant="outline" className="h-8 rounded-full px-3" disabled={busy} onClick={() => void start()}>
            Select photos
          </Button>
        </>}
        {session.status === "expired" && <>
          <span role="status" className="text-amber-700 dark:text-amber-400">Picker session expired.</span>
          <Button size="sm" variant="outline" className="h-8 rounded-full px-3" disabled={busy} onClick={() => void start()}>
            Try again
          </Button>
        </>}
        {session.status === "ready" && <>
          <span role="status" className="font-medium">Selected {session.items?.length ?? 0} photo{(session.items?.length ?? 0) === 1 ? "" : "s"}.</span>
          <Button size="sm" variant="outline" className="h-8 rounded-full px-3" disabled={busy} onClick={() => void start()}>
            Select more
          </Button>
        </>}
      </div>
      {session.status === "ready" && session.items && session.items.length > 0 && <ul className="space-y-1 border-t pt-2">
        {session.items.map((item) => <li key={item.id} className="flex items-center justify-between gap-2 text-muted-foreground">
          <span className="truncate font-medium text-foreground">{item.filename || item.id}</span>
          <span className="shrink-0 uppercase">{item.type}</span>
        </li>)}
      </ul>}
    </div>}

    {error && <div className="mt-2 flex flex-wrap items-center gap-2">
      <p role="alert" className="text-destructive">{error}</p>
      <Button size="sm" variant="outline" className="h-7 rounded-full px-3" disabled={busy} onClick={() => void start()}>
        Retry
      </Button>
    </div>}
  </div>;
}
