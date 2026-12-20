import sharp from "sharp";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createClient } from "rivetkit/client";
import * as metering from "./usage.js";
import * as pi from "./pi.js";
import { registry } from "./actor.js";
import { createHandler } from "./http.js";
import * as providers from "@loomy/providers";
import { ConnectionService, FixtureStore, ProviderError, createProviderRouter } from "@loomy/providers";
import { REAL_APPS } from "@loomy/contracts/apps";
import type { Bot, Run, ReplyTarget, RunEvent, Schedule, PlanUsage, WorkflowSnapshot } from "@loomy/contracts";

// Never contact a push provider from the local actor suite.
vi.mock("web-push", async importOriginal => ({
  ...await importOriginal<typeof import("web-push")>(), sendNotification: vi.fn(),
}));

let client: ReturnType<typeof createClient<typeof registry>>;
let handler: ReturnType<typeof createHandler>;
let storage: string;

beforeAll(async () => {
  storage = await mkdtemp(join(tmpdir(),"loomy-actor-test-"));
  process.env.RIVETKIT_STORAGE_PATH = storage;
  process.env.LOOMY_PROVIDER_DATA_DIR = storage;
  delete process.env.LOOMY_ARTIFACTS_BUCKET;
  process.env.LOOMY_AUTH_MODE = "fixture";
  process.env.LOOMY_MODEL_PROVIDER = "fixture";
  delete process.env.RIVET_ENDPOINT;
  delete process.env.RIVET_TOKEN;
  registry.config.enginePort = Number(process.env.LOOMY_TEST_ENGINE_PORT ?? "16420");
  registry.config.startServices = false;
  await registry.startAndWait();
  const config = registry.parseConfig();
  client = createClient<typeof registry>({endpoint:config.endpoint,token:config.token,namespace:config.namespace});
  handler = createHandler(client, createProviderRouter({ dataDir: storage, browserProvider: "local", toolProvider: "fixture" }));
}, 30_000);

afterAll(async () => {
  await client?.dispose();
  await registry.shutdown();
  if (storage) await rm(storage,{recursive:true,force:true});
}, 30_000);

const request = (path: string, method = "GET", body?: unknown, user = "fixture-alice", cursor?: number) => handler(new Request("http://localhost/api/loomy/"+path, {
  method, headers:{Authorization:"Bearer "+user,...(body instanceof FormData ? {} : {"Content-Type":"application/json"}),...(cursor === undefined ? {} : {"Last-Event-ID":String(cursor)})},
  ...(body===undefined?{}:{body:body instanceof FormData ? body : JSON.stringify(body)}),
}));
const parsed = async <T>(response: Response): Promise<T> => {
  expect(response.ok).toBeTruthy();
  return await response.json() as T;
};
const events = async (response: Response) => {
  expect(response.ok).toBeTruthy();
  return (await response.text()).split("\n").filter(line=>line.startsWith("data: ")).map(line=>JSON.parse(line.slice(6)) as RunEvent);
};

test("bot avatar presets persist and reject invalid or cross-owner edits", async () => {
  const avatar = {shape:"cat",color:"#ec4899",material:"fluffy"};
  const bot = await parsed<Bot>(await request("bots","POST",{name:"Avatar test",instructions:"Keep these instructions",avatar}));
  expect(bot.avatar).toEqual(avatar);
  const changed = {shape:"rocket",color:"#1f7cf2",material:"glass"};
  expect((await request(`bots/${bot.id}`,"PATCH",{avatar:changed},"fixture-bob")).status).toBe(404);
  expect((await request(`bots/${bot.id}`,"PATCH",{avatar:{shape:"unsupported",color:"#1f7cf2"}})).status).toBe(400);
  expect((await request(`bots/${bot.id}`,"PATCH",{avatar:{shape:"cat",color:"#ffffff"}})).status).toBe(400);
  expect((await request(`bots/${bot.id}`,"PATCH",{avatar:{shape:"cat",color:"#ec4899",material:"invalid"}})).status).toBe(400);
  expect(await parsed<Bot>(await request(`bots/${bot.id}`,"PATCH",{avatar:changed}))).toMatchObject({avatar:changed,instructions:"Keep these instructions"});
  const bots = await parsed<Bot[]>(await request("bots"));
  expect(bots.find(item=>item.id===bot.id)?.avatar).toEqual(changed);
  const legacy = await parsed<Bot>(await request("bots","POST",{name:"Legacy avatar",avatar:{shape:"cat",color:"#ec4899"}}));
  expect(legacy.avatar?.material).toBe("flat");
});

test("native actor persists streamed events after HTTP acknowledgment and isolates users", async () => {
  const bot = await parsed<Bot>(await request("bots","POST",{name:"Integration",instructions:""}));
  const path = `bots/${bot.id}/runs`;
  const run = await parsed<Run>(await request(path,"POST",{prompt:"hello"}));
  await wait(500); // no HTTP stream or connected client while the work runs
  const all = await events(await request(`${path}/${run.id}/events`));
  expect(all.map(e=>e.type)).toEqual(["status","status","text","text","status"]);
  expect(all.filter(e=>e.type==="text").map(e=>e.text).join("")).toBe("I received your message: hello");
  const history = `bots/${bot.id}/history`;
  expect(await parsed(await request(history))).toEqual({runs:[{ ...run, status:"completed", events:all }]});
  expect(await parsed(await request(history+"?after="+run.id))).toEqual({runs:[]});
  expect((await request(history+"?before=x&after=y")).status).toBe(400);
  expect(await parsed(await request(path))).toEqual([{ ...run, status:"completed" }]);
  expect((await request(history,"GET",undefined,"fixture-bob")).status).toBe(404);
  expect(await events(await request(`${path}/${run.id}/events`,"GET",undefined,"fixture-alice",all[1].id))).toEqual(all.slice(2));
  const snapshotRes = await request(`${path}/${run.id}/events?cursor=${all[1].id}&format=json`, "GET", undefined, "fixture-alice");
  expect(snapshotRes.status).toBe(200);
  expect(snapshotRes.headers.get("content-type")).toContain("application/json");
  expect(await snapshotRes.json()).toEqual({ run: { ...run, status: "completed" }, events: all.slice(2) });
  expect((await request(`${path}/${run.id}/events?format=json`,"GET",undefined,"fixture-bob")).status).toBe(404);
  expect((await request(`${path}/${run.id}/events?cursor=-1&format=json`)).status).toBe(400);
  expect((await request(`${path}/${run.id}/events`,"GET",undefined,"fixture-bob")).status).toBe(404);
  expect((await request(`${path}/${run.id}/cancel`,"POST",undefined,"fixture-bob")).status).toBe(404);
});

test("native approvals reject denial replay and cross-owner decisions", async () => {
  const bot = await parsed<Bot>(await request("bots","POST",{name:"Approvals"}));
  const path = `bots/${bot.id}/runs`;
  const run = await parsed<Run>(await request(path,"POST",{prompt:"/approve draft a test"}));
  const actor = client.owner.getOrCreate(["fixture-alice"]);
  await expect.poll(async () => (await actor.events(bot.id,run.id,0))?.run.status,{timeout:5000}).toBe("waiting");
  const list = await actor.events(bot.id,run.id,0);
  const approval = list?.events.find(e=>e.type==="approval");
  if (!approval || approval.type !== "approval") throw new Error("Missing approval");
  const approvePath = `${path}/${run.id}/approvals/${approval.approval.id}`;
  expect((await request(approvePath,"POST",{approved:true},"fixture-bob")).status).toBe(404);
  expect(await parsed(await request(approvePath,"POST",{approved:false}))).toMatchObject({status:"denied"});
  expect((await request(approvePath,"POST",{approved:true})).status).toBe(404);
  const final = await events(await request(`${path}/${run.id}/events`));
  expect(final.find(e=>e.type==="text")).toMatchObject({text:"Action denied; nothing was executed."});
});

test("English schedule request and UI toggle use the same native cron registry", async () => {
  const bot = await parsed<Bot>(await request("bots","POST",{name:"Schedules"}));
  const path = `bots/${bot.id}`;
  const run = await parsed<Run>(await request(path+"/runs","POST",{prompt:"Send me a morning brief every day at 9 AM India time."}));
  const reply = await events(await request(path+`/runs/${run.id}/events`));
  expect(reply.find(event=>event.type==="text")).toMatchObject({text:expect.stringContaining("09:00 AM")});
  const list = await parsed<Schedule[]>(await request(path+"/schedules"));
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({enabled:true,timezone:"Asia/Kolkata",cron:"0 9 * * *",prompt:"Send me a morning brief"});
  const schedulePath = path+`/schedules/${list[0].id}`;
  expect(await parsed(await request(schedulePath,"PATCH",{enabled:false}))).toMatchObject({enabled:false});
  expect(await parsed(await request(schedulePath,"PATCH",{enabled:true}))).toMatchObject({enabled:true});
  expect((await request(schedulePath,"PATCH",{timezone:"Not/AZone"})).status).toBe(400);
  expect((await request(schedulePath,"PATCH",{enabled:false},"fixture-bob")).status).toBe(404);
  expect((await request(schedulePath,"DELETE")).status).toBe(204);
});

test.runIf(process.env.LOOMY_TEST_NATIVE_CRON === "1")("native cron dispatches unattended and deduplicates in the run journal",async()=>{
  const bot=await parsed<Bot>(await request("bots","POST",{name:"Unattended"}));
  const path=`bots/${bot.id}`;
  const schedule=await parsed<Schedule>(await request(path+"/schedules","POST",{cron:"* * * * *",timezone:"Asia/Kolkata",prompt:"Unattended fixture"}));
  expect(schedule.nextRunAt).toBeTruthy();
  // No application/client action until after the authoritative next occurrence.
  const due=Date.parse(schedule.nextRunAt!);
  await wait(Math.max(0,due-Date.now())+1_000);
  let runs:Run[]=[];
  await expect.poll(async()=>{
    runs=await parsed<Run[]>(await request(path+"/runs"));
    return runs.filter(run=>run.status==="completed").length;
  },{timeout:5_000}).toBe(1);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({prompt:"Unattended fixture"});
  expect(await parsed<Schedule[]>(await request(path+"/schedules"))).toMatchObject([{lastRunId:runs[0].id}]);
  expect((await request(path+`/schedules/${schedule.id}`,"DELETE")).status).toBe(204);
},75_000);

test.runIf(process.env.LOOMY_TEST_LONG_RUN === "1")("a multi-minute run completes without an SSE subscriber", async () => {
  process.env.LOOMY_FIXTURE_STEP_MS = "62000";
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", {name:"Long unattended run"}));
    const path = `bots/${bot.id}/runs`;
    const start = Date.now();
    const run = await parsed<Run>(await request(path, "POST", {prompt:"Background fixture"}));
    expect(Date.now() - start).toBeLessThan(5000);
    // No polling, subscribing or application activity during the multi-minute turn.
    await wait(128_000);
    const all = await events(await request(`${path}/${run.id}/events`));
    expect(all.map(event=>event.type)).toEqual(["status","status","text","text","status"]);
    expect(all.at(-1)).toMatchObject({type:"status",status:"completed"});
    expect(all.filter(event=>event.type==="text").map(event=>event.text).join("")).toBe("I received your message: Background fixture");
    expect(await events(await request(`${path}/${run.id}/events`,"GET",undefined,"fixture-alice",all[1].id))).toEqual(all.slice(2));
  } finally { delete process.env.LOOMY_FIXTURE_STEP_MS; }
}, 160_000);

// Synthetic user and fixture tools only. A fallback draft alone cannot satisfy this model smoke test.
const workflowModel = process.env.LOOMY_SMOKE_WORKFLOW_MODEL;
test.runIf(workflowModel === "bedrock" || workflowModel === "sarvam")("live workflow model calls the builder with multiple apps", async () => {
  const runTurn = pi.runPiTurn;
  let calledBuilder = false;
  const observe = vi.spyOn(pi, "runPiTurn").mockImplementation(hooks => {
    const bridge = hooks.workflows!;
    return runTurn({ ...hooks, workflows: { ...bridge, async build(input) {
      calledBuilder = true;
      return bridge.build(input);
    } } });
  });
  process.env.LOOMY_MODEL_PROVIDER = workflowModel;
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Synthetic workflow check" }));
    const path = "bots/" + bot.id;
    const turn = await parsed<Run>(await request(path + "/runs", "POST", {
      prompt: "Make a workflow to read Gmail and Google Calendar at 8 AM UTC every weekday. Combine the results and post a summary to Slack channel C01234567.",
    }));
    const journal = await events(await request(path + "/runs/" + turn.id + "/events"));
    expect(journal.find(e => e.type === "error")?.code).toBeUndefined();
    expect(calledBuilder, "The live model never called workflow_build").toBe(true);
    expect(journal.at(-1)).toMatchObject({ status: "completed" });
    const saved = await parsed<WorkflowSnapshot[]>(await request(path + "/workflows"));
    expect(saved).toHaveLength(1);
    const { workflow, version } = saved[0];
    expect(workflow.status).toBe("draft");
    expect(version.cron).toBe("0 8 * * 1-5");
    expect(version.nodes.flatMap(n => n.capability ?? []).sort()).toEqual(["calendar.list", "gmail.read", "slack.message.post"]);
    expect(version.nodes.find(n => n.app === "slack")?.config.channel).toBe("C01234567");
    expect(version.nodes.filter(n => n.kind === "approval")).toHaveLength(1);
    expect(await parsed(await request(path + "/schedules"))).toEqual([]);
  } finally {
    observe.mockRestore();
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
  }
}, 180_000);

