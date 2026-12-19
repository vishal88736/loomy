import { describe, expect, test } from "vitest";
import { CronExpressionParser } from "cron-parser";
import { answerQuestion, botScreen, decideApproval, dispatchOccurrence, emit, enqueue, newOwnerState, readHistory, readEvents, resolveReply, setStatus } from "./state.js";
import { scheduleInput } from "./schedules.js";
import { verifyOwner } from "./auth.js";

function seed() {
  const state = newOwnerState();
  state.bots.push({id:"bot-a", name:"A", instructions:"", createdAt:""}, {id:"bot-b", name:"B", instructions:"", createdAt:""});
  state.schedules.push({id:"schedule", botId:"bot-a", enabled:true, cron:"0 9 * * *", timezone:"Asia/Kolkata", prompt:"Hello"});
  return state;
}

describe("durable state", () => {
  test("a reply quotes exactly one bubble even across a question", () => {
    const state = seed();
    const runId = enqueue(state, "bot-a", "Start").id;
    const eventId = state.nextEventId;
    emit(state, runId, { type:"text", text:"First" });
    emit(state, runId, { type:"text", text:" part" });
    emit(state, runId, { type:"question", question:{id:"q", question:"Continue?", options:["Yes"], multiple:false} });
    emit(state, runId, { type:"text", text:"Last" });
    expect(resolveReply(state, "bot-a", { runId })?.text).toBe("Start");
    expect(resolveReply(state, "bot-a", { runId, eventId })?.text).toBe("First part");
    expect(resolveReply(state, "bot-a", { runId, eventId:eventId+1 })).toBeUndefined();
    expect(resolveReply(state, "bot-a", { runId, eventId:eventId+3 })?.text).toBe("Last");
    expect(resolveReply(state, "bot-b", { runId, eventId })).toBeUndefined();
  });

  test("the screen follows browser events across turns within one bot", () => {
    const state = seed();
    expect(botScreen(state, "unknown")).toBeNull();
    expect(botScreen(state, "bot-a")).toEqual({ artifacts: [] });
    const runId = enqueue(state, "bot-a", "Browse").id;
    const session = { id: "first", runId, status: "automating" } as const;
    const artifact = { id: "image", runId, kind: "screenshot", contentType: "image/png" } as const;
    emit(state, runId, { type: "browser", session });
    emit(state, runId, { type: "artifact", artifact });
    const next = enqueue(state, "bot-a", "Follow up").id;
    const other = enqueue(state, "bot-b", "Browse").id;
    emit(state, other, { type: "browser", session: { ...session, id: "other", runId: other } });
    emit(state, other, { type: "artifact", artifact: { ...artifact, id: "other", runId: other } });
    expect(botScreen(state, "bot-a")).toEqual({ session, artifacts: [artifact] });
    emit(state, runId, { type: "browser", session: { ...session, status: "closed" } });
    expect(botScreen(state, "bot-a")?.session?.status).toBe("closed");
    const latest = { ...session, id: "second", runId: next };
    emit(state, next, { type: "browser", session: latest });
    expect(botScreen(state, "bot-a")).toEqual({ session: latest, artifacts: [artifact] });
  });
  test("occurrences deduplicate by schedule and native due time", () => {
    const state = seed();
    const first = dispatchOccurrence(state, "schedule", 123);
    expect(dispatchOccurrence(state, "schedule", 123)).toEqual(first);
    expect(state.runs).toHaveLength(1);
    expect(dispatchOccurrence(state, "schedule", 124)?.runId).not.toBe(first?.runId);
    state.schedules[0].enabled = false;
    expect(dispatchOccurrence(state, "schedule", 125)).toBeNull();
    expect(state.runs).toHaveLength(2);
    // F03: linked workflow schedule refuses dispatch when workflow is paused, archived, or version missing.
    state.workflows = [{ id: "wf1", botId: "bot-a", status: "paused", currentVersion: 1, createdAt: "", updatedAt: "" }];
    state.workflowVersions = { wf1: [{ version: 1, name: "Brief", nodes: [], edges: [], createdAt: "" }] };
    state.schedules.push({ id: "wf-sched", botId: "bot-a", enabled: true, cron: "0 9 * * *", timezone: "Asia/Kolkata", prompt: "Wf", workflowId: "wf1", workflowVersion: 1 });
    expect(dispatchOccurrence(state, "wf-sched", 200)).toBeNull();
    state.workflows[0].status = "active";
    expect(dispatchOccurrence(state, "wf-sched", 201)?.runId).toBeTruthy();
    expect(dispatchOccurrence(state, "wf-sched", 201)).toEqual(state.receipts.find(r => r.scheduleId === "wf-sched" && r.occurrenceId === "201"));
    state.schedules[1].workflowVersion = 99;
    expect(dispatchOccurrence(state, "wf-sched", 202)).toBeNull();
  });
  test("history keeps page boundaries stable across bots, timestamp ties and new turns", () => {
    const state = seed();
    const turns = Array.from({length: 43}, (_, i) => {
      const run = enqueue(state, "bot-a", String(i));
      run.createdAt = "2026-01-01T00:00:00.000Z";
      emit(state, run.id, {type:"text", text:String(i)});
      enqueue(state, "bot-b", "private");
      return run;
    });
    const newest = readHistory(state, "bot-a")!;
    expect(newest.previousCreatedAt).toBe(turns.at(-21)!.createdAt);
    expect(newest.runs.map(run => run.id)).toEqual(turns.slice(-20).map(run => run.id));
    expect(newest.runs.every(run => run.events?.length === 2 && run.events.every(e => e.runId === run.id))).toBe(true);
    const added = enqueue(state, "bot-a", "new");
    const middle = readHistory(state, "bot-a", {before:newest.before!})!;
    const first = readHistory(state, "bot-a", {before:middle.before!})!;
    expect(first.before).toBeUndefined();
    expect([...first.runs, ...middle.runs, ...newest.runs].map(run => run.id)).toEqual(turns.map(run => run.id));
    expect(readHistory(state, "bot-a", {after:turns.at(-1)!.id})?.runs.map(run => run.id)).toEqual([added.id]);
    expect(readHistory(state, "bot-a", {after:turns[0].id})?.runs).toHaveLength(20);
    expect(readHistory(state, "bot-b", {before:newest.before!})).toBeNull();
    expect(readHistory(state, "bot-a", {after:"missing"})).toBeNull();
  });
  test("event cursors are ordered and owner/bot scoped", () => {
    const state = seed();
    const run = enqueue(state, "bot-a", "hello");
    enqueue(state, "bot-b", "other");
    setStatus(state, run, "running");
    emit(state, run.id, {type:"text", text:"reply"});
    setStatus(state, run, "completed");
    const replay = readEvents(state, "bot-a", run.id, 1);
    expect(replay?.events.map(e=>e.id)).toEqual([3,4,5]);
    expect(readEvents(state, "bot-b", run.id, 0)).toBeNull();
    expect(readEvents(newOwnerState(), "bot-a", run.id, 0)).toBeNull();
  });
  test("denied or terminal approvals cannot be executed again", () => {
    const state = seed();
    const run = enqueue(state, "bot-a", "draft");
    state.approvals.push({id:"approval",runId:run.id,summary:"draft",status:"pending"});
    setStatus(state,run,"waiting");
    expect(decideApproval(state,"bot-b",run.id,"approval",true)).toBeNull();
    expect(decideApproval(state,"bot-a",run.id,"approval",false)?.status).toBe("denied");
    expect(decideApproval(state,"bot-a",run.id,"approval",true)).toBeNull();
    setStatus(state,run,"cancelled");
    expect(decideApproval(state,"bot-a",run.id,"approval",true)).toBeNull();
  });
  test("rejects invalid cron and timezone; daily wall clock crosses DST", () => {
    const input = {prompt:"Morning",cron:"0 9 * * *",timezone:"America/New_York"};
    expect(scheduleInput.safeParse(input).success).toBe(true);
    expect(scheduleInput.safeParse({...input,timezone:"Mars/Olympus"}).success).toBe(false);
    expect(scheduleInput.safeParse({...input,cron:"70 9 * * *"}).success).toBe(false);
    const cron = CronExpressionParser.parse(input.cron, {tz:input.timezone,currentDate:"2026-03-07T00:00:00Z"});
    expect(cron.next().toISOString()).toBe("2026-03-07T14:00:00.000Z");
    expect(cron.next().toISOString()).toBe("2026-03-08T13:00:00.000Z");
  });
  test("only explicit fixture mode accepts fixture identity", async () => {
    expect(await verifyOwner("Bearer fixture-alice", {LOOMY_AUTH_MODE:"fixture"})).toBe("fixture-alice");
    expect(await verifyOwner("Bearer other", {LOOMY_AUTH_MODE:"fixture"})).toBeNull();
    expect(await verifyOwner(null, {})).toBeNull();
    await expect(verifyOwner("Bearer fixture-alice", {})).rejects.toThrow("not configured");
  });
});

test("a question accepts only its own distinct choices and cannot approve an action", () => {
  const state = seed();
  const run = enqueue(state, "bot-a", "Ask");
  const question = { id:"one", question:"Which?", options:["A", "B"], multiple:true };
  emit(state, run.id, { type:"question", question });
  setStatus(state, run, "waiting");
  const reply = (choices: string[]) => answerQuestion(state, "bot-a", run.id, "one", { choices });
  expect(answerQuestion(state, "bot-b", run.id, "one", {choices:["A"]})).toBeNull();
  expect(answerQuestion(state, "bot-a", run.id, "old", {choices:["A"]})).toBeNull();
  expect(decideApproval(state, "bot-a", run.id, "one", true)).toBeNull();
  expect(reply(["A","A"])).toBeNull();
  expect(reply(["C"])).toBeNull();
  expect(reply(["A","B"])).toMatchObject({status:"queued"});
  setStatus(state, run, "waiting");
  expect(reply(["A"])).toBeNull();
});
