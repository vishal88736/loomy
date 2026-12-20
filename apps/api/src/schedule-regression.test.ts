import { describe, expect, test } from "vitest";
import type { ActorCron } from "rivetkit";
import type { WorkflowSnapshot } from "@loomy/contracts";
import { planWorkflowFromChat } from "./workflow-planner.js";
import { scheduleResult, updateSchedule } from "./schedules.js";
import { newOwnerState } from "./state.js";

function createScheduler() {
  const state = newOwnerState();
  state.bots.push({ id: "bot-a", name: "A", instructions: "", createdAt: "" });
  const jobs = new Map<string, { name: string; expression: string; timezone: string; nextRunAt: number }>();
  let onSet: ((name: string) => Promise<void>) | undefined;
  let setCalls = 0;
  const cron = {
    async set(job: { name: string; expression: string; timezone: string }) {
      setCalls += 1;
      await onSet?.(job.name);
      jobs.set(job.name, { name: job.name, expression: job.expression, timezone: job.timezone, nextRunAt: Date.UTC(2026, 11, 25, 15, 30) });
    },
    async get(name: string) {
      return jobs.get(name);
    },
    async delete(name: string) {
      jobs.delete(name);
    },
    async list() {
      return [...jobs.values()];
    },
  };
  return {
    c: { state, cron: cron as unknown as ActorCron },
    state,
    jobs,
    get setCalls() {
      return setCalls;
    },
    setOnSet(fn?: (name: string) => Promise<void>) {
      onSet = fn;
    },
  };
}

function seedWorkflow(state: ReturnType<typeof newOwnerState>) {
  state.workflows = [{ id: "wf-1", botId: "bot-a", status: "active", currentVersion: 1, createdAt: "", updatedAt: "" }];
  state.workflowVersions = { "wf-1": [{ version: 1, name: "Brief", nodes: [], edges: [], createdAt: "" }] };
}

