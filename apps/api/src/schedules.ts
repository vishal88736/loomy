import { randomUUID } from "node:crypto";
import { CronExpressionParser } from "cron-parser";
import type { ActorCron } from "rivetkit";
import { z } from "zod";
import type { Schedule } from "../../../packages/contracts/src/index.js";
import { describeSchedule, describeTimeZone } from "@loomy/contracts/schedule";
import { parseDemoSchedule } from "./schedule-language.js";
import { type OwnerState, validateTimezone } from "./state.js";

export const scheduleInput = z.object({
  prompt: z.string().trim().min(1).max(20_000),
  cron: z.string().trim().min(1).max(120).refine((expression) => {
    try { return expression.split(/\s+/).length === 5 && Boolean(CronExpressionParser.parse(expression)); }
    catch { return false; }
  }, "Invalid five-field cron expression"),
  timezone: z.string().trim().min(1).max(100).refine((timezone) => {
    try { validateTimezone(timezone); return true; }
    catch { return false; }
  }, "Invalid timezone"),
  enabled: z.boolean().optional(),
  workflowId: z.string().min(1).max(128).optional(),
  workflowVersion: z.number().int().min(1).optional(),
}).strict();

type ScheduleInput = z.infer<typeof scheduleInput>;
type Scheduler = { state: OwnerState; cron: ActorCron };

class ScheduleConflict extends Error {}

/** Validate the final link before registering any native job, including changes from chat. */
function checkLink(c: Scheduler, schedule: Schedule) {
  const { workflowId, workflowVersion, enabled, botId, id } = schedule;
  if (!workflowId && workflowVersion === undefined) return;
  const workflow = c.state.workflows?.find(w => w.id === workflowId && w.botId === botId);
  if (!workflow || !workflowId || !c.state.workflowVersions?.[workflowId]?.some(v => v.version === workflowVersion)) {
    throw new ScheduleConflict("Select an existing workflow and version for this bot.");
  }
  if (enabled && workflow.status !== "active") throw new ScheduleConflict("Activate the workflow before enabling its schedule.");
  if (enabled && c.state.schedules.some(s => s.id !== id && s.enabled && s.botId === botId && s.workflowId === workflowId)) {
    throw new ScheduleConflict("This workflow already has an active schedule.");
  }
}

/** Preserve validation conflicts across the actor RPC boundary. */
export async function scheduleResult(task: Promise<Schedule | null>) {
  try { return await task; }
  catch (error) {
    if (error instanceof ScheduleConflict) return { conflict: error.message };
    throw error;
  }
}

/** Rivet owns next occurrence, DST, overlap behavior and the wake-up. */
export async function createSchedule(c: Scheduler, botId: string, input: ScheduleInput) {
  if (!c.state.bots.some((bot) => bot.id === botId)) return null;
  const schedule: Schedule = { ...scheduleInput.parse(input), botId, id: randomUUID(), enabled: input.enabled ?? true };
  checkLink(c, schedule);
  // Reserve the workflow link before yielding to the native scheduler.
  c.state.schedules.push(schedule);
  try {
    if (schedule.enabled) await register(c, schedule);
  } catch (error) {
    c.state.schedules = c.state.schedules.filter(item => item.id !== schedule.id);
    throw error;
  }
  return withNextOccurrence(c, schedule);
}

async function register(c: Scheduler, schedule: Schedule) {
  await c.cron.set({ name: schedule.id, expression: schedule.cron, timezone: schedule.timezone, action: "fire", args: [schedule.id] });
  if (!c.state.schedules.some(item => item.id === schedule.id && item.enabled)) await c.cron.delete(schedule.id);
}

/** Recover a crash between native cron registration and persisted schedule state. */
export async function reconcileSchedules(c: Scheduler) {
  const seenActiveWorkflows = new Set<string>();
  for (const schedule of c.state.schedules) {
    if (!schedule.workflowId || !schedule.enabled) continue;
    const wf = c.state.workflows?.find((item) => item.id === schedule.workflowId && item.botId === schedule.botId);
    const verExists = wf && schedule.workflowVersion !== undefined
      ? Boolean(c.state.workflowVersions?.[wf.id]?.some((v) => v.version === schedule.workflowVersion))
      : false;
    const duplicate = seenActiveWorkflows.has(`${schedule.botId}:${schedule.workflowId}`);
    if (!wf || wf.status !== "active" || !verExists || duplicate) {
      schedule.enabled = false;
      await c.cron.delete(schedule.id);
      continue;
    }
    seenActiveWorkflows.add(`${schedule.botId}:${schedule.workflowId}`);
  }
  const expected = new Map(c.state.schedules.filter(schedule=>schedule.enabled).map(schedule=>[schedule.id,schedule]));
  const native = await c.cron.list();
  for (const job of native) {
    const schedule = expected.get(job.name);
    if (!schedule) await c.cron.delete(job.name);
    else {
      if (job.kind!=="cron" || job.expression!==schedule.cron || job.timezone!==schedule.timezone) await register(c,schedule);
      expected.delete(job.name);
    }
  }
  for (const schedule of expected.values()) await register(c,schedule);
}

