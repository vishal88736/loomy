"use client";
/* eslint-disable @next/next/no-img-element -- Local blobs must stay out of the image optimizer. */
import { useCallback, useEffect, useState } from "react";
import { type ApiClient, message } from "@/lib/api";

/** Keep a local preview alive only while its attachment is in the composer. */
export function ImagePreview({ file }: { file: File }) {
  const preview = useCallback((image: HTMLImageElement | null) => {
    if (!image) return;
    const url = URL.createObjectURL(file);
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <img ref={preview} alt={file.name} className="size-16 rounded-lg border object-cover" />;
}

/** Fetch private chat and browser images with the current session. */
export function PrivateImage({ api, path, label, refreshMs, className }: { api: ApiClient; path: string; label: string; refreshMs?: number; className?: string }) {
  const [src, setSrc] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    let current: string | undefined;
    let inFlight = false;
    async function load() {
      if (inFlight) return;
      inFlight = true;
      try {
        const response = await api.request(path, { signal: controller.signal });
        const blob = await response.blob();
        if (!["image/png", "image/jpeg", "image/webp"].includes(blob.type)) throw new Error("Unsupported image type.");
        if (controller.signal.aborted) return;
        const next = URL.createObjectURL(blob);
        if (current) URL.revokeObjectURL(current);
        current = next; setSrc(next); setError(undefined);
      } catch (cause) { if (!controller.signal.aborted) setError(message(cause)); }
      finally { inFlight = false; }
    }
    void load();
    const timer = refreshMs ? setInterval(() => void load(), refreshMs) : undefined;
    return () => {
      controller.abort(); clearInterval(timer);
      if (current) URL.revokeObjectURL(current);
    };
  }, [api, path, refreshMs]);
  return <>{src && <img src={src} alt={label} className={className ?? "w-full rounded-md border object-contain"} />}{error && <p role="alert" className="text-xs text-destructive">{error}</p>}{!src && !error && <p className="text-xs text-muted-foreground">Loading {label.toLowerCase()}…</p>}</>;
}
