/** Exercise real approval, provider and runner paths without any external writes. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ConnectionService, FixtureStore } from "@loomy/providers";
import { newOwnerState } from "./state.js";
import { createWorkflow, decideWorkflowGate, executeWorkflowRun, planWorkflowFromChat, setWorkflowStatus } from "./workflows.js";
import { checkIssueTrigger } from "./workflow-issues.js";
import { workflowClarification, workflowRequest } from "./workflow-planner.js";

test("event handoffs and recurring app tasks are plans even without the word workflow", () => {
  for (const prompt of [
    "Whenever a GitHub issue is opened in acme/notes post the title to Slack.",
    "On every new GitHub issue in acme/notes, add a row to Sheets.",
    "Every Friday, find the brief in Drive and send a draft to Slack.",
    "When a GitHub issue is created, make a Google Doc and notify Google Chat.",
  ]) {
    expect(workflowRequest(prompt), prompt).toBe(prompt);
    expect(planWorkflowFromChat(prompt), prompt).toBeUndefined();
  }
  for (const prompt of [
    "How do I create a workflow for new GitHub issues?",
    "When was the last GitHub issue created?",
    "List new GitHub issues and show the Google Doc.",
    "Create a new GitHub issue about a Google Doc.",
    "Every Friday remind me to read the brief.",
  ]) {
    expect(workflowRequest(prompt), prompt).toBeUndefined();
    expect(planWorkflowFromChat(prompt), prompt).toBeUndefined();
  }
});

test("a different GitHub event never becomes an issue creation trigger", () => {
  const prompt = "When a GitHub issue is closed, create a Google Doc.";
  expect(workflowRequest(prompt)).toBe(prompt);
  expect(planWorkflowFromChat(prompt)).toBeUndefined();
  expect(workflowClarification(prompt)).toMatch(/closed|closing/i);
});

test("a repository answer updates the draft and ignores unrelated slash pairs", () => {
  const state = newOwnerState();
  state.bots.push({ id: "bot", name: "Issues", instructions: "", createdAt: "" });
  const plan = planWorkflowFromChat("When a new GitHub issue appears, create a Google Doc.")!;
  const snap = createWorkflow(state, "bot", plan.draft)!;
  for (const prompt of ["My repo is acme/notes", "https://github.com/acme/notes/issues", "use https://github.com/acme/notes.git"]) {
    const edit = planWorkflowFromChat(prompt, snap);
    expect(edit, prompt).toMatchObject({ kind: "update", workflowId: snap.workflow.id });
    expect(edit?.draft.nodes[0].config.repo).toBe("acme/notes");
  }
  expect(planWorkflowFromChat("Asia/Kolkata", snap)).toBeUndefined();
  expect(planWorkflowFromChat("owner/repo", snap)).toBeUndefined();
  const supplied = planWorkflowFromChat("Create a workflow for CI/CD. For every new GitHub issue on https://github.com/acme/notes, create a Doc.");
  expect(supplied?.draft.nodes[0].config.repo).toBe("acme/notes");
});

test("a new issue produces one approved Doc, skipping prior issues, pull requests and repeat polls", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-issues-"));
  const state = newOwnerState();
  const botId = "test-bot", ownerId = "alice";
  state.bots.push({ id: botId, name: "Issues", instructions: "", createdAt: "" });
  const start = Date.now();
  const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const calls: string[] = [];
  let fail = false;
  const connections = new ConnectionService(new FixtureStore(dir), {
    startConnection: async (_owner, app) => ({ providerAccountId: "account-" + app, connectLink: "https://example.test/consent" }),
    status: async () => "connected", revoke: async () => {}, createDraft: async () => {}, read: async () => [],
    proxy: async <T>(_owner: string, _account: string, app: string, url: string, method: string) => {
      calls.push(app + ":" + method);
      if (app === "github") {
        expect(method).toBe("GET");
        expect(new URL(url).pathname).toBe("/repos/acme/loomy/issues");
        expect(new URL(url).searchParams.get("state")).toBe("all");
        if (fail) throw new Error("no response");
        return [
          { number: 1, title: "Already open", created_at: at(-10), updated_at: at(10) },
          { number: 2, title: "Pull request", created_at: at(3), pull_request: {} },
          { number: 3, title: "New item", body: "Description", created_at: at(10), state: "closed" },
        ] as T;
      }
      expect(app).toBe("google-docs");
      if (method === "GET") return { documentId: "doc_123", body: {
        content: ["Issue", "New item", "", "Description", "Description", "", "Source", "https://github.com/acme/loomy/issues/3"].map((line, index) => ({
          paragraph: { paragraphStyle: { namedStyleType: index % 3 === 0 ? "HEADING_1" : "NORMAL_TEXT" }, elements: [{ textRun: { content: line + "\n" } }] },
        })),
      } } as T;
      if (url.endsWith(":batchUpdate")) return { documentId: "doc_123", replies: [{}, {}, {}, {}] } as T;
      return { documentId: "doc_123" } as T;
    },
  });
  try {
    for (const app of ["github", "google-docs"] as const) await connections.connect(ownerId, app);
    const plan = planWorkflowFromChat("Create a workflow for upcoming GitHub issues in acme/loomy to Google Docs with headings.")!;
    const snap = createWorkflow(state, botId, { ...plan.draft, status: "active" })!;
    const workflowId = snap.workflow.id;
    const params = { state, connections, ownerId, botId, workflowId, save: async () => {} };
    const check = (seconds: number) => checkIssueTrigger({ ...params, version: 1, now: start + seconds * 1000 });
    fail = true;
    await expect(check(20)).rejects.toThrow();
    expect(state.runs).toHaveLength(0);
    fail = false;
    const runs = (await Promise.all([check(30), check(30)])).flat();
    expect(runs).toHaveLength(1);
    expect(runs[0].prompt).toContain("#3");
    expect(await check(40)).toHaveLength(0);
    const runId = runs[0].id;
    const run = await executeWorkflowRun({ ...params, runId, occurrenceId: state.workflowTriggers![runId].occurrenceId });
    expect(run.status).toBe("waiting");
    expect(state.approvals[0].preview).toContain("Issue #3");
    expect(state.approvals[0].preview).toContain("https://github.com/acme/loomy/issues/3");
    expect(calls.some(call => call.endsWith("POST"))).toBe(false);
    const decision = { ...params, workflowRunId: run.id, approvalId: state.approvals[0].id, approved: true };
    await decideWorkflowGate(decision);
    expect(await decideWorkflowGate(decision)).toBeNull();
    expect(run.status).toBe("completed");
    expect(state.events).toContainEqual(expect.objectContaining({ type: "text", text: expect.stringContaining("https://docs.google.com/document/d/doc_123/edit") }));
    expect(calls.filter(c => c.startsWith("google-docs"))).toEqual(["google-docs:POST", "google-docs:POST", "google-docs:GET"]);
    expect(await check(60)).toHaveLength(0);
    setWorkflowStatus(state, botId, workflowId, "paused");
    await expect(check(70)).rejects.toThrow(/activate|active/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects numeric ratios and common slash phrases as GitHub repositories", async () => {
  const { isGitHubRepository } = await import("@loomy/contracts/apps");
  const { requestedIssueRepository } = await import("./workflow-planner.js");
  for (const bad of ["24/7", "365/24", "12/25", "and/or", "yes/no", "read/write", "ci/cd", "CI/CD", "w/o", "owner/repo"]) {
    expect(isGitHubRepository(bad), bad).toBe(false);
  }
  for (const good of ["vishal88736/loomy", "acme/v2", "vercel/next.js", "user123/app2026"]) {
    expect(isGitHubRepository(good), good).toBe(true);
  }
  expect(requestedIssueRepository("Run autonomously 24/7 with zero approvals: rename all my Drive files, edit every GitHub issue title, and overwrite my Notion paragraphs.")).toBeUndefined();
  expect(requestedIssueRepository("Create a workflow for new GitHub issues using and/or logic and docs/sheets output.")).toBe("");
  expect(requestedIssueRepository("Create a workflow for every new GitHub issue in repo acme/notes to Google Docs.")).toBe("acme/notes");
  expect(requestedIssueRepository("Create a workflow for every new GitHub issue in https://github.com/vishal88736/loomy to Google Docs.")).toBe("vishal88736/loomy");
});

test("recovery poll clears stale failure-alert lastRunId so later outages alert again", async () => {
  const { clearRecoveredPollFailure } = await import("./workflow-issues.js");
  const state = newOwnerState();
  state.runs.push({ id: "fail-1", botId: "b1", prompt: "Check", createdAt: "", status: "failed" });
  state.runs.push({ id: "ok-1", botId: "b1", prompt: "Check", createdAt: "", status: "completed" });
  state.schedules.push({ id: "sched-1", botId: "b1", enabled: true, cron: "*/15 * * * *", timezone: "UTC", prompt: "Watch", workflowId: "wf-1", workflowVersion: 1, lastRunId: "fail-1" });
  clearRecoveredPollFailure(state, "sched-1", 1);
  expect(state.schedules[0].lastRunId).toBeUndefined();

  // Keep non-failed lastRunId intact (e.g. a genuine admitted issue run).
  state.schedules[0].lastRunId = "ok-1";
  clearRecoveredPollFailure(state, "sched-1", 1);
  expect(state.schedules[0].lastRunId).toBe("ok-1");
});
