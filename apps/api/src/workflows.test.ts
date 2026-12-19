import { describe, expect, test } from "vitest";
import { validateWorkflowGraph } from "@loomy/contracts/workflow";
import type { WorkflowVersion } from "@loomy/contracts";
import { newOwnerState } from "./state.js";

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
