import { pushEndpoint, subscriptionInput, vapidDetails } from "./push.js";
import { chatImages, ProviderError } from "@loomy/providers";
import { imageMessage, textMessage } from "./chat-input.js";
import { type Client } from "rivetkit";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { registry } from "./actor.js";
import type { BrowserSession, Artifact } from "@loomy/contracts";
import { parseAvatar } from "@loomy/contracts/avatar";
import { verifyIdentity } from "./auth.js";
import { syncUser } from "./users.js";
import { dictate, audioClip } from "./dictation.js";
import { limitMessage, noPlanMessage, planUsage, resolveAllowance } from "./usage.js";
import { terminal } from "./state.js";
import { scheduleInput } from "./schedules.js";
import { WorkflowConflictError } from "./workflows.js";
import { isAppId, isCapabilityId } from "@loomy/contracts/apps";

const avatarInput = z.object({ shape: z.string(), color: z.string(), material: z.string().optional() }).strict().transform((input, ctx) => {
  const avatar = parseAvatar(input.shape, input.color, input.material);
  if (!avatar) {
    ctx.addIssue({code:"custom", message:"Unknown avatar preset"});
    return z.NEVER;
  }
  return avatar;
});
const botFields = z.object({ avatar: avatarInput.optional(), name: z.string().trim().min(1).max(120), instructions: z.string().max(20_000) }).strict();
const botInput = botFields.extend({instructions:botFields.shape.instructions.default("")});
const workflowDraftInput = z.object({
  name: z.string().trim().min(1).max(120),
  cron: z.string().trim().min(1).max(120).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  status: z.enum(["draft", "active"]).optional(),
  nodes: z.array(z.object({
    id: z.string().min(1).max(64),
    kind: z.enum(["trigger", "action", "summarize", "approval"]),
    label: z.string().trim().min(1).max(120),
    app: z.string().refine(isAppId, "Unknown app").optional(),
    capability: z.string().refine(isCapabilityId, "Unknown capability").optional(),
    config: z.record(z.string(), z.unknown()).default({}),
    position: z.object({ x: z.number(), y: z.number() }).optional(),
  })).min(1).max(25),
  edges: z.array(z.object({
    id: z.string().min(1).max(64),
    from: z.string().min(1).max(64),
    fromOutput: z.string().min(1).max(64),
    to: z.string().min(1).max(64),
    toInput: z.string().min(1).max(64),
    dataType: z.enum(["schedule", "events", "files", "items", "text", "approval", "any"]).optional(),
  })).max(40),
}).strict();

const workflowUpdateInput = workflowDraftInput.omit({ status: true }).extend({
  expectedVersion: z.number().int().min(1),
}).strict();

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "private, no-store" } });
const notFound = () => json({ error: "Not found" }, 404);
const body = async <T>(request: Request, schema: z.ZodType<T>) => schema.parse(await request.json());

type Owner = ReturnType<Client<typeof registry>["owner"]["getOrCreate"]>;
type ProviderRouter = {
  handle(ownerId: string, request: Request, context?: {runId: string}): Promise<Response | null>;
};