test.runIf(process.env.LOOMY_SMOKE_SARVAM === "1")("live Pi runtime streams a tiered schedule tool turn",async()=>{
  expect(process.env.SARVAM_API_KEY).toBeTruthy();
  process.env.LOOMY_MODEL_PROVIDER="sarvam";
  try {
    const bot=await parsed<Bot>(await request("bots","POST",{name:"Live gate",instructions:"Use the schedule tool only when explicitly requested."}));
    const path=`bots/${bot.id}`;
    const run=await parsed<Run>(await request(path+"/runs","POST",{
      prompt:"Please schedule a daily friendly good morning greeting for me at 9 AM Asia/Kolkata time."
    }));
    const all=await events(await request(path+`/runs/${run.id}/events`));
    expect(all.at(-1)).toMatchObject({type:"status",status:"completed"});
    expect(all.filter(event=>event.type==="text").length).toBeGreaterThan(0);
    const schedules=await parsed<Schedule[]>(await request(path+"/schedules"));
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({cron:"0 9 * * *",timezone:"Asia/Kolkata"});
    await request(path+`/schedules/${schedules[0].id}`,"DELETE");
    const second=await parsed<Run>(await request(path+"/runs","POST",{prompt:"Which timezone did I request in my previous message? Reply only with its name."}));
    const next=await events(await request(path+`/runs/${second.id}/events`));
    expect(next.at(-1)).toMatchObject({type:"status",status:"completed"});
    expect(next.filter(e=>e.type==="text").map(e=>e.text).join("")).toContain("Asia/Kolkata");
  } finally {process.env.LOOMY_MODEL_PROVIDER="fixture";}
},120_000);

async function pictures(count: number, prompt = "") {
  const data = await sharp({create:{width:256,height:256,channels:3,background:"#ff0000"}}).png().toBuffer();
  const form = new FormData();
  form.append("prompt",prompt);
  for (let i=0; i<count; i++) form.append("images",new Blob([new Uint8Array(data)],{type:"image/png"}),"sample.png");
  return form;
}

test("only a message from the same conversation can be quoted with an upload", async () => {
  const bot = await parsed<Bot>(await request("bots","POST",{name:"Replies"}));
  const other = await parsed<Bot>(await request("bots","POST",{name:"Other"}));
  const path = `bots/${bot.id}/runs`;
  const source = await parsed<Run>(await request(path, "POST", {prompt:"Original"}));
  const replyTo = { runId:source.id };
  expect((await request(`bots/${other.id}/runs`, "POST", {prompt:"Reply", replyTo})).status).toBe(404);
  expect((await request(path, "POST", {prompt:"Reply", replyTo:{...replyTo, text:"Spoof"}})).status).toBe(400);
  const upload = await pictures(1);
  upload.append("replyTo", JSON.stringify(replyTo));
  const reply = await parsed<Run>(await request(path, "POST", upload));
  expect(reply.replyTo).toEqual({ ...replyTo, text:"Original" });
  expect(reply.imageIds).toHaveLength(1);
});

test.runIf(process.env.LOOMY_SMOKE_SARVAM === "1")("live reply refers to the selected earlier message", async () => {
  process.env.LOOMY_MODEL_PROVIDER = "sarvam";
  try {
    const bot = await parsed<Bot>(await request("bots","POST",{name:"Reply smoke"}));
    const path = `bots/${bot.id}/runs`;
    async function turn(prompt: string, replyTo?: ReplyTarget) {
      const run = await parsed<Run>(await request(path,"POST",{prompt, replyTo}));
      const journal = await events(await request(`${path}/${run.id}/events`));
      expect(journal.at(-1)).toMatchObject({type:"status", status:"completed"});
      return {run, text:journal.filter(e => e.type === "text").map(e => e.text).join("")};
    }
    const first = await turn("My color is saffron. Reply only OK.");
    await turn("My color is now blue. Reply only OK.");
    const reply = await turn("What color was in the quoted message? Reply with one word.", {runId:first.run.id});
    expect(reply.text).toMatch(/saffron/i);
  } finally { process.env.LOOMY_MODEL_PROVIDER = "fixture"; }
}, 120_000);

test("image-only runs keep ten private images and reject invalid uploads",async()=>{
  const bot=await parsed<Bot>(await request("bots","POST",{name:"Pictures"}));
  const path="bots/"+bot.id;
  const run=await parsed<Run>(await request(path+"/runs","POST",await pictures(10)));
  expect(run.imageIds).toHaveLength(10);
  const image=path+"/images/"+run.imageIds![0];
  expect((await request(image)).headers.get("content-type")).toBe("image/jpeg");
  expect((await request(image,"GET",undefined,"fixture-bob")).status).toBe(404);
  expect((await request(image.replace(bot.id,"other"))).status).toBe(404);
  expect((await request(path+"/runs","POST",await pictures(11))).status).toBe(400);
  for (const [size,status] of [[50,400],[5*1024*1024+1,413]]) {
    const bad = new FormData();
    bad.append("images",new Blob([new Uint8Array(size)],{type:"image/png"}),"bad.png");
    expect((await request(path+"/runs","POST",bad)).status).toBe(status);
  }
  expect(await parsed<Run[]>(await request(path+"/runs"))).toMatchObject([{prompt:"",imageIds:run.imageIds}]);
});

test.runIf(process.env.LOOMY_SMOKE_SARVAM === "1")("Flash reads an image after reopening the conversation",async()=>{
  process.env.LOOMY_MODEL_PROVIDER="sarvam";
  try {
    const bot=await parsed<Bot>(await request("bots","POST",{name:"Vision"}));
    const path="bots/"+bot.id+"/runs";
    for (const [body,expected] of [
      [await pictures(10,"Reply only with OK. Do not describe these images."), /^ok[.!]?$/i],
      [{prompt:"What color were the images? Reply with a single English word."}, /^red[.!]?$/i],
      [await pictures(1), /\S/],
    ] as const) {
      const run=await parsed<Run>(await request(path,"POST",body));
      const all=await events(await request(path+"/"+run.id+"/events"));
      expect(all.at(-1)).toMatchObject({type:"status",status:"completed"});
      expect(all.filter(e=>e.type==="text").map(e=>e.text).join("").trim()).toMatch(expected);
    }
  } finally {process.env.LOOMY_MODEL_PROVIDER="fixture";}
},120_000);

test("usage requires authentication and starts empty on fixture accounts", async () => {
  expect((await request("usage", "GET", undefined, "invalid")).status).toBe(401);
  expect(await parsed(await request("usage", "GET", undefined, "fixture-bob"))).toMatchObject({percent:0, bots:[], nextRecovery:null});
});

test.runIf(process.env.LOOMY_USAGE_SMOKE === "1")("live usage is isolated and blocks another bot at the limit", async () => {
  process.env.LOOMY_MODEL_PROVIDER = "sarvam";
  const priorLimit = process.env.LOOMY_WEEKLY_TOKEN_LIMIT;
  process.env.LOOMY_WEEKLY_TOKEN_LIMIT = "1";
  const bob = (path: string, method = "GET", body?: unknown) => request(path, method, body, "fixture-bob");
  async function turn(name: string) {
    const bot = await parsed<Bot>(await bob("bots", "POST", {name}));
    const path = `bots/${bot.id}/runs`;
    const run = await parsed<Run>(await bob(path, "POST", {prompt:"Say hello in one word."}));
    return events(await bob(`${path}/${run.id}/events`));
  }
  // Fail observation and the first repair read. The answer must still arrive once.
  const createMeter = metering.usageMeter;
  const observe = vi.fn((_receipt: {id:string}) => { throw new Error("simulated receipt failure"); });
  const meterSpy = vi.spyOn(metering, "usageMeter").mockImplementationOnce((...args) => ({
    ...createMeter(...args), record:observe,
  }));
  const repair = vi.spyOn(pi, "recoverUsage").mockRejectedValueOnce(new Error("simulated read failure"));
  try {
    const alice = await parsed<PlanUsage>(await request("usage"));
    const first = await turn("First");
    expect(first.at(-1)).toMatchObject({status:"completed"});
    expect(first.some(event => event.type === "text" && event.text.trim())).toBe(true);
    await expect.poll(async () => (await parsed<PlanUsage>(await bob("usage"))).percent, {timeout:10_000}).toBe(100);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(repair).toHaveBeenCalledTimes(2);
    const usage = await parsed<PlanUsage>(await bob("usage"));
    expect(usage).toMatchObject({percent:100, bots:[{name:"First", percent:100}]});
    expect(JSON.stringify(usage)).not.toMatch(/"(input|output|limit|tokens)":/);
    const actor = client.owner.getOrCreate(["fixture-bob"]);
    const raw = await actor.usage();
    const [restored] = await repair.mock.results[1].value;
    expect(restored.id).toBe(observe.mock.calls[0][0].id);
    expect(raw.input).toBeGreaterThan(0);
    expect(raw.output).toBeGreaterThan(0);
    expect(await parsed(await request("usage"))).toMatchObject({percent:alice.percent});
    expect(await turn("Second")).toContainEqual(expect.objectContaining({type:"error", message:expect.stringContaining("weekly allowance")}));
    expect(await actor.usage()).toMatchObject({input:raw.input, output:raw.output});
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    meterSpy.mockRestore();
    repair.mockRestore();
    if (priorLimit === undefined) delete process.env.LOOMY_WEEKLY_TOKEN_LIMIT;
    else process.env.LOOMY_WEEKLY_TOKEN_LIMIT = priorLimit;
  }
}, 90_000);

async function waitingQuestion(bot: Bot, prompt: string) {
  const run = await parsed<Run>(await request(`bots/${bot.id}/runs`, "POST", { prompt }));
  const actor = client.owner.getOrCreate(["fixture-alice"]);
  const journal = () => actor.events(bot.id, run.id, 0);
  await expect.poll(async () => (await journal())?.run.status, {timeout: 45000}).toBe("waiting");
  const event = (await journal())?.events.find(e => e.type === "question");
  if (event?.type !== "question") throw new Error("Missing question");
  const path = `bots/${bot.id}/runs/${run.id}`;
  return { path, question: event.question, url: path + "/questions/" + event.question.id };
}

test("only the owner can answer once, and a cancelled question stays closed", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", {name:"Questions"}));
  const { path, url } = await waitingQuestion(bot, "/ask Continue?");
  const yes = { choices: ["Yes"] };
  expect((await request(url, "POST", yes, "fixture-bob")).status).toBe(404);
  expect((await request(url, "POST", { approved:true })).status).toBe(400);
  for (const choices of [[], ["Yes", "No"], ["Other"]]) {
    expect((await request(url, "POST", { choices })).status).toBe(404);
  }
  expect((await request(url, "POST", yes)).ok).toBe(true);
  expect((await request(url, "POST", yes)).status).toBe(404);
  const all = await events(await request(path + "/events"));
  expect(all.filter(e => e.type === "answer")).toHaveLength(1);
  expect(all.at(-1)).toMatchObject({type:"status", status:"completed"});
  const second = await waitingQuestion(bot, "/ask Continue?");
  expect((await request(second.path + "/cancel", "POST")).ok).toBe(true);
  expect((await request(second.url, "POST", yes)).status).toBe(404);
}, 15000);

test.runIf(process.env.LOOMY_SMOKE_SARVAM === "1")("live question resumes a parked Pi tool", async () => {
  process.env.LOOMY_MODEL_PROVIDER = "sarvam";
  const createMeter = metering.usageMeter;
  let reported = 0;
  const spy = vi.spyOn(metering, "usageMeter").mockImplementation((...args) => {
    const meter = createMeter(...args);
    const record = meter.record;
    meter.record = receipt => {
      reported += receipt.input + receipt.output;
      record(receipt);
    };
    return meter;
  });
  try {
    const bot = await parsed<Bot>(await request("bots","POST",{name:"Question smoke"}));
    const actor = client.owner.getOrCreate(["fixture-alice"]);
    const charged = async () => (await actor.usage()).bots.find(row => row.id === bot.id)?.tokens;
    const { path, url, question } = await waitingQuestion(bot,
      "Use ask_user_question to ask if I want a summary with Yes and No choices. After I answer, repeat my answer exactly.");
    expect(question.options).toEqual(["Yes", "No"]);
    const beforeAnswer = reported;
    expect(beforeAnswer).toBeGreaterThan(0);
    expect(await charged()).toBe(beforeAnswer);
    expect((await request(url, "POST", {choices:[], custom:"violet42"})).ok).toBe(true);
    const all = await events(await request(path + "/events"));
    expect(all.at(-1)).toMatchObject({type:"status", status:"completed"});
    expect(all.filter(e => e.type === "text").map(e => e.text).join("")).toContain("violet42");
    expect(reported).toBeGreaterThan(beforeAnswer);
    expect(await charged()).toBe(reported);
  } finally {
    spy.mockRestore();
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
  }
}, 90000);

