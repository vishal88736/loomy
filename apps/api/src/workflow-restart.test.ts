import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { Bot, ChatPage, Run, RunEvent, WorkflowSnapshot } from "@loomy/contracts";

type Counters = { writes: number; calendarReads: number; driveReads: number };

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function spawnChild(opts: {
  storageDir: string;
  providerDir: string;
  counterPath: string;
  enginePort: number;
  crashMode: "none" | "after-write" | "after-calendar-during-drive";
}): Promise<{ proc: ChildProcess; apiUrl: string }> {
  const childPath = fileURLToPath(new URL("../test/workflow-restart-child.ts", import.meta.url));
  const proc = spawn(process.execPath, ["--import", "tsx", childPath], {
    env: {
      ...process.env,
      LOOMY_AUTH_MODE: "fixture",
      LOOMY_MODEL_PROVIDER: "fixture",
      LOOMY_TOOL_PROVIDER: "fixture",
      LOOMY_BROWSER_PROVIDER: "local",
      LOOMY_FIXTURE_STEP_MS: "0",
      RIVETKIT_STORAGE_PATH: opts.storageDir,
      LOOMY_PROVIDER_DATA_DIR: opts.providerDir,
      LOOMY_TEST_ENGINE_PORT: String(opts.enginePort),
      TEST_COUNTER_PATH: opts.counterPath,
      TEST_CRASH_MODE: opts.crashMode,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const apiUrl = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Child did not start in time. stdout=${buffer.slice(-2000)} stderr=${stderr.slice(-2000)}`)), 20_000);
    proc.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      buffer += text;
      for (const line of buffer.split("\n")) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const msg = JSON.parse(line) as { event?: string; apiUrl?: string };
          if (msg.event === "ready" && msg.apiUrl) {
            clearTimeout(timer);
            resolveUrl(msg.apiUrl);
          }
        } catch { /* ignore non-JSON lines */ }
      }
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    proc.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Child exited early (code=${code}, signal=${signal}). stdout=${buffer} stderr=${stderr}`));
    });
  });
  return { proc, apiUrl };
}

async function stopChild(proc: ChildProcess) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const done = new Promise<void>((r) => proc.once("exit", () => r()));
  proc.kill("SIGTERM");
  await done;
}

