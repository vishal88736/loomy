import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { generateRequestDetails, generateVAPIDKeys, type sendNotification } from "web-push";
import { armPush, deliverPush, pushEndpoint, subscribe, subscriptionInput, vapidDetails } from "./push.js";
import { enqueue, newOwnerState, setStatus } from "./state.js";

const app = generateVAPIDKeys();
const device = (name: string) => ({
  endpoint: "https://fcm.googleapis.com/fcm/send/" + name,
  keys: { auth: Buffer.alloc(16).toString("base64url"), p256dh: generateVAPIDKeys().publicKey },
});
beforeEach(() => {
  vi.stubEnv("LOOMY_VAPID_PRIVATE_KEY", app.privateKey);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function setup() {
  const state = newOwnerState();
  state.bots.push({id:"bot", name:"Private", instructions:"", createdAt:""});
  const run = enqueue(state, "bot", "secret");
  const c = {
    state, vars: { nextPushAt: 0, sendingPush: false, viewed: {} as Record<string,number> },
    log: { error: vi.fn() }, schedule: { after: vi.fn().mockResolvedValue(undefined) },
    saveState: vi.fn().mockResolvedValue(undefined),
  };
  const send = vi.fn<typeof sendNotification>().mockResolvedValue({statusCode:201, body:"", headers:{}});
  subscribe(state.push, device("phone"));
  return { c, state, send, run };
}

test("validates provider destinations, P-256 keys and real VAPID encryption", () => {
  for (const endpoint of ["http://fcm.googleapis.com/foo", "https://web.push.apple.com@localhost/x",
    "https://web.push.apple.com.attacker.example/x", "https://127.0.0.1", "https://web.push.apple.com:444/foo"]) {
    expect(pushEndpoint.safeParse(endpoint).success).toBe(false);
  }
  const sub = device("test");
  expect(subscriptionInput.safeParse({...sub, keys:{...sub.keys,p256dh:"a".repeat(87)}}).success).toBe(false);
  const vapid = vapidDetails()!;
  expect(vapid.publicKey).toBe(app.publicKey);
  const req = generateRequestDetails(subscriptionInput.parse(sub), "hello", {vapidDetails:vapid});
  expect(req.headers.Authorization).toContain("vapid ");
  expect(req.body?.toString()).not.toContain("hello");
  vi.stubEnv("LOOMY_VAPID_PRIVATE_KEY", "");
  expect(vapidDetails()).toBeNull();
  vi.stubEnv("LOOMY_VAPID_PRIVATE_KEY", "bad");
  expect(vapidDetails).toThrow("Invalid LOOMY_VAPID_PRIVATE_KEY");
});

test("only the throttled device retries after a wake, with a shorter TTL and stable tag", async () => {
  const { c, state, send, run } = setup();
  subscribe(state.push, device("mac"));
  subscribe(state.push, device("mac"));
  setStatus(state, run, "completed");
  await armPush(c);
  expect(c.schedule.after).toHaveBeenCalledWith(3500, "deliverPush", state.push.pending[0].due);
  send.mockRejectedValueOnce({statusCode:429,headers:{"retry-after":"90"}});
  vi.advanceTimersByTime(3500);
  await Promise.all([deliverPush(c, send), deliverPush(c, send)]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(state.push.pending).toHaveLength(1);
  c.state = structuredClone(state);
  c.vars.nextPushAt = 0;
  await armPush(c);
  expect(c.schedule.after).toHaveBeenLastCalledWith(90_000,"deliverPush", c.state.push.pending[0].due);
  vi.advanceTimersByTime(90_000);
  await deliverPush(c, send);
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2][0]).toEqual(send.mock.calls[0][0]);
  expect(send.mock.calls[2][1]).toEqual(send.mock.calls[0][1]);
  expect(send.mock.calls[2][2]!.TTL!).toBeLessThan(send.mock.calls[0][2]!.TTL!);
  expect(c.state.push.pending).toHaveLength(0);
});

test("expired subscriptions are removed, permanent failures stop and transient failures are bounded", async () => {
  const { c, state, send, run } = setup();
  subscribe(state.push, device("mac"));
  subscribe(state.push, device("other"));
  setStatus(state, run, "failed");
  send.mockRejectedValueOnce({statusCode:410}).mockRejectedValueOnce({statusCode:403}).mockRejectedValue(new Error("timeout"));
  for (let i=0; i<6; i++) {
    vi.setSystemTime(state.push.pending[0].due);
    await deliverPush(c, send);
  }
  expect(send).toHaveBeenCalledTimes(8);
  expect(c.log.error).toHaveBeenCalledTimes(2);
  expect(Object.keys(state.push.devices)).toHaveLength(2);
  expect(state.push.pending).toHaveLength(0);
});

test("cancelled, viewed, answered and expired notifications are discarded", async () => {
  const { c, state, send, run } = setup();
  setStatus(state, run, "waiting");
  setStatus(state, run, "queued");
  expect(state.push.pending).toHaveLength(0);
  setStatus(state, run, "waiting");
  setStatus(state, run, "cancelled");
  expect(state.push.pending).toHaveLength(0);
  setStatus(state, run, "completed");
  c.vars.viewed.bot = state.nextEventId - 1;
  vi.advanceTimersByTime(4000);
  await deliverPush(c, send);
  expect(state.push.pending).toHaveLength(0);
  state.receipts.push({scheduleId:"test", runId:run.id, occurrenceId:"1"});
  setStatus(state, run, "completed");
  expect(state.push.pending[0].body).toContain("scheduled");
  vi.advanceTimersByTime(6 * 3_600_000);
  await deliverPush(c, send);
  expect(send).not.toHaveBeenCalled();
  expect(state.push.pending).toHaveLength(0);
});

test("an answer during a failed delivery cannot resurrect the approval retry", async () => {
  const { c, state, send, run } = setup();
  state.approvals.push({ id:"draft", runId:run.id, summary:"private", status:"pending" });
  setStatus(state, run, "waiting");
  expect(state.push.pending[0].body).toContain("approval");
  send.mockImplementationOnce(async () => {
    setStatus(state, run, "completed");
    throw new Error("timeout");
  });
  vi.advanceTimersByTime(3500);
  await deliverPush(c, send);
  expect(state.push.pending).toMatchObject([{ attempt:0, body:"Your reply is ready." }]);
});
