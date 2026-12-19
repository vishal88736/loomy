import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeEvents, readEvents } from "../src/lib/api";
import type { RunEvent } from "../src/lib/contracts";
const first: RunEvent = { id: 2, at: "2026-01-01", runId: "a", type: "text", text: "नमस्ते" };
const second: RunEvent = { id: 4, at: "2026-01-01", runId: "a", type: "status", status: "completed" };
test("SSE handles fragmented UTF-8, CRLF, comments and multiple frames", async () => {
  const wire = `id: 2\r\ndata: ${JSON.stringify(first)}\r\n\r\n: heartbeat\n\nid: 4\ndata: ${JSON.stringify(second)}\n\n`;
  const bytes = new TextEncoder().encode(wire);
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const events: RunEvent[] = [];
  for await (const event of readEvents(stream)) events.push(event);
  assert.deepEqual(events, [first, second]);
});
test("replayed cursor overlap is idempotent and events stay ordered", () => {
  assert.deepEqual(mergeEvents([second], [first, second]), [first, second]);
});
test("partial frame at disconnect is not accidentally emitted", async () => {
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(first)}\n\ndata: {`));
    controller.close();
  } });
  const events: RunEvent[] = [];
  for await (const event of readEvents(stream)) events.push(event);
  assert.deepEqual(events, [first]);
});