test("dictation charges only the owning bot before send and respects the weekly limit", async () => {
  const bot = await parsed<Bot>(await request("bots","POST",{name:"Voice"}));
  const path = "bots/" + bot.id + "/dictate";
  const form = new FormData();
  form.set("audio", new Blob(["fixture"], {type:"audio/webm"}), "clip");
  expect((await request(path,"POST",form,"invalid")).status).toBe(401);
  expect((await request(path,"POST",form,"fixture-bob")).status).toBe(404);
  expect((await request(path,"POST",new FormData())).status).toBe(400);
  const actor = client.owner.getOrCreate(["fixture-alice"]);
  const before = await actor.usage();
  vi.stubEnv("LOOMY_WEEKLY_TOKEN_LIMIT", String(before.input + before.output + 1));
  try {
    expect(await parsed(await request(path,"POST",form))).toEqual({text:"Check my calendar"});
    expect((await request(path,"POST",form)).status).toBe(429);
    expect((await actor.usage()).bots.find(row => row.id === bot.id)?.tokens).toBe(1235);
    expect(await actor.runs(bot.id)).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
});

test("Rivet retries a background push without a client or another bot turn", async () => {
  const { generateVAPIDKeys, sendNotification } = await import("web-push");
  const keys = generateVAPIDKeys();
  vi.stubEnv("LOOMY_VAPID_PRIVATE_KEY", keys.privateKey);
  const endpoint = "https://web.push.apple.com/test";
  const subscription = { endpoint, keys: { auth: Buffer.alloc(16).toString("base64url"), p256dh: keys.publicKey } };
  const send = vi.mocked(sendNotification);
  send.mockRejectedValueOnce({statusCode:503}).mockResolvedValue({statusCode:201, headers:{}, body:""});
  try {
    // Isolate under fixture-bob so earlier fixture-alice runs cannot trigger a stale push debounce.
    const pushOwner = "fixture-bob";
    expect(await parsed(await request("push", "GET", undefined, pushOwner))).toEqual({publicKey:keys.publicKey});
    expect((await request("push","POST",{...subscription, endpoint:"https://localhost/test"},pushOwner)).status).toBe(400);
    expect((await request("push","POST",subscription,pushOwner)).status).toBe(204);
    expect(await parsed(await request("push/status","POST",{endpoint},"fixture-alice"))).toEqual({subscribed:false});
    expect((await request("push","DELETE",{endpoint},"fixture-alice")).status).toBe(204);
    const bot = await parsed<Bot>(await request("bots","POST",{name:"Notify"},pushOwner));
    const path = "bots/"+bot.id+"/runs";
    const run = await parsed<Run>(await request(path,"POST",{prompt:"private message"},pushOwner));
    await expect.poll(() => send.mock.calls.length, {timeout:22_000}).toBe(2);
    expect(send.mock.calls[0][1]).toEqual(send.mock.calls[1][1]);
    expect(send.mock.calls[0][1]).not.toContain("private message");
    expect(await parsed(await request(path, "GET", undefined, pushOwner))).toEqual([{...run, status:"completed"}]);
  } finally {
    await request("push","DELETE",{endpoint},"fixture-bob");
    vi.unstubAllEnvs();
    send.mockReset();
  }
}, 30_000);

test("a failed turn reports a safe category and releases the next queued turn", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "Queue recovery", instructions: "" }));
  const path = `bots/${bot.id}/runs`;
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  try {
    const first = await parsed<Run>(await request(path, "POST", { prompt: "Fail under wrong harness" }));
    const second = await parsed<Run>(await request(path, "POST", { prompt: "Queued behind failure" }));
    const firstEvents = await events(await request(`${path}/${first.id}/events`));
    expect(firstEvents.find(event => event.type === "error")).toMatchObject({ type: "error", code: "provider_error" });
    expect(firstEvents.at(-1)).toMatchObject({ type: "status", status: "failed" });
    const secondEvents = await events(await request(`${path}/${second.id}/events`));
    expect(secondEvents.at(-1)).toMatchObject({ type: "status", status: "failed" });
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
  }
  const recovered = await parsed<Run>(await request(path, "POST", { prompt: "Recovered" }));
  const recoveredEvents = await events(await request(`${path}/${recovered.id}/events`));
  expect(recoveredEvents.at(-1)).toMatchObject({ type: "status", status: "completed" });
  expect(recoveredEvents.filter(event => event.type === "text").map(event => event.text).join("")).toBe("I received your message: Recovered");
});

test("queued turns wait behind approval, cancel releases the queue, and quota blocks then recovers", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "B4 queue", instructions: "" }));
  const path = `bots/${bot.id}/runs`;
  const waiting = await parsed<Run>(await request(path, "POST", { prompt: "/approve Hold queue" }));
  const queued = await parsed<Run>(await request(path, "POST", { prompt: "Run after denial" }));
  const alice = client.owner.getOrCreate(["fixture-alice"]);
  await expect.poll(async () => (await alice.events(bot.id, waiting.id, 0))?.run.status, { timeout: 5000 }).toBe("waiting");
  expect((await alice.events(bot.id, queued.id, 0))?.run.status).toBe("queued");

  // Cross-owner SSE and JSON snapshot reads both stay 404.
  expect((await request(`${path}/${waiting.id}/events`, "GET", undefined, "fixture-bob")).status).toBe(404);
  expect((await request(`${path}/${waiting.id}/events?format=json`, "GET", undefined, "fixture-bob")).status).toBe(404);

  const approvalEvent = (await alice.events(bot.id, waiting.id, 0))?.events.find(event => event.type === "approval");
  if (!approvalEvent || approvalEvent.type !== "approval") throw new Error("Missing approval event");
  expect(await parsed(await request(`${path}/${waiting.id}/approvals/${approvalEvent.approval.id}`, "POST", { approved: false }))).toMatchObject({ status: "denied" });
  const afterQueue = await events(await request(`${path}/${queued.id}/events`));
  expect(afterQueue.at(-1)).toMatchObject({ type: "status", status: "completed" });
  expect(afterQueue.filter(event => event.type === "text").map(event => event.text).join("")).toBe("I received your message: Run after denial");

  // Cancel stops a turn and lets the next turn succeed.
  const cancelledRun = await parsed<Run>(await request(path, "POST", { prompt: "/approve Cancel me" }));
  await expect.poll(async () => (await alice.events(bot.id, cancelledRun.id, 0))?.run.status, { timeout: 5000 }).toBe("waiting");
  expect((await request(`${path}/${cancelledRun.id}/cancel`, "POST")).ok).toBe(true);
  const afterCancel = await parsed<Run>(await request(path, "POST", { prompt: "After cancel" }));
  expect((await events(await request(`${path}/${afterCancel.id}/events`))).at(-1)).toMatchObject({ type: "status", status: "completed" });

  // Quota exhaustion (limit 0) rejects dictation cleanly and recovers when allowance is restored.
  await alice.setAllowance(0);
  const form = new FormData();
  form.set("audio", new Blob(["fixture"], { type: "audio/webm" }), "clip");
  const blocked = await request(`bots/${bot.id}/dictate`, "POST", form);
  expect(blocked.status).toBe(429);
  expect(await blocked.json()).toMatchObject({ error: expect.stringContaining("active plan") });
  await alice.setAllowance(null);
  const okForm = new FormData();
  okForm.set("audio", new Blob(["fixture"], { type: "audio/webm" }), "clip");
  expect((await request(`bots/${bot.id}/dictate`, "POST", okForm)).status).toBe(200);
});

test("D2/D4/D5: chat creates and updates validated workflows with cross-owner 404 and 409 version check", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "Workflow bot", instructions: "" }));
  const path = `bots/${bot.id}`;
  const run1 = await parsed<Run>(await request(`${path}/runs`, "POST", {
    prompt: "Every weekday at 9 AM Asia/Kolkata, get today's Calendar meetings, find related files in Drive, summarize them, and ask me before posting to Slack.",
  }));
  const ev1 = await events(await request(`${path}/runs/${run1.id}/events`));
  const wfEvent = ev1.find(e => e.type === "workflow");
  expect(wfEvent?.type).toBe("workflow");
  if (wfEvent?.type !== "workflow") throw new Error("Missing workflow event");
  const wfId = wfEvent.workflow.workflow.id;
  expect(wfEvent.workflow.workflow.currentVersion).toBe(1);

  // A workflow created outside this conversation does not change which card "this" refers to.
  const { name, cron, timezone, nodes, edges } = wfEvent.workflow.version;
  const other = await parsed<WorkflowSnapshot>(await request(path + "/workflows", "POST", {
    name: name + " copy", cron, timezone, nodes, edges,
  }));
  const run2 = await parsed<Run>(await request(`${path}/runs`, "POST", { prompt: "move this to 10 AM" }));
  const ev2 = await events(await request(`${path}/runs/${run2.id}/events`));
  const wfEvent2 = ev2.find(e => e.type === "workflow");
  if (wfEvent2?.type !== "workflow") throw new Error("Missing updated workflow event");
  expect(wfEvent2.workflow.workflow.id).toBe(wfId);
  expect((await parsed<WorkflowSnapshot>(await request(path + "/workflows/" + other.workflow.id))).workflow.currentVersion).toBe(1);
  expect(wfEvent2.workflow.workflow.currentVersion).toBe(2);
  expect(wfEvent2.workflow.version.cron).toBe("0 10 * * 1-5");

  // Second owner cannot inspect, edit, or execute Alice's workflow.
  expect((await request(`${path}/workflows`, "GET", undefined, "fixture-bob")).status).toBe(404);
  expect((await request(`${path}/workflows/${wfId}`, "GET", undefined, "fixture-bob")).status).toBe(404);
  expect((await request(`${path}/workflows/${wfId}/run`, "POST", undefined, "fixture-bob")).status).toBe(404);

  // Stale expectedVersion returns 409.
  const stalePatch = await request(`${path}/workflows/${wfId}`, "PATCH", {
    expectedVersion: 1,
    name: wfEvent2.workflow.version.name,
    nodes: wfEvent2.workflow.version.nodes,
    edges: wfEvent2.workflow.version.edges,
  });
  expect(stalePatch.status).toBe(409);

  // Pause & list.
  expect((await parsed<{ workflow: { status: string } }>(await request(`${path}/workflows/${wfId}/pause`, "POST"))).workflow.status).toBe("paused");

  // F01: HTTP POST rejects an ungated direct trigger -> Slack write with 400.
  const ungated = await request(`${path}/workflows`, "POST", {
    name: "Ungated HTTP",
    nodes: [
      { id: "t", kind: "trigger", label: "Start", config: {} },
      { id: "s", kind: "action", label: "Slack post", app: "slack", capability: "slack.message.post", config: { channel: "C01234ABC", text: "Hi" } },
    ],
    edges: [{ id: "e1", from: "t", fromOutput: "tick", to: "s", toInput: "content" }],
  });
  expect(ungated.status).toBe(400);
});

test("F03: activating, updating, pausing, resuming, and archiving workflows manage one real native schedule", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "F03 Scheduler", instructions: "" }));
  const path = `bots/${bot.id}`;
  // Connect required apps through the normal HTTP route.
  for (const app of ["google-calendar", "google-drive", "slack"]) {
    await parsed(await request("connections/connect", "POST", { app }));
  }
  const draft = await parsed<{ workflow: { id: string; status: string; currentVersion: number }; version: { name: string; cron?: string; timezone?: string; nodes: unknown[]; edges: unknown[] } }>(
    await request(`${path}/workflows`, "POST", {
      name: "Weekday brief",
      cron: "0 9 * * 1-5",
      timezone: "Asia/Kolkata",
      nodes: [
        { id: "trigger", kind: "trigger", label: "Weekdays 9 AM IST", config: { cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" } },
        { id: "calendar", kind: "action", label: "Calendar", app: "google-calendar", capability: "calendar.list", config: {} },
        { id: "drive", kind: "action", label: "Drive", app: "google-drive", capability: "drive.search", config: { query: "roadmap" } },
        { id: "summary", kind: "summarize", label: "Summary", config: {} },
        { id: "approval", kind: "approval", label: "Approval", config: {} },
        { id: "slack", kind: "action", label: "Slack post", app: "slack", capability: "slack.message.post", config: { channel: "C01234ABC" } },
      ],
      edges: [
        { id: "e1", from: "trigger", fromOutput: "tick", to: "calendar", toInput: "trigger" },
        { id: "e2", from: "trigger", fromOutput: "tick", to: "drive", toInput: "trigger" },
        { id: "e3", from: "calendar", fromOutput: "events", to: "summary", toInput: "meetings" },
        { id: "e4", from: "drive", fromOutput: "files", to: "summary", toInput: "files" },
        { id: "e5", from: "summary", fromOutput: "text", to: "approval", toInput: "preview" },
        { id: "e6", from: "approval", fromOutput: "approved", to: "slack", toInput: "content" },
      ],
    }),
  );
  // Draft stays unscheduled.
  expect(await parsed<Schedule[]>(await request(`${path}/schedules`))).toHaveLength(0);

  // Activating registers exactly one enabled native cron schedule pinned to v1.
  await parsed(await request(`${path}/workflows/${draft.workflow.id}/resume`, "POST"));
  const activeSchedules = await parsed<Schedule[]>(await request(`${path}/schedules`));
  expect(activeSchedules).toHaveLength(1);
  expect(activeSchedules[0]).toMatchObject({
    enabled: true, cron: "0 9 * * 1-5", timezone: "Asia/Kolkata",
    workflowId: draft.workflow.id, workflowVersion: 1,
  });
  expect(activeSchedules[0].nextRunAt).toBeTruthy();

  // Updating cron/timezone while active updates the single schedule to v2.
  await parsed(await request(`${path}/workflows/${draft.workflow.id}`, "PATCH", {
    expectedVersion: 1,
    name: draft.version.name,
    cron: "0 10 * * 1-5",
    timezone: "UTC",
    nodes: draft.version.nodes,
    edges: draft.version.edges,
  }));
  const link = { prompt: "Scheduled brief", cron: "0 10 * * 1-5", timezone: "UTC", workflowId: draft.workflow.id };
  for (const payload of [link, { ...link, workflowVersion: 99 }, { ...link, workflowVersion: 2 }, { ...link, workflowId: "missing", workflowVersion: 1 }]) {
    expect((await request(`${path}/schedules`, "POST", payload)).status).toBe(409);
  }
  const updatedSchedules = await parsed<Schedule[]>(await request(`${path}/schedules`));
  expect((await request(`${path}/schedules/${updatedSchedules[0].id}`, "PATCH", { workflowVersion: 99 })).status).toBe(409);
  expect(updatedSchedules).toHaveLength(1);
  expect(updatedSchedules[0]).toMatchObject({
    enabled: true, cron: "0 10 * * 1-5", timezone: "UTC", workflowVersion: 2,
  });

  // Pause disables schedule; resume re-enables same single schedule; archive disables it permanently.
  await parsed(await request(`${path}/workflows/${draft.workflow.id}/pause`, "POST"));
  expect((await parsed<Schedule[]>(await request(`${path}/schedules`)))[0].enabled).toBe(false);
  await parsed(await request(`${path}/workflows/${draft.workflow.id}/resume`, "POST"));
  const resumed = await parsed<Schedule[]>(await request(`${path}/schedules`));
  expect(resumed).toHaveLength(1);
  expect(resumed[0].enabled).toBe(true);

  // Revoking a required app pauses the workflow and disables its native schedule.
  const slackConns = await parsed<{ id: string; app: string }[]>(await request("connections?app=slack"));
  await parsed(await request(`connections/${slackConns[0].id}/revoke`, "POST"));
  expect((await parsed<{ workflow: { status: string } }>(await request(`${path}/workflows/${draft.workflow.id}`))).workflow.status).toBe("paused");
  expect((await parsed<Schedule[]>(await request(`${path}/schedules`)))[0].enabled).toBe(false);

  // Cannot reactivate while Slack is revoked (409).
  expect((await request(`${path}/workflows/${draft.workflow.id}/resume`, "POST")).status).toBe(409);

  // Archive disables permanently.
  await parsed(await request(`${path}/workflows/${draft.workflow.id}/archive`, "POST"));
  expect((await parsed<Schedule[]>(await request(`${path}/schedules`)))[0].enabled).toBe(false);

  // Active creation with a missing connection fails 409 without persisting state.
  const before = await parsed<unknown[]>(await request(`${path}/workflows`));
  const badCreate = await request(`${path}/workflows`, "POST", {
    name: "Unconnected active",
    status: "active",
    cron: "0 9 * * *",
    timezone: "UTC",
    nodes: [
      { id: "trigger", kind: "trigger", label: "Daily", config: { cron: "0 9 * * *", timezone: "UTC" } },
      { id: "notion", kind: "action", label: "Search", app: "notion", capability: "notion.pages.search", config: { query: "roadmap" } },
    ],
    edges: [{ id: "e1", from: "trigger", fromOutput: "tick", to: "notion", toInput: "trigger" }],
  });
  expect(badCreate.status).toBe(409);
  expect(await parsed<unknown[]>(await request(`${path}/workflows`))).toHaveLength(before.length);
});

