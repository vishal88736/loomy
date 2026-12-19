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

test("persistent snapshot transport errors stop after bounded retries with an unavailable state", async () => {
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
        throw new Error("503 temporary outage");
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(ctrl) { ctrl.close(); },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.equal(snapshotCalls, 2);
  assert.equal(states.at(-1), "unavailable");
  assert.match(failure ?? "", /reconnect/i);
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

test("F05: healthy quiet waiting run stays subscribed past 6 snapshots and 2 minutes until decision arrives", async () => {
  const received: RunEvent[] = [];
  const states: string[] = [];
  let failure: string | undefined;
  let snapshotCalls = 0;
  let elapsedMs = 0;
  const controller = new AbortController();
  const encoder = new TextEncoder();
  const approvalEvent: RunEvent = { id: 3, at: "2026-01-01", runId: "a", type: "approval", approval: { id: "ap1", runId: "a", summary: "Post", status: "approved" } };
  const artifactEvent: RunEvent = { id: 5, at: "2026-01-01", runId: "a", type: "artifact", artifact: { id: "ar1", runId: "a", kind: "screenshot", contentType: "image/png" } };

  await followRunEvents({
    botId: "bot-1",
    runId: "a",
    cursor: 0,
    signal: controller.signal,
    stallTimeoutMs: 25,
    maxSnapshotRetries: 2,
    retryBaseMs: 5,
    onEvents: (batch) => { received.push(...batch); },
    onConnection: (state) => { states.push(state); },
    onFailure: (message) => { failure = message; },
    request: async (path, options) => {
      if (path.includes("format=json")) {
        snapshotCalls += 1;
        // Simulate ~20s per quiet wait cycle so 7 snapshots span > 2 minutes.
        elapsedMs += 20_000;
        if (snapshotCalls < 8) {
          return Response.json({
            run: { id: "a", botId: "bot-1", prompt: "hi", status: snapshotCalls < 3 ? "queued" : "waiting", createdAt: "2026-01-01" },
            events: [],
          });
        }
        return Response.json({
          run: { id: "a", botId: "bot-1", prompt: "hi", status: "completed", createdAt: "2026-01-01" },
          events: [approvalEvent, second, artifactEvent],
        });
      }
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

  assert.ok(elapsedMs >= 120_000);
  assert.equal(snapshotCalls, 8);
  assert.equal(failure, undefined);
  assert.equal(states.at(-1), "connected");
  assert.deepEqual(received, [approvalEvent, second, artifactEvent]);
});

test("F05: hanging JSON snapshot times out at snapshotTimeoutMs and recovers or stops after retries", async () => {
  let snapshotCalls = 0;
  let abortedByTimeout = 0;
  const states: string[] = [];
  let failure: string | undefined;
  await followRunEvents({
    botId: "bot-1",
    runId: "a",
    cursor: 0,
    signal: new AbortController().signal,
    stallTimeoutMs: 20,
    snapshotTimeoutMs: 30,
    maxSnapshotRetries: 1,
    retryBaseMs: 5,
    onEvents: () => {},
    onConnection: (state) => { states.push(state); },
    onFailure: (message) => { failure = message; },
    request: async (path, options) => {
      if (path.includes("format=json")) {
        snapshotCalls += 1;
        return new Promise<Response>((_, reject) => {
          options?.signal?.addEventListener("abort", () => {
            abortedByTimeout += 1;
            reject(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
      }
      return new Response(new ReadableStream<Uint8Array>({ start(ctrl) { ctrl.close(); } }), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  assert.equal(snapshotCalls, 2);
  assert.equal(abortedByTimeout, 2);
  assert.equal(states.at(-1), "unavailable");
  assert.match(failure ?? "", /reconnect/i);
});

test("F05: abort stops quiet wait cleanly, denial finishes cleanly, and cross-run events are rejected", async () => {
  const controller = new AbortController();
  let calls = 0;
  let failure: string | undefined;
  const waiting = followRunEvents({
    botId: "bot-1",
    runId: "a",
    cursor: 0,
    signal: controller.signal,
    stallTimeoutMs: 100,
    retryBaseMs: 5,
    onEvents: () => {},
    onConnection: () => {},
    onFailure: (message) => { failure = message; },
    request: async () => {
      calls += 1;
      controller.abort();
      return Response.json({ run: { id: "a", botId: "bot-1", prompt: "hi", status: "waiting", createdAt: "2026-01-01" }, events: [] });
    },
  });
  await waiting;
  assert.equal(calls, 1);
  assert.equal(failure, undefined);

  // Cross-run snapshot event is rejected instead of leaking into the wrong chat.
  let crossRunFailure: string | undefined;
  await followRunEvents({
    botId: "bot-1",
    runId: "a",
    cursor: 0,
    signal: new AbortController().signal,
    stallTimeoutMs: 25,
    maxSnapshotRetries: 0,
    retryBaseMs: 5,
    onEvents: () => { throw new Error("Must not emit foreign event"); },
    onConnection: () => {},
    onFailure: (message) => { crossRunFailure = message; },
    request: async (path) => path.includes("format=json")
      ? Response.json({ run: { id: "other", botId: "bot-1", prompt: "x", status: "completed", createdAt: "2026-01-01" }, events: [] })
      : new Response(new ReadableStream<Uint8Array>({ start(ctrl) { ctrl.close(); } }), { headers: { "content-type": "text/event-stream" } }),
  });
  assert.ok(crossRunFailure);

  // Denied approval completes cleanly without error.
  const denied: RunEvent = { id: 2, at: "2026-01-01", runId: "a", type: "approval", approval: { id: "ap2", runId: "a", summary: "Post", status: "denied" } };
  const got: RunEvent[] = [];
  await followRunEvents({
    botId: "bot-1",
    runId: "a",
    cursor: 0,
    signal: new AbortController().signal,
    stallTimeoutMs: 25,
    retryBaseMs: 5,
    onEvents: (batch) => got.push(...batch),
    onConnection: () => {},
    onFailure: (msg) => { if (msg) assert.fail(`Unexpected failure: ${msg}`); },
    request: async (path) => path.includes("format=json")
      ? Response.json({ run: { id: "a", botId: "bot-1", prompt: "hi", status: "completed", createdAt: "2026-01-01" }, events: [denied, second] })
      : new Response(new ReadableStream<Uint8Array>({ start(ctrl) { ctrl.close(); } }), { headers: { "content-type": "text/event-stream" } }),
  });
  assert.deepEqual(got, [denied, second]);
});

test("F05: denial after two minutes of healthy waiting completes cleanly under fake timers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const start = Date.now();
  const received: RunEvent[] = [];
  const states: string[] = [];
  let failure: string | undefined;
  let snapshotCalls = 0;
  const denied: RunEvent = { id: 3, at: "2026-01-01", runId: "a", type: "approval", approval: { id: "ap-late", runId: "a", summary: "Post", status: "denied" } };

  const loop = followRunEvents({
    botId: "bot-1",
    runId: "a",
    cursor: 0,
    signal: new AbortController().signal,
    stallTimeoutMs: 15_000,
    snapshotTimeoutMs: 5_000,
    maxSnapshotRetries: 2,
    retryBaseMs: 500,
    onEvents: (batch) => received.push(...batch),
    onConnection: (s) => states.push(s),
    onFailure: (msg) => { if (msg) failure = msg; },
    request: async (path) => {
      if (path.includes("format=json")) {
        snapshotCalls += 1;
        if (Date.now() - start >= 125_000) {
          return Response.json({
            run: { id: "a", botId: "bot-1", prompt: "hi", status: "completed", createdAt: "2026-01-01" },
            events: [denied, second],
          });
        }
        return Response.json({
          run: { id: "a", botId: "bot-1", prompt: "hi", status: "waiting", createdAt: "2026-01-01" },
          events: [],
        });
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(ctrl) { ctrl.close(); },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });

  // Advance fake time in 5s steps past 2 minutes (130s total) while allowing microtasks to settle.
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(5_000);
    await new Promise<void>((r) => setImmediate(r));
    if (states.at(-1) === "connected" && received.length >= 2) break;
  }
  await loop;
  assert.ok(Date.now() - start >= 125_000);
  assert.ok(snapshotCalls > 6);
  assert.equal(failure, undefined);
  assert.equal(states.at(-1), "connected");
  assert.deepEqual(received, [denied, second]);
});