async function api<T>(apiUrl: string, path: string, method = "GET", body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(`${apiUrl}/api/loomy/${path}`, {
    method,
    signal: AbortSignal.timeout(12_000),
    headers: {
      Authorization: "Bearer fixture-alice",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (res.status === 204 ? undefined : await res.json()) as T;
  return { status: res.status, data };
}

async function readCounters(path: string): Promise<Counters> {
  try { return JSON.parse(await readFile(path, "utf8")) as Counters; }
  catch { return { writes: 0, calendarReads: 0, driveReads: 0 }; }
}

const workflowInput = {
  name: "Restart safety",
  nodes: [
    { id: "trigger", kind: "trigger", label: "Start", config: {} },
    { id: "calendar", kind: "action", label: "Calendar", app: "google-calendar", capability: "calendar.list", config: {} },
    { id: "drive", kind: "action", label: "Drive", app: "google-drive", capability: "drive.search", config: { query: "roadmap" } },
    { id: "summary", kind: "summarize", label: "Summary", config: {} },
    { id: "approval", kind: "approval", label: "Approval", config: {} },
    { id: "slack", kind: "action", label: "Slack post", app: "slack", capability: "slack.message.post", config: { channel: "C01234ABC" } },
  ],
  edges: [
    { id: "e1", from: "trigger", fromOutput: "tick", to: "calendar", toInput: "trigger", dataType: "schedule" },
    { id: "e2", from: "trigger", fromOutput: "tick", to: "drive", toInput: "trigger", dataType: "schedule" },
    { id: "e3", from: "calendar", fromOutput: "events", to: "summary", toInput: "meetings", dataType: "events" },
    { id: "e4", from: "drive", fromOutput: "files", to: "summary", toInput: "files", dataType: "files" },
    { id: "e5", from: "summary", fromOutput: "text", to: "approval", toInput: "preview", dataType: "text" },
    { id: "e6", from: "approval", fromOutput: "approved", to: "slack", toInput: "content", dataType: "approval" },
  ],
};

test("F02: SIGKILL after fixture write reconciles uncertain write across two restarts and unblocks follow-up chat", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-restart-write-"));
  const storageDir = join(dir, "rivet");
  const providerDir = join(dir, "provider");
  const counterPath = join(dir, "counters.json");
  const enginePort = await freePort();
  let child: ChildProcess | undefined;
  try {
    const first = await spawnChild({ storageDir, providerDir, counterPath, enginePort, crashMode: "after-write" });
    child = first.proc;
    for (const app of ["google-calendar", "google-drive", "slack"]) {
      await api(first.apiUrl, "connections/connect", "POST", { app });
    }
    const { data: bot } = await api<Bot>(first.apiUrl, "bots", "POST", { name: "Restart Bot", instructions: "" });
    const { data: wf } = await api<WorkflowSnapshot>(first.apiUrl, `bots/${bot.id}/workflows`, "POST", workflowInput);
    const { data: run } = await api<Run>(first.apiUrl, `bots/${bot.id}/workflows/${wf.workflow.id}/run`, "POST", { version: 1 });

    // Wait for workflow to reach pending approval.
    let approvalId = "";
    await expect.poll(async () => {
      const snap = await api<{ run: Run; events: RunEvent[] }>(first.apiUrl, `bots/${bot.id}/runs/${run.id}/events?cursor=0&format=json`);
      const ev = snap.data.events.find((e) => e.type === "approval");
      if (ev?.type === "approval") approvalId = ev.approval.id;
      return snap.data.run.status;
    }, { timeout: 10_000 }).toBe("waiting");

    // Trigger approval; child executes fixture write, bumps counter, and SIGKILLs before persisting success.
    const crashed = new Promise<{ signal: NodeJS.Signals | null }>((r) => first.proc.once("exit", (_c, signal) => r({ signal })));
    void fetch(`${first.apiUrl}/api/loomy/bots/${bot.id}/runs/${run.id}/approvals/${approvalId}`, {
      method: "POST",
      headers: { Authorization: "Bearer fixture-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true }),
    }).catch(() => {});
    expect((await crashed).signal).toBe("SIGKILL");
    expect((await readCounters(counterPath)).writes).toBe(1);

    // Restart twice on the same storage and verify reconciliation, no second write, and queue release.
    for (let restart = 1; restart <= 2; restart++) {
      const next = await spawnChild({ storageDir, providerDir, counterPath, enginePort, crashMode: "none" });
      child = next.proc;
      await expect.poll(async () => (await api<Bot[]>(next.apiUrl, "bots").catch(() => ({ status: 0 }))).status, { timeout: 25_000 }).toBe(200);
      const snap = await api<{ run: Run; events: RunEvent[] }>(next.apiUrl, `bots/${bot.id}/runs/${run.id}/events?cursor=0&format=json`);
      expect(snap.data.run.status).toBe("interrupted");
      const history = await api<ChatPage>(next.apiUrl, `bots/${bot.id}/history`);
      const historyRun = history.data.runs.find((item) => item.id === run.id);
      expect(historyRun?.status).toBe("interrupted");
      expect(historyRun?.events?.some((e) => e.type === "error" && /reconcil|uncertain/i.test(e.message))).toBe(true);
      const wfSnap = await api<WorkflowSnapshot>(next.apiUrl, `bots/${bot.id}/workflows/${wf.workflow.id}`);
      expect(wfSnap.data.latestRun?.status).toBe("interrupted");
      expect(wfSnap.data.latestRun?.steps.some((s) => s.status === "uncertain")).toBe(true);
      expect(snap.data.events.some((e) => e.type === "error" && /reconcil|uncertain/i.test(e.message))).toBe(true);
      // No actionable pending approval remains.
      const lastApproval = [...snap.data.events].reverse().find((e) => e.type === "approval");
      expect(lastApproval?.type === "approval" ? lastApproval.approval.status : "").not.toBe("pending");

      // Repeated approve/deny must be rejected with zero extra writes.
      const repeatApprove = await api(next.apiUrl, `bots/${bot.id}/runs/${run.id}/approvals/${approvalId}`, "POST", { approved: true });
      expect(repeatApprove.status).toBe(404);
      const repeatDeny = await api(next.apiUrl, `bots/${bot.id}/runs/${run.id}/approvals/${approvalId}`, "POST", { approved: false });
      expect(repeatDeny.status).toBe(404);
      expect((await readCounters(counterPath)).writes).toBe(1);

      if (restart === 1) {
        // Follow-up chat prompt must execute and complete immediately (queue released!).
        const { data: followUp } = await api<Run>(next.apiUrl, `bots/${bot.id}/runs`, "POST", { prompt: "After restart" });
        await expect.poll(async () => {
          const ev = await api<{ run: Run; events: RunEvent[] }>(next.apiUrl, `bots/${bot.id}/runs/${followUp.id}/events?cursor=0&format=json`);
          return ev.data.run.status;
        }, { timeout: 10_000 }).toBe("completed");
      }
      await stopChild(next.proc);
      child = undefined;
    }
  } finally {
    if (child) await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("F02: restart preserves genuine pending approval and resumes safe read without replaying completed Calendar", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-restart-safe-"));
  const storageDir = join(dir, "rivet");
  const providerDir = join(dir, "provider");
  const counterPath = join(dir, "counters.json");
  const enginePort = await freePort();
  let child: ChildProcess | undefined;
  try {
    // 1. Crash during Drive after Calendar finished and persisted.
    const first = await spawnChild({ storageDir, providerDir, counterPath, enginePort, crashMode: "after-calendar-during-drive" });
    child = first.proc;
    for (const app of ["google-calendar", "google-drive", "slack"]) {
      await api(first.apiUrl, "connections/connect", "POST", { app });
    }
    const { data: bot } = await api<Bot>(first.apiUrl, "bots", "POST", { name: "Safe Restart", instructions: "" });
    const { data: wf } = await api<WorkflowSnapshot>(first.apiUrl, `bots/${bot.id}/workflows`, "POST", workflowInput);
    const crashed = new Promise<{ signal: NodeJS.Signals | null }>((r) => first.proc.once("exit", (_c, signal) => r({ signal })));
    const { data: run } = await api<Run>(first.apiUrl, `bots/${bot.id}/workflows/${wf.workflow.id}/run`, "POST", { version: 1 });
    expect((await crashed).signal).toBe("SIGKILL");
    const countsAfterCrash = await readCounters(counterPath);
    expect(countsAfterCrash.calendarReads).toBe(1);
    expect(countsAfterCrash.driveReads).toBe(1);

    // 2. Restart -> wait for Rivet lease takeover wake, then verify Drive resumes without replaying Calendar.
    const second = await spawnChild({ storageDir, providerDir, counterPath, enginePort, crashMode: "none" });
    child = second.proc;
    await expect.poll(async () => (await api<Bot[]>(second.apiUrl, "bots").catch(() => ({ status: 0 }))).status, { timeout: 25_000 }).toBe(200);
    let approvalId = "";
    await expect.poll(async () => {
      const snap = await api<{ run: Run; events: RunEvent[] }>(second.apiUrl, `bots/${bot.id}/runs/${run.id}/events?cursor=0&format=json`);
      const ev = snap.data.events.find((e) => e.type === "approval");
      if (ev?.type === "approval") approvalId = ev.approval.id;
      return snap.data.run.status;
    }, { timeout: 10_000 }).toBe("waiting");
    const countsResumed = await readCounters(counterPath);
    expect(countsResumed.calendarReads).toBe(1);
    expect(countsResumed.driveReads).toBe(2);
    expect(countsResumed.writes).toBe(0);
    await stopChild(second.proc);

    // 3. Restart BEFORE consent -> genuine pending approval survives and completes once approved.
    const third = await spawnChild({ storageDir, providerDir, counterPath, enginePort, crashMode: "none" });
    child = third.proc;
    const beforeApprove = await api<{ run: Run; events: RunEvent[] }>(third.apiUrl, `bots/${bot.id}/runs/${run.id}/events?cursor=0&format=json`);
    expect(beforeApprove.data.run.status).toBe("waiting");
    const approve = await api(third.apiUrl, `bots/${bot.id}/runs/${run.id}/approvals/${approvalId}`, "POST", { approved: true });
    expect(approve.status).toBe(200);
    await expect.poll(async () => {
      const snap = await api<{ run: Run; events: RunEvent[] }>(third.apiUrl, `bots/${bot.id}/runs/${run.id}/events?cursor=0&format=json`);
      return snap.data.run.status;
    }, { timeout: 10_000 }).toBe("completed");
    expect((await readCounters(counterPath)).writes).toBe(1);
  } finally {
    if (child) await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