test("F04/B1: ordinary chat turn succeeds when connector status refresh fails and preserves history/stream parity", async () => {
  process.env.LOOMY_MODEL_PROVIDER = "sarvam";
  const listSpy = vi.spyOn(ConnectionService.prototype, "list").mockRejectedValue(new ProviderError(503, "Composio unavailable"));
  const piSpy = vi.spyOn(pi, "runPiTurn").mockImplementation(async (hooks) => {
    await hooks.append("Ordinary reply works.");
    return "completed";
  });
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "F04 Isolation", instructions: "" }));
    const path = `bots/${bot.id}/runs`;
    const traces: { kind: string; status: number; durationMs: number; cursor: number; textLength: number }[] = [];
    for (const [kind, prompt] of [["fresh", "Hello fresh bot"], ["existing", "Hello existing bot"]] as const) {
      const started = Date.now();
      const post = await request(path, "POST", { prompt });
      expect(post.status).toBe(202);
      const run = await post.json() as Run;
      const ev = await events(await request(`${path}/${run.id}/events`));
      expect(ev.at(-1)).toMatchObject({ type: "status", status: "completed" });
      const text = ev.filter(e => e.type === "text").map(e => e.text).join("");
      expect(text).toBe("Ordinary reply works.");
      const history = await parsed<{ runs: (Run & { events?: RunEvent[] })[] }>(await request(`bots/${bot.id}/history`));
      const histText = (history.runs.find(r => r.id === run.id)?.events ?? []).filter(e => e.type === "text").map(e => e.type === "text" ? e.text : "").join("");
      expect(histText).toBe(text);
      traces.push({ kind, status: post.status, durationMs: Date.now() - started, cursor: ev.length, textLength: text.length });
    }
    expect(piSpy).toHaveBeenCalledTimes(2);
    expect(listSpy).not.toHaveBeenCalled();
    expect(traces.every(t => t.textLength === "Ordinary reply works.".length && t.cursor >= 2)).toBe(true);
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    listSpy.mockRestore();
    piSpy.mockRestore();
  }
});

test("F08: run endpoint pins the requested version and rejects nonexistent versions", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "F08 Pinning", instructions: "" }));
  const path = `bots/${bot.id}`;
  await parsed(await request("connections/connect", "POST", { app: "google-calendar" }));
  const v1 = await parsed<{ workflow: { id: string }; version: { version: number; name: string; nodes: unknown[]; edges: unknown[] } }>(
    await request(`${path}/workflows`, "POST", {
      name: "Pinned check",
      cron: "0 9 * * 1-5",
      timezone: "Asia/Kolkata",
      nodes: [
        { id: "trigger", kind: "trigger", label: "Weekdays 9 AM", config: { cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" } },
        { id: "calendar", kind: "action", label: "Calendar", app: "google-calendar", capability: "calendar.list", config: {} },
      ],
      edges: [{ id: "e1", from: "trigger", fromOutput: "tick", to: "calendar", toInput: "trigger" }],
    }),
  );
  await parsed(await request(`${path}/workflows/${v1.workflow.id}`, "PATCH", {
    expectedVersion: 1,
    name: "Pinned check",
    cron: "0 10 * * 1-5",
    timezone: "UTC",
    nodes: v1.version.nodes,
    edges: v1.version.edges,
  }));

  // Pinning a historical version must never bypass authentication or ownership.
  const runPath = `${path}/workflows/${v1.workflow.id}/run`;
  const unsigned = await handler(new Request("http://localhost/api/loomy/" + runPath, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: 1 }),
  }));
  expect(unsigned.status).toBe(401);
  expect((await request(runPath, "POST", { version: 1 }, "fixture-bob")).status).toBe(404);
  expect(await parsed(await request(`${path}/runs`))).toEqual([]);

  // Nonexistent version must be rejected instead of falling back to v2.
  const badVersion = await request(`${path}/workflows/${v1.workflow.id}/run`, "POST", { version: 99 });
  expect(badVersion.status).toBe(404);

  // Explicit { version: 1 } must execute v1, not latest v2.
  const run = await parsed<Run>(await request(`${path}/workflows/${v1.workflow.id}/run`, "POST", { version: 1 }));
  expect(run.prompt).toContain("(v1)");
  const ev = await events(await request(`${path}/runs/${run.id}/events`));
  expect(ev.at(-1)).toMatchObject({ type: "status", status: "completed" });
  const wfEvent = ev.find((e) => e.type === "workflow");
  expect(wfEvent?.type).toBe("workflow");
  if (wfEvent?.type === "workflow") {
    expect(wfEvent.workflow.version.version).toBe(1);
    expect(wfEvent.workflow.latestRun?.version).toBe(1);
  }

  // A pinned version still requires current authorization for every app.
  const calendars = await parsed<{ id: string; status: string }[]>(await request("connections?app=google-calendar"));
  for (const account of calendars.filter(item => item.status === "connected")) {
    await parsed(await request(`connections/${account.id}/revoke`, "POST"));
  }
  const revoked = await parsed<Run>(await request(runPath, "POST", { version: 1 }));
  const journal = await events(await request(`${path}/runs/${revoked.id}/events`));
  expect(journal.at(-1)).toMatchObject({ type: "status", status: "failed" });
  expect(journal).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringMatching(/connect google-calendar/i) }));
  expect(journal.some(event => event.type === "approval")).toBe(false);
});

test("F01: chat edit invalidates pending approval across both chat and workflow approval routes", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "F01 Chat Edit", instructions: "" }));
  const path = `bots/${bot.id}`;
  for (const app of ["google-calendar", "google-drive", "slack", "notion"]) {
    await parsed(await request("connections/connect", "POST", { app }));
  }
  const createRun = await parsed<Run>(await request(`${path}/runs`, "POST", {
    prompt: 'Every weekday at 9 AM Asia/Kolkata, get today\'s Calendar meetings, find "meeting notes" files in Drive, summarize them, and ask me before posting to Slack C01234AAA.',
  }));
  const createEv = await events(await request(`${path}/runs/${createRun.id}/events`));
  const wfEv = createEv.find((e) => e.type === "workflow");
  if (wfEv?.type !== "workflow") throw new Error("Missing workflow event");
  const wfId = wfEv.workflow.workflow.id;

  const wfRun1Host = await parsed<Run>(await request(`${path}/workflows/${wfId}/run`, "POST", { version: 1 }));
  const alice = client.owner.getOrCreate(["fixture-alice"]);
  await expect.poll(async () => (await alice.events(bot.id, wfRun1Host.id, 0))?.run.status, { timeout: 5000 }).toBe("waiting");
  const snap1 = await alice.getWorkflow(bot.id, wfId, 1);
  const approvalEv = (await alice.events(bot.id, wfRun1Host.id, 0))?.events.find((e) => e.type === "approval");
  if (approvalEv?.type !== "approval" || !snap1?.latestRun) throw new Error("Missing approval or workflow run");

  // Queue two unrelated follow-ups before the chat edit; their relative order must be preserved.
  const queuedFollowUp1 = await parsed<Run>(await request(`${path}/runs`, "POST", { prompt: "Queued follow-up 1" }));
  const queuedFollowUp2 = await parsed<Run>(await request(`${path}/runs`, "POST", { prompt: "Queued follow-up 2" }));
  await wait(150);
  expect((await alice.events(bot.id, queuedFollowUp1.id, 0))?.run.status).toBe("queued");
  expect((await alice.events(bot.id, queuedFollowUp2.id, 0))?.run.status).toBe("queued");

  // Genuine chat edit while v1 approval is pending must supersede v1 immediately without PATCH.
  const chatEdit = await parsed<Run>(await request(`${path}/runs`, "POST", { prompt: "replace Slack with a Notion page demo-page-9" }));
  await expect.poll(async () => (await alice.events(bot.id, chatEdit.id, 0))?.run.status, { timeout: 5000 }).toBe("completed");
  const chatEv = await events(await request(`${path}/runs/${chatEdit.id}/events`));
  expect(chatEv.at(-1)).toMatchObject({ type: "status", status: "completed" });
  expect((await alice.getWorkflow(bot.id, wfId))?.workflow.currentVersion).toBe(2);

  // Old v1 approval is already durably stale and rejected on BOTH decision routes.
  expect((await request(`${path}/runs/${wfRun1Host.id}/approvals/${approvalEv.approval.id}`, "POST", { approved: true })).status).toBe(404);
  expect((await request(`${path}/workflows/${wfId}/runs/${snap1.latestRun.id}/approvals/${approvalEv.approval.id}`, "POST", { approved: true })).status).toBe(404);
  const v1Journal = await alice.events(bot.id, wfRun1Host.id, 0);
  expect(v1Journal?.run.status).toBe("interrupted");
  const lastV1Approval = [...(v1Journal?.events ?? [])].reverse().find((e) => e.type === "approval");
  expect(lastV1Approval?.type === "approval" ? lastV1Approval.approval.status : "").toBe("stale");
  expect(v1Journal?.events.some((e) => e.type === "error" && /stale|updated to v2/i.test(e.message))).toBe(true);

  // Both unrelated queued messages proceed in their exact original FIFO order.
  await expect.poll(async () => (await alice.events(bot.id, queuedFollowUp1.id, 0))?.run.status, { timeout: 5000 }).toBe("completed");
  await expect.poll(async () => (await alice.events(bot.id, queuedFollowUp2.id, 0))?.run.status, { timeout: 5000 }).toBe("completed");
  const ev1 = (await alice.events(bot.id, queuedFollowUp1.id, 0))?.events.find((e) => e.type === "status" && e.status === "completed");
  const ev2 = (await alice.events(bot.id, queuedFollowUp2.id, 0))?.events.find((e) => e.type === "status" && e.status === "completed");
  expect(ev1 && ev2 && ev1.id < ev2.id).toBe(true);

  // A denied write must leave the synthetic destination empty.
  const reader = new ConnectionService(new FixtureStore(storage));
  const denied = await parsed<Run>(await request(`${path}/workflows/${wfId}/run`, "POST", { version: 2 }));
  await expect.poll(async () => (await alice.events(bot.id, denied.id, 0))?.run.status).toBe("waiting");
  const pending = (await alice.events(bot.id, denied.id, 0))?.events.find(e => e.type === "approval");
  if (pending?.type !== "approval") throw new Error("Missing denial gate");
  await parsed(await request(`${path}/runs/${denied.id}/approvals/${pending.approval.id}`, "POST", { approved: false }));
  const deniedGate = (await alice.getWorkflow(bot.id, wfId, 2))?.latestRun?.steps.find(step => step.nodeId === "approval");
  if (!deniedGate?.connectionId) throw new Error("Missing denied connection");
  const untouched = await reader.requireAccount("fixture-alice", deniedGate.connectionId);
  expect(untouched.notionBlocks ?? []).toEqual([]);

  // Running and concurrently double-approving v2 succeeds cleanly against Notion demo-page-9 once.
  const wfRun2Host = await parsed<Run>(await request(`${path}/workflows/${wfId}/run`, "POST", { version: 2 }));
  await expect.poll(async () => (await alice.events(bot.id, wfRun2Host.id, 0))?.run.status, { timeout: 5000 }).toBe("waiting");
  const v2Approval = (await alice.events(bot.id, wfRun2Host.id, 0))?.events.find((e) => e.type === "approval");
  if (v2Approval?.type !== "approval") throw new Error("Missing v2 approval");
  expect(v2Approval.approval.preview).toContain("demo-page-9");
  const doubleApprove = await Promise.all([
    request(`${path}/runs/${wfRun2Host.id}/approvals/${v2Approval.approval.id}`, "POST", { approved: true }),
    request(`${path}/runs/${wfRun2Host.id}/approvals/${v2Approval.approval.id}`, "POST", { approved: true }),
  ]);
  expect(doubleApprove.filter((res) => res.status === 200)).toHaveLength(1);
  expect(doubleApprove.filter((res) => res.status === 404)).toHaveLength(1);
  await expect.poll(async () => (await alice.events(bot.id, wfRun2Host.id, 0))?.run.status, { timeout: 5000 }).toBe("completed");

  // Reopen the synthetic destination independently of the workflow journal.
  const finished = await alice.getWorkflow(bot.id, wfId, 2);
  const gate = finished?.latestRun?.steps.find(step => step.nodeId === "approval");
  if (!gate?.connectionId) throw new Error("Missing Notion connection");
  const destination = await reader.requireAccount("fixture-alice", gate.connectionId);
  expect(gate.input).toMatchObject({ pageId: "demo-page-9", text: expect.stringContaining("Product roadmap sync") });
  expect(destination.notionBlocks).toEqual([gate.input]);
  await expect(reader.requireAccount("fixture-bob", gate.connectionId)).rejects.toMatchObject({ status: 404 });
});

