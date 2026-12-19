import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { visualRecordingEvents } from "./agentcore-recording.js";

test("native replay skips plugin events and rejects broken recording batches", () => {
  const event = { type: 2, timestamp: 10, data: { node: {} } };
  const plugin = { type: 6, timestamp: 11, data: { private: "not sent to the viewer" } };
  const batch = gzipSync([event, plugin].map(row => JSON.stringify(row)).join("\n"));
  assert.deepEqual(visualRecordingEvents(batch), [event]);
  assert.throws(() => visualRecordingEvents(Buffer.from("not gzip")), { status: 422 });
  assert.throws(() => visualRecordingEvents(gzipSync("not JSON")), { status: 422 });
});
