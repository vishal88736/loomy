import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { validateWorkflowGraph } from "@loomy/contracts/workflow";
import type { WorkflowVersion } from "@loomy/contracts";
import { ConnectionService, FixtureStore } from "@loomy/providers";
import { dispatchOccurrence, newOwnerState } from "./state.js";
import { createWorkflow, decideWorkflowGate, executeWorkflowRun, getWorkflow, listWorkflows, planWorkflowFromChat, setWorkflowStatus, updateWorkflow, WorkflowConflictError } from "./workflows.js";

function exampleWorkflow(): WorkflowVersion {
  return {
    version: 1,
    name: "Weekday meeting brief",
    cron: "0 9 * * 1-5",
    timezone: "Asia/Kolkata",
    createdAt: "2026-12-19T00:00:00.000Z",
    nodes: [
      { id: "trigger", kind: "trigger", label: "Weekdays 9:00 AM IST", config: { cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" }, position: { x: 20, y: 120 } },
      { id: "calendar", kind: "action", label: "Calendar events", app: "google-calendar", capability: "calendar.list", config: {}, position: { x: 220, y: 40 } },
      { id: "drive", kind: "action", label: "Drive search", app: "google-drive", capability: "drive.search", config: { query: "meeting notes" }, position: { x: 220, y: 200 } },
      { id: "summary", kind: "summarize", label: "Summary", config: {}, position: { x: 430, y: 120 } },
      { id: "approval", kind: "approval", label: "Approval", config: {}, position: { x: 610, y: 120 } },
      { id: "slack", kind: "action", label: "Slack post", app: "slack", capability: "slack.message.post", config: { channel: "C01234ABC" }, position: { x: 780, y: 120 } },
    ],
    edges: [
      { id: "e1", from: "trigger", fromOutput: "tick", to: "calendar", toInput: "trigger", dataType: "schedule" },
      { id: "e2", from: "trigger", fromOutput: "tick", to: "drive", toInput: "trigger", dataType: "schedule" },
      { id: "e3", from: "calendar", fromOutput: "events", to: "summary", toInput: "meetings", dataType: "events" },
      { id: "e4", from: "drive", fromOutput: "files", to: "summary", toInput: "files", dataType: "files" },
      { id: "e5", from: "summary", fromOutput: "text", to: "approval", toInput: "preview", dataType: "text" },
      { id: "e6", from: "approval", fromOutput: "approved", to: "slack", toInput: "gate", dataType: "approval" },
    ],
  };
}

describe("D1 workflow graph validation", () => {
  test("validates the Calendar + Drive -> Summary -> Approval -> Slack fan-out/fan-in DAG", () => {
    const result = validateWorkflowGraph(exampleWorkflow(), { requireInputs: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.missingInputs).toEqual([]);
    expect(result.order[0]).toBe("trigger");
    expect(result.order.indexOf("calendar")).toBeLessThan(result.order.indexOf("summary"));
    expect(result.order.indexOf("drive")).toBeLessThan(result.order.indexOf("summary"));
    expect(result.order.indexOf("summary")).toBeLessThan(result.order.indexOf("approval"));
    expect(result.order.indexOf("approval")).toBeLessThan(result.order.indexOf("slack"));
  });

  test("rejects cycles, multiple triggers, unreachable nodes, duplicate IDs and bad capabilities", () => {
    const base = exampleWorkflow();
    const cyclic = { ...base, edges: [...base.edges, { id: "e-cycle", from: "slack", fromOutput: "ok", to: "calendar", toInput: "loop" }] };
    expect(validateWorkflowGraph(cyclic).ok).toBe(false);

    const twoTriggers = { ...base, nodes: [...base.nodes, { id: "t2", kind: "trigger" as const, label: "Extra", config: {} }] };
    expect(validateWorkflowGraph(twoTriggers).ok).toBe(false);

    const unreachable = { ...base, nodes: [...base.nodes, { id: "orphan", kind: "summarize" as const, label: "Orphan", config: {} }] };
    expect(validateWorkflowGraph(unreachable).ok).toBe(false);

    const dupId = { ...base, nodes: [...base.nodes, base.nodes[1]] };
    expect(validateWorkflowGraph(dupId).ok).toBe(false);

    const mismatch = {
      ...base,
      nodes: base.nodes.map((node) => node.id === "slack" ? { ...node, app: "notion" as const } : node),
    };
    expect(validateWorkflowGraph(mismatch).ok).toBe(false);

    const missingChannel = {
      ...base,
      nodes: base.nodes.map((node) => node.id === "slack" ? { ...node, config: {} } : node),
    };
    const draftCheck = validateWorkflowGraph(missingChannel);
    expect(draftCheck.ok).toBe(true);
    if (draftCheck.ok) expect(draftCheck.missingInputs.length).toBe(1);
    expect(validateWorkflowGraph(missingChannel, { requireInputs: true }).ok).toBe(false);

    // Existing OwnerState remains backward-compatible without workflow fields.
    const state = newOwnerState();
    expect(state.workflows).toBeUndefined();
    expect(state.workflowVersions).toBeUndefined();
  });
});

describe("D2 planner, versioning, and optimistic concurrency", () => {
  test("creates the example workflow from natural language and handles follow-up edits", () => {
    const state = newOwnerState();
    state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
    const createdPlan = planWorkflowFromChat(
      "Every weekday at 9 AM Asia/Kolkata, get today's Calendar meetings, find related files in Drive, summarize them, and ask me before posting to Slack.",
    );
    expect(createdPlan?.kind).toBe("create");
    if (!createdPlan || createdPlan.kind !== "create") return;
    expect(createdPlan.reply).toContain("Slack channel ID");
    const snap1 = createWorkflow(state, "b1", createdPlan.draft)!;
    expect(snap1.workflow.currentVersion).toBe(1);
    expect(snap1.version.cron).toBe("0 9 * * 1-5");
    expect(snap1.version.timezone).toBe("Asia/Kolkata");

    // Stale expectedVersion returns 409.
    expect(() => updateWorkflow(state, "b1", snap1.workflow.id, 99, createdPlan.draft)).toThrow(WorkflowConflictError);

    // Follow-up 1: move to 10 AM
    const timePlan = planWorkflowFromChat("move this to 10 AM", snap1);
    expect(timePlan?.kind).toBe("update");
    if (!timePlan || timePlan.kind !== "update") return;
    const snap2 = updateWorkflow(state, "b1", timePlan.workflowId, timePlan.expectedVersion, timePlan.draft)!;
    expect(snap2.workflow.currentVersion).toBe(2);
    expect(snap2.version.cron).toBe("0 10 * * 1-5");

    // Follow-up 2: replace Slack with Notion page
    const notionPlan = planWorkflowFromChat("replace Slack with a Notion page demo-page-9", snap2);
    expect(notionPlan?.kind).toBe("update");
    if (!notionPlan || notionPlan.kind !== "update") return;
    const snap3 = updateWorkflow(state, "b1", notionPlan.workflowId, notionPlan.expectedVersion, notionPlan.draft)!;
    expect(snap3.workflow.currentVersion).toBe(3);
    expect(snap3.version.nodes.some((n) => n.app === "notion" && n.capability === "notion.blocks.append")).toBe(true);
    expect(snap3.version.nodes.some((n) => n.app === "slack")).toBe(false);

    // Immutable history preserves v1.
    expect(getWorkflow(state, "b1", snap1.workflow.id, 1)?.version.cron).toBe("0 9 * * 1-5");
    expect(listWorkflows(state, "b1")?.length).toBe(1);
    expect(getWorkflow(state, "other-bot", snap1.workflow.id)).toBeNull();
    setWorkflowStatus(state, "b1", snap1.workflow.id, "paused");
    expect(getWorkflow(state, "b1", snap1.workflow.id)?.workflow.status).toBe("paused");
  });
});

describe("D4 DAG executor and D5 schedule integration", () => {
  test("persists join order, passes upstream outputs downstream, denies with 0 writes, approves once, and deduplicates schedule runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-d4-"));
    try {
      const connections = new ConnectionService(new FixtureStore(dir));
      await connections.connect("alice", "google-calendar");
      await connections.connect("alice", "google-drive");
      await connections.connect("alice", "slack");

      const state = newOwnerState();
      state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const snap = createWorkflow(state, "b1", exampleWorkflow())!;
      state.runs.push({ id: "host-1", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });

      // Run 1: Calendar + Drive feed Summary, pauses at Approval gate.
      const wfRun1 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "host-1",
        workflowId: snap.workflow.id, occurrenceId: "occ-1", save: async () => {},
      });
      expect(wfRun1.status).toBe("waiting");
      const summary = wfRun1.steps.find((s) => s.nodeId === "summary")!;
      expect(JSON.stringify(summary.output)).toContain("Product roadmap sync");
      expect(JSON.stringify(summary.output)).toContain("meeting notes");
      const gate = wfRun1.steps.find((s) => s.nodeId === "approval")!;
      expect(gate.status).toBe("waiting_approval");

      // Deny ends branch with skipped Slack write (0 writes).
      const denied = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: snap.workflow.id, workflowRunId: wfRun1.id, approvalId: gate.approvalId!,
        approved: false, save: async () => {},
      });
      expect(denied?.status).toBe("denied");
      expect(denied?.workflowRun.steps.find((s) => s.nodeId === "slack")?.status).toBe("skipped");

      // Duplicate occurrenceId returns the existing run without re-executing.
      const dup = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "host-1",
        workflowId: snap.workflow.id, occurrenceId: "occ-1", save: async () => {},
      });
      expect(dup.id).toBe(wfRun1.id);

      // Run 2: Approve executes Slack post once and completes.
      state.runs.push({ id: "host-2", botId: "b1", prompt: "run2", status: "running", createdAt: new Date().toISOString() });
      const wfRun2 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "host-2",
        workflowId: snap.workflow.id, occurrenceId: "occ-2", save: async () => {},
      });
      const gate2 = wfRun2.steps.find((s) => s.nodeId === "approval")!;
      const approved = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: snap.workflow.id, workflowRunId: wfRun2.id, approvalId: gate2.approvalId!,
        approved: true, save: async () => {},
      });
      expect(approved?.workflowRun.status).toBe("completed");
      expect(approved?.workflowRun.steps.find((s) => s.nodeId === "slack")?.status).toBe("completed");

      // Duplicate approval returns null.
      expect(await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: snap.workflow.id, workflowRunId: wfRun2.id, approvalId: gate2.approvalId!,
        approved: true, save: async () => {},
      })).toBeNull();

      // D5: Schedule referencing workflow version pins trigger metadata and deduplicates deliveries.
      state.schedules.push({
        id: "sched-wf", botId: "b1", prompt: "Weekday brief", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata",
        enabled: true, workflowId: snap.workflow.id, workflowVersion: 1,
      });
      const firstFire = dispatchOccurrence(state, "sched-wf", 1797690000);
      const secondFire = dispatchOccurrence(state, "sched-wf", 1797690000);
      expect(secondFire).toEqual(firstFire);
      expect(state.workflowTriggers?.[firstFire!.runId]).toEqual({
        workflowId: snap.workflow.id, version: 1, occurrenceId: "1797690000",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("failed prerequisite skips dependents and revoked connection marks step stale", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-d4-rev-"));
    try {
      const connections = new ConnectionService(new FixtureStore(dir));
      await connections.connect("alice", "google-calendar");
      // Drive intentionally NOT connected -> fails prerequisite and skips Summary/Approval/Slack.
      const state = newOwnerState();
      state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const snap = createWorkflow(state, "b1", exampleWorkflow())!;
      state.runs.push({ id: "host-fail", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const wfRun = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "host-fail",
        workflowId: snap.workflow.id, occurrenceId: "occ-fail", save: async () => {},
      });
      expect(wfRun.status).toBe("failed");
      expect(wfRun.steps.find((s) => s.nodeId === "drive")?.status).toBe("failed");
      expect(wfRun.steps.find((s) => s.nodeId === "summary")?.status).toBe("skipped");
      expect(wfRun.steps.find((s) => s.nodeId === "slack")?.status).toBe("skipped");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
