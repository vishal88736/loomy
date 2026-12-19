import { afterEach, expect, test, vi } from "vitest";
import { observeUsage } from "./sarvam.js";
import { newOwnerState } from "./state.js";
import { planUsage, settleUsage, limitMessage, usageMeter, usageSnapshot, weeklyLimit } from "./usage.js";

const day = 86_400_000;
afterEach(() => { vi.useRealTimers(); });

test("a shared rolling quota recovers only when enough tokens expire", () => {
  vi.useFakeTimers();
  const state = newOwnerState();
  const buffer = {};
  const first = usageMeter(state, buffer, "a", "first", 100);
  const second = usageMeter(state, buffer, "b", "second", 100);
  vi.setSystemTime(0);
  first.record({id:"first-5", at:Date.now(), input:5, output:5});
  vi.setSystemTime(day);
  second.check();
  second.record({id:"second-70", at:Date.now(), input:70, output:30});
  expect(() => first.check()).toThrow(limitMessage);
  expect(usageSnapshot(state, day, 100, buffer).nextRecovery).toBe(8 * day);
  vi.setSystemTime(7 * day);
  expect(() => second.check()).toThrow(limitMessage);
  expect(usageSnapshot(state, Date.now(), 100, buffer)).toMatchObject({input:70, output:30});
  vi.setSystemTime(8 * day);
  first.check();
  expect(usageSnapshot(state, Date.now(), 100, buffer).nextRecovery).toBeNull();
  first.record({id:"first-1", at:Date.now(), input:1, output:0});
  expect(usageSnapshot(state, Date.now(), 100, buffer).input).toBe(1);
});

test("daily buckets count each request once and unlimited accounts still track usage", () => {
  vi.useFakeTimers();
  const state = newOwnerState();
  const buffer = {};
  const meter = usageMeter(state, buffer, "a", "bot", null);
  vi.setSystemTime(day);
  meter.record({id:"meter-2", at:Date.now(), input:2, output:3});
  vi.setSystemTime(7 * day);
  meter.record({id:"meter-9", at:Date.now(), input:9, output:1});
  meter.check();
  const snapshot = usageSnapshot(state, Date.now(), null, buffer);
  expect(snapshot.days.map(d => d.input + d.output)).toEqual([5,0,0,0,0,0,10]);
  expect(snapshot).toMatchObject({input:11, output:4, limit:null});
});

test("invalid plan configuration never silently disables enforcement", () => {
  expect(weeklyLimit("unlimited")).toBeNull();
  expect(weeklyLimit("123")).toBe(123);
  expect(weeklyLimit("0")).toBe(0);
  for (const value of ["", "-5", "1.5", "none"]) expect(() => weeklyLimit(value)).toThrow();
});

test("public usage only exposes rounded plan percentages and recovery timing", () => {
  const state = newOwnerState();
  state.usage.push({id:"call", at:day, botId:"a", input:12123, output:234});
  const snapshot = usageSnapshot(state, day, 100000);
  snapshot.bots.push({id:"a", name:"Writer", tokens:12357});
  const view = planUsage(snapshot);
  expect(view).toEqual({
    percent:12.3, nextRecovery:8 * day,
    days:snapshot.days.map(({end}, i) => ({end, percent:i === 6 ? 12.3 : 0})),
    bots:[{id:"a", name:"Writer", percent:12.3}],
  });
  expect(planUsage({...snapshot, limit:null})).toEqual({percent:null});
  expect(planUsage({...snapshot, limit:100000000}).percent).toBe("<0.1");
  expect(planUsage({...snapshot, limit:12358}).percent).toBe(99.9);
  expect(planUsage({...snapshot, limit:100}).percent).toBe(100);
});

function pendingTurn() {
  const state = newOwnerState();
  state.usagePending.run = {botId:"bot", base:23, attempt:0};
  const receipt = {id:"call", botId:"bot", input:80, output:20, at:Date.now()};
  return {
    state, buffer:{run:[receipt]},
    recover:vi.fn(async () => [receipt]),
    save:vi.fn(async () => {}),
    schedule:vi.fn(async (_delay:number, _attempt:number) => {}),
    report:vi.fn(),
  };
}

test("an ambiguous save, restart and duplicate retry charge each call once", async () => {
  const job = pendingTurn();
  const receipt = job.buffer.run[0];
  job.save.mockRejectedValueOnce(new Error("lost commit acknowledgement"));
  await settleUsage(job, "run", 0, false);
  expect(job.schedule).toHaveBeenCalledWith(1000, 1);
  expect(usageSnapshot(job.state, Date.now(), 100, job.buffer)).toMatchObject({input:80, output:20});
  expect(usageMeter(job.state, job.buffer, "next", "bot", 100).available()).toBe(false);
  const restarted = {...job, state:structuredClone(job.state), buffer:{}};
  await Promise.all([settleUsage(restarted, "run", 1, true), settleUsage(restarted, "run", 1, true)]);
  await settleUsage(restarted, "run", 1, true);
  expect(job.recover).toHaveBeenCalledWith("bot", 23);
  expect(job.save).toHaveBeenCalledTimes(2);
  expect(restarted.state.usage).toEqual([receipt]);
  expect(restarted.state.usagePending).toEqual({});
  expect(restarted.buffer).toEqual({});
});

test("persistent failures back off, log an error and retain a repair marker", async () => {
  const job = pendingTurn();
  job.save.mockRejectedValue(new Error("offline"));
  for (let attempt = 0; attempt < 8; attempt++) await settleUsage(job, "run", attempt, true);
  expect(job.schedule.mock.calls.map(([delay]) => delay)).toEqual([1000,2000,4000,8000,16000,32000,60000,60000]);
  expect(job.report).toHaveBeenCalledWith("UsageAccountingFailed", 3);
  expect(job.buffer.run).toHaveLength(1);
  job.schedule.mockRejectedValueOnce(new Error("scheduler unavailable"));
  await settleUsage(job, "run", 8, true);
  expect(job.state.usagePending.run.attempt).toBe(9);
  expect(job.report).toHaveBeenLastCalledWith("UsageAccountingFailed", 9);
});

test("a rejected result observer requests reconciliation without rejecting chat delivery", async () => {
  const meter = usageMeter(newOwnerState(), {}, "run", "bot");
  await expect(observeUsage(Promise.reject(new Error("unavailable")), meter)).resolves.toBeUndefined();
  expect(meter.reconcile).toBe(true);
});

test("dictation retries its receipt once without reading chat history", async () => {
  const job = pendingTurn();
  const dictation = {...job.buffer.run[0], output:0};
  job.state.usagePending.run = {attempt:0, dictation};
  job.save.mockRejectedValueOnce(new Error("offline"));
  await settleUsage(job, "run", 0, false);
  const restarted = {...job, state:structuredClone(job.state), buffer:{}};
  await settleUsage(restarted, "run", 1, true);
  expect(job.recover).not.toHaveBeenCalled();
  expect(restarted.state.usage).toEqual([dictation]);
  expect(restarted.state.usagePending).toEqual({});
});
