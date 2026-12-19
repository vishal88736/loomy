import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { strict as assert } from "node:assert";
import { actor, setup } from "rivetkit";
import { db } from "rivetkit/db";
import { createClient } from "rivetkit/client";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AssistantEntry, createRegistry, Harness, defineTool, defineExtension } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { obj, num } from "@earendil-works/pi-schema";
import { actorSqlite } from "../src/pi-sqlite.js";
import { flash, sarvamModels } from "../src/sarvam.js";

const gateActor = actor({
  db:db(),
  options:{actionTimeout:180_000},
  actions:{
    async turn(c, pause: boolean) {
      let providerEvents=0;
      const models = sarvamModels(()=>providerEvents++);
      let calls=0;
      const extensions=createRegistry();
      // This gate has no shell, browser, files, network, or external mutation tools.
      extensions.install(defineExtension({name:"gate",tools:[defineTool({
        name:"gate_lookup", description:"Return a gate verification phrase for n",
        parameters:obj({n:num()}), replay:"safe",
        execute:async ({n},api)=>{
          calls++;
          console.log("GATE_TOOL_START",n);
          if(pause) await wait(60_000);
          api.output("GATE-RESULT-"+(n*13+4));
          return {};
        },
      })]}));
      const harness=await Harness.open(await SqliteStorage.open(actorSqlite(c.db),{prefix:"gate_"}),{models,registry:extensions},context);
      try {
        const root=await harness.root(context,{agent:{model:flash}});
        const watch=await root.watch(context);
        let updates=0;
        let partialUpdates=0;
        watch.start(async call=>{
          if(call.kind!=="value")return;
          updates++;
          const live=call.value.docs["pi.live"] as {generation?:{message?:{content?:unknown[]}}} | undefined;
          if(live?.generation?.message?.content?.length)partialUpdates++;
        });
        try {
          // Stable request ID ensures actor restart cannot submit a duplicate input.
          const sub=await root.submit({type:"input",content:"Call gate_lookup with n=7, then quote its result exactly. Do not use any other tools.",requestId:"gate-request-1"},context);
          console.log("GATE_SUBMISSION",sub.id);
          const settled=await sub.wait(context);
          if(settled.status!=="done"||settled.type!=="input") throw new Error("Gate did not settle: "+settled.status+(settled.status==="unanswered"?" "+settled.reason:""));
          const answer=await root.commit(tx=>tx.entry(AssistantEntry,settled.answer),context);
          const content=answer?.model?.[0]?.content;
          const text=Array.isArray(content) ? content.filter(block=>block.type==="text").map(block=>block.text).join("") : "";
          return {submissionId:sub.id,calls,updates,partialUpdates,providerEvents,expected:text?.includes("GATE-RESULT-95")===true};
        } finally { await watch.stop(); }
      } finally { await harness.close(context); }
    },
  },
});

/** Run the test in a standalone native actor process; no production or user data. */
async function worker(port:number,storage:string,pause:boolean) {
  process.env.RIVETKIT_STORAGE_PATH=storage;
  delete process.env.RIVET_ENDPOINT;
  delete process.env.RIVET_TOKEN;
  const registry=setup({use:{gateActor},enginePort:port,startServices:false});
  await registry.startAndWait();
  const config=registry.parseConfig();
  const client=createClient<typeof registry>({endpoint:config.endpoint,token:config.token,namespace:config.namespace});
  try {
    const result=await client.gateActor.getOrCreate(["isolated-gate"]).turn(pause);
    console.log("GATE_RESULT "+JSON.stringify(result));
  } finally {
    await client.dispose();
    await registry.shutdown();
  }
}