test("pending approval expires, fails host, completes queued chat, and rejects late POST", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "Approval Timeout", instructions: "" }, "fixture-bob"));
  const path = `bots/${bot.id}`;
  for (const app of ["google-calendar", "google-drive", "notion"]) {
    await parsed(await request("connections/connect", "POST", { app }, "fixture-bob"));
  }
  const createRun = await parsed<Run>(await request(`${path}/runs`, "POST", {
    prompt: 'Every weekday at 9 AM Asia/Kolkata, get today\'s Calendar meetings, find "meeting notes" files in Drive, summarize them, and ask me before writing to Notion page demo-page-9.',
  }, "fixture-bob"));
  const createEv = await events(await request(`${path}/runs/${createRun.id}/events`, "GET", undefined, "fixture-bob"));
  const wfEv = createEv.find((e) => e.type === "workflow");
  if (wfEv?.type !== "workflow") throw new Error("Missing workflow event");
  const wfId = wfEv.workflow.workflow.id;

  const wfRunHost = await parsed<Run>(await request(`${path}/workflows/${wfId}/run`, "POST", { version: 1 }, "fixture-bob"));
  const bob = client.owner.getOrCreate(["fixture-bob"]);
  await expect.poll(async () => (await bob.events(bot.id, wfRunHost.id, 0))?.run.status, { timeout: 5000 }).toBe("waiting");
  const snap = await bob.getWorkflow(bot.id, wfId, 1);
  const approvalEv = (await bob.events(bot.id, wfRunHost.id, 0))?.events.find((e) => e.type === "approval");
  if (approvalEv?.type !== "approval" || !snap?.latestRun) throw new Error("Missing approval or workflow run");

  const queuedFollowUp = await parsed<Run>(await request(`${path}/runs`, "POST", { prompt: "Queued follow-up" }, "fixture-bob"));

  expect((await bob.events(bot.id, queuedFollowUp.id, 0))?.run.status).toBe("queued");

  // Simulate the scheduled wake after the 15-minute approval window.
  const realNow = Date.now.bind(Date);
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 16 * 60 * 1000);
  try {
    await bob.pump();
  } finally {
    nowSpy.mockRestore();
  }

  await expect.poll(async () => (await bob.events(bot.id, wfRunHost.id, 0))?.run.status, { timeout: 5000 }).toBe("failed");
  const hostJournal = await bob.events(bot.id, wfRunHost.id, 0);
  expect(hostJournal?.events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringMatching(/approval expired/i) }));
  const lastApproval = [...(hostJournal?.events ?? [])].reverse().find((e) => e.type === "approval");
  expect(lastApproval?.type === "approval" ? lastApproval.approval.status : "").toBe("stale");

  await expect.poll(async () => (await bob.events(bot.id, queuedFollowUp.id, 0))?.run.status, { timeout: 5000 }).toBe("completed");

  const lateRes = await request(`${path}/runs/${wfRunHost.id}/approvals/${approvalEv.approval.id}`, "POST", { approved: true }, "fixture-bob");
  expect(lateRes.status).toBe(404);

  const approvalGate = (await bob.getWorkflow(bot.id, wfId, 1))?.latestRun?.steps.find((step) => step.nodeId === "approval");
  if (!approvalGate?.connectionId) throw new Error("Missing approval connection");
  const reader = new ConnectionService(new FixtureStore(storage));
  const untouched = await reader.requireAccount("fixture-bob", approvalGate.connectionId);
  expect(untouched.notionBlocks ?? []).toEqual([]);
}, 15_000);

test("Bedrock chat routes every workflow message directly to the model with live app statuses and self-healing validation", async () => {
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  const seenStatuses: (Record<string, string> | undefined)[] = [];
  const toolResults: string[] = [];
  const model = vi.spyOn(pi, "runPiTurn").mockImplementation(async hooks => {
    seenStatuses.push(hooks.appStatuses);
    if (hooks.run.prompt.includes("How do GitHub issues work")) {
      await hooks.append("Ordinary chat");
      return "completed";
    }
    if (hooks.run.prompt.includes("Create a new workflow")) {
      // First attempt intentionally includes an invalid capability to confirm structured self-healing error.
      const bad = await hooks.workflows!.build({
        name: "Broken draft",
        nodes: [
          { id: "t", kind: "trigger", label: "Manual" },
          { id: "bad", kind: "action", capability: "foo.unknown" },
        ],
        edges: [{ from: "t", to: "bad" }],
      });
      toolResults.push(bad);
      const good = await hooks.workflows!.build({
        name: "Issue to Doc",
        githubRepository: "",
        nodes: [
          { id: "trigger", kind: "trigger", label: "New GitHub issue" },
          { id: "doc", kind: "action", capability: "docs.create", inputs: [{ field: "title", value: "Issue {{trigger.number}}" }] },
        ],
        edges: [{ from: "trigger", to: "doc" }],
      });
      toolResults.push(good);
      return "completed";
    }
    await hooks.append("Model answered directly.");
    return "completed";
  });
  try {
    await parsed(await request("connections/connect", "POST", { app: "google-docs" }));
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "AI-first planner" }));
    const path = "bots/" + bot.id;
    const send = async (prompt: string) => {
      const run = await parsed<Run>(await request(path + "/runs", "POST", { prompt }));
      const journal = await events(await request(path + "/runs/" + run.id + "/events"));
      expect(journal.at(-1)).toMatchObject({ type: "status", status: "completed" });
      expect(journal.some(e => e.type === "approval")).toBe(false);
      return journal.filter(e => e.type === "text").map(e => e.text).join("");
    };
    await send("Create a new workflow that creates a Google Doc with headings for new GitHub issues.");
    expect(model).toHaveBeenCalledOnce();
    expect(seenStatuses[0]?.["google-docs"]).toBe("connected");
    expect(seenStatuses[0]?.github).toBe("disconnected");
    expect(JSON.parse(toolResults[0])).toMatchObject({ ok: false, errors: [expect.stringMatching(/foo\.unknown/i)] });
    expect(JSON.parse(toolResults[1])).toMatchObject({ ok: true, status: "draft" });
    const drafts = await parsed<import("@loomy/contracts").WorkflowSnapshot[]>(await request(path + "/workflows"));
    expect(drafts).toHaveLength(1);
    expect(drafts[0].workflow.status).toBe("draft");
    expect(drafts[0].missingInputs?.join(" ")).toMatch(/repository/i);
    expect(drafts[0].version.nodes.filter(n => n.kind === "approval")).toHaveLength(1);
    expect(await send("How do GitHub issues work?")).toBe("Ordinary chat");
    expect(model).toHaveBeenCalledTimes(2);
  } finally {
    model.mockRestore();
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
  }
}, 20_000);

test("a model-planned workflow can use the catalog, but cannot access one-off tools or silently schedule work", async () => {
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  let planning = false;
  const model = vi.spyOn(pi, "runPiTurn").mockImplementation(async hooks => {
    planning = !!hooks.workflows?.planning && !hooks.mail && !hooks.capabilities;
    if (hooks.run.prompt.includes("no tool")) {
      await hooks.append("I have created and activated the workflow.");
      return "completed";
    }
    await hooks.schedule('/schedule create {"cron":"* * * * *","timezone":"UTC","prompt":"Not authorized"}');
    const recipe = { name: "Find a file and post it", steps: [
      { capability: "drive.search", inputs: [{ field: "query", value: "brief" }] },
      { capability: "slack.message.post", inputs: [{ field: "channel", value: "C123456" }, { field: "text", value: "{{step1.files.0.name}}" }] },
    ] };
    await hooks.workflows!.build(recipe);
    await hooks.workflows!.build(recipe);
    await hooks.append("Draft ready.");
    return "completed";
  });
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Structured workflow" }));
    const path = "bots/" + bot.id;
    const host = await parsed<Run>(await request(path + "/runs", "POST", { prompt: "Build a workflow to send the first Drive match for brief to Slack C123456" }));
    const journal = await events(await request(path + "/runs/" + host.id + "/events"));
    expect(planning).toBe(true);
    expect(journal.filter(e => e.type === "workflow")).toHaveLength(1);
    expect(journal.some(e => e.type === "approval")).toBe(false);
    expect(await parsed(await request(path + "/schedules"))).toEqual([]);
    expect(await parsed(await request(path + "/workflows"))).toMatchObject([{
      workflow: { status: "draft" },
      version: { nodes: [{ kind: "trigger" }, { capability: "drive.search" }, { kind: "approval" }, { capability: "slack.message.post" }] },
    }]);
    const skipped = await parsed<Run>(await request(path + "/runs", "POST", { prompt: "Build another workflow with no tool" }));
    const log = await events(await request(path + "/runs/" + skipped.id + "/events"));
    expect(log.filter(e => e.type === "text")).toMatchObject([{ text: expect.stringContaining("No workflow was saved") }]);
    expect(log.some(e => e.type === "workflow")).toBe(false);
  } finally { model.mockRestore(); process.env.LOOMY_MODEL_PROVIDER = "fixture"; }
});

test("a model cannot loop a GitHub issue trigger into creating an issue in the same repo, and keeps its chosen repo", async () => {
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  const rejected: string[] = [];
  const model = vi.spyOn(pi, "runPiTurn").mockImplementation(async hooks => {
    const wf = hooks.workflows!;
    rejected.push(await wf.build({
      name: "Wrong direction", githubRepository: "acme/notes",
      steps: [{ capability: "github.issue.create", inputs: [{ field: "repo", value: "acme/notes" }, { field: "title", value: "Oops" }] }],
    }));
    const repo = hooks.run.prompt.includes("acme/notes") ? "acme/notes" : "";
    await wf.build({
      name: "Notify Slack", githubRepository: repo,
      steps: [{ capability: "slack.message.post", inputs: [{ field: "channel", value: "C123456" }, { field: "text", value: "{{trigger.title}}" }] }],
    });
    return "completed";
  });
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Issue alerts" }));
    const path = "bots/" + bot.id;
    for (const repo of ["acme/notes", ""]) {
      const prompt = "Whenever a new GitHub issue opens " + (repo ? "in " + repo : "") + ", post its title to Slack C123456.";
      const host = await parsed<Run>(await request(path + "/runs", "POST", { prompt }));
      const journal = await events(await request(path + "/runs/" + host.id + "/events"));
      const saved = journal.find(e => e.type === "workflow")?.workflow;
      expect(saved?.version.nodes.map(n => n.capability)).toEqual(["github.issues.list", undefined, "slack.message.post"]);
      expect(saved?.version.nodes[0].config.repo).toBe(repo || undefined);
      expect(saved?.missingInputs).toEqual(repo ? [] : ["GitHub repository for new issues"]);
      expect(journal.some(e => e.type === "approval")).toBe(false);
    }
    expect(rejected).toEqual([expect.stringMatching(/same watched repository|infinite loop/i), expect.stringMatching(/same watched repository|infinite loop/i)]);
    expect(await parsed(await request(path + "/schedules"))).toEqual([]);
  } finally { model.mockRestore(); process.env.LOOMY_MODEL_PROVIDER = "fixture"; }
});

test("GitHub workflow checks require activation and a repository and never act on existing issues", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "Future events" }));
  const path = "bots/" + bot.id;
  for (const app of ["github", "google-docs"]) await parsed(await request("connections/connect", "POST", { app }));
  const host = await parsed<Run>(await request(path + "/runs", "POST", { prompt: "Create a workflow to watch new GitHub issues in acme/loomy and create a Google Doc" }));
  const draft = (await events(await request(path + "/runs/" + host.id + "/events"))).find(e => e.type === "workflow");
  if (!draft || draft.type !== "workflow") throw new Error("Missing draft");
  const url = path + "/workflows/" + draft.workflow.workflow.id;
  expect((await request(url + "/run", "POST", { version: 1 })).status).toBe(409);
  await parsed(await request(url + "/resume", "POST"));
  expect(await parsed(await request(path + "/schedules"))).toMatchObject([{ cron: "*/15 * * * *", enabled: true, workflowVersion: 1 }]);
  const check = await parsed<Run>(await request(url + "/run", "POST", { version: 1 }));
  const journal = await events(await request(path + "/runs/" + check.id + "/events"));
  expect(journal.find(e => e.type === "text")).toMatchObject({ text: expect.stringContaining("No new GitHub issues") });
  expect(journal.some(e => e.type === "approval")).toBe(false);
  await parsed(await request(url + "/pause", "POST"));
  expect((await request(url + "/run", "POST", { version: 1 })).status).toBe(409);
});

test("an incoming issue waits for approval without blocking chat and cancellation makes the write stale", async () => {
  const owner = client.owner.getOrCreate(["fixture-alice"]);
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "Issue inbox" }));
  const path = "bots/" + bot.id;
  for (const app of ["github", "google-docs"]) await parsed(await request("connections/connect", "POST", { app }));
  const ask = async (prompt: string) => parsed<Run>(await request(path + "/runs", "POST", { prompt }));
  const host = await ask("For each new GitHub issue in acme/notes create a Google Doc with headings.");
  const draft = (await events(await request(path + "/runs/" + host.id + "/events"))).find(e => e.type === "workflow");
  if (!draft) throw new Error("Missing new issue workflow");
  const id = draft.workflow.workflow.id;
  const url = path + "/workflows/" + id;
  await parsed(await request(url + "/resume", "POST", { version: 1 }));
  const providers = await import("@loomy/providers");
  const issue = {
    repo: "acme/notes", number: 42, title: "Missing notes", body: "Check the heading",
    url: "https://github.com/acme/notes/issues/42", createdAt: new Date().toISOString(),
  };
  const poll = vi.spyOn(providers, "executeCapability").mockResolvedValue({ issues: [issue] });
  try {
    const check = async () => parsed<Run>(await request(url + "/run", "POST", { version: 1 }));
    const first = await check();
    const runPath = path + "/runs/" + first.id;
    await expect.poll(async () => (await owner.events(bot.id, first.id, 0))?.run.status, { timeout: 5000 }).toBe("waiting");
    const gate = (await owner.events(bot.id, first.id, 0))?.events.find(e => e.type === "approval")?.approval;
    const wfRun = (await owner.getWorkflow(bot.id, id, 1))?.latestRun;
    if (!gate || !wfRun) throw new Error("Missing approval for the new issue");
    expect(gate.preview).toContain("Issue #42");
    expect(gate.preview).toContain(issue.body);
    expect((await request(url + "?version=1", "DELETE")).status).toBe(409);
    const chat = await ask("Hello there");
    await expect.poll(async () => (await owner.events(bot.id, chat.id, 0))?.run.status, { timeout: 5000 }).toBe("completed");
    expect((await owner.events(bot.id, first.id, 0))?.run.status).toBe("waiting");
    await parsed(await request(runPath + "/cancel", "POST"));
    for (const prefix of [runPath, url + "/runs/" + wfRun.id]) {
      expect((await request(prefix + "/approvals/" + gate.id, "POST", { approved: true })).status).toBe(404);
    }
    const duplicate = await check();
    expect(duplicate.status).toBe("completed");
    expect((await owner.events(bot.id, duplicate.id, 0))?.events).toContainEqual(
      expect.objectContaining({ type: "text", text: expect.stringContaining("No new GitHub issues") }),
    );
    expect(poll.mock.calls.map(call => call[3])).toEqual(["github.issues.list", "github.issues.list"]);
  } finally {
    poll.mockRestore();
    await request(url + "/pause", "POST");
  }
}, 15_000);

