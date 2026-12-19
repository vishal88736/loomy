"use client";
/** Notification permission and subscriptions belong to this browser installation. */
import { useEffect, useState } from "react";
import { Bell, BellOff } from "lucide-react";
import { type ApiClient, post } from "@/lib/api";
import { Button } from "./ui/button";

async function registration() {
  await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
  return navigator.serviceWorker.ready;
}

async function belongsToAccount(api: ApiClient, subscription: PushSubscription) {
  const result = await api.json<{ subscribed: boolean }>("/push/status", post({ endpoint: subscription.endpoint }));
  return result.subscribed;
}

/** A shared browser must never carry a previous account's subscription into another session. */
export async function prepareApp(api: ApiClient) {
  if (!("serviceWorker" in navigator)) return;
  const worker = await registration();
  const subscription = await worker.pushManager?.getSubscription();
  if (subscription && !await belongsToAccount(api, subscription)) await subscription.unsubscribe();
}

export async function disablePush(api: ApiClient) {
  const worker = await navigator.serviceWorker?.getRegistration();
  const subscription = await worker?.pushManager?.getSubscription();
  if (!subscription) return;
  // Invalidate the local endpoint even if sign-out happens during an API outage.
  await subscription.unsubscribe();
  await api.request("/push", {
    method: "DELETE", body: JSON.stringify({ endpoint: subscription.endpoint }), signal: AbortSignal.timeout(5000),
  });
}

type Settings = { worker: ServiceWorkerRegistration; key: string; enabled: boolean };

async function settings(api: ApiClient): Promise<Settings | string> {
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (ios && !matchMedia("(display-mode: standalone)").matches) {
    return "Choose Share → Add to Home Screen, then open Loomy from its icon to turn on notifications.";
  }
  if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) {
    return "This browser doesn’t support push notifications here. Try a supported browser over HTTPS.";
  }
  if (Notification.permission === "denied") return blocked;
  const { publicKey } = await api.json<{ publicKey: string | null }>("/push");
  if (!publicKey) return "Push notifications haven’t been configured on this server yet.";
  const worker = await registration();
  const subscription = await worker.pushManager.getSubscription();
  const key = subscription?.options.applicationServerKey;
  const matches = key && btoa(String.fromCharCode(...new Uint8Array(key)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "") === publicKey;
  if (subscription && !matches) await disablePush(api);
  return { worker, key: publicKey, enabled: !!(subscription && matches && await belongsToAccount(api, subscription)) };
}

const blocked = "Notifications are blocked. Allow notifications for Loomy in your browser or device settings, then reopen this panel.";

export function NotificationsPanel({ api, busy, setBusy }: { api: ApiClient; busy: boolean; setBusy(value: boolean): void }) {
  const [state, setState] = useState<Settings | string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    void settings(api).then(value => { if (live) setState(value); }, () => {
      if (live) setState("Couldn’t check notifications. Reopen this panel to try again.");
    });
    return () => { live = false; };
  }, [api]);

  async function toggle(current: Settings) {
    setBusy(true);
    setError(undefined);
    try {
      if (current.enabled) {
        await disablePush(api);
      } else {
        const permission = await Notification.requestPermission();
        if (permission === "denied") return setState(blocked);
        if (permission !== "granted") return setError("Choose Allow to receive notifications.");
        const subscription = await current.worker.pushManager.subscribe({
          userVisibleOnly: true, applicationServerKey: current.key,
        });
        try {
          await api.request("/push", post(subscription.toJSON()));
        } catch (cause) {
          await subscription.unsubscribe();
          throw cause;
        }
      }
      setState({ ...current, enabled: !current.enabled });
    } catch {
      setError("Couldn’t update notifications. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return <div className="grid gap-4">
    <p className="text-sm text-muted-foreground">Get alerts when a bot needs your input, finishes a task or runs into a problem while you’re away.</p>
    {typeof state === "object" ? <>
      <div className="flex items-center gap-3 rounded-2xl bg-muted/60 p-4 text-sm">
        {state.enabled ? <Bell className="size-5 shrink-0" /> : <BellOff className="size-5 shrink-0" />}
        <div><p role="status" className="font-medium">{state.enabled ? "Enabled" : "Disabled"} on this device</p>
          <p className="text-muted-foreground">Message content stays private.</p>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button className="h-11 rounded-full" disabled={busy} variant={state.enabled ? "outline" : "default"}
        onClick={() => void toggle(state)}>{busy ? "Updating…" : state.enabled ? "Turn off notifications" : "Turn on notifications"}</Button>
    </> : <p role="status" className="rounded-2xl bg-muted/60 p-4 text-sm">{state ?? "Checking this device…"}</p>}
  </div>;
}
