/** Exercise real approval, provider and runner paths without any external writes. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ConnectionService, FixtureStore } from "@loomy/providers";
import { newOwnerState } from "./state.js";
import { createWorkflow, decideWorkflowGate, executeWorkflowRun, planWorkflowFromChat, setWorkflowStatus } from "./workflows.js";
import { checkIssueTrigger } from "./workflow-issues.js";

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
