import { gunzipSync } from "node:zlib";
import { ProviderError } from "./store.js";

/** Native AWS recording batches are gzipped rrweb events. Omit network and console plugins. */
export function visualRecordingEvents(bytes: Uint8Array) {
  const maximumBytes = 8 * 1024 * 1024;
  let decoded: string;
  try {
    decoded = gunzipSync(bytes, { maxOutputLength: maximumBytes }).toString("utf8");
  } catch {
    throw new ProviderError(422, "This recording part cannot be previewed");
  }
  const frames: { type: number; timestamp: number; data: object }[] = [];
  for (const line of decoded.split("\n")) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); }
    catch { throw new ProviderError(422, "This recording part cannot be previewed"); }
    if (row && [0, 1, 2, 3, 4].includes(row.type) && Number.isSafeInteger(row.timestamp) && row.data && typeof row.data === "object") {
      frames.push({ type: row.type, timestamp: row.timestamp, data: row.data });
    }
  }
  return frames;
}