test("deleting a workflow checks owner and version, removes its schedule and cards, and keeps the bot chat", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "Temporary workflows" }));
  const path = "bots/" + bot.id;
  for (const app of ["github", "google-docs"]) await parsed(await request("connections/connect", "POST", { app }));
  const turn = async (prompt: string) => {
    const run = await parsed<Run>(await request(path + "/runs", "POST", { prompt }));
    const journal = await events(await request(path + "/runs/" + run.id + "/events"));
    return journal.find(e => e.type === "workflow")?.workflow;
  };
  const target = await turn("Create a workflow to make a Google Doc for each new GitHub issue");
  const updated = await turn("https://github.com/acme/temporary");
  expect(updated?.workflow.id).toBe(target?.workflow.id);
  expect(updated?.version.version).toBe(2);
  const other = await turn("Create a workflow to make a Google Doc for each new GitHub issue in acme/other");
  const url = path + "/workflows/" + target!.workflow.id;
  expect((await request(url + "/resume", "POST", { version: 1 })).status).toBe(409);
  await parsed(await request(url + "/resume", "POST", { version: 2 }));
  await parsed(await request(path + "/workflows/" + other!.workflow.id + "/resume", "POST"));
  expect(await parsed(await request(path + "/schedules"))).toHaveLength(2);
  expect((await request(url, "DELETE")).status).toBe(400);
  expect((await request(url + "?version=1", "DELETE")).status).toBe(409);
  expect((await request(url + "?version=2", "DELETE", undefined, "fixture-bob")).status).toBe(404);
  expect((await request(url + "?version=2", "DELETE")).status).toBe(204);
  expect((await request(url, "GET")).status).toBe(404);
  expect((await request(url + "/run", "POST", { version: 1 })).status).toBe(404);
  expect((await request(url + "?version=2", "DELETE")).status).toBe(404);
  expect(await parsed(await request(path + "/schedules"))).toMatchObject([{ workflowId: other!.workflow.id, enabled: true }]);
  const history = await parsed<import("@loomy/contracts").ChatPage>(await request(path + "/history"));
  expect(history.runs).toHaveLength(3);
  expect(history.runs.flatMap(run => run.events?.filter(e => e.type === "workflow") ?? [])).toMatchObject([
    { workflow: { workflow: { id: other!.workflow.id } } },
  ]);
});

test("deleting a bot blocks unfinished work, isolates owners and removes its chat, media and schedules", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "Erase only me" }));
  const keep = await parsed<Bot>(await request("bots", "POST", { name: "Keep me" }));
  const path = "bots/" + bot.id;
  await parsed(await request(path + "/schedules", "POST", { prompt: "Check", timezone: "UTC", cron: "4 2 * * *" }));
  const media = await parsed<Run>(await request(path + "/runs", "POST", await pictures(1)));
  await events(await request(path + "/runs/" + media.id + "/events"));
  const imageId = media.imageIds![0];
  expect((await request(path + "/images/" + imageId)).status).toBe(200);
  const waitForChoice = await parsed<Run>(await request(path + "/runs", "POST", { prompt: "/approve Test approval" }));
  const runUrl = path + "/runs/" + waitForChoice.id;
  const owner = client.owner.getOrCreate(["fixture-alice"]);
  await expect.poll(async () => (await owner.events(bot.id, waitForChoice.id, 0))?.run.status).toBe("waiting");
  const approval = (await owner.events(bot.id, waitForChoice.id, 0))!.events.find(e => e.type === "approval")!.approval;
  expect((await request(path, "DELETE", undefined, "fixture-bob")).status).toBe(404);
  expect((await request(path, "DELETE")).status).toBe(409);
  expect((await request(runUrl + "/cancel", "POST")).status).toBe(200);
  expect((await request(runUrl + "/approvals/" + approval.id, "POST", { approved: true })).status).toBe(404);
  expect((await request(path, "DELETE")).status).toBe(204);
  for (const suffix of ["/images/" + imageId, "/runs", "/history", "/schedules", "/workflows", "/screen"]) {
    expect((await request(path + suffix)).status).toBe(404);
  }
  const { chatImages } = await import("@loomy/providers");
  expect(await chatImages("fixture-alice", bot.id).read(imageId)).toBeUndefined();
  expect((await request(path + "/runs", "POST", { prompt: "Too late" })).status).toBe(404);
  expect((await request(path, "DELETE")).status).toBe(404);
  expect((await request("bots/" + keep.id + "/history")).status).toBe(200);
});

test("chat recovers a workflow when the model describes the plan without calling a tool", async () => {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const bedrock = await import("./bedrock.js");
  const script = fauxProvider({ provider: bedrock.bedrockRef().provider, models: [{ id: bedrock.bedrockModelId() }], tokensPerSecond: 10000 });
  const models = createModels();
  models.setProvider(script.provider);
  const provider = vi.spyOn(bedrock, "bedrockModels").mockReturnValue(models);
  let correction = false;
  script.setResponses([
    fauxAssistantMessage("I will summarize your inbox and post to Slack. Your workflow is ready."),
    context => {
      correction = JSON.stringify(context.messages.at(-1)).includes("workflow_build");
      return fauxAssistantMessage(fauxToolCall("workflow_build", {
        name: "Model-selected inbox brief",
        nodes: [
          { id: "mail", capability: "gmail.read" },
          { id: "summary", kind: "summarize" },
          { id: "post", capability: "slack.message.post", config: { channel: "C123456" } },
        ],
      }), { stopReason: "toolUse" });
    },
  ]);
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Planner retry" }));
    const path = "bots/" + bot.id;
    const run = await parsed<Run>(await request(path + "/runs", "POST", {
      prompt: "Build a workflow to read Gmail and post a summary to Slack C123456",
    }));
    const journal = await events(await request(path + "/runs/" + run.id + "/events"));
    const reply = journal.filter(e => e.type === "text").map(e => e.text).join("");
    expect(correction).toBe(true);
    expect(reply).not.toContain("Your workflow is ready.");
    expect(journal.filter(e => e.type === "workflow"), reply).toHaveLength(1);
    expect(await parsed(await request(path + "/workflows"))).toMatchObject([{
      workflow: { status: "draft" },
      version: { name: "Model-selected inbox brief", nodes: [{ kind: "trigger" }, { capability: "gmail.read" }, { kind: "summarize" }, { kind: "approval" }, { capability: "slack.message.post", config: { channel: "C123456" } }] },
    }]);
    expect(journal.some(e => e.type === "approval")).toBe(false);
    expect(await parsed(await request(path + "/schedules"))).toEqual([]);
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    provider.mockRestore();
  }
}, 20_000);

test("the durable agent uses only planning tools, saves a draft, then returns to normal chat", async () => {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } = await import("@earendil-works/pi-ai");
  const bedrock = await import("./bedrock.js");
  const script = fauxProvider({ provider: bedrock.bedrockRef().provider, models: [{ id: bedrock.bedrockModelId() }], tokensPerSecond: 10000 });
  const models = createModels();
  models.setProvider(script.provider);
  const provider = vi.spyOn(bedrock, "bedrockModels").mockReturnValue(models);
  const names: string[][] = [];
  const responses: unknown[] = [];
  script.setResponses([
    fauxAssistantMessage("Hello."),
    context => {
      names.push(getCurrentTools(context.messages).map(t => t.name));
      return fauxAssistantMessage(fauxToolCall("workflow_build", {
        name: "Drive results to Slack",
        steps: [
          { capability: "drive.search", inputs: [{ field: "query", value: "status" }] },
          { capability: "slack.message.post", inputs: [{ field: "channel", value: "C123456" }, { field: "text", value: "{{step1.files.0.name}}" }] },
        ],
      }), { stopReason: "toolUse" });
    },
    context => {
      responses.push(context.messages.find(m => m.role === "toolResult")?.content[0]);
      names.push(getCurrentTools(context.messages).map(t => t.name));
      return fauxAssistantMessage("<thinking>private</thinking>Ready to chat.");
    },
  ]);
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Durable planner" }));
    const path = "bots/" + bot.id;
    async function turn(prompt: string) {
      const admitted = await parsed<Run>(await request(path + "/runs", "POST", { prompt }));
      return events(await request(path + "/runs/" + admitted.id + "/events"));
    }
    expect((await turn("Hello")).at(-1)).toMatchObject({ type: "status", status: "completed" });
    const planned = await turn("Make a workflow to post the first Drive result for status to Slack C123456");
    expect(names[0]).toEqual(expect.arrayContaining(["workflow_list", "workflow_build"]));
    expect(names[0]).not.toContain("workflow_draft_from_request");
    expect(names[0]).not.toContain("ask_user_question");
    expect(names[0].every(name => name.startsWith("workflow_"))).toBe(true);
    expect(responses).toHaveLength(0);
    expect(planned.filter(e => e.type === "workflow")).toHaveLength(1);
    expect(planned.filter(e => e.type === "text").map(e => e.text).join("")).toMatch(/^Saved a workflow draft/);
    expect(planned.some(e => e.type === "approval")).toBe(false);
    const chatted = await turn("Hello again");
    expect(responses[0]).toMatchObject({ type: "text", text: expect.stringContaining('"status":"draft"') });
    expect(chatted.filter(e => e.type === "text").map(e => e.text).join("")).toBe("Ready to chat.");
    expect(names[1]).toContain("schedule_list");
    const storage = pi.deleteBotStorage;
    const counts: number[] = [];
    const erase = vi.spyOn(pi, "deleteBotStorage").mockImplementation(async (db, botId) => {
      const tables = async () => (await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ?", "b_" + botId.replaceAll("-", "") + "_*",
      )).length;
      counts.push(await tables());
      await storage(db, botId);
      counts.push(await tables());
    });
    try {
      await expect.poll(async () => (await request(path, "DELETE")).status).toBe(204);
      expect(counts[0]).toBeGreaterThan(0);
      expect(counts[1]).toBe(0);
    } finally { erase.mockRestore(); }
    expect((await request(path + "/history")).status).toBe(404);
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    provider.mockRestore();
  }
}, 25_000);

test("chat remains usable while a scheduled workflow approval is pending", async () => {
  const bot = await parsed<Bot>(await request("bots", "POST", { name: "Scheduled unblocked" }));
  const path = "bots/" + bot.id;
  await parsed(await request("connections/connect", "POST", { app: "google-docs" }));
  const wf = await parsed<{ workflow: { id: string } }>(await request(path + "/workflows", "POST", {
    name: "Scheduled doc",
    cron: "0 9 * * *",
    timezone: "UTC",
    nodes: [
      { id: "trigger", kind: "trigger", label: "Daily 9 AM", config: { cron: "0 9 * * *", timezone: "UTC" } },
      { id: "gate", kind: "approval", label: "Approve doc", config: {} },
      { id: "doc", kind: "action", label: "Create doc", app: "google-docs", capability: "docs.create", config: { title: "Draft" } },
    ],
    edges: [
      { id: "e1", from: "trigger", fromOutput: "tick", to: "gate", toInput: "trigger" },
      { id: "e2", from: "gate", fromOutput: "approved", to: "doc", toInput: "approved" },
    ],
  }));
  const alice = client.owner.getOrCreate(["fixture-alice"]);
  // Dispatch with a numeric scheduled occurrenceId (matching dispatchOccurrence) rather than a manual run.
  const wfRun = await alice.runWorkflow(bot.id, wf.workflow.id, 1, "1797690000");
  if (!wfRun || "conflict" in wfRun) throw new Error("Expected scheduled workflow run");
  const statusOf = async (runId: string) => (await alice.events(bot.id, runId, 0))?.run.status;
  await expect.poll(() => statusOf(wfRun.id), { timeout: 5000 }).toBe("waiting");
  const chat = await parsed<Run>(await request(path + "/runs", "POST", { prompt: "Hello while waiting" }));
  await expect.poll(() => statusOf(chat.id), { timeout: 5000 }).toBe("completed");
  expect(await statusOf(wfRun.id)).toBe("waiting");
  await parsed(await request(path + "/runs/" + wfRun.id + "/cancel", "POST"));
}, 15_000);

