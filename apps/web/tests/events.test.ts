import assert from "node:assert/strict";
import { test } from "node:test";
import { followRunEvents, mergeEvents, readEvents } from "../src/lib/api";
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

test("heartbeat-only stalled SSE stream recovers via bounded JSON snapshot without duplicates", async () => {
  const received: RunEvent[] = [];
  const states: string[] = [];
  let sseCalls = 0;
  let snapshotCalls = 0;
  const controller = new AbortController();
  const encoder = new TextEncoder();

  await followRunEvents({
    botId: "bot-1",
    runId: "a",
    cursor: 0,
    signal: controller.signal,
    stallTimeoutMs: 40,
    maxSnapshotRetries: 2,
    retryBaseMs: 5,
    onEvents: (batch) => {
      received.push(...batch);
    },
    onConnection: (state) => { states.push(state); },
    onFailure: () => {},
    request: async (path, options) => {
      if (path.includes("format=json")) {
        snapshotCalls += 1;
        return Response.json({
          run: { id: "a", botId: "bot-1", prompt: "hi", status: "completed", createdAt: "2026-01-01" },
          events: [first, second],
        });
      }
      sseCalls += 1;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          const timer = setInterval(() => {
            try { ctrl.enqueue(encoder.encode(": heartbeat\n\n")); } catch { clearInterval(timer); }
          }, 10);
          options?.signal?.addEventListener("abort", () => {
            clearInterval(timer);
            try { ctrl.close(); } catch {}
          }, { once: true });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });

  assert.equal(sseCalls, 1);
  assert.equal(snapshotCalls, 1);
  assert.deepEqual(received, [first, second]);
  assert.ok(states.includes("reconnecting"));
  assert.equal(states.at(-1), "connected");
});

test("persistent stall stops after bounded snapshot retries with an unavailable state", async () => {
  const states: string[] = [];
  let failure: string | undefined;
  let snapshotCalls = 0;
  await followRunEvents({
    botId: "bot-1",
    runId: "a",
    cursor: 0,
    signal: new AbortController().signal,
    stallTimeoutMs: 25,
    maxSnapshotRetries: 1,
    retryBaseMs: 5,
    onEvents: () => {},
    onConnection: (state) => { states.push(state); },
    onFailure: (message) => { failure = message; },
    request: async (path) => {
      if (path.includes("format=json")) {
        snapshotCalls += 1;
        return Response.json({
          run: { id: "a", botId: "bot-1", prompt: "hi", status: "running", createdAt: "2026-01-01" },
          events: [],
        });
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(ctrl) { ctrl.close(); },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.equal(snapshotCalls, 2);
  assert.equal(states.at(-1), "unavailable");
  assert.match(failure ?? "", /stalled/i);
});

test("dropped socket replays overlapping cursor once in order", async () => {
  const received: RunEvent[] = [];
  let sseCalls = 0;
  await followRunEvents({
    botId: "bot-1",
    runId: "a",
    cursor: 0,
    signal: new AbortController().signal,
    stallTimeoutMs: 100,
    retryBaseMs: 5,
    onEvents: (batch) => {
      const merged = mergeEvents(received, batch);
      received.length = 0;
      received.push(...merged);
    },
    onConnection: () => {},
    onFailure: () => {},
    request: async (path) => {
      if (path.includes("format=json")) {
        return Response.json({
          run: { id: "a", botId: "bot-1", prompt: "hi", status: "running", createdAt: "2026-01-01" },
          events: [first],
        });
      }
      sseCalls += 1;
      const payload = sseCalls === 1
        ? `data: ${JSON.stringify(first)}\n\n`
        : `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(second)}\n\n`;
      return new Response(payload, { headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.deepEqual(received, [first, second]);
  assert.equal(sseCalls, 2);
});
