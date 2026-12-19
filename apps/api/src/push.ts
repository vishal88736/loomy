/** Private per-owner Web Push subscriptions and durable, independently retried deliveries. */
import { createECDH, ECDH, randomUUID } from "node:crypto";
import { sendNotification } from "web-push";
import { z } from "zod";
import type { Run } from "@loomy/contracts";
import type { OwnerState } from "./state.js";

/** Only the public half of this stable application key leaves the API. */
export function vapidDetails() {
  const privateKey = process.env.LOOMY_VAPID_PRIVATE_KEY;
  if (!privateKey) return null;
  const curve = createECDH("prime256v1");
  try {
    if (!/^[\w-]{43}$/.test(privateKey)) throw new Error();
    curve.setPrivateKey(Buffer.from(privateKey, "base64url"));
  } catch {
    throw new Error("Invalid LOOMY_VAPID_PRIVATE_KEY");
  }
  const origin = process.env.LOOMY_PUBLIC_ORIGIN;
  const subject = origin?.startsWith("https://") ? new URL(origin).origin : "https://loomy.example.com";
  return { privateKey, publicKey: curve.getPublicKey().toString("base64url"), subject };
}

// A subscription is untrusted input that becomes a server-side HTTP destination.
export const pushEndpoint = z.string().max(4096).refine(value => {
  const url = URL.parse(value);
  if (!url || url.href !== value || url.protocol !== "https:" || url.port || url.username || url.password || url.hash) return false;
  return ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"].includes(url.hostname)
    || url.hostname.endsWith(".notify.windows.com") || url.hostname.endsWith(".push.apple.com");
});

export const subscriptionInput = z.object({
  endpoint: pushEndpoint,
  keys: z.object({
    auth: z.string().regex(/^[\w-]{22}$/),
    p256dh: z.string().regex(/^[\w-]{87}$/).refine(key => {
      try {
        ECDH.convertKey(Buffer.from(key, "base64url"), "prime256v1");
        return true;
      } catch { return false; }
    }),
  }),
});

type Subscription = z.infer<typeof subscriptionInput>;
type Delivery = {
  device: string;
  event: number;
  botId: string;
  runId: string;
  body: string;
  due: number;
  expires: number;
  attempt: number;
};
export type PushState = {
  devices: Record<string, Subscription>;
  pending: Delivery[];
};
export const newPushState = (): PushState => ({ devices: {}, pending: [] });

export function removeDevice(push: PushState, device: string) {
  delete push.devices[device];
  push.pending = push.pending.filter(job => job.device !== device);
}

export function deviceFor(push: PushState, endpoint: string) {
  return Object.keys(push.devices).find(id => push.devices[id].endpoint === endpoint);
}

export function subscribe(push: PushState, subscription: Subscription) {
  const existing = deviceFor(push, subscription.endpoint);
  if (!existing && Object.keys(push.devices).length >= 20) return false;
  push.devices[existing ?? randomUUID()] = subscription;
  return true;
}

/** Persist the alert with the status event. A later transition supersedes any unanswered request. */
export function queuePush(state: OwnerState, run: Run) {
  const push = state.push;
  const devices = Object.keys(push.devices);
  if (!devices.length) return;
  push.pending = push.pending.filter(job => job.runId !== run.id);
  const scheduled = state.receipts.some(receipt => receipt.runId === run.id);
  let body: string;
  switch (run.status) {
    case "waiting":
      body = state.approvals.some(item => item.runId === run.id && item.status === "pending")
        ? "A bot needs your approval." : "A bot has a question for you.";
      break;
    case "completed":
      body = scheduled ? "Your scheduled result is ready." : "Your reply is ready.";
      break;
    case "failed":
    case "interrupted":
      body = "A task couldn’t finish. Open Loomy for details.";
      break;
    default: return;
  }
  const now = Date.now();
  const expires = now + (scheduled && run.status === "completed" ? 6 : 24) * 3_600_000;
  for (const device of devices) {
    // Give an open conversation one run-index poll to acknowledge this event.
    push.pending.push({ device, event: state.nextEventId - 1, botId: run.botId, runId: run.id,
      body, due: now + 3500, expires, attempt: 0 });
  }
}

