import assert from "node:assert/strict";
import test from "node:test";
import type { PhotoPickerSessionView } from "@loomy/contracts/apps";
import { ApiError, pollPhotoPickerSession } from "../src/lib/api";

const makeSession = (overrides: Partial<PhotoPickerSessionView> = {}): PhotoPickerSessionView => ({
  sessionId: "sess-1",
  pickerUri: "https://photospicker.google.com/sess-1",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  status: "pending",
  ...overrides,
});

test("F09: pollPhotoPickerSession honors pollIntervalMs, retries transient errors and hung polls on the same session, and stops on ready", async () => {
  const seenUrls: string[] = [];
  const errors: (string | undefined)[] = [];
  const sessions: PhotoPickerSessionView[] = [];
  const abort = new AbortController();
  let call = 0;

  await pollPhotoPickerSession({
    request: async (path, options) => {
      seenUrls.push(path);
      call += 1;
      if (call === 1) {
        // Pending response with provider polling guidance.
        return Response.json(makeSession({ status: "pending", pollIntervalMs: 15 }));
      }
      if (call === 2) {
        // Transient 503 failure.
        throw new ApiError(503, "Temporary outage");
      }
      if (call === 3) {
        // Hung request aborted by per-poll timeout.
        return new Promise<Response>((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      return Response.json(makeSession({
        status: "ready",
        items: [{ id: "m1", type: "PHOTO", filename: "beach.jpg" }],
      }));
    },
    connectionId: "conn-1",
    sessionId: "sess-1",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    pollIntervalMs: 10,
    pollTimeoutMs: 30,
    retryBaseMs: 10,
    signal: abort.signal,
    onSession: (next) => sessions.push(next),
    onError: (msg) => errors.push(msg),
    onExpired: () => assert.fail("Should not expire"),
  });

  assert.equal(seenUrls.length, 4);
  assert.ok(seenUrls.every((url) => url === "/connections/conn-1/photos/sessions/sess-1"));
  assert.equal(sessions.at(-1)?.status, "ready");
  assert.deepEqual(sessions.at(-1)?.items, [{ id: "m1", type: "PHOTO", filename: "beach.jpg" }]);
  assert.ok(errors.some((e) => e?.includes("Temporary outage")));
  assert.ok(errors.some((e) => e?.includes("timed out")));
  assert.equal(errors.at(-1), undefined);
});

test("F09: pollPhotoPickerSession stops on permanent 409, expiry, and abort", async () => {
  // 1. Permanent 409 stops without retrying.
  let count409 = 0;
  let lastError: string | undefined;
  await pollPhotoPickerSession({
    request: async () => {
      count409 += 1;
      throw new ApiError(409, "Connect Google Photos in Connections first");
    },
    connectionId: "conn-1",
    sessionId: "sess-409",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    pollIntervalMs: 10,
    retryBaseMs: 10,
    signal: new AbortController().signal,
    onSession: () => {},
    onError: (msg) => { lastError = msg; },
    onExpired: () => assert.fail("Should not expire"),
  });
  assert.equal(count409, 1);
  assert.equal(lastError, "Connect Google Photos in Connections first");

  // 2. Expiry stops polling and fires onExpired without making a request.
  let countExp = 0;
  let expired = false;
  await pollPhotoPickerSession({
    request: async () => {
      countExp += 1;
      return Response.json(makeSession());
    },
    connectionId: "conn-1",
    sessionId: "sess-exp",
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    pollIntervalMs: 10,
    signal: new AbortController().signal,
    onSession: () => {},
    onError: () => {},
    onExpired: () => { expired = true; },
  });
  assert.equal(countExp, 0);
  assert.equal(expired, true);

  // 3. Abort stops polling immediately before next request.
  const abort = new AbortController();
  let countAbort = 0;
  const pending = pollPhotoPickerSession({
    request: async () => {
      countAbort += 1;
      return Response.json(makeSession());
    },
    connectionId: "conn-1",
    sessionId: "sess-abort",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    pollIntervalMs: 500,
    signal: abort.signal,
    onSession: () => {},
    onError: () => {},
    onExpired: () => {},
  });
  abort.abort();
  await pending;
  assert.equal(countAbort, 0);

  // 4. Hitting maxAttempts before expiresAt reports a retryable error rather than falsely expiring.
  let maxAttemptErr: string | undefined;
  let expiredCalled = false;
  await pollPhotoPickerSession({
    request: async () => Response.json(makeSession({ status: "pending", pollIntervalMs: 5 })),
    connectionId: "conn-1",
    sessionId: "sess-cap",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    pollIntervalMs: 5,
    maxAttempts: 2,
    signal: new AbortController().signal,
    onSession: () => {},
    onError: (msg) => { maxAttemptErr = msg; },
    onExpired: () => { expiredCalled = true; },
  });
  assert.equal(expiredCalled, false);
  assert.match(maxAttemptErr ?? "", /Retry/);

  // 5. A poll response cannot extend the session deadline beyond its original expiresAt.
  let extendPolls = 0;
  let extendedExpired = false;
  await pollPhotoPickerSession({
    request: async () => {
      extendPolls += 1;
      return Response.json(makeSession({
        status: "pending",
        pollIntervalMs: 15,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }));
    },
    connectionId: "conn-1",
    sessionId: "sess-no-extend",
    expiresAt: new Date(Date.now() + 45).toISOString(),
    pollIntervalMs: 15,
    signal: new AbortController().signal,
    onSession: () => {},
    onError: () => {},
    onExpired: () => { extendedExpired = true; },
  });
  assert.equal(extendedExpired, true);
  assert.ok(extendPolls >= 1 && extendPolls <= 4);
});