/** Spawn and, in the crash phase, terminate only the isolated test process group. */
async function runChild(port:number,storage:string,pause:boolean) {
  const child:ChildProcess=spawn(process.execPath,["--import","tsx",fileURLToPath(import.meta.url),"worker",String(port),storage,pause?"pause":"run"],{
    env:{...process.env,NODE_USE_ENV_PROXY:process.env.NODE_USE_ENV_PROXY??"1"},
    detached:true,stdio:["ignore","pipe","pipe"],
  });
  let output="";
  let killed=false;
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const redact=(chunk:string)=>process.env.SARVAM_API_KEY?chunk.replaceAll(process.env.SARVAM_API_KEY,"[redacted]"):chunk;
  const onOutput=(chunk:Buffer)=>{
    const text=redact(chunk.toString());
    output+=text;
    process.stdout.write(text);
    if(pause&&!killed&&output.includes("GATE_TOOL_START")){
      killed=true;
      process.kill(-child.pid!,"SIGKILL");
    }else if(!pause&&!cleanupTimer&&/GATE_RESULT (\{[^\n]+\})/.test(output)){
      // A successful result is already durable in the isolated actor store.
      // Give normal cleanup a chance, then terminate only this test group.
      cleanupTimer=setTimeout(()=>{try{process.kill(-child.pid!,"SIGKILL");}catch{}},15_000);
    }
  };
  child.stdout?.on("data",onOutput);
  child.stderr?.on("data",onOutput);
  const timeout=setTimeout(()=>{try{process.kill(-child.pid!,"SIGKILL");}catch{}},300_000);
  try{
    const [code,signal]=await once(child,"close");
    const submissionId=Number(/GATE_SUBMISSION (\d+)/.exec(output)?.[1]);
    assert(Number.isSafeInteger(submissionId),"No durable submission admitted");
    if(pause){assert(killed&&signal==="SIGKILL","Runner did not reach tool checkpoint");return {submissionId};}
    const matched=/GATE_RESULT (\{[^\n]+\})/.exec(output);
    assert(matched,`No gate result (exit ${code}, signal ${signal})`);
    const result=JSON.parse(matched[1]) as {submissionId:number;calls:number;updates:number;partialUpdates:number;providerEvents:number;expected:boolean};
    assert.equal(result.expected,true);
    assert.equal(result.calls,1);
    assert(result.updates>0,"No streamed watch progress");
    assert(result.providerEvents>0,"No provider stream events observed");
    return result;
  } finally{ clearTimeout(timeout);if(cleanupTimer)clearTimeout(cleanupTimer); }
}

/** Wait for the Engine that belongs to the isolated test store, never signal another
 * process. In containers PID 1 may retain a zombie even after Engine shutdown.
 */
async function settleEngine(storage:string) {
  const marker=join(storage,".rivetkit","var","engine","runtime.json");
  const raw=await readFile(marker,"utf8").catch(error=>{
    if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;
    throw error;
  });
  if(!raw)return;
  const {pid}=JSON.parse(raw) as {pid:number};
  assert(Number.isSafeInteger(pid)&&pid>1,"Invalid isolated Engine PID");
  const expectedConfig=join(storage,".rivetkit","var","engine","config.json");
  async function identifiedAlive() {
    try{process.kill(pid,0);}catch(error){if((error as NodeJS.ErrnoException).code==="ESRCH")return false;throw error;}
    // The smoke runs under Linux. A zombie has no live Engine or storage descriptor.
    const stat=await readFile(`/proc/${pid}/stat`,"utf8").catch(()=>undefined);
    if(!stat||stat.slice(stat.lastIndexOf(")")+2).startsWith("Z "))return false;
    const command=await readFile(`/proc/${pid}/cmdline`,"utf8").catch(()=>undefined);
    if(!command)return false;
    const args=command.split("\0");
    const index=args.indexOf("--config");
    // A recycled PID never identifies our Engine: do not signal it.
    return args[0]?.endsWith("/rivet-engine")&&index!==-1&&args[index+1]===expectedConfig;
  }
  for(let i=0;i<30;i++){
    if(!(await identifiedAlive())){await rm(marker,{force:true});return;}
    await wait(500);
  }
  if(await identifiedAlive())process.kill(pid,"SIGTERM");
  for(let i=0;i<20;i++){
    if(!(await identifiedAlive())){await rm(marker,{force:true});return;}
    await wait(500);
  }
  if(await identifiedAlive())process.kill(pid,"SIGKILL");
  for(let i=0;i<10;i++){
    if(!(await identifiedAlive())){await rm(marker,{force:true});return;}
    await wait(500);
  }
  throw new Error("Isolated Engine still stopping; preserve temporary store at "+storage);
}
async function main() {
  if(process.platform!=="linux")throw new Error("The process-restart gate requires Linux");
  if(!process.env.SARVAM_API_KEY)throw new Error("SARVAM_API_KEY is required");
  const storage=await mkdtemp(join(tmpdir(),"loomy-pi-gate-"));
  const port=Number(process.env.LOOMY_GATE_ENGINE_PORT??"16421");
  try {
    const interrupted=await runChild(port,storage,true);
    // Ensure the isolated Engine is stopped before reopening its durable store.
    await settleEngine(storage);
    const recovered=await runChild(port,storage,false);
    assert.equal(interrupted.submissionId,recovered.submissionId);
    console.log("Pi Durable actor recovery gate passed");
  } finally {
    await settleEngine(storage);
    await rm(storage,{recursive:true,force:true});
  }
}

if(process.argv[2]==="worker"){
  await worker(Number(process.argv[3]),process.argv[4],process.argv[5]==="pause");
}else{
  await main();
}
