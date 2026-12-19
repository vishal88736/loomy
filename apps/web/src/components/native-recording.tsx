"use client";

import { useState } from "react";
import { message, type ApiClient } from "@/lib/api";
import type { Artifact } from "@/lib/contracts";
import { Button } from "./ui/button";

type RecordingEvent = { type: number; timestamp: number; data: object };

/** The owner API supplies visual events to a restricted viewer that renders captured DOM in a script-disabled frame. */
export function NativeRecording({ api, artifact }: { api: ApiClient; artifact: Artifact }) {
  const [batches, setBatches] = useState<string[]>();
  const [events, setEvents] = useState<RecordingEvent[]>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const path = `/artifacts/${encodeURIComponent(artifact.id)}`;
  async function open() {
    setPending(true);
    setError(undefined);
    try {
      const recording = await api.json<{ batches: string[] }>(path);
      setBatches(recording.batches);
      const next: RecordingEvent[] = [];
      let size = 0;
      if (recording.batches.length > 60) throw new Error("This recording is too large to preview. Download the original parts below.");
      for (const batch of recording.batches) {
        const response = await api.request(`${path}?view=replay&batch=${encodeURIComponent(batch)}`);
        const body = await response.text();
        size += body.length;
        if (size > 12 * 1024 * 1024) throw new Error("This recording is too large to preview. Download the original parts below.");
        const { events: part } = JSON.parse(body) as { events: RecordingEvent[] };
        for (const event of part) next.push(event);
      }
      if (!next.some(event => event.type === 2)) throw new Error("This recording has no screen snapshots.");
      setEvents(next.sort((left, right) => left.timestamp - right.timestamp));
    } catch (cause) { setError(message(cause)); }
    finally { setPending(false); }
  }
  async function download(batch: string) {
    try {
      const response = await api.request(`${path}?batch=${encodeURIComponent(batch)}`);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = batch;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) { setError(message(cause)); }
  }
  return <section aria-label="Browser recording" className="space-y-2 rounded-lg border p-3">
    {events ? <iframe
      title="Browser replay"
      src="/recording-player/index.html"
      sandbox="allow-scripts allow-same-origin"
      referrerPolicy="no-referrer"
      className="aspect-video w-full rounded-md border"
      onLoad={event => event.currentTarget.contentWindow?.postMessage({ type: "loomy-replay", events }, window.location.origin)}
    /> : <Button variant="outline" disabled={pending} onClick={() => void open()}>{pending ? "Loading…" : "Open recording"}</Button>}
    {batches && <details>
      <summary className="cursor-pointer text-sm text-muted-foreground">Download original recording</summary>
      <div className="mt-2 flex flex-wrap gap-2">{batches.map((batch, index) => <Button key={batch} size="sm" variant="outline" onClick={() => void download(batch)}>Part {index + 1}</Button>)}</div>
    </details>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}
