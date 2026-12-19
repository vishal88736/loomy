import assert from "node:assert/strict";
import { test } from "node:test";
import { messageTime, startsGroup } from "../src/lib/message-time";

test("show a label at the start, after half an hour or across local midnight", () => {
  const at = (hour: number, minute: number) => new Date(2026, 11, 9, hour, minute).toISOString();
  assert.ok(startsGroup(at(9, 0)));
  assert.ok(!startsGroup(at(9, 29), at(9, 0)));
  assert.ok(startsGroup(at(9, 30), at(9, 0)));
  assert.ok(startsGroup(at(24, 1), at(23, 59)));
});

test("format nearby dates relative to the reader and retain the year for older chats", () => {
  const now = new Date(2027, 0, 1, 8);
  assert.match(messageTime(now.toISOString(), now), /^Today /);
  assert.match(messageTime(new Date(2026, 11, 31, 23).toISOString(), now), /^Yesterday /);
  assert.match(messageTime(new Date(2026, 11, 9, 21).toISOString(), now), /^Wed, Dec 9, 2026 /);
});
