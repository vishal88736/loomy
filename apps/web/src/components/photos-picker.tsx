"use client";
/** Google Photos Picker handoff, bounded polling, cancellation, expiry, and selection display. */
import { useCallback, useEffect, useRef, useState } from "react";
import { type PhotoPickerSessionView, validatePhotoPickerUri } from "@loomy/contracts/apps";
import { type ApiClient, message, pollPhotoPickerSession, post } from "@/lib/api";
import { Button } from "./ui/button";

/** Render the Google Photos Picker session handoff, polling controls, and selected items. */
export function PhotosPickerPanel({ api, connectionId, fixture, onUseSelection }: {
  api: ApiClient;
  connectionId: string;
  fixture: boolean;
  onUseSelection?: (sessionId: string) => void;
}) {
  const [session, setSession] = useState<PhotoPickerSessionView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [pollTrigger, setPollTrigger] = useState<{ count: number; immediate: boolean }>({ count: 0, immediate: false });
  const sessionRef = useRef<PhotoPickerSessionView | undefined>(undefined);
  const pollAbortRef = useRef<AbortController | undefined>(undefined);
  const mountedRef = useRef(true);
  const actionGenRef = useRef(0);
  const lastFocusAtRef = useRef(0);

  useEffect(() => { sessionRef.current = session; }, [session]);

  const stopPolling = useCallback(() => {
    pollAbortRef.current?.abort();
    pollAbortRef.current = undefined;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionGenRef.current += 1;
      stopPolling();
    };
  }, [stopPolling]);

  const sessionId = session?.sessionId;
  const sessionStatus = session?.status;
  const basePath = `/connections/${encodeURIComponent(connectionId)}/photos/sessions`;

  useEffect(() => {
    const current = sessionRef.current;
    if (!sessionId || sessionStatus !== "pending" || !current?.expiresAt) {
      stopPolling();
      return;
    }
    const controller = new AbortController();
    pollAbortRef.current = controller;

    void pollPhotoPickerSession({
      request: api.request,
      connectionId,
      sessionId,
      expiresAt: current.expiresAt,
      pollIntervalMs: current.pollIntervalMs,
      immediate: pollTrigger.immediate,
      signal: controller.signal,
      onSession: (next) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        sessionRef.current = next;
        setSession(next);
      },
      onError: (msg) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setError(msg);
      },
      onExpired: () => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setSession((prev) => prev && prev.sessionId === sessionId ? { ...prev, status: "expired" } : prev);
      },
    });

    // Coalesce paired focus + visibilitychange events when returning from the Picker tab.
    const onFocus = () => {
      if (document.visibilityState !== "visible" || !mountedRef.current) return;
      const now = Date.now();
      if (now - lastFocusAtRef.current < 250) return;
      lastFocusAtRef.current = now;
      setPollTrigger((prev) => ({ count: prev.count + 1, immediate: true }));
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      controller.abort();
      if (pollAbortRef.current === controller) pollAbortRef.current = undefined;
    };
  }, [api, connectionId, pollTrigger, sessionId, sessionStatus, stopPolling]);

  async function start() {
    stopPolling();
    const gen = ++actionGenRef.current;
    setBusy(true);
    setError(undefined);
    try {
      const created = await api.json<PhotoPickerSessionView>(basePath, post());
      if (!mountedRef.current || actionGenRef.current !== gen) return;
      sessionRef.current = created;
      setPollTrigger({ count: 0, immediate: false });
      setSession(created);
    } catch (cause) {
      if (mountedRef.current && actionGenRef.current === gen) setError(message(cause));
    } finally {
      if (mountedRef.current && actionGenRef.current === gen) setBusy(false);
    }
  }

  function retryPendingOrStart() {
    if (session?.status === "pending" && Date.parse(session.expiresAt) > Date.now()) {
      setError(undefined);
      setPollTrigger((prev) => ({ count: prev.count + 1, immediate: true }));
      return;
    }
    void start();
  }

  async function runSessionAction(action: "cancel" | "fixture-complete" | "fixture-expire") {
    if (!session) return;
    stopPolling();
    const gen = ++actionGenRef.current;
    setBusy(true);
    setError(undefined);
    try {
      const url = `${basePath}/${encodeURIComponent(session.sessionId)}/${action}`;
      if (action === "cancel") {
        const cancelled = await api.json<PhotoPickerSessionView>(url, post());
        if (mountedRef.current && actionGenRef.current === gen) {
          sessionRef.current = cancelled;
          setSession(cancelled);
        }
      } else {
        await api.json<PhotoPickerSessionView>(url, post());
        // Read the authoritative session state back so photos.get_selection runs on completion.
        const updated = await api.json<PhotoPickerSessionView>(`${basePath}/${encodeURIComponent(session.sessionId)}`);
        if (mountedRef.current && actionGenRef.current === gen) {
          sessionRef.current = updated;
          setSession(updated);
        }
      }
    } catch (cause) {
      if (mountedRef.current && actionGenRef.current === gen) setError(message(cause));
    } finally {
      if (mountedRef.current && actionGenRef.current === gen) setBusy(false);
    }
  }

  const pickerUri = validatePhotoPickerUri(session?.pickerUri);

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
          {onUseSelection && <Button type="button" size="sm" disabled={busy} onClick={() => onUseSelection(session.sessionId)}>
            Use selection
          </Button>}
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
      <Button size="sm" variant="outline" className="h-7 rounded-full px-3" disabled={busy} onClick={retryPendingOrStart}>
        Retry
      </Button>
    </div>}
  </div>;
}