const backoff = [10_000, 60_000, 300_000, 900_000, 3_600_000];

function retryDelay(attempt: number, header?: string) {
  const jittered = Math.ceil(backoff[attempt] * (1 + Math.random() * 0.2));
  if (!header) return jittered;
  const minimum = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isNaN(minimum) ? jittered : Math.max(jittered, minimum);
}

export type PushRuntime = {
  state: OwnerState;
  vars: { sendingPush: boolean; nextPushAt: number; viewed: Record<string, number> };
  schedule: { after(delay: number, action: "deliverPush", due: number): Promise<unknown> };
  saveState(options: { immediate: true }): Promise<void>;
  log: { error(event: { msg: string; runId?: string; status?: number; attempt?: number }): void };
};

/** Restore outstanding work on wake. Duplicate one-shots can only claim due deliveries. */
export async function armPush(c: PushRuntime) {
  const pending = c.state.push.pending;
  if (!pending.length || c.vars.sendingPush) return;
  const due = pending.reduce((time, job) => Math.min(time, job.due), Infinity);
  if (c.vars.nextPushAt && c.vars.nextPushAt <= due) return;
  c.vars.nextPushAt = due;
  try {
    await c.schedule.after(Math.max(100, due - Date.now()), "deliverPush", due);
  } catch {
    c.vars.nextPushAt = 0;
    c.log.error({ msg: "PushScheduleFailed" });
  }
}

/** One failed device must never re-run the bot or resend to successful devices. */
async function deliver(c: PushRuntime, job: Delivery, send: typeof sendNotification) {
  const { push } = c.state;
  const current = (item: Delivery) => item.device === job.device && item.event === job.event;
  const remove = () => { push.pending = push.pending.filter(item => !current(item)); };
  const subscription = push.devices[job.device];
  const ttl = Math.floor((job.expires - Date.now()) / 1000);
  const vapid = vapidDetails();
  if (!subscription || !vapid || ttl <= 0 || c.vars.viewed[job.botId] >= job.event) return remove();
  try {
    const topic = job.runId.replaceAll("-", "");
    await send(subscription, JSON.stringify({ botId: job.botId, body: job.body, tag: topic }),
      { vapidDetails: vapid, TTL: ttl, topic, timeout: 10_000 });
    remove();
  } catch (cause) {
    const error = cause as { statusCode?: number; headers?: Record<string, string> };
    const status = error?.statusCode;
    if (status === 404 || status === 410) return removeDevice(push, job.device);
    // The user may have answered, unsubscribed or cancelled while the request was in flight.
    const pending = push.pending.find(current);
    if (!pending) return;
    const transient = !status || status === 408 || status === 429 || status >= 500;
    if (transient && job.attempt < backoff.length) {
      const due = Date.now() + retryDelay(job.attempt, error?.headers?.["retry-after"]);
      if (due < job.expires) {
        pending.due = due;
        pending.attempt++;
        return;
      }
    }
    // Provider errors include subscription URLs and headers. Never log them.
    c.log.error({ msg: "PushDeliveryFailed", runId: job.runId, status, attempt: job.attempt });
    remove();
  }
}

export async function deliverPush(c: PushRuntime, send = sendNotification) {
  if (c.vars.sendingPush) return;
  c.vars.sendingPush = true;
  c.vars.nextPushAt = 0;
  try {
    const due = c.state.push.pending.filter(job => job.due <= Date.now()).slice(0, 8);
    if (due.length) {
      await Promise.all(due.map(job => deliver(c, { ...job }, send)));
      await c.saveState({ immediate: true });
    }
  } finally {
    c.vars.sendingPush = false;
    await armPush(c);
  }
}