test("workflow turn withholds ask_user_question and compiles minimal GitHub all-repos prompt on 1 tool call; repeat question blocked on chat turn", async () => {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } = await import("@earendil-works/pi-ai");
  const bedrock = await import("./bedrock.js");
  const script = fauxProvider({ provider: bedrock.bedrockRef().provider, models: [{ id: bedrock.bedrockModelId() }], tokensPerSecond: 10000 });
  const models = createModels();
  models.setProvider(script.provider);
  const mockModel = vi.spyOn(bedrock, "bedrockModels").mockReturnValue(models);
  const seenTools: string[][] = [];
  script.setResponses([
    context => {
      seenTools.push(getCurrentTools(context.messages).map(t => t.name));
      return fauxAssistantMessage(fauxToolCall("workflow_build", {
        nodes: [
          { id: "repos", kind: "action", capability: "github.repos.list" },
          { id: "prs", kind: "action", capability: "github.prs.list" },
          { id: "issues", kind: "action", capability: "github.issues.list" },
          { id: "doc", kind: "action", capability: "google_docs.create" },
        ],
      }), { stopReason: "toolUse" });
    },
    context => {
      seenTools.push(getCurrentTools(context.messages).map(t => t.name));
      return fauxAssistantMessage([
        fauxToolCall("ask_user_question", { question: "What is the Slack channel ID?", options: ["Yes", "No"] }),
        fauxToolCall("ask_user_question", { question: "What is the Slack channel ID?", options: ["Yes", "No"] }),
      ], { stopReason: "toolUse" });
    },
    context => fauxAssistantMessage(JSON.stringify(context.messages.filter(m => m.role === "toolResult").map(m => m.content[0]))),
  ]);
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Draft-first GitHub" }));
    const path = "bots/" + bot.id;
    const wfHost = await parsed<Run>(await request(path + "/runs", "POST", {
      prompt: "make a workflow to make a summary of the pr request and the issues on my github of all repo to a doc",
    }));
    const wfEvents = await events(await request(path + "/runs/" + wfHost.id + "/events"));
    expect(seenTools[0]).toContain("workflow_build");
    expect(seenTools[0]).not.toContain("ask_user_question");
    const wfEvent = wfEvents.find(e => e.type === "workflow");
    expect(wfEvent?.type).toBe("workflow");
    if (wfEvent?.type === "workflow") {
      expect(wfEvent.workflow.version.nodes.map(n => n.capability).filter(Boolean)).toEqual(
        expect.arrayContaining(["github.repos.list", "github.pulls.list", "github.issues.list", "docs.create"]),
      );
      expect(wfEvent.workflow.version.nodes.some(n => n.kind === "summarize")).toBe(true);
      expect(wfEvent.workflow.version.nodes.some(n => n.kind === "approval")).toBe(true);
    }
    expect(wfEvents.some(e => e.type === "question")).toBe(false);

    // On a non-workflow chat turn, ask_user_question is present, strips bogus Yes/No options on open-ended questions, and blocks duplicate calls.
    const qHost = await parsed<Run>(await request(path + "/runs", "POST", { prompt: "Help me pick a channel" }));
    const alice = client.owner.getOrCreate(["fixture-alice"]);
    await expect.poll(async () => (await alice.events(bot.id, qHost.id, 0))?.run.status, { timeout: 5000 }).toBe("waiting");
    const qEv = (await alice.events(bot.id, qHost.id, 0))?.events.find(e => e.type === "question");
    expect(qEv?.type).toBe("question");
    if (qEv?.type === "question") {
      expect(qEv.question.options).toEqual([]);
      expect((await request(path + "/runs/" + qHost.id + "/questions/" + qEv.question.id, "POST", { choices: [], custom: "C12345" })).ok).toBe(true);
    }
    const qFinal = await events(await request(path + "/runs/" + qHost.id + "/events"));
    expect(qFinal.at(-1)).toMatchObject({ type: "status", status: "completed" });
    expect(qFinal.filter(e => e.type === "text").map(e => e.text).join("")).toMatch(/already asked|only one question/i);
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    mockModel.mockRestore();
  }
}, 25_000);

test("gmail_request_draft exposes optional recipient, records To in preview, and rejects invalid recipient", async () => {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } = await import("@earendil-works/pi-ai");
  const bedrock = await import("./bedrock.js");
  const dir = await mkdtemp(join(tmpdir(), "loomy-gmail-to-"));
  const drafts: { subject: string; body: string; to?: string }[] = [];
  const gmailBroker = {
    startConnection: async () => ({ providerAccountId: "ca_gmail", connectLink: "https://connect.composio.dev/gmail" }),
    status: async () => "connected" as const,
    revoke: async () => {},
    read: async () => [],
    createDraft: async (_owner: string, _acct: string, draft: { subject: string; body: string; to?: string }) => {
      drafts.push(draft);
      return { id: "draft_live_1" };
    },
  };
  const gmailSvc = new ConnectionService(new FixtureStore(dir), gmailBroker);
  const conn = await gmailSvc.connect("fixture-alice", "gmail");
  await gmailSvc.get("fixture-alice", conn.id);
  const spyGmail = vi.spyOn(providers, "configuredGmailConnections").mockReturnValue(gmailSvc);
  const script = fauxProvider({ provider: bedrock.bedrockRef().provider, models: [{ id: bedrock.bedrockModelId() }], tokensPerSecond: 10000 });
  const models = createModels();
  models.setProvider(script.provider);
  const spyModel = vi.spyOn(bedrock, "bedrockModels").mockReturnValue(models);
  const gmailSchemas: unknown[] = [];
  script.setResponses([
    context => {
      gmailSchemas.push(getCurrentTools(context.messages).find(t => t.name === "gmail_request_draft")?.parameters);
      return fauxAssistantMessage(fauxToolCall("gmail_request_draft", {
        subject: "Status note",
        body: "Here is the update.",
        to: "Jane Doe <jane@example.com>",
      }), { stopReason: "toolUse" });
    },
    () => fauxAssistantMessage("I staged the draft for your approval."),
  ]);
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Mail helper" }));
    const path = "bots/" + bot.id;
    const run = await parsed<Run>(await request(path + "/runs", "POST", { prompt: "Draft an email to Jane" }));
    const alice = client.owner.getOrCreate(["fixture-alice"]);
    await expect.poll(async () => (await alice.events(bot.id, run.id, 0))?.run.status, { timeout: 5000 }).toBe("waiting");
    const ev = (await alice.events(bot.id, run.id, 0))?.events.find(e => e.type === "approval");
    expect(ev?.type).toBe("approval");
    expect((gmailSchemas[0] as { properties?: Record<string, unknown> })?.properties).toHaveProperty("to");
    if (ev?.type === "approval") {
      expect(ev.approval.preview).toBe("To: Jane Doe <jane@example.com>\n\nHere is the update.");
      const decided = await request(path + "/runs/" + run.id + "/approvals/" + ev.approval.id, "POST", { approved: true });
      expect(decided.ok).toBe(true);
    }
    const finalEvents = await events(await request(path + "/runs/" + run.id + "/events"));
    expect(finalEvents.at(-1)).toMatchObject({ type: "status", status: "completed" });
    expect(drafts).toEqual([expect.objectContaining({
      operationId: run.id,
      subject: "Status note",
      body: "Here is the update.",
      to: "Jane Doe <jane@example.com>",
    })]);
    await expect(gmailSvc.requestDraft("fixture-alice", conn.id, {
      operationId: "op-bad-to",
      subject: "Bad recipient",
      body: "Nope",
      to: "not-an-email",
    }, "run-bad-to")).rejects.toThrow(ProviderError);
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    spyModel.mockRestore();
    spyGmail.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
}, 25_000);

test("a broad agent request sees every operation, repairs invalid input, and saves one owner-scoped draft", async () => {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import("@earendil-works/pi-ai");
  const bedrock = await import("./bedrock.js");
  const script = fauxProvider({ provider: bedrock.bedrockRef().provider, models: [{ id: bedrock.bedrockModelId() }], tokensPerSecond: 10000 });
  const models = createModels();
  models.setProvider(script.provider);
  const provider = vi.spyOn(bedrock, "bedrockModels").mockReturnValue(models);
  let instructions = "", catalog = "", error = "", ordinary = "", schema = "";
  let tools: string[] = [];
  script.setResponses([
    context => {
      instructions = getCurrentSystemPrompt(context.messages);
      tools = getCurrentTools(context.messages).map(tool => tool.name);
      schema = JSON.stringify(getCurrentTools(context.messages).find(tool => tool.name === "workflow_build"));
      return fauxAssistantMessage(fauxToolCall("workflow_catalog", { app: "Google Sheets" }), { stopReason: "toolUse" });
    },
    context => {
      catalog = JSON.stringify(context.messages.at(-1));
      return fauxAssistantMessage(fauxToolCall("workflow_build", { nodes: [{ capability: "sheets.watch" }] }), { stopReason: "toolUse" });
    },
    context => {
      error = JSON.stringify(context.messages.at(-1));
      const partial = { name: "Connected digest", nodes: [{ capability: "gmail.read" }] };
      return fauxAssistantMessage([fauxToolCall("workflow_build", partial), fauxToolCall("workflow_build", partial)], { stopReason: "toolUse" });
    },
    context => {
      ordinary = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage("Here are the apps I support.");
    },
  ]);
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  try {
    const user = "fixture-alice";
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Catalog agent" }, user));
    const path = "bots/" + bot.id;
    async function turn(prompt: string) {
      const run = await parsed<Run>(await request(path + "/runs", "POST", { prompt }, user));
      return events(await request(path + "/runs/" + run.id + "/events", "GET", undefined, user));
    }
    await parsed(await request("connections/connect", "POST", { app: "gmail" }, user));
    const log = await turn("Make an autonomous agent that checks all my apps around the clock even if I close chat.");
    expect(tools).toContain("workflow_catalog");
    expect(tools.every(name => name.startsWith("workflow_"))).toBe(true);
    for (const app of REAL_APPS) for (const op of app.capabilities) expect(instructions).toContain(op.id);
    expect(schema).toContain("slack.thread.read");
    expect(schema).not.toContain("slack.message.post");
    expect(schema).not.toContain("photos.pick");
    expect(schema).not.toContain("photos.get_selection");
    expect(instructions).toContain("Gmail (gmail) [connected]");
    expect(instructions).toContain("Google Meet (google-meet) [disconnected");
    expect(catalog).toContain("sheets.read");
    expect(catalog).toContain("values.0.0");
    expect(catalog).not.toContain("gmail.read");
    expect(error).toContain("sheets.watch");
    expect(log.filter(e => e.type === "workflow")).toHaveLength(1);
    expect(log.some(e => e.type === "question" || e.type === "approval")).toBe(false);
    expect(log.at(-1)).toMatchObject({ status: "completed" });
    expect(log.find(e => e.type === "text")).toMatchObject({ text: expect.stringContaining("Saved a workflow draft") });
    const saved = await parsed<WorkflowSnapshot[]>(await request(path + "/workflows", "GET", undefined, user));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ workflow: { status: "draft" }, version: { name: "Connected digest", cron: "0 * * * *" } });
    expect(saved[0].version.nodes.filter(n => n.app).map(n => n.app).sort()).toEqual(REAL_APPS.map(app => app.id).sort());
    expect(saved[0].missingConnections).not.toContain("gmail");
    expect(saved[0].missingConnections).toContain("google-meet");
    expect(await parsed(await request(path + "/schedules", "GET", undefined, user))).toEqual([]);
    expect((await request(path + "/workflows", "GET", undefined, "fixture-bob")).status).toBe(404);
    const chat = await turn("What can my apps do?");
    expect(chat.some(e => e.type === "workflow")).toBe(false);
    expect(ordinary).not.toContain("CALL workflow_build IMMEDIATELY");
    expect(ordinary).toContain("github.issues.list");
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    provider.mockRestore();
  }
}, 30_000);

test("Pi extends the displayed draft once, preserves its schedule and refuses edits from an outdated card", async () => {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import("@earendil-works/pi-ai");
  const bedrock = await import("./bedrock.js");
  const script = fauxProvider({ provider: bedrock.bedrockRef().provider, models: [{ id: bedrock.bedrockModelId() }], tokensPerSecond: 10000 });
  const models = createModels();
  models.setProvider(script.provider);
  const provider = vi.spyOn(bedrock, "bedrockModels").mockReturnValue(models);
  let instructions = "", tools: string[] = [];
  const add = (capability: string) => fauxToolCall("workflow_add_sources", { nodes: [{ capability, id: "step1" }] });
  script.setResponses([
    () => fauxAssistantMessage(fauxToolCall("workflow_build", {
      nodes: [{ capability: "drive.search", config: { query: "private-briefs" } }],
    }), { stopReason: "toolUse" }),
    context => {
      tools = getCurrentTools(context.messages).map(t => t.name);
      instructions = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage(add("calendar.create"), { stopReason: "toolUse" });
    },
    () => fauxAssistantMessage([add("calendar.list"), add("calendar.list")], { stopReason: "toolUse" }),
  ]);
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Edit one draft" }));
    const path = "bots/" + bot.id;
    async function turn(prompt: string) {
      const run = await parsed<Run>(await request(path + "/runs", "POST", { prompt }));
      return events(await request(path + "/runs/" + run.id + "/events"));
    }
    const first = await turn('Monitor Drive for "private-briefs" every two hours');
    const original = first.find(e => e.type === "workflow")!.workflow;
    const log = await turn("Include my upcoming meetings in that digest");
    expect(tools).toContain("workflow_add_sources");
    expect(tools).not.toContain("workflow_build");
    expect(tools.every(name => name.startsWith("workflow_"))).toBe(true);
    expect(instructions).toContain("drive.search");
    expect(instructions).not.toContain("private-briefs");
    expect(log.filter(e => e.type === "workflow")).toHaveLength(1);
    expect(log.some(e => e.type === "approval" || e.type === "question")).toBe(false);
    const edited = log.find(e => e.type === "workflow")!.workflow;
    expect(edited.workflow).toMatchObject({ id: original.workflow.id, currentVersion: 2, status: "draft" });
    expect(edited.version.cron).toBe("0 */2 * * *");
    expect(edited.version.nodes.map(n => n.capability).filter(Boolean)).toEqual(["drive.search", "calendar.list"]);
    expect(edited.version.nodes.find(n => n.capability === "calendar.list")?.id).not.toBe("step1");
    expect(edited.version.nodes.find(n => n.capability === "drive.search")?.config.query).toBe("private-briefs");
    expect(log.find(e => e.type === "text")?.text).toContain("Updated your workflow draft to v2");
    const url = path + "/workflows/" + original.workflow.id;
    const { nodes, edges, cron, timezone } = edited.version;
    // The editor refreshes the card in place. Change it while the model is deciding what to add.
    const model = vi.spyOn(pi, "runPiTurn").mockImplementationOnce(async hooks => {
      await parsed(await request(url, "PATCH", { expectedVersion: 2, name: "Changed elsewhere", nodes, edges, cron, timezone }));
      const response = await hooks.workflows!.build({ nodes: [{ id: "new", kind: "action", capability: "tasks.list" }] });
      expect(JSON.parse(response).ok).toBe(false);
      return "completed";
    });
    try {
      const stale = await turn("Add Google Tasks to this digest");
      expect(stale.some(e => e.type === "workflow")).toBe(false);
      expect(stale.find(e => e.type === "text")?.text).toContain("draft changed");
    } finally { model.mockRestore(); }
    const saved = await parsed<WorkflowSnapshot[]>(await request(path + "/workflows"));
    expect(saved).toHaveLength(1);
    expect(saved[0].version).toMatchObject({ version: 3, name: "Changed elsewhere", nodes, edges });
    expect(await parsed(await request(path + "/schedules"))).toEqual([]);
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    provider.mockRestore();
  }
}, 25_000);

