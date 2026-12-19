"use client";
/* eslint-disable @next/next/no-img-element -- Private blob and inline replay images must never be sent to an image optimizer. */
/** Owner-only browser views and artifacts are fetched with a bearer token, not public URLs. */
import { useEffect, useState } from "react";
import { PrivateImage } from "./private-image";
import { Camera, Monitor } from "lucide-react";
import type { Artifact, BrowserSession, Run } from "@/lib/contracts";
import { type ApiClient, message, post, runPath } from "@/lib/api";
import { Button } from "./ui/button";
import { AgentCoreLiveView } from "./agentcore-live-view";
import { NativeRecording } from "./native-recording";

export function BrowserPanel({ api, run, initialSession, initialArtifacts, fixture }: { api: ApiClient; run: Run; initialSession?: BrowserSession; initialArtifacts: Artifact[]; fixture: boolean }) {
  const [sessionOverride, setSession] = useState<BrowserSession>();
  const [localArtifacts, setArtifacts] = useState<Artifact[]>([]);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const session = sessionOverride ?? initialSession;
  const artifacts = [...new Map([...initialArtifacts, ...localArtifacts].map((artifact) => [artifact.id, artifact])).values()];
  const browserPath = session && `/browser/${encodeURIComponent(session.id)}`;
  const active = session && !["closed", "expired"].includes(session.status);
  // A session can expire separately from a run; check the current provider state.
  useEffect(() => {
    if (!browserPath || !active || pending) return;
    let live = true;
    const timer = setInterval(async () => {
      try {
        const updated = await api.json<BrowserSession>(browserPath);
        if (live) setSession(updated);
      } catch (cause) { if (live) setError(message(cause)); }
    }, 3500);
    return () => { live = false; clearInterval(timer); };
  }, [api, browserPath, active, pending]);
  async function action(operation: "start" | "takeover" | "hand-back" | "fixture-sign-in" | "close" | "screenshot") {
    setPending(true); setError(undefined);
    try {
      if (operation === "start") {
        setSession(await api.json<BrowserSession>(`${runPath(run.botId, run.id)}/browser`, post()));
      } else if (browserPath && operation === "close") {
        const result = await api.json<{ session: BrowserSession; replay?: Artifact }>(`${browserPath}/close`, post());
        setSession(result.session);
        const { replay } = result;
        if (replay) setArtifacts((rows) => [...rows, replay]);
      } else if (browserPath && operation === "screenshot") {
        const image = await api.json<Artifact>(`${browserPath}/screenshot`, post());
        setArtifacts((rows) => [...rows, image]);
      } else if (browserPath) {
        setSession(await api.json<BrowserSession>(`${browserPath}/${operation}`, post()));
      }
    } catch (cause) { setError(message(cause)); }
    finally { setPending(false); }
  }
  return <section aria-label="Browser session" className="flex min-h-0 flex-1 flex-col">
    <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto bg-muted/30 p-4">
      {active && browserPath ? <div className="flex w-full min-h-0 flex-1 items-center justify-center">
        {session.provider === "agentcore" && session.status === "taken-over" ?
          (!pending && <AgentCoreLiveView key={browserPath} api={api} path={`${browserPath}/live-view`} />) :
          <PrivateImage api={api} path={`${browserPath}/${session.provider === "agentcore" ? "preview" : "live-view"}`} label="Browser live view" refreshMs={session.provider === "agentcore" ? 5000 : 1500} className="max-h-[calc(100svh-220px)] max-w-full rounded-lg border object-contain" />}
      </div> : <div className="flex min-h-48 flex-1 flex-col items-center justify-center gap-3 text-muted-foreground">
        <Monitor className="size-12" />
        <p>{session?.status === "expired" ? "This session expired. Open a new browser to continue." : session?.status === "closed" ? "Browser session ended." : "Your bot’s screen will appear here."}</p>
      </div>}
      {artifacts.length > 0 && <div className="mt-4 grid w-full max-w-4xl gap-4">
        {artifacts.map((artifact) => artifact.kind === "screenshot" ? <figure key={artifact.id} className="space-y-1"><PrivateImage api={api} path={`/artifacts/${encodeURIComponent(artifact.id)}`} label="Browser screenshot" /><figcaption className="text-xs text-muted-foreground">Screenshot · private to your account</figcaption></figure> : artifact.contentType === "application/vnd.loomy.agentcore-recording+json" ? <NativeRecording key={artifact.id} api={api} artifact={artifact} /> : <Replay key={artifact.id} api={api} artifact={artifact} />)}
      </div>}
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
    </div>
    <footer className="flex shrink-0 flex-wrap items-center justify-center gap-3 border-t bg-background p-4">
      {active ? <>
        <span className="text-xs text-muted-foreground">{session.status === "taken-over" ? "You have control" : "Bot has control"}</span>
        {session.status === "taken-over" ? <>
          {fixture && <Button size="sm" variant="outline" disabled={pending} onClick={() => void action("fixture-sign-in")}>Sign in to demo account</Button>}
          <Button disabled={pending} onClick={() => void action("hand-back")}>Hand back</Button>
        </> : <Button disabled={pending} onClick={() => void action("takeover")}>Take control</Button>}
        <Button variant="outline" disabled={pending || session.status === "taken-over"} onClick={() => void action("screenshot")}><Camera /> Screenshot</Button>
        <Button variant="outline" disabled={pending} onClick={() => void action("close")}>Close browser</Button>
      </> : <Button disabled={pending} onClick={() => void action("start")}><Monitor /> Open browser</Button>}
    </footer>
  </section>;
}

type Frame = { at: string; image: string };
function Replay({ api, artifact }: { api: ApiClient; artifact: Artifact }) {
  const [frames, setFrames] = useState<Frame[]>();
  const [cursor, setCursor] = useState(0);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  async function open() {
    setLoading(true); setError(undefined);
    try {
      const replay = await api.json<{ frames: Frame[] }>(`/artifacts/${encodeURIComponent(artifact.id)}`);
      if (!Array.isArray(replay.frames) || replay.frames.some((frame) => typeof frame.image !== "string" || !/^[A-Za-z0-9+/=]+$/.test(frame.image))) throw new Error("This recording format is not supported.");
      setFrames(replay.frames); setCursor(0);
    } catch (cause) { setError(message(cause)); }
    finally { setLoading(false); }
  }
  return <section aria-label="Browser replay" className="space-y-2 rounded-lg border p-3">
    {!frames ? <Button variant="outline" disabled={loading} onClick={() => void open()}>{loading ? "Loading…" : "Open replay"}</Button> :
      frames.length === 0 ? <p className="text-xs text-muted-foreground">No recording frames.</p> : <>
        <img className="w-full rounded-md border" src={`data:image/png;base64,${frames[cursor].image}`} alt="Browser replay frame" />
        <label className="block text-xs text-muted-foreground">Frame {cursor + 1} of {frames.length}<input aria-label="Replay frame" className="block w-full" type="range" min={0} max={frames.length - 1} value={cursor} onChange={(event) => setCursor(Number(event.target.value))} /></label>
      </>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}