/** Keep exactly one native cron registration aligned with a workflow's status, schedule, and pinned version. */
export async function syncWorkflowSchedule(c: Scheduler, snapshot: import("@loomy/contracts").WorkflowSnapshot) {
  const { workflow, version } = snapshot;
  const current = c.state.workflows?.find(item => item.id === workflow.id && item.botId === workflow.botId);
  if (!current || current.status !== workflow.status || current.currentVersion !== version.version) return null;
  const linked = c.state.schedules.filter((item) => item.botId === workflow.botId && item.workflowId === workflow.id);
  const shouldSchedule = workflow.status === "active" && Boolean(version.cron && version.timezone);
  if (!shouldSchedule) {
    for (const item of linked) {
      if (item.enabled) await updateSchedule(c, workflow.botId, item.id, { enabled: false });
    }
    return null;
  }
  const desired = {
    prompt: `Scheduled workflow: ${version.name} (v${version.version})`,
    cron: version.cron!,
    timezone: version.timezone!,
    enabled: true,
    workflowId: workflow.id,
    workflowVersion: version.version,
  };
  if (linked.length === 0) {
    return createSchedule(c, workflow.botId, desired);
  }
  // Keep one canonical registration and disable any stray duplicates.
  const [primary, ...extras] = linked;
  for (const extra of extras) {
    if (extra.enabled) await updateSchedule(c, workflow.botId, extra.id, { enabled: false });
  }
  return updateSchedule(c, workflow.botId, primary.id, desired);
}

export async function updateSchedule(c: Scheduler, botId: string, id: string, input: Partial<ScheduleInput>) {
  const schedule = c.state.schedules.find((item) => item.botId === botId && item.id === id);
  if (!schedule) return null;
  const previous = { ...schedule };
  const updated = { ...schedule, ...scheduleInput.partial().parse(input) };
  if (updated.enabled || input.workflowId !== undefined || input.workflowVersion !== undefined) checkLink(c, updated);
  if (updated.enabled) {
    // Reserve the workflow link before yielding to the native scheduler.
    Object.assign(schedule, updated);
    try {
      if (!previous.enabled || updated.cron !== previous.cron || updated.timezone !== previous.timezone) await register(c, updated);
    } catch (error) {
      Object.assign(schedule, previous);
      if (!("workflowId" in previous)) delete schedule.workflowId;
      if (!("workflowVersion" in previous)) delete schedule.workflowVersion;
      throw error;
    }
  } else {
    if (previous.enabled) await c.cron.delete(schedule.id);
    Object.assign(schedule, updated);
  }
  return withNextOccurrence(c, schedule);
}

/** Read the authoritative next due time from native cron, not an app clock. */
async function withNextOccurrence(c: Scheduler, schedule: Schedule): Promise<Schedule> {
  const cron = schedule.enabled ? await c.cron.get(schedule.id) : undefined;
  return { ...schedule, nextRunAt: cron?.nextRunAt === undefined ? undefined : new Date(cron.nextRunAt).toISOString() };
}

export async function listSchedules(c: Scheduler, botId: string) {
  if (!c.state.bots.some((bot) => bot.id === botId)) return null;
  return Promise.all(c.state.schedules.filter(schedule => schedule.botId === botId).map(schedule => withNextOccurrence(c, schedule)));
}

export async function deleteSchedule(c: Scheduler, botId: string, id: string) {
  if (!c.state.schedules.some(item => item.botId === botId && item.id === id)) return false;
  await c.cron.delete(id);
  c.state.schedules = c.state.schedules.filter(item => item.id !== id);
  return true;
}

/** Fixture chat command exercises the same schedule capability a selected model harness will call. */
export async function scheduleCommand(c: Scheduler, botId: string, prompt: string): Promise<string | undefined> {
  if (!/^\/schedule(?:\s|$)/.test(prompt)) return undefined;
  const [, command, rest = ""] = /^\/schedule\s+(\S+)(?:\s+([\s\S]+))?$/.exec(prompt) ?? [];
  const list = () => listSchedules(c, botId);
  try {
    switch (command) {
      case "list": return JSON.stringify(await list());
      case "create": return "Schedule created: " + JSON.stringify(await createSchedule(c, botId, scheduleInput.parse(JSON.parse(rest))));
      case "update": {
        const [id, input] = /^([^\s]+)\s+([\s\S]+)$/.exec(rest)?.slice(1) ?? [];
        return "Schedule updated: " + JSON.stringify(await updateSchedule(c, botId, id, scheduleInput.partial().parse(JSON.parse(input))));
      }
      case "pause": case "resume": {
        const result = await updateSchedule(c, botId, rest.trim(), { enabled: command === "resume" });
        return result ? `Schedule ${command === "pause" ? "paused" : "resumed"}: ${result.id}` : "Schedule not found";
      }
      case "delete": return await deleteSchedule(c, botId, rest.trim()) ? "Schedule deleted" : "Schedule not found";
      default: return "Use /schedule list, create, update, pause, resume or delete.";
    }
  } catch {
    return "Invalid schedule command. Use /schedule create {\\\"cron\\\":\\\"0 9 * * *\\\",\\\"timezone\\\":\\\"Asia/Kolkata\\\",\\\"prompt\\\":\\\"Morning brief\\\"}.";
  }
}


/** The demo accepts common explicit recurring requests rather than making users type JSON. */
export async function demoSchedule(c: Scheduler, botId: string, input: string): Promise<string | undefined> {
  const parsed = parseDemoSchedule(input);
  if (!parsed) return undefined;
  if ("question" in parsed) return parsed.question;
  const created = await createSchedule(c, botId, parsed);
  return created ? `All set! I’ll do this ${describeSchedule(created.cron).replace(/^At /, "at ")} (${describeTimeZone(created.timezone)}).` : "I couldn’t create that schedule.";
}