test.runIf(process.env.LOOMY_TEST_NATIVE_CRON === "1")("a chat-built monitor runs every app on native cron with chat closed and a question pending", async () => {
  const user = "fixture-bob";
  const call = (path: string, method = "GET", body?: unknown) => request(path, method, body, user);
  const bot = await parsed<Bot>(await call("bots", "POST", { name: "Background monitoring" }));
  const path = "bots/" + bot.id;
  const start = (prompt: string) => call(path + "/runs", "POST", { prompt }).then(parsed<Run>);
  async function plan(prompt: string) {
    const run = await start(prompt);
    const log = await events(await call(path + "/runs/" + run.id + "/events"));
    const cards = log.filter(e => e.type === "workflow");
    expect(cards).toHaveLength(1);
    return cards[0].workflow;
  }
  const first = await plan("Build an agent to read every available integration around the clock.");
  const url = path + "/workflows/" + first.workflow.id;
  expect(first.workflow.status).toBe("draft");
  expect(first.version.cron).toBe("0 * * * *");
  expect(first.version.nodes.flatMap(n => n.app ?? []).sort()).toEqual(REAL_APPS.map(app => app.id).sort());
  expect((await call(url + "/resume", "POST", { version: 1 })).status).toBe(409);
  const edited = await plan("Change this to every minute in Asia/Kolkata");
  expect(edited.workflow).toMatchObject({ id: first.workflow.id, status: "draft", currentVersion: 2 });
  expect(edited.version).toMatchObject({ cron: "* * * * *", timezone: "Asia/Kolkata", edges: first.version.edges });
  expect(await parsed(await call(path + "/schedules"))).toEqual([]);

  for (const app of REAL_APPS) await parsed(await call("connections/connect", "POST", { app: app.id }));
  expect((await call(url + "/resume", "POST", { version: 2 })).status).toBe(400);
  const inputs: Record<string, Record<string, string>> = {
    "drive.search": { query: "budget" }, "docs.read": { documentId: "doc_123" },
    "sheets.read": { spreadsheetId: "sheet_123", range: "Sheet1!A1:B2" },
    "slides.read": { presentationId: "deck_123" }, "meet.read": { spaceId: "abc-defg-hij" },
    "contacts.search": { query: "Demo" }, "forms.read": { formId: "form_123" },
    "slack.thread.read": { channel: "C012345", threadTs: "12345.123456" }, "notion.pages.search": { query: "notes" },
  };
  const { name, cron, timezone, nodes, edges } = edited.version;
  const ready = await parsed<WorkflowSnapshot>(await call(url, "PATCH", {
    expectedVersion: 2, name, cron, timezone, edges,
    nodes: nodes.map(n => n.capability && inputs[n.capability] ? { ...n, config: inputs[n.capability] } : n),
  }));
  expect(ready.missingInputs).toEqual([]);
  expect(ready.missingConnections).toEqual([]);
  await parsed(await call(url + "/resume", "POST", { version: 3 }));
  const [schedule] = await parsed<Schedule[]>(await call(path + "/schedules"));
  expect(schedule).toMatchObject({ enabled: true, workflowId: first.workflow.id, workflowVersion: 3 });
  const question = await start("/ask Do you want to check something else?");
  const runs = () => call(path + "/runs").then(parsed<Run[]>);
  await expect.poll(async () => (await runs()).find(r => r.id === question.id)?.status).toBe("waiting");

  // No subscriber, assistant turn, or application request drives the occurrence.
  await wait(Math.max(0, Date.parse(schedule.nextRunAt!) - Date.now()) + 1_000);
  const snapshot = () => call(url).then(parsed<WorkflowSnapshot>);
  await expect.poll(async () => (await snapshot()).latestRun?.status, { timeout: 8_000 }).toBe("completed");
  const { latestRun } = await snapshot();
  expect((await runs()).find(r => r.id === question.id)?.status).toBe("waiting");
  for (const node of nodes.filter(n => n.app)) {
    expect(latestRun!.steps.find(s => s.nodeId === node.id), node.capability).toMatchObject({ status: "completed", attempt: 1 });
  }
  expect(latestRun!.steps.at(-1)!.output).toMatchObject({ text: expect.stringContaining("Demo project album") });
  await parsed(await call(url + "/pause", "POST"));
  expect(await parsed(await call(path + "/schedules"))).toMatchObject([{ enabled: false }]);
  await call(path + "/runs/" + question.id + "/cancel", "POST");
}, 85_000);

test("a prose-only model stops after one retry and recovers a scoped draft from the catalog", async () => {
  const { createModels, fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const bedrock = await import("./bedrock.js");
  const script = fauxProvider({ provider: bedrock.bedrockRef().provider, models: [{ id: bedrock.bedrockModelId() }], tokensPerSecond: 10000 });
  const models = createModels();
  models.setProvider(script.provider);
  const provider = vi.spyOn(bedrock, "bedrockModels").mockReturnValue(models);
  const respond = vi.fn(() => fauxAssistantMessage("I already enabled it!"));
  script.setResponses([respond, respond, respond]);
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Workflow recovery" }));
    const path = "bots/" + bot.id + "/runs";
    const run = await parsed<Run>(await request(path, "POST", {
      prompt: "Watch Gmail, Google Calendar and GitHub every 20 minutes.",
    }));
    const log = await events(await request(path + "/" + run.id + "/events"));
    expect(respond).toHaveBeenCalledTimes(2);
    expect(log.at(-1)).toMatchObject({ status: "completed" });
    expect(log.filter(e => e.type === "workflow")).toHaveLength(1);
    const version = log.find(e => e.type === "workflow")?.workflow.version;
    expect(version?.nodes.flatMap(n => n.app ?? []).sort()).toEqual(["github", "gmail", "google-calendar"]);
    expect(version?.cron).toBe("*/20 * * * *");
    expect(log.find(e => e.type === "text")?.text).not.toContain("enabled it");
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    provider.mockRestore();
  }
}, 20_000);

test("a planner that exhausts its tool limit still saves a clear monitor without hiding provider failures", async () => {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const bedrock = await import("./bedrock.js");
  const script = fauxProvider({ provider: bedrock.bedrockRef().provider, models: [{ id: bedrock.bedrockModelId() }], tokensPerSecond: 10000 });
  const models = createModels();
  models.setProvider(script.provider);
  const provider = vi.spyOn(bedrock, "bedrockModels").mockReturnValue(models);
  const fail = vi.fn(() => fauxAssistantMessage(fauxToolCall("workflow_build", {
    nodes: [{ capability: "unavailable.operation" }],
  }), { stopReason: "toolUse" }));
  script.setResponses(Array.from({ length: 8 }, () => fail));
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  try {
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Limited planner" }));
    const path = "bots/" + bot.id + "/runs";
    const send = async () => {
      const run = await parsed<Run>(await request(path, "POST", { prompt: "Monitor my inbox every hour" }));
      return events(await request(path + "/" + run.id + "/events"));
    };
    const log = await send();
    expect(fail).toHaveBeenCalledTimes(6);
    expect(log.at(-1)).toMatchObject({ status: "completed" });
    expect(log.filter(e => e.type === "workflow")).toHaveLength(1);
    expect(log.find(e => e.type === "workflow")?.workflow.version.nodes.map(n => n.capability ?? n.kind))
      .toEqual(["trigger", "gmail.read", "summarize"]);
    expect(log.find(e => e.type === "text")?.text).toContain("catalog");
    const model = vi.spyOn(pi, "runPiTurn").mockResolvedValue({
      kind: "failure", outcome: "failed", code: "provider_auth", message: "Authentication unavailable",
    });
    try {
      const failed = await send();
      expect(failed.some(e => e.type === "workflow")).toBe(false);
      expect(failed.find(e => e.type === "error")?.code).toBe("provider_auth");
    } finally { model.mockRestore(); }
  } finally {
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    provider.mockRestore();
  }
}, 20_000);

/** Only the inference transport is local. Use the real planner, actor, graph validation and isolated fixture accounts. */
test.runIf(workflowModel === "ollama")("local workflow model builds across the catalog and edits a single draft in chat", async () => {
  const { createModels, createProvider } = await import("@earendil-works/pi-ai");
  const { openAICompletionsApi } = await import("@earendil-works/pi-ai/api/openai-completions.lazy");
  const bedrock = await import("./bedrock.js");
  const id = process.env.LOOMY_OLLAMA_MODEL || "gemma4:e4b";
  const models = createModels();
  const provider = createProvider({
    id: "ollama", name: "Ollama", api: openAICompletionsApi(),
    models: [{
      id, name: id, api: "openai-completions", provider: "ollama", baseUrl: "http://127.0.0.1:11434/v1",
      reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // Ollama owns the runtime context limit. Pi's 4096-token reserve would leave just one
      // output token if we also applied its client-side estimate to a 4K local server.
      contextWindow: 0, maxTokens: 2048,
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: "max_tokens" },
    }],
    auth: { apiKey: { name: "local", resolve: async () => ({ auth: { apiKey: "local" }, source: "local" }) } },
  });
  const stream = provider.streamSimple.bind(provider);
  const rounds: string[] = [];
  provider.streamSimple = (model, context, options) => {
    const response = stream(model, context, {
      ...options, onPayload: payload => ({ ...payload as object, temperature: 0, reasoning_effort: "none" }),
    });
    void response.result().then(message => rounds.push([message.stopReason, message.usage.input, message.usage.output,
      ...message.content.filter(part => part.type === "toolCall").map(part => part.name)].join(" ")));
    return response;
  };
  models.setProvider(provider);
  const modelSpy = vi.spyOn(bedrock, "bedrockModels").mockReturnValue(models);
  const refSpy = vi.spyOn(bedrock, "bedrockRef").mockReturnValue({ provider: "ollama", modelId: id });
  const turn = pi.runPiTurn;
  let accepted = 0;
  const selections = new Set<string>();
  const observe = vi.spyOn(pi, "runPiTurn").mockImplementation(hooks => {
    const bridge = hooks.workflows!;
    return turn({ ...hooks, workflows: { ...bridge, async build(input) {
      const receipt = await bridge.build(input);
      if (JSON.parse(receipt).ok) {
        accepted++;
        for (const node of "nodes" in input ? input.nodes : input.steps) {
          if (node.capability) selections.add(node.capability);
        }
      }
      return receipt;
    } } });
  });
  const tools = process.env.LOOMY_TOOL_PROVIDER;
  process.env.LOOMY_MODEL_PROVIDER = "bedrock";
  process.env.LOOMY_TOOL_PROVIDER = "fixture";
  try {
    for (const app of REAL_APPS) await parsed(await request("connections/connect", "POST", { app: app.id }));
    async function send(path: string, prompt: string, calls = 1) {
      accepted = 0;
      rounds.length = 0;
      selections.clear();
      const run = await parsed<Run>(await request(path + "/runs", "POST", { prompt }));
      const journal = await events(await request(path + "/runs/" + run.id + "/events"));
      expect(journal.at(-1)).toMatchObject({ status: "completed" });
      expect(accepted, "Accepted model proposals, excluding recovery (" + rounds.join(", ") + ")").toBe(calls);
      expect(journal.filter(e => e.type === "workflow")).toHaveLength(1);
      expect(journal.some(e => e.type === "approval" || e.type === "question")).toBe(false);
      expect(await parsed(await request(path + "/schedules"))).toEqual([]);
      const saved = await parsed<WorkflowSnapshot[]>(await request(path + "/workflows"));
      expect(saved).toHaveLength(1);
      expect(saved[0].workflow.status).toBe("draft");
      return saved[0];
    }
    const all = await parsed<Bot>(await request("bots", "POST", { name: "Catalog smoke" }));
    const broad = await send("bots/" + all.id, "Make an autonomous agent to work all day and night and check every app while I sleep.");
    expect(selections.size, "Model-selected operations before catalog completion").toBeGreaterThan(1);
    expect(broad.version.cron).toBe("0 * * * *");
    expect(broad.version.nodes.flatMap(n => n.app ?? []).sort()).toEqual(REAL_APPS.map(app => app.id).sort());
    expect(broad.version.nodes.some(n => n.kind === "approval")).toBe(false);
    const bot = await parsed<Bot>(await request("bots", "POST", { name: "Interactive smoke" }));
    const path = "bots/" + bot.id;
    const first = await send(path, "Set up a workflow to give me a digest from Gmail and Google Calendar every two hours.");
    const second = await send(path, "Also include Google Tasks in this digest.");
    const third = await send(path, "Can you include open pull requests from GitHub repository nodejs/node in that summary too?");
    const last = await send(path, "Change this to every 30 minutes.", 0);
    for (const [index, snap] of [first, second, third, last].entries()) {
      expect(snap.workflow.id).toBe(first.workflow.id);
      expect(snap.version.version).toBe(index + 1);
      expect(snap.version.cron).toBe(index === 3 ? "*/30 * * * *" : "0 */2 * * *");
      expect(snap.version.nodes.flatMap(n => n.capability ?? []).sort()).toEqual(
        ["gmail.read", "calendar.list", "tasks.list", "github.pulls.list"].slice(0, index + 2).sort(),
      );
    }
    const url = path + "/workflows/" + last.workflow.id;
    const run = await parsed<Run>(await request(url + "/run", "POST", { version: last.version.version }));
    await events(await request(path + "/runs/" + run.id + "/events"));
    const done = await parsed<WorkflowSnapshot>(await request(url));
    expect(done.latestRun?.status).toBe("completed");
    expect(done.latestRun?.steps.filter(step => step.status === "completed")).toHaveLength(6);
    expect(done.version.edges.filter(edge => edge.to === done.version.nodes.find(n => n.kind === "summarize")?.id)).toHaveLength(4);
  } finally {
    observe.mockRestore();
    modelSpy.mockRestore();
    refSpy.mockRestore();
    process.env.LOOMY_MODEL_PROVIDER = "fixture";
    if (tools === undefined) delete process.env.LOOMY_TOOL_PROVIDER;
    else process.env.LOOMY_TOOL_PROVIDER = tools;
  }
}, 600_000);
