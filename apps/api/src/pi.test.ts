import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { flash, sarvamModels } from "./sarvam.js";
import { test, expect } from "vitest";
import { projectText } from "./pi.js";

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
