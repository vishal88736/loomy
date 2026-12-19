/** One recording session, including permission, capture and transcription. */
import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Square, X } from "lucide-react";
import { type ApiClient, botPath, message } from "@/lib/api";
import { Button } from "./ui/button";

/** Scroll recent microphone levels across the available composer width. */
function waveform(canvas: HTMLCanvasElement, stream: MediaStream) {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  context.createMediaStreamSource(stream).connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  const levels: number[] = [];
  const draw = canvas.getContext("2d")!;
  const timer = window.setInterval(() => {
    analyser.getByteTimeDomainData(data);
    const peak = data.reduce((max, value) => Math.max(max, Math.abs(value - 128)), 0);
    canvas.width = canvas.clientWidth * 2;
    const count = Math.ceil(canvas.width / 12);
    levels.unshift(Math.min(64, 5 + peak * 2));
    levels.length = Math.min(levels.length, count);
    draw.fillStyle = getComputedStyle(canvas).color;
    for (let i = 0; i < count; i++) {
      const height = levels[i] ?? 5;
      draw.beginPath();
      draw.roundRect(canvas.width - 6 - i * 12, (80 - height) / 2, 5, height, 3);
      draw.fill();
    }
  }, 70);
  return () => { clearInterval(timer); void context.close(); };
}

export function Dictation({api, botId, onFinish}: {
  api: ApiClient;
  botId: string;
  onFinish: (text?: string, error?: string) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const finishCapture = useRef<() => void>(() => {});
  const [phase, setPhase] = useState<"starting" | "recording" | "transcribing">("starting");
  const [remaining, setRemaining] = useState(30);

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    let stream: MediaStream | undefined;
    let capture: MediaRecorder | undefined;
    let stopped = false;
    let timer: number | undefined;
    let stopWave: (() => void) | undefined;
    function release() {
      clearInterval(timer);
      stopWave?.();
      stopWave = undefined;
      stream?.getTracks().forEach(track => track.stop());
    }
    async function start() {
      try {
        if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
          return onFinish(undefined, "This browser can’t record audio here.");
        }
        stream = await navigator.mediaDevices.getUserMedia({audio:true});
        if (signal.aborted) return release();
        const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find(type => MediaRecorder.isTypeSupported(type));
        if (!mimeType) return onFinish(undefined, "This browser can’t record a supported audio format.");
        capture = new MediaRecorder(stream, {mimeType});
        finishCapture.current = () => {
          if (capture?.state !== "recording") return;
          stopped = true;
          capture.stop();
        };
        const chunks: Blob[] = [];
        capture.ondataavailable = event => chunks.push(event.data);
        capture.onerror = () => {
          if (!signal.aborted) onFinish(undefined, "Recording failed. Please try again.");
          controller.abort();
        };
        capture.onstop = async () => {
          release();
          if (signal.aborted) return;
          // Losing the microphone must not silently submit a partial recording.
          if (!stopped) return onFinish(undefined, "Recording interrupted. Please try again.");
          setPhase("transcribing");
          const body = new FormData();
          body.set("audio", new Blob(chunks, {type:mimeType.split(";")[0]}), "clip");
          try {
            const {text} = await api.json<{text:string}>(botPath(botId) + "/dictate", {method:"POST", body, signal});
            if (!signal.aborted) onFinish(text, text ? undefined : "No speech detected. Try again.");
          } catch (error) {
            if (!signal.aborted) onFinish(undefined, message(error));
          }
        };
        stopWave = waveform(canvas.current!, stream);
        capture.start();
        setPhase("recording");
        // Leave room for the final encoded audio frame under Sarvam's 30s cap.
        const end = performance.now() + 29_500;
        timer = window.setInterval(() => {
          const ms = end - performance.now();
          setRemaining(Math.max(0, Math.ceil(ms / 1000)));
          if (ms <= 0) finishCapture.current();
        }, 100);
      } catch (error) {
        if (!signal.aborted) onFinish(undefined, error instanceof DOMException && error.name === "NotAllowedError"
          ? "Allow microphone access to dictate." : "Couldn’t start the microphone.");
      }
    }
    window.addEventListener("keydown", event => {
      if (event.key === "Escape" && !signal.aborted) onFinish();
    }, {signal});
    // The first development StrictMode mount is cleaned up before permission is requested.
    queueMicrotask(() => { if (!signal.aborted) void start(); });
    return () => {
      controller.abort();
      if (capture?.state === "recording") capture.stop();
      release();
    };
  }, [api, botId, onFinish]);

  return <>
    <Button type="button" variant="outline" className="size-11 rounded-full" aria-label="Cancel dictation" onClick={() => onFinish()}><X /></Button>
    <canvas ref={canvas} height={80} aria-hidden className={phase === "recording" ? "h-11 min-w-0 flex-1 text-muted-foreground" : "hidden"} />
    {phase === "recording" ? <>
      <span className="self-center text-xs tabular-nums text-muted-foreground" aria-label={remaining + " seconds remaining"}>0:{String(remaining).padStart(2,"0")}</span>
      <Button type="button" variant="secondary" className="size-11 rounded-full" aria-label="Stop dictation" onClick={() => finishCapture.current()}><Square className="fill-current" /></Button>
    </> : <span role="status" className="flex h-11 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle className="animate-spin size-4" />{phase === "starting" ? "Starting…" : "Transcribing…"}
    </span>}
  </>;
}