describe("workflow planner schedule parsing", () => {
  function createPlan(prompt: string) {
    const plan = planWorkflowFromChat(prompt);
    expect(plan?.kind).toBe("create");
    if (plan?.kind !== "create") throw new Error("expected create plan");
    return plan;
  }

  function updatePlan(prompt: string, latest: WorkflowSnapshot) {
    const plan = planWorkflowFromChat(prompt, latest);
    expect(plan?.kind).toBe("update");
    if (plan?.kind !== "update") throw new Error("expected update plan");
    return plan;
  }

  test("schedules only Friday for a Friday 15:30 UTC workflow with a quoted Monday Drive search", () => {
    const plan = createPlan('Every Friday at 15:30 UTC check calendar and search Drive for "Monday notes" then post to Slack');
    expect(plan.draft.cron).toBe("30 15 * * 5");
    expect(plan.draft.timezone).toBe("UTC");
    expect(plan.draft.nodes.find((n) => n.id === "trigger")?.config).toEqual({ cron: "30 15 * * 5", timezone: "UTC" });
    expect(plan.draft.nodes.find((n) => n.id === "drive")?.config).toEqual({ query: "Monday notes" });
  });

  test("ignores day names, recurrence words, times, and zones inside quoted payloads", () => {
    const single = createPlan("Every Friday at 15:30 UTC check calendar and search Drive for 'Monday notes' then post to Slack");
    expect(single.draft.cron).toBe("30 15 * * 5");
    expect(single.draft.timezone).toBe("UTC");
    expect(single.draft.nodes.find((n) => n.id === "drive")?.config).toEqual({ query: "Monday notes" });

    const noisy = createPlan('Every Friday at 15:30 UTC check calendar and search Drive for "daily weekdays Monday Tuesday 10:00 Asia/Kolkata notes" then post to Slack');
    expect(noisy.draft.cron).toBe("30 15 * * 5");
    expect(noisy.draft.timezone).toBe("UTC");

    const escaped = createPlan('Every Friday at 15:30 UTC check calendar and search Drive for "Monday \\"Sunday\\" notes" then post to Slack');
    expect(escaped.draft.cron).toBe("30 15 * * 5");
    expect(escaped.draft.timezone).toBe("UTC");
    expect(escaped.draft.nodes.find(n => n.id === "drive")?.config).toEqual({ query: 'Monday "Sunday" notes' });

    const possessive = createPlan("Every Friday at 15:30 UTC check calendar and search Drive for 'Monday's notes' then post to Slack");
    expect(possessive.draft.cron).toBe("30 15 * * 5");
    expect(possessive.draft.nodes.find(n => n.id === "drive")?.config).toEqual({ query: "Monday's notes" });

    const noDay = createPlan('Check calendar and search Drive for "Monday notes" then post to Slack');
    expect(noDay.draft.cron).toBe("0 9 * * *");
    expect(noDay.draft.nodes.find((n) => n.id === "drive")?.config).toEqual({ query: "Monday notes" });
  });

  test("ignores quoted payloads on follow-up edits and preserves timezone edits", () => {
    const created = createPlan('Every Friday at 15:30 UTC check calendar and search Drive for "Monday notes" then post to Slack');
    const latest: WorkflowSnapshot = {
      workflow: { id: "wf-1", botId: "bot-a", status: "active", currentVersion: 1, createdAt: "", updatedAt: "" },
      version: { version: 1, createdAt: "", ...created.draft },
    };

    const sameZone = updatePlan('change time to 16:00 for "Monday notes"', latest);
    expect(sameZone.draft.cron).toBe("0 16 * * 5");
    expect(sameZone.draft.timezone).toBe("UTC");

    const newZone = updatePlan("move this to 10:30 AM America/New_York", latest);
    expect(newZone.draft.cron).toBe("30 10 * * 5");
    expect(newZone.draft.timezone).toBe("America/New_York");

    const istWithQuotedUtc = updatePlan('move this to 10:30 AM IST for "Monday UTC notes"', latest);
    expect(istWithQuotedUtc.draft.cron).toBe("30 10 * * 5");
    expect(istWithQuotedUtc.draft.timezone).toBe("Asia/Kolkata");

    const messageEdit = updatePlan('change message to "Move this to 10 AM Monday UTC"', latest);
    expect(messageEdit.draft.cron).toBe("30 15 * * 5");
    expect(messageEdit.draft.timezone).toBe("UTC");
    expect(messageEdit.draft.nodes.find((n) => n.id === "output")?.config).toMatchObject({ text: "Move this to 10 AM Monday UTC" });
  });

  test("parses hourly and minute cadences and refuses silent 9 AM fallback on unsupported cadences", () => {
    expect(createPlan("Every hour check my Google Calendar, search Drive for 'notes', and post in Slack C123456.").draft.cron).toBe("0 * * * *");
    expect(createPlan("Hourly check Calendar, Drive, and post in Slack C123456.").draft.cron).toBe("0 * * * *");
    expect(createPlan("Every 2 hours check Calendar, Drive, and post in Slack C123456.").draft.cron).toBe("0 */2 * * *");
    expect(createPlan("Every 2 hours on weekdays check Calendar, Drive, and post in Slack C123456.").draft.cron).toBe("0 */2 * * 1-5");
    expect(createPlan("Every 30 minutes check Calendar, Drive, and post in Slack C123456.").draft.cron).toBe("*/30 * * * *");
    expect(createPlan("Every minute check Calendar, Drive, and post in Slack C123456.").draft.cron).toBe("* * * * *");
    for (const unsupported of [
      "Every 90 minutes check Calendar, Drive, and post in Slack C123456.",
      "Every 25 hours check Calendar, Drive, and post in Slack C123456.",
      "Every 45 seconds check Calendar, Drive, and post in Slack C123456.",
      "Every 2 weeks check Calendar, Drive, and post in Slack C123456.",
      "Monthly check Calendar, Drive, and post in Slack C123456.",
      "Quarterly check Calendar, Drive, and post in Slack C123456.",
      "Every other Tuesday check Calendar, Drive, and post in Slack C123456.",
    ]) {
      expect(planWorkflowFromChat(unsupported), unsupported).toBeUndefined();
    }
    // F08 regression: hyphenated IDs and ordinals must not trip unsupportedCadence.
    for (const allowed of [
      'Every weekday at 11 AM Asia/Kolkata, summarize Calendar meetings and "agenda" files in Drive for Notion page second-page-2.',
      'Every weekday at 9 AM Asia/Kolkata, summarize Calendar meetings and "monthly-report" files in Drive for Notion page second-doc.',
      'Every weekday at 9 AM Asia/Kolkata, summarize Calendar meetings and "second doc" files in Drive for Notion page first-page-1.',
    ]) {
      expect(createPlan(allowed).draft.cron, allowed).toMatch(/^\d+ \d+ \* \* 1-5$/);
    }
  });
});

