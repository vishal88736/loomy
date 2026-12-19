"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { message, type ApiClient } from "@/lib/api";
import { Button } from "./ui/button";

const BrowserLiveView = dynamic(() => import("bedrock-agentcore/browser/live-view").then(module => module.BrowserLiveView), { ssr: false });

type LiveView = { url: string; width: number; height: number };

/** Fetch a short-lived DCV grant only while the owner holds the browser. */
export function AgentCoreLiveView({ api, path }: { api: ApiClient; path: string }) {
  const [grant, setGrant] = useState<LiveView>();
  const [error, setError] = useState<string>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api.json<LiveView>(path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setGrant(result);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(message(cause));
    });
    return () => controller.abort();
  }, [api, path, attempt]);
  function reconnect() {
    setGrant(undefined);
    setError(undefined);
    retry(value => value + 1);
  }
  return <div className="flex size-full min-h-56 flex-col gap-2">
    <div className="relative flex min-h-56 flex-1 items-center justify-center overflow-hidden rounded-lg border bg-black">
      {grant ? <BrowserLiveView key={grant.url} signedUrl={grant.url} remoteWidth={grant.width} remoteHeight={grant.height} /> :
        <p role={error ? "alert" : undefined} className="p-3 text-sm text-white">{error ?? "Connecting to the browser…"}</p>}
    </div>
    <Button className="self-end" size="sm" variant="outline" onClick={reconnect}>Reconnect view</Button>
  </div>;
}
