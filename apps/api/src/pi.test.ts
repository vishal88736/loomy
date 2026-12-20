import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { flash, sarvamModels } from "./sarvam.js";
import { test, expect } from "vitest";
import { unansweredTurn, classifyTurnError, ensureVisibleOutput, projectText, turnTimeoutMs } from "./pi.js";

test("stream projection omits prior turns, reasoning, tool content and failed attempts",()=>{
  const assistant=(text:string,stopReason="stop")=>({role:"assistant",stopReason,content:[{type:"text",text},{type:"thinking",thinking:"private"}]});
  const view={
    entries:[
      {id:1,model:[assistant("prior")]},
      {id:2,model:[{role:"user",content:[{type:"text",text:"prompt"}]}]},
      {id:3,model:[assistant("partial discarded","aborted")]},
      {id:4,model:[assistant("Checking. ","toolUse")]},
      {id:5,model:[{role:"toolResult",content:[{type:"text",text:"tool result"}]}]},
    ],
    docs:{"pi.live":{generation:{message:assistant("Three")}}}
  };
  expect(projectText(view,1)).toBe("Checking. Three");
  expect(projectText({...view,docs:{},entries:[...view.entries,{id:6,model:[assistant("Three apples.")]}]},1)).toBe("Checking. Three apples.");
});

test("an existing Sarvam root can switch to Flash without resetting its transcript", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loomy-model-"));
  const open = async () => Harness.open(await openNodeSqliteStorage(join(directory,"chat.sqlite")),
    {models:sarvamModels(), registry:createRegistry()}, context);
  const prior = {provider:"sarvam", modelId:"glm5.3"};
  const entry = {kind:"history", model:[{role:"user" as const, content:"Remember violet", timestamp:1}]};
  try {
    const old = await open();
    try {
      const root = await old.root(context,{agent:{model:prior}});
      await (await root.submit({type:"write",entry},context)).wait(context);
    } finally { await old.close(context); }
    const current = await open();
    try {
      const root = await current.root(context,{agent:{model:flash}});
      await root.configure({model:flash},context);
      expect((await root.agent(context)).model).toEqual(flash);
      const watch = await root.watch(context);
      try { expect(watch.value.entries).toContainEqual(expect.objectContaining(entry)); }
      finally { await watch.stop(); }
    } finally { await current.close(context); }
  } finally { await rm(directory,{recursive:true,force:true}); }
});

test("turn error classification strips secrets and bounds timeout and empty output", () => {
  const secret = "sk-live-secret-token-12345";
  expect(classifyTurnError(new Error(`timeout contacting ${secret}`)).code).toBe("provider_timeout");
  expect(classifyTurnError(new Error(`429 rate limit ${secret}`)).code).toBe("provider_rate_limit");
  expect(classifyTurnError(new Error(`AccessDeniedException ${secret}`)).code).toBe("provider_auth");
  expect(classifyTurnError(new Error(`SQLITE_BUSY locked ${secret}`)).code).toBe("storage_failure");
  expect(classifyTurnError(new Error(`raw ${secret}`), { blocked: true, limit: 0 }).code).toBe("quota");
  expect(classifyTurnError(new Error(`raw ${secret}`), { blocked: true, limit: 100 }).code).toBe("quota");
  const fallback = classifyTurnError(new Error(`unexpected ${secret}`));
  expect(fallback.code).toBe("provider_error");
  for (const sample of [
    classifyTurnError(new Error(`timeout ${secret}`)),
    classifyTurnError(new Error(`429 ${secret}`)),
    classifyTurnError(new Error(`403 ${secret}`)),
    classifyTurnError(new Error(`sqlite ${secret}`)),
    fallback,
  ]) {
    expect(sample.message).not.toContain(secret);
  }
  expect(ensureVisibleOutput("", false, false)).toBe("empty_output");
  expect(ensureVisibleOutput("  \n ", false, false)).toBe("empty_output");
  expect(ensureVisibleOutput("Hello", false, false)).toBe("completed");
  expect(ensureVisibleOutput("", true, false)).toBe("completed");
  expect(ensureVisibleOutput("", false, true)).toBe("completed");
  expect(turnTimeoutMs(undefined)).toBe(120_000);
  expect(turnTimeoutMs("invalid")).toBe(120_000);
  expect(turnTimeoutMs("5")).toBe(120_000);
  expect(turnTimeoutMs("999999")).toBe(170_000);
  expect(turnTimeoutMs("1500")).toBe(1500);
});

test("resolved Pi failures distinguish provider limits from local allowance and redact details", () => {
  const meter = { blocked: false, limit: 250000 };
  expect(unansweredTurn("model_error", "ServiceQuotaExceeded", meter).code).toBe("provider_rate_limit");
  expect(unansweredTurn("model_error", "AccessDeniedException", meter).code).toBe("provider_auth");
  expect(unansweredTurn("turn_limit", "private", meter).message).toContain("tool limit");
  expect(unansweredTurn("model_error", "private", meter).message).not.toContain("private");
  expect(unansweredTurn("model_error", "provider timeout", {...meter, blocked: true}).code).toBe("quota");
});