describe("concurrent schedule updates", () => {
  test("allows only one enabled link and native job when enabling two schedules for the same workflow", async () => {
    const scheduler = createScheduler();
    seedWorkflow(scheduler.state);
    scheduler.state.schedules.push(
      { id: "s1", botId: "bot-a", enabled: false, cron: "0 9 * * 1", timezone: "UTC", prompt: "First", workflowId: "wf-1", workflowVersion: 1 },
      { id: "s2", botId: "bot-a", enabled: false, cron: "0 10 * * 5", timezone: "UTC", prompt: "Second", workflowId: "wf-1", workflowVersion: 1 },
    );

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    scheduler.setOnSet(async () => gate);

    const p1 = scheduleResult(updateSchedule(scheduler.c, "bot-a", "s1", { enabled: true }));
    const p2 = scheduleResult(updateSchedule(scheduler.c, "bot-a", "s2", { enabled: true }));
    expect(scheduler.setCalls).toBe(1);
    release();

    const results = await Promise.all([p1, p2]);
    const enabled = results.filter((r) => r !== null && !("conflict" in r));
    const conflicts = results.filter((r) => r !== null && "conflict" in r);
    expect(enabled).toHaveLength(1);
    expect(enabled[0]).toMatchObject({ enabled: true, workflowId: "wf-1", nextRunAt: "2026-12-25T15:30:00.000Z" });
    expect(conflicts).toEqual([{ conflict: "This workflow already has an active schedule." }]);
    expect(scheduler.state.schedules.filter((s) => s.workflowId === "wf-1" && s.enabled)).toHaveLength(1);
    expect(scheduler.jobs.size).toBe(1);
  });

  test("rolls back reservation when native registration fails", async () => {
    const scheduler = createScheduler();
    seedWorkflow(scheduler.state);
    scheduler.state.schedules.push(
      { id: "s1", botId: "bot-a", enabled: false, cron: "0 9 * * 1", timezone: "UTC", prompt: "First", workflowId: "wf-1", workflowVersion: 1 },
      { id: "s2", botId: "bot-a", enabled: false, cron: "0 10 * * 5", timezone: "UTC", prompt: "Second", workflowId: "wf-1", workflowVersion: 1 },
    );

    let rejectFirst!: (error: Error) => void;
    const firstFailure = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    scheduler.setOnSet(async () => firstFailure);

    const p1 = updateSchedule(scheduler.c, "bot-a", "s1", { enabled: true });
    const p1Expect = expect(p1).rejects.toThrow("cron unavailable");
    const p2 = scheduleResult(updateSchedule(scheduler.c, "bot-a", "s2", { enabled: true }));
    expect(scheduler.setCalls).toBe(1);
    rejectFirst(new Error("cron unavailable"));

    await p1Expect;
    expect(await p2).toEqual({ conflict: "This workflow already has an active schedule." });
    expect(scheduler.state.schedules.find((s) => s.id === "s1")?.enabled).toBe(false);
    expect(scheduler.state.schedules.find((s) => s.id === "s2")?.enabled).toBe(false);
    expect(scheduler.jobs.size).toBe(0);

    scheduler.setOnSet(undefined);
    expect(await scheduleResult(updateSchedule(scheduler.c, "bot-a", "s2", { enabled: true }))).toMatchObject({ id: "s2", enabled: true });
    expect(scheduler.jobs.size).toBe(1);
  });

  test("rolls back newly linked workflow fields when native registration fails", async () => {
    const scheduler = createScheduler();
    seedWorkflow(scheduler.state);
    scheduler.state.schedules.push({ id: "s1", botId: "bot-a", enabled: false, cron: "0 9 * * 5", timezone: "UTC", prompt: "Draft" });
    scheduler.setOnSet(async () => {
      throw new Error("cron unavailable");
    });

    await expect(
      updateSchedule(scheduler.c, "bot-a", "s1", { enabled: true, workflowId: "wf-1", workflowVersion: 1 }),
    ).rejects.toThrow("cron unavailable");

    const schedule = scheduler.state.schedules[0];
    expect(schedule.enabled).toBe(false);
    expect("workflowId" in schedule).toBe(false);
    expect("workflowVersion" in schedule).toBe(false);
    expect(scheduler.jobs.size).toBe(0);
  });

  test("preserves concurrent enabling of normal schedules", async () => {
    const scheduler = createScheduler();
    scheduler.state.schedules.push(
      { id: "n1", botId: "bot-a", enabled: false, cron: "0 9 * * *", timezone: "UTC", prompt: "One" },
      { id: "n2", botId: "bot-a", enabled: false, cron: "0 10 * * *", timezone: "UTC", prompt: "Two" },
    );

    const [r1, r2] = await Promise.all([
      scheduleResult(updateSchedule(scheduler.c, "bot-a", "n1", { enabled: true })),
      scheduleResult(updateSchedule(scheduler.c, "bot-a", "n2", { enabled: true })),
    ]);
    expect(r1).toMatchObject({ id: "n1", enabled: true });
    expect(r2).toMatchObject({ id: "n2", enabled: true });
    expect(scheduler.state.schedules.filter((s) => s.enabled)).toHaveLength(2);
    expect(scheduler.jobs.size).toBe(2);
  });
});