/** Poll the actor's durable journal instead of relying on a subscription's transient messages. */
async function eventStream(owner: Owner, request: Request, botId: string, runId: string, cursor: number) {
  const initial = await owner.events(botId, runId, cursor);
  if (!initial) return notFound();
  const encoder = new TextEncoder();
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, request.signal]);
  let pending = initial;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (signal.aborted) { controller.close(); return; }
        for (;;) {
          if (pending.events.length) {
            const data = pending.events.map((event) => {
              cursor = event.id;
              return `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
            }).join("");
            controller.enqueue(encoder.encode(data));
            if (terminal(pending.run.status)) controller.close();
            else pending = { run: pending.run, events: [] };
            return;
          }
          if (terminal(pending.run.status)) { controller.close(); return; }
          await wait(200, undefined, {signal});
          const next = await owner.events(botId, runId, cursor);
          if (!next) { controller.close(); return; }
          pending = next;
          if (!pending.events.length) {
            controller.enqueue(encoder.encode(": heartbeat\n\n"));
            return;
          }
        }
      } catch (error) {
        if (!signal.aborted) controller.error(error);
      }
    },
    cancel() { abort.abort(); }
  });
  return new Response(stream, { headers: {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
  } });
}

/** Provider actions are owner-scoped; publish their successful metadata in the run's event journal. */
async function providerResponse(owner: Owner, provider: ProviderRouter, ownerId: string, request: Request, context?: {runId:string}) {
  const response = await provider.handle(ownerId, request, context);
  if (!response?.ok || request.method !== "POST") return response ?? notFound();
  const parts = new URL(request.url).pathname.split("/");
  if (context || parts[3] === "browser") {
    const value = await response.clone().json();
    if (parts.at(-1) === "close") {
      const {session, replay} = value as {session:BrowserSession; replay?:Artifact};
      await owner.recordProviderEvent({type:"browser", session});
      if (replay) await owner.recordProviderEvent({type:"artifact", artifact:replay});
    } else if (parts.at(-1) === "screenshot") {
      await owner.recordProviderEvent({type:"artifact", artifact:value as Artifact});
    } else {
      await owner.recordProviderEvent({type:"browser", session:value as BrowserSession});
    }
  } else if (response.ok && parts[3] === "connections" && parts.at(-1) === "revoke") {
    const revoked = await response.clone().json().catch(() => undefined) as { app?: import("@loomy/contracts").AppId } | undefined;
    if (revoked?.app) await owner.pauseWorkflowsForApp(revoked.app);
  }
  return response;
}

/** Authenticated HTTP facade. Resource IDs are looked up inside the verified owner's actor only. */
export function createHandler(client: Client<typeof registry>, provider?: ProviderRouter) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({status: "ok"});
    try {
      if (!url.pathname.startsWith("/api/loomy/")) return notFound();
      const identity = await verifyIdentity(request.headers.get("authorization"), process.env, request.headers.get("cookie"));
      if (!identity) return json({error:"Authentication required"}, 401);
      const ownerId = identity.ownerId;
      const userRecord = await syncUser(identity);
      if (userRecord?.status === "suspended") return json({error:"Account suspended"}, 403);
      const owner = client.owner.getOrCreate([ownerId]);
      if (userRecord) await owner.setAllowance(userRecord.weeklyTokenLimit);
      const path = url.pathname.split("/").slice(3);
      const [resource, botId, sub, id, action, itemId] = path;
      const method = request.method;
      if (resource === "me" && path.length === 1 && method === "GET") {
        return json(userRecord ? {
          email: userRecord.email,
          name: userRecord.name,
          picture: userRecord.picture,
          plan: userRecord.plan,
          status: userRecord.status,
          weeklyTokenLimit: userRecord.weeklyTokenLimit,
        } : {
          email: identity.email ?? "",
          name: identity.name,
          picture: identity.picture,
          plan: "local",
          status: "active",
          weeklyTokenLimit: resolveAllowance({ usage: [] } as never),
        });
      }
      if (resource === "push") {
        if (path.length === 1 && method === "GET") return json({ publicKey: vapidDetails()?.publicKey ?? null });
        if (path.length === 2 && botId === "status" && method === "POST") {
          const { endpoint } = await body(request, z.object({ endpoint: pushEndpoint }));
          return json({ subscribed: await owner.hasPush(endpoint) });
        }
        if (path.length === 1 && method === "POST") {
          if (!vapidDetails()) return json({ error: "Push notifications are not configured." }, 503);
          const subscription = await body(request, subscriptionInput);
          if (!await owner.subscribePush(subscription)) return json({ error: "Too many registered devices." }, 409);
          return new Response(null, { status: 204 });
        }
        if (path.length === 1 && method === "DELETE") {
          const { endpoint } = await body(request, z.object({ endpoint: pushEndpoint }));
          await owner.unsubscribePush(endpoint);
          return new Response(null, { status: 204 });
        }
        return notFound();
      }
      if (resource === "usage" && path.length === 1 && method === "GET") return json(planUsage(await owner.usage()));
      const respond = (result: unknown, status = 200) => result == null ? notFound() : json(result, status);
      if (resource === "bots") {
        if (path.length === 1) {
          if (method === "GET") return json(await owner.bots());
          if (method === "POST") {
            const input = await body(request, botInput);
            return json(await owner.createBot(input.name, input.instructions, input.avatar), 201);
          }
        }
        if (path.length === 2 && method === "PATCH") {
          return respond(await owner.updateBot(botId, await body(request, botFields.partial())));
        }
        if (sub === "dictate" && path.length === 3 && method === "POST") {
          const file = await audioClip(request);
          const admission = await owner.canDictate(botId);
          if (admission === null) return notFound();
          if (!admission) {
            const limit = userRecord?.weeklyTokenLimit ?? (await owner.usage()).limit;
            return json({error:limit === 0 ? noPlanMessage : limitMessage}, 429);
          }
          const {text, seconds} = await dictate(file);
          if (seconds > 0) await owner.recordDictation(botId, crypto.randomUUID(), seconds);
          return json({text});
        }
        if (sub === "screen" && path.length === 3 && method === "GET") return respond(await owner.screen(botId));
        if (sub === "images" && path.length === 4 && method === "GET") {
          if (!z.uuid().safeParse(id).success) return notFound();
          const data = await chatImages(ownerId, botId).read(id);
          if (!data) return notFound();
          return new Response(Buffer.from(data, "base64"), {headers:{
            "Content-Type":"image/jpeg", "Cache-Control":"private, no-store", "X-Content-Type-Options":"nosniff",
          }});
        }
        if (sub === "history" && path.length === 3 && method === "GET") {
          const before = url.searchParams.get("before");
          const after = url.searchParams.get("after");
          if (before !== null && after !== null) return json({error:"Use a single history cursor"}, 400);
          const cursor = before !== null ? {before} : after !== null ? {after} : undefined;
          return respond(await owner.history(botId, request.headers.get("x-loomy-visible") === "1", cursor));
        }
        if (sub === "runs") {
          if (path.length === 3) {
            if (method === "GET") return respond(await owner.runs(botId, request.headers.get("x-loomy-visible") === "1"));
            if (method === "POST") {
              if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
                if (!(await owner.bots()).some(bot => bot.id === botId)) return notFound();
                const {prompt, imageIds, replyTo} = await imageMessage(request, ownerId, botId);
                return respond(await owner.createRun(botId, prompt, imageIds, replyTo), 202);
              }
              const input = await body(request, textMessage);
              return respond(await owner.createRun(botId, input.prompt, undefined, input.replyTo), 202);
            }
          }
          if (path.length === 5) {
            if (action === "events" && method === "GET") {
              const cursor = Number(request.headers.get("last-event-id") ?? url.searchParams.get("cursor") ?? "0");
              if (!Number.isSafeInteger(cursor) || cursor < 0) return json({error: "Invalid event cursor"}, 400);
              const accept = request.headers.get("accept") ?? "";
              if (url.searchParams.get("format") === "json" || (accept.includes("application/json") && !accept.includes("text/event-stream"))) {
                return respond(await owner.events(botId, id, cursor));
              }
              return await eventStream(owner, request, botId, id, cursor);
            }
            if (action === "cancel" && method === "POST") return respond(await owner.cancel(botId, id));
            if (action === "browser" && method === "POST" && provider) {
              if (!(await owner.events(botId, id, 0))) return notFound();
              return await providerResponse(owner, provider, ownerId, request, {runId:id});
            }
          }
          if (path.length === 6 && action === "questions" && method === "POST") {
            const input = await body(request, z.object({
              choices: z.array(z.string().min(1).max(160)).max(6),
              custom: z.string().trim().min(1).max(2000).optional(),
            }).strict());
            return respond(await owner.answer(botId, id, itemId, input));
          }
          if (path.length === 6 && action === "approvals" && method === "POST") {
            const input = await body(request, z.object({approved:z.boolean()}).strict());
            return respond(await owner.decide(botId, id, itemId, input.approved));
          }
        }
        if (sub === "schedules") {
          if (path.length === 3) {
            if (method === "GET") return respond(await owner.schedules(botId));
            if (method === "POST") return respond(await owner.createSchedule(botId, await body(request, scheduleInput)), 201);
          }
          if (path.length === 4) {
            if (method === "PATCH") return respond(await owner.updateSchedule(botId, id, await body(request, scheduleInput.partial())));
            if (method === "DELETE") return await owner.deleteSchedule(botId,id) ? new Response(null, {status:204}) : notFound();
          }
        }
        if (sub === "workflows") {
          const unwrap = (res: { ok: true; value: unknown } | { ok: false; status: number; error: string } | null, okStatus = 200) => {
            if (res === null) return notFound();
            if (!res.ok) return json({ error: res.error }, res.status);
            return json(res.value, okStatus);
          };
          if (path.length === 3) {
            if (method === "GET") return respond(await owner.workflows(botId));
            if (method === "POST") return unwrap(await owner.createWorkflow(botId, await body(request, workflowDraftInput) as never), 201);
          }
          if (path.length === 4) {
            if (method === "GET") {
              const rawVer = url.searchParams.get("version");
              const ver = rawVer === null ? undefined : Number(rawVer);
              if (ver !== undefined && (!Number.isSafeInteger(ver) || ver < 1)) return json({ error: "Invalid workflow version" }, 400);
              return respond(await owner.getWorkflow(botId, id, ver));
            }
            if (method === "PATCH") {
              const input = await body(request, workflowUpdateInput);
              const { expectedVersion, ...draft } = input;
              return unwrap(await owner.updateWorkflow(botId, id, expectedVersion, draft as never));
            }
          }
          if (path.length === 5) {
            if (action === "pause" && method === "POST") return unwrap(await owner.setWorkflowStatus(botId, id, "paused"));
            if (action === "resume" && method === "POST") return unwrap(await owner.setWorkflowStatus(botId, id, "active"));
            if (action === "archive" && method === "POST") return unwrap(await owner.setWorkflowStatus(botId, id, "archived"));
            if (action === "run" && method === "POST") {
              const raw = await request.text();
              const input = raw.trim()
                ? z.object({ version: z.number().int().min(1).optional() }).strict().parse(JSON.parse(raw))
                : {};
              return respond(await owner.runWorkflow(botId, id, input.version), 202);
            }
          }
          if (path.length === 7 && action === "runs" && path[6] && method === "POST") {
            return notFound();
          }
          if (path.length === 8 && action === "runs" && path[6] === "approvals" && method === "POST") {
            const input = await body(request, z.object({ approved: z.boolean() }).strict());
            return respond(await owner.decideWorkflowApproval(botId, id, itemId, path[7], input.approved));
          }
        }
      }
      if (provider) return await providerResponse(owner, provider, ownerId, request);
      return notFound();
    } catch (error) {
      if (error instanceof WorkflowConflictError) return json({error:error.message}, error.status);
      if (error instanceof ProviderError) return json({error:error.message}, error.status);
      if (error instanceof z.ZodError || error instanceof SyntaxError) return json({error:"Invalid request"}, 400);
      return json({error:"Request failed"}, 500);
    }
  };
}
