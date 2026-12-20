import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseWorkflowDraftInput, parseWorkflowUpdateInput, validateWorkflowGraph } from "@loomy/contracts/workflow";
import type { WorkflowDraftBody, WorkflowVersion } from "@loomy/contracts";
import { ConnectionService, FixtureStore, ProviderError } from "@loomy/providers";
import { dispatchOccurrence, newOwnerState } from "./state.js";
import { expireWorkflowApprovals, draftAndEmitWorkflow, createWorkflow, dayWindowInTimezone, decideWorkflowGate, executeWorkflowRun, getWorkflow, listWorkflows, planWorkflowFromChat, setWorkflowStatus, updateWorkflow, WorkflowConflictError } from "./workflows.js";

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

  test("F10: shared workflow input parsers enforce strict keys, bounds, app/capability checks and expectedVersion", () => {
    const valid = {
      name: "  Daily brief  ",
      nodes: [{ id: "trigger", kind: "trigger", label: "Daily" }],
      edges: [],
    };
    const parsedDraft = parseWorkflowDraftInput(valid);
    expect(parsedDraft.ok).toBe(true);
    if (parsedDraft.ok) {
      expect(parsedDraft.value.name).toBe("Daily brief");
      expect(parsedDraft.value.nodes[0]?.config).toEqual({});
    }
    expect(parseWorkflowDraftInput({ ...valid, extra: true }).ok).toBe(false);
    expect(parseWorkflowDraftInput({ ...valid, nodes: [{ id: "a", kind: "action", label: "Bad", app: "nope" }] }).ok).toBe(false);
    expect(parseWorkflowDraftInput({ ...valid, nodes: [{ id: "a", kind: "action", label: "Bad", capability: "nope" }] }).ok).toBe(false);
    expect(parseWorkflowDraftInput({ ...valid, nodes: [{ id: "a", kind: "trigger", label: "Bad", position: { x: Infinity, y: 0 } }] }).ok).toBe(false);
    expect(parseWorkflowUpdateInput({ ...valid, expectedVersion: 0 }).ok).toBe(false);
    expect(parseWorkflowUpdateInput({ ...valid, expectedVersion: 2, status: "active" }).ok).toBe(false);
    expect(parseWorkflowUpdateInput({ ...valid, expectedVersion: 2 }).ok).toBe(true);
  });

  test("F08: type-compatible cycle and incompatible edge return distinct errors", () => {
    const base = exampleWorkflow();
    const compatibleCycle = {
      ...base,
      edges: [
        ...base.edges,
        { id: "e-cycle", from: "slack", fromOutput: "ok", to: "summary", toInput: "text", dataType: "text" as const },
      ],
    };
    const cycleResult = validateWorkflowGraph(compatibleCycle);
    expect(cycleResult.ok).toBe(false);
    if (!cycleResult.ok) {
      expect(cycleResult.errors.join(" ")).toMatch(/cycle/i);
      expect(cycleResult.errors.join(" ")).not.toMatch(/incompatible|unknown.*port/i);
    }

    const incompatibleEdge = {
      ...base,
      edges: base.edges.map((e) => e.id === "e3" ? { ...e, toInput: "files", dataType: "events" as const } : e),
    };
    const incompatResult = validateWorkflowGraph(incompatibleEdge);
    expect(incompatResult.ok).toBe(false);
    if (!incompatResult.ok) {
      expect(incompatResult.errors.join(" ")).toMatch(/incompatible/i);
      expect(incompatResult.errors.join(" ")).not.toMatch(/cycle/i);
    }
  });

  test("F07: rejects unknown ports, incompatible types, ambiguous mappings, and missing app identities", () => {
    const base = exampleWorkflow();
    const unknownOutput = {
      ...base,
      edges: base.edges.map((edge) => edge.id === "e3" ? { ...edge, fromOutput: "nonexistent" } : edge),
    };
    expect(validateWorkflowGraph(unknownOutput).ok).toBe(false);

    const unknownInput = {
      ...base,
      edges: base.edges.map((edge) => edge.id === "e3" ? { ...edge, toInput: "bogus" } : edge),
    };
    expect(validateWorkflowGraph(unknownInput).ok).toBe(false);

    const incompatible = {
      ...base,
      edges: base.edges.map((edge) => edge.id === "e3" ? { ...edge, toInput: "files", dataType: "events" as const } : edge),
    };
    expect(validateWorkflowGraph(incompatible).ok).toBe(false);

    const ambiguous = {
      ...base,
      edges: [...base.edges, { id: "e-dup", from: "drive", fromOutput: "files", to: "summary", toInput: "files", dataType: "files" as const }],
    };
    expect(validateWorkflowGraph(ambiguous).ok).toBe(false);

    const missingApp = {
      ...base,
      nodes: base.nodes.map((node) => node.id === "calendar" ? { ...node, app: undefined } : node),
    };
    expect(validateWorkflowGraph(missingApp).ok).toBe(false);

    // Planner must ask for missing Notion page ID and Drive query instead of inventing defaults.
    const state = newOwnerState();
    state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
    const draft = planWorkflowFromChat(
      "Every weekday at 9 AM Asia/Kolkata, get today's Calendar meetings, find related files in Drive, summarize them, and ask me before posting to Slack.",
    );
    expect(draft?.kind).toBe("create");
    if (draft?.kind === "create") {
      expect(draft.reply).toContain("Drive search query");
      expect(draft.reply).toContain("Slack channel ID");
      const snap = createWorkflow(state, "b1", draft.draft)!;
      const notionNoPage = planWorkflowFromChat("replace Slack with Notion", snap);
      expect(notionNoPage?.kind).toBe("update");
      if (notionNoPage?.kind === "update") {
        expect(JSON.stringify(notionNoPage.draft.nodes)).not.toContain("demo-page-1");
        expect(notionNoPage.reply).toContain("Notion page ID");
      }
      const notionWithPage = planWorkflowFromChat("replace Slack with a Notion page demo-page-9", snap);
      if (notionWithPage?.kind === "update") {
        const snapV2 = updateWorkflow(state, "b1", snap.workflow.id, 1, notionWithPage.draft)!;
        const msgEdit = planWorkflowFromChat('change message to "Updated summary text"', snapV2);
        expect(msgEdit?.kind).toBe("update");
        if (msgEdit?.kind === "update") {
          const out = msgEdit.draft.nodes.find((n) => n.id === "output");
          expect(out?.config.text).toBe("Updated summary text");
          expect(out?.config.pageId).toBe("demo-page-9");
        }
      }
    }

    // Apostrophes like "today's" must not pair with quoted Drive queries.
    const quoted = planWorkflowFromChat(
      'Every weekday at 9 AM Asia/Kolkata, get today\'s Calendar meetings, find "meeting notes" files in Drive, summarize them, and ask me before posting to Slack.',
    );
    expect(quoted?.kind).toBe("create");
    if (quoted?.kind === "create") {
      const driveNode = quoted.draft.nodes.find((n) => n.capability === "drive.search");
      expect(driveNode?.config.query).toBe("meeting notes");
    }
  });

  test("F07: Calendar timezone window and Calendar-dependent Drive search pass typed port values", async () => {
    const win = dayWindowInTimezone("Asia/Kolkata", new Date("2026-12-19T03:30:00.000Z"));
    expect(win.timeMin).toBe("2026-12-18T18:30:00.000Z");
    expect(win.timeMax).toBe("2026-12-19T18:29:59.999Z");
    expect(win.timeZone).toBe("Asia/Kolkata");

    // Spring-forward DST in America/New_York (2026-03-08: 23-hour local day) with fractional seconds.
    const spring = dayWindowInTimezone("America/New_York", new Date("2026-03-08T18:30:45.789Z"));
    expect(spring.timeMin).toBe("2026-03-08T05:00:00.000Z");
    expect(spring.timeMax).toBe("2026-03-09T03:59:59.999Z");

    // Autumn fall-back DST in America/New_York (2026-11-01: 25-hour local day) with fractional seconds.
    const autumn = dayWindowInTimezone("America/New_York", new Date("2026-11-01T18:15:12.345Z"));
    expect(autumn.timeMin).toBe("2026-11-01T04:00:00.000Z");
    expect(autumn.timeMax).toBe("2026-11-02T04:59:59.999Z");

    // Asia/Kolkata with fractional seconds must keep exact midnight boundaries.
    const istFrac = dayWindowInTimezone("Asia/Kolkata", new Date("2026-12-19T03:30:00.456Z"));
    expect(istFrac.timeMin).toBe("2026-12-18T18:30:00.000Z");
    expect(istFrac.timeMax).toBe("2026-12-19T18:29:59.999Z");

    const dir = await mkdtemp(join(tmpdir(), "loomy-f07-"));
    try {
      const connections = new ConnectionService(new FixtureStore(dir));
      await connections.connect("alice", "google-calendar");
      await connections.connect("alice", "google-drive");
      await connections.connect("alice", "slack");

      const graph: WorkflowDraftBody = {
        name: "Calendar -> Drive",
        cron: "0 9 * * 1-5",
        timezone: "Asia/Kolkata",
        nodes: [
          { id: "trigger", kind: "trigger", label: "Daily", config: { cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" } },
          { id: "calendar", kind: "action", label: "Calendar", app: "google-calendar", capability: "calendar.list", config: {} },
          { id: "drive", kind: "action", label: "Drive", app: "google-drive", capability: "drive.search", config: {} },
          { id: "summary", kind: "summarize", label: "Summary", config: {} },
          { id: "approval", kind: "approval", label: "Approval", config: {} },
          { id: "slack", kind: "action", label: "Slack", app: "slack", capability: "slack.message.post", config: { channel: "C01234ABC" } },
        ],
        edges: [
          { id: "e1", from: "trigger", fromOutput: "tick", to: "calendar", toInput: "trigger", dataType: "schedule" },
          { id: "e2", from: "calendar", fromOutput: "events", to: "drive", toInput: "events", dataType: "events" },
          { id: "e3", from: "calendar", fromOutput: "events", to: "summary", toInput: "meetings", dataType: "events" },
          { id: "e4", from: "drive", fromOutput: "files", to: "summary", toInput: "files", dataType: "files" },
          { id: "e5", from: "summary", fromOutput: "text", to: "approval", toInput: "preview", dataType: "text" },
          { id: "e6", from: "approval", fromOutput: "approved", to: "slack", toInput: "content", dataType: "approval" },
        ],
      };
      expect(validateWorkflowGraph(graph, { requireInputs: true }).ok).toBe(true);
      const state = newOwnerState();
      state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const snap = createWorkflow(state, "b1", graph)!;
      state.runs.push({ id: "r1", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const wfRun = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r1",
        workflowId: snap.workflow.id, occurrenceId: "occ-f07", save: async () => {},
      });
      expect(wfRun.status).toBe("waiting");
      const calStep = wfRun.steps.find((s) => s.nodeId === "calendar")!;
      expect((calStep.input as { timeZone?: string }).timeZone).toBe("Asia/Kolkata");
      const driveStep = wfRun.steps.find((s) => s.nodeId === "drive")!;
      // Drive query is dynamically derived from the first Calendar event title.
      expect((driveStep.input as { query?: string }).query).toBe("Product roadmap sync");
      const summaryStep = wfRun.steps.find((s) => s.nodeId === "summary")!;
      expect(Array.isArray((summaryStep.input as { meetings?: unknown }).meetings)).toBe(true);
      expect(Array.isArray((summaryStep.input as { files?: unknown }).files)).toBe(true);
      expect(JSON.stringify(summaryStep.output)).toContain("Product roadmap sync");
      const gateStep = wfRun.steps.find((s) => s.nodeId === "approval")!;
      const approved = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: snap.workflow.id, workflowRunId: wfRun.id, approvalId: gateStep.approvalId!,
        approved: true, save: async () => {},
      });
      expect(approved?.workflowRun.status).toBe("completed");
      expect(approved?.workflowRun.steps.find((s) => s.nodeId === "slack")?.status).toBe("completed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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

      // D5: Schedule referencing workflow version only fires while active, pins trigger metadata, and deduplicates deliveries.
      state.schedules.push({
        id: "sched-wf", botId: "b1", prompt: "Weekday brief", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata",
        enabled: true, workflowId: snap.workflow.id, workflowVersion: 1,
      });
      expect(dispatchOccurrence(state, "sched-wf", 1797690000)).toBeNull();
      setWorkflowStatus(state, "b1", snap.workflow.id, "active");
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

describe("F01 write consent enforcement", () => {
  test("rejects unapproved direct trigger -> Slack write in validation and at dispatch with zero provider calls", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-f01-"));
    try {
      let providerCalls = 0;
      const connections = new ConnectionService(new FixtureStore(dir), {
        startConnection: async () => ({ providerAccountId: "ca_slack_1", connectLink: "https://connect.composio.dev/link/slack" }),
        status: async () => "connected",
        revoke: async () => {},
        read: async () => [],
        createDraft: async () => {},
        proxy: async <T,>() => {
          providerCalls += 1;
          return { ok: true, ts: "179769.1", channel: "C01234ABC" } as T;
        },
      });
      await connections.connect("alice", "slack");

      const ungated: WorkflowVersion = {
        version: 1,
        name: "Ungated Slack post",
        createdAt: "2026-12-19T00:00:00.000Z",
        nodes: [
          { id: "trigger", kind: "trigger", label: "Start", config: {} },
          { id: "slack", kind: "action", label: "Slack post", app: "slack", capability: "slack.message.post", config: { channel: "C01234ABC", text: "Hello" } },
        ],
        edges: [
          { id: "e1", from: "trigger", fromOutput: "tick", to: "slack", toInput: "content" },
        ],
      };

      // Validation must reject an action with requiresApproval=true that has no direct approval gate ancestor.
      const check = validateWorkflowGraph(ungated);
      expect(check.ok).toBe(false);

      // Even a legacy persisted version bypassing create validation must be revalidated at dispatch and make zero provider calls.
      const state = newOwnerState();
      state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      state.workflows = [{ id: "wf-legacy", botId: "b1", status: "draft", currentVersion: 1, createdAt: ungated.createdAt, updatedAt: ungated.createdAt }];
      state.workflowVersions = { "wf-legacy": [ungated] };
      state.runs.push({ id: "host-f01", botId: "b1", prompt: "run", status: "running", createdAt: ungated.createdAt });

      await expect(executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "host-f01",
        workflowId: "wf-legacy", occurrenceId: "occ-f01", save: async () => {},
      })).rejects.toThrow(/approval/i);
      expect(providerCalls).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects one gate covering two writes, enforces separate consent per write, and prevents calls on reconnect/cancel/dup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-f01-multi-"));
    try {
      let slackCalls = 0;
      let notionCalls = 0;
      let connSeq = 0;
      const connections = new ConnectionService(new FixtureStore(dir), {
        startConnection: async (_owner: string, app?: string) => ({ providerAccountId: `ca_${app}_${++connSeq}`, connectLink: "https://connect.composio.dev/link/test" }),
        status: async () => "connected",
        revoke: async () => {},
        read: async () => [],
        createDraft: async () => {},
        proxy: async <T,>(_owner: string, _acc: string, app: string) => {
          if (app === "slack") {
            slackCalls += 1;
            return { ok: true, ts: "179769.1", channel: "C01234ABC" } as T;
          }
          notionCalls += 1;
          return { results: [{ id: "blk-1" }] } as T;
        },
      });
      const slackConn = await connections.connect("alice", "slack");
      await connections.connect("alice", "notion");

      // One gate fanning out to two writes must be rejected.
      const blanket: WorkflowVersion = {
        version: 1, name: "Blanket gate", createdAt: "2026-12-19T00:00:00.000Z",
        nodes: [
          { id: "t", kind: "trigger", label: "Start", config: {} },
          { id: "g", kind: "approval", label: "One gate", config: {} },
          { id: "s", kind: "action", label: "Slack", app: "slack", capability: "slack.message.post", config: { channel: "C01234ABC", text: "Hi" } },
          { id: "n", kind: "action", label: "Notion", app: "notion", capability: "notion.blocks.append", config: { pageId: "demo-page-1", text: "Hi" } },
        ],
        edges: [
          { id: "e1", from: "t", fromOutput: "tick", to: "g", toInput: "trigger" },
          { id: "e2", from: "g", fromOutput: "approved", to: "s", toInput: "content" },
          { id: "e3", from: "g", fromOutput: "approved", to: "n", toInput: "content" },
        ],
      };
      expect(validateWorkflowGraph(blanket).ok).toBe(false);

      // Reconnecting Slack under a new connectionId invalidates the pending approval (stale -> 0 calls).
      const state = newOwnerState();
      state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const snap = createWorkflow(state, "b1", {
        name: "Two writes",
        nodes: [
          { id: "t", kind: "trigger", label: "Start", config: {} },
          { id: "g1", kind: "approval", label: "Approve Slack", config: {} },
          { id: "s", kind: "action", label: "Slack", app: "slack", capability: "slack.message.post", config: { channel: "C01234ABC", text: "Hi" } },
          { id: "g2", kind: "approval", label: "Approve Notion", config: {} },
          { id: "n", kind: "action", label: "Notion", app: "notion", capability: "notion.blocks.append", config: { pageId: "demo-page-1", text: "Hi" } },
        ],
        edges: [
          { id: "e1", from: "t", fromOutput: "tick", to: "g1", toInput: "trigger" },
          { id: "e2", from: "g1", fromOutput: "approved", to: "s", toInput: "content" },
          { id: "e3", from: "s", fromOutput: "result", to: "g2", toInput: "preview" },
          { id: "e4", from: "g2", fromOutput: "approved", to: "n", toInput: "content" },
        ],
      })!;
      state.runs.push({ id: "r1", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const wfRun1 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r1",
        workflowId: snap.workflow.id, occurrenceId: "occ-reconn", save: async () => {},
      });
      const gate1 = wfRun1.steps.find((s) => s.nodeId === "g1")!;
      // Revoke and reconnect -> new connectionId.
      await connections.revoke("alice", slackConn.id);
      const reconnected = await connections.connect("alice", "slack");
      expect(reconnected.id).not.toBe(slackConn.id);
      const staleRes = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: snap.workflow.id, workflowRunId: wfRun1.id, approvalId: gate1.approvalId!,
        approved: true, save: async () => {},
      });
      expect(staleRes?.status).toBe("stale");
      expect(slackCalls).toBe(0);

      // Fresh run: approve gate 1 (exactly 1 Slack call across duplicate approval), pauses at gate 2 (0 Notion calls!).
      state.runs.push({ id: "r2", botId: "b1", prompt: "run2", status: "running", createdAt: new Date().toISOString() });
      const wfRun2 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r2",
        workflowId: snap.workflow.id, occurrenceId: "occ-two", save: async () => {},
      });
      const g1 = wfRun2.steps.find((s) => s.nodeId === "g1")!;
      expect(state.approvals.find((a) => a.id === g1.approvalId)?.preview).toContain("C01234ABC");
      // Simultaneous approve + replay after success -> 1 call total.
      await Promise.all([
        decideWorkflowGate({ state, connections, ownerId: "alice", botId: "b1", workflowId: snap.workflow.id, workflowRunId: wfRun2.id, approvalId: g1.approvalId!, approved: true, save: async () => {} }),
        decideWorkflowGate({ state, connections, ownerId: "alice", botId: "b1", workflowId: snap.workflow.id, workflowRunId: wfRun2.id, approvalId: g1.approvalId!, approved: true, save: async () => {} }),
      ]);
      expect(slackCalls).toBe(1);
      expect(wfRun2.steps.find((s) => s.nodeId === "s")?.output).toBeTruthy();
      expect(notionCalls).toBe(0);
      expect(wfRun2.status).toBe("waiting");
      const g2 = wfRun2.steps.find((s) => s.nodeId === "g2")!;
      expect(g2.status).toBe("waiting_approval");
      // Replay g1 after success makes zero extra calls.
      expect(await decideWorkflowGate({ state, connections, ownerId: "alice", botId: "b1", workflowId: snap.workflow.id, workflowRunId: wfRun2.id, approvalId: g1.approvalId!, approved: true, save: async () => {} })).toBeNull();
      expect(slackCalls).toBe(1);
      // Approve g2 -> exactly 1 Notion call.
      const fin = await decideWorkflowGate({ state, connections, ownerId: "alice", botId: "b1", workflowId: snap.workflow.id, workflowRunId: wfRun2.id, approvalId: g2.approvalId!, approved: true, save: async () => {} });
      expect(fin?.workflowRun.status).toBe("completed");
      expect(notionCalls).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F01: editing workflow destination or payload invalidates pending v1 approval across editor, chat, and delayed account refresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-f01-edit-"));
    try {
      const sent: { channel?: string; text?: string }[] = [];
      let listHook: (() => void) | undefined;
      const connections = new ConnectionService(new FixtureStore(dir), {
        startConnection: async () => ({ providerAccountId: "acct-s", connectLink: "https://connect.composio.dev/link/s" }),
        status: async () => {
          listHook?.();
          return "connected";
        },
        revoke: async () => {},
        read: async () => [],
        createDraft: async () => {},
        proxy: async (_ownerId, _acct, _app, _url, _method, body) => {
          sent.push(body as { channel?: string; text?: string });
          return { ok: true, ts: "1797690000.000100", channel: (body as { channel?: string }).channel } as never;
        },
      });
      await connections.connect("alice", "slack");
      await connections.list("alice", "slack");

      const mkGraph = (channel: string, text: string): WorkflowDraftBody => ({
        name: "Channel brief",
        cron: "0 9 * * 1-5",
        timezone: "Asia/Kolkata",
        nodes: [
          { id: "t", kind: "trigger", label: "Start", config: { cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" } },
          { id: "g", kind: "approval", label: "Approve Slack", config: {} },
          { id: "s", kind: "action", label: "Slack post", app: "slack", capability: "slack.message.post", config: { channel, text } },
        ],
        edges: [
          { id: "e1", from: "t", fromOutput: "tick", to: "g", toInput: "trigger" },
          { id: "e2", from: "g", fromOutput: "approved", to: "s", toInput: "content" },
        ],
      });

      // 1. Editor update invalidates pending v1 approval (channel A -> B).
      const state = newOwnerState();
      state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const v1 = createWorkflow(state, "b1", mkGraph("C01234AAA", "Hello A"))!;
      state.runs.push({ id: "r1", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const wfRun1 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r1",
        workflowId: v1.workflow.id, occurrenceId: "occ-v1", save: async () => {},
      });
      const g1 = wfRun1.steps.find((s) => s.nodeId === "g")!;
      const v2 = updateWorkflow(state, "b1", v1.workflow.id, 1, mkGraph("C01234BBB", "Hello B"))!;
      expect(v2.workflow.currentVersion).toBe(2);
      // Immutable v1 history stays intact.
      expect(getWorkflow(state, "b1", v1.workflow.id, 1)?.version.nodes.find((n) => n.id === "s")?.config.channel).toBe("C01234AAA");
      const oldDecision = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: v1.workflow.id, workflowRunId: wfRun1.id, approvalId: g1.approvalId!,
        approved: true, save: async () => {},
      });
      expect(sent).toHaveLength(0);
      expect(oldDecision === null || oldDecision.status === "stale").toBe(true);
      expect(wfRun1.status).toBe("interrupted");
      expect(state.runs[0].status).toBe("interrupted");
      expect(state.approvals.find((a) => a.id === g1.approvalId)?.status).toBe("stale");
      // Retrying old card makes zero calls.
      expect(await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: v1.workflow.id, workflowRunId: wfRun1.id, approvalId: g1.approvalId!,
        approved: true, save: async () => {},
      })).toBeNull();
      expect(sent).toHaveLength(0);

      // 2. Edit committed WHILE decideWorkflowGate awaits account refresh invalidates v2 approval before dispatch.
      state.runs.push({ id: "r2", botId: "b1", prompt: "run2", status: "running", createdAt: new Date().toISOString() });
      const wfRun2 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r2",
        workflowId: v1.workflow.id, occurrenceId: "occ-v2-race", save: async () => {},
      });
      const g2 = wfRun2.steps.find((s) => s.nodeId === "g")!;
      let editedDuringRefresh = false;
      listHook = () => {
        if (!editedDuringRefresh) {
          editedDuringRefresh = true;
          updateWorkflow(state, "b1", v1.workflow.id, 2, mkGraph("C01234CCC", "Hello C"));
        }
      };
      const raced = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: v1.workflow.id, workflowRunId: wfRun2.id, approvalId: g2.approvalId!,
        approved: true, save: async () => {},
      });
      listHook = undefined;
      expect(sent).toHaveLength(0);
      expect(raced?.status).toBe("stale");
      expect(wfRun2.status).toBe("interrupted");

      // 3. Fresh v3 preview approved twice concurrently -> exactly 1 call to C01234CCC with "Hello C".
      state.runs.push({ id: "r3", botId: "b1", prompt: "run3", status: "running", createdAt: new Date().toISOString() });
      const wfRun3 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r3",
        workflowId: v1.workflow.id, occurrenceId: "occ-v3", save: async () => {},
      });
      const g3 = wfRun3.steps.find((s) => s.nodeId === "g")!;
      expect(state.approvals.find((a) => a.id === g3.approvalId)?.preview).toContain("C01234CCC");
      await Promise.all([
        decideWorkflowGate({ state, connections, ownerId: "alice", botId: "b1", workflowId: v1.workflow.id, workflowRunId: wfRun3.id, approvalId: g3.approvalId!, approved: true, save: async () => {} }),
        decideWorkflowGate({ state, connections, ownerId: "alice", botId: "b1", workflowId: v1.workflow.id, workflowRunId: wfRun3.id, approvalId: g3.approvalId!, approved: true, save: async () => {} }),
      ]);
      expect(sent).toEqual([{ channel: "C01234CCC", text: "Hello C" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("F02 persisted checkpoint recovery and reconciliation", () => {
  test("resumes a persisted running checkpoint after restart without duplicating completed steps or uncertain writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-f02-"));
    try {
      let readCalls = 0;
      let writeCalls = 0;
      let loseWrite = true;
      const connections = new ConnectionService(new FixtureStore(dir), {
        startConnection: async (_o: string, app?: string) => ({ providerAccountId: `ca_${app}`, connectLink: "https://connect.composio.dev/link/test" }),
        status: async () => "connected",
        revoke: async () => {},
        read: async () => [],
        createDraft: async () => {},
        proxy: async <T,>(_o: string, _a: string, app: string, url: string) => {
          if (app === "google-calendar" || app === "google-drive") {
            readCalls += 1;
            return (app === "google-calendar" ? { items: [{ id: "e1", summary: "Sync", start: { dateTime: "2026-12-19T05:00:00Z" }, end: { dateTime: "2026-12-19T05:30:00Z" } }] } : { files: [{ id: "f1", name: "Notes" }] }) as T;
          }
          if (app === "slack" && url.includes("chat.postMessage")) {
            writeCalls += 1;
            if (loseWrite) throw new Error("network dropped after Slack accepted message");
            return { ok: true, ts: "1.2", channel: "C01234ABC" } as T;
          }
          return {} as T;
        },
      });
      await connections.connect("alice", "google-calendar");
      await connections.connect("alice", "google-drive");
      await connections.connect("alice", "slack");

      const state = newOwnerState();
      state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const snap = createWorkflow(state, "b1", exampleWorkflow())!;
      state.runs.push({ id: "host-f02", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });

      // Seed a checkpoint stopped right after saving completed trigger (simulates crash after step 1).
      state.workflowRuns = [{
        id: "wfr-crash",
        workflowId: snap.workflow.id,
        version: 1,
        botId: "b1",
        runId: "host-f02",
        occurrenceId: "occ-f02",
        status: "running",
        createdAt: new Date().toISOString(),
        steps: [
          { nodeId: "trigger", label: "Weekdays 9:00 AM IST", status: "completed", attempt: 1, idempotencyKey: "occ-f02:trigger", output: { occurrenceId: "occ-f02" } },
          { nodeId: "calendar", label: "Calendar events", status: "pending", attempt: 0, idempotencyKey: "occ-f02:calendar" },
          { nodeId: "drive", label: "Drive search", status: "pending", attempt: 0, idempotencyKey: "occ-f02:drive" },
          { nodeId: "summary", label: "Summary", status: "pending", attempt: 0, idempotencyKey: "occ-f02:summary" },
          { nodeId: "approval", label: "Approval", status: "pending", attempt: 0, idempotencyKey: "occ-f02:approval" },
          { nodeId: "slack", label: "Slack post", status: "pending", attempt: 0, idempotencyKey: "occ-f02:slack" },
        ],
      }];

      // Delivering the same occurrence must resume pending reads and pause at Approval!
      const resumed = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "host-f02",
        workflowId: snap.workflow.id, occurrenceId: "occ-f02", save: async () => {},
      });
      expect(resumed.id).toBe("wfr-crash");
      expect(resumed.status).toBe("waiting");
      expect(resumed.steps.find((s) => s.nodeId === "trigger")?.attempt).toBe(1);
      expect(resumed.steps.find((s) => s.nodeId === "calendar")?.status).toBe("completed");
      expect(resumed.steps.find((s) => s.nodeId === "drive")?.status).toBe("completed");
      expect(resumed.steps.find((s) => s.nodeId === "approval")?.status).toBe("waiting_approval");
      expect(readCalls).toBe(2);

      // Approve while write response is lost -> pauses as uncertain/interrupted, never posts twice on redelivery.
      const gate = resumed.steps.find((s) => s.nodeId === "approval")!;
      const uncertain = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: snap.workflow.id, workflowRunId: resumed.id, approvalId: gate.approvalId!,
        approved: true, save: async () => {},
      });
      expect(uncertain?.status).toBe("uncertain");
      expect(uncertain?.workflowRun.status).toBe("interrupted");
      expect(writeCalls).toBe(1);

      loseWrite = false;
      const replayed = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "host-f02",
        workflowId: snap.workflow.id, occurrenceId: "occ-f02", save: async () => {},
      });
      expect(replayed.status).toBe("interrupted");
      expect(writeCalls).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("retries transient 429 reads, cancels mid-action, and skips expired runs after approval", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-f02-edge-"));
    try {
      let calAttempts = 0;
      const connections = new ConnectionService(new FixtureStore(dir), {
        startConnection: async (_o: string, app?: string) => ({ providerAccountId: `ca_${app}`, connectLink: "https://connect.composio.dev/link/test" }),
        status: async () => "connected",
        revoke: async () => {},
        read: async () => [],
        createDraft: async () => {},
        proxy: async <T,>(_o: string, _a: string, app: string) => {
          if (app === "google-calendar") {
            calAttempts += 1;
            if (calAttempts === 1) throw new ProviderError(429, "Rate limit");
            return { items: [{ id: "e1", summary: "Retry OK", start: { dateTime: "2026-12-19T05:00:00Z" }, end: { dateTime: "2026-12-19T05:30:00Z" } }] } as T;
          }
          if (app === "google-drive") return { files: [{ id: "f1", name: "Notes" }] } as T;
          return { ok: true, ts: "1", channel: "C01234ABC" } as T;
        },
      });
      await connections.connect("alice", "google-calendar");
      await connections.connect("alice", "google-drive");
      await connections.connect("alice", "slack");

      const state = newOwnerState();
      state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const snap = createWorkflow(state, "b1", exampleWorkflow())!;
      state.runs.push({ id: "host-429", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const wfRun = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "host-429",
        workflowId: snap.workflow.id, occurrenceId: "occ-429", save: async () => {},
      });
      expect(calAttempts).toBe(2);
      expect(wfRun.status).toBe("waiting");

      // Cancel host run while waiting at approval -> deny/cancel with zero writes.
      state.runs[0].status = "cancelled";
      const gate = wfRun.steps.find((s) => s.nodeId === "approval")!;
      const cancelled = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1",
        workflowId: snap.workflow.id, workflowRunId: wfRun.id, approvalId: gate.approvalId!,
        approved: true, save: async () => {},
      });
      expect(cancelled?.workflowRun.status).toBe("cancelled");
      expect(cancelled?.workflowRun.steps.find((s) => s.nodeId === "slack")?.status).toBe("skipped");

      // Expired run deadline after approval fails cleanly with zero writes.
      const stateExp = newOwnerState();
      stateExp.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const snapExp = createWorkflow(stateExp, "b1", exampleWorkflow())!;
      stateExp.runs.push({ id: "host-exp", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const wfExp = await executeWorkflowRun({
        state: stateExp, connections, ownerId: "alice", botId: "b1", runId: "host-exp",
        workflowId: snapExp.workflow.id, occurrenceId: "occ-exp", save: async () => {},
      });
      wfExp.createdAt = new Date(Date.now() - 120_000).toISOString();
      wfExp.deadlineAt = new Date(Date.now() - 60_000).toISOString();
      const gateExp = wfExp.steps.find((s) => s.nodeId === "approval")!;
      const expired = await decideWorkflowGate({
        state: stateExp, connections, ownerId: "alice", botId: "b1",
        workflowId: snapExp.workflow.id, workflowRunId: wfExp.id, approvalId: gateExp.approvalId!,
        approved: true, maxRuntimeMs: 60_000, save: async () => {},
      });
      expect(expired?.status).toBe("failed");
      expect(expired?.workflowRun.status).toBe("failed");
      expect(stateExp.runs[0].status).toBe("failed");

      // Invalid cron fails before mutating workflow state.
      expect(() => createWorkflow(stateExp, "b1", {
        name: "Bad cron",
        cron: "not a cron",
        timezone: "UTC",
        nodes: [{ id: "t", kind: "trigger", label: "Start", config: {} }],
        edges: [],
      })).toThrow(WorkflowConflictError);
      expect(stateExp.workflows).toHaveLength(1);

      // Missing sheets.append parameters are reported in validation.
      const missingSheet = validateWorkflowGraph({
        nodes: [
          { id: "t", kind: "trigger", label: "Start", config: {} },
          { id: "g", kind: "approval", label: "Approve", config: {} },
          { id: "sh", kind: "action", label: "Sheet", app: "google-sheets", capability: "sheets.append", config: {} },
        ],
        edges: [
          { id: "e1", from: "t", fromOutput: "tick", to: "g", toInput: "trigger" },
          { id: "e2", from: "g", fromOutput: "approved", to: "sh", toInput: "content" },
        ],
      }, { requireInputs: true });
      expect(missingSheet.ok).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F02: enforces original deadline across async refresh, final persistence, and restart recovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-f02-deadline-"));
    const realNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
      let writeCalls = 0;
      let statusHook: (() => void) | undefined;
      let loseResponse = false;
      const store = new FixtureStore(dir);
      const connections = new ConnectionService(store, {
        startConnection: async () => ({ providerAccountId: "acct-s", connectLink: "https://connect.composio.dev/link/s" }),
        status: async () => {
          statusHook?.();
          return "connected";
        },
        revoke: async () => {},
        read: async () => [],
        createDraft: async () => {},
        proxy: async () => {
          writeCalls += 1;
          if (loseResponse) throw new Error("lost write response");
          return { ok: true, ts: "1797690000.000100", channel: "C01234ABC" } as never;
        },
      });
      await connections.connect("alice", "slack");
      await connections.list("alice", "slack");

      const graph: WorkflowDraftBody = {
        name: "Deadline DAG",
        nodes: [
          { id: "t", kind: "trigger", label: "Start", config: {} },
          { id: "g", kind: "approval", label: "Approve", config: {} },
          { id: "s", kind: "action", label: "Slack", app: "slack", capability: "slack.message.post", config: { channel: "C01234ABC", text: "Hi" } },
        ],
        edges: [
          { id: "e1", from: "t", fromOutput: "tick", to: "g", toInput: "trigger" },
          { id: "e2", from: "g", fromOutput: "approved", to: "s", toInput: "content" },
        ],
      };

      // The initial checkpoint consumes the original budget too.
      const initialState = newOwnerState();
      initialState.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const initialWf = createWorkflow(initialState, "b1", graph)!;
      initialState.runs.push({ id: "r-initial", botId: "b1", prompt: "run", status: "running", createdAt: new Date(now).toISOString() });
      const expiredInitial = await executeWorkflowRun({
        state: initialState, connections, ownerId: "alice", botId: "b1",
        runId: "r-initial", workflowId: initialWf.workflow.id,
        occurrenceId: "occ-initial", maxRuntimeMs: 70, save: async () => { now += 100; },
      });
      expect(expiredInitial.status).toBe("failed");
      expect(expiredInitial.steps[0].status).toBe("failed");
      expect(initialState.approvals).toHaveLength(0);

      // 1. Recovery must honor original deadline (not grant a fresh 60s budget).
      const recState = newOwnerState();
      recState.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const recWf = createWorkflow(recState, "b1", graph)!;
      recState.runs.push({ id: "r-rec", botId: "b1", prompt: "run", status: "running", createdAt: new Date(now).toISOString() });
      const initialRec = await executeWorkflowRun({
        state: recState, connections, ownerId: "alice", botId: "b1", runId: "r-rec",
        workflowId: recWf.workflow.id, occurrenceId: "occ-rec-exp", maxRuntimeMs: 70, save: async () => {},
      });
      expect(initialRec.status).toBe("waiting");
      // Simulate a crashed safe checkpoint whose original deadline already elapsed.
      initialRec.status = "running";
      initialRec.steps.find((s) => s.nodeId === "g")!.status = "pending";
      now += 100;
      const resumed = await executeWorkflowRun({
        state: recState, connections, ownerId: "alice", botId: "b1", runId: "r-rec",
        workflowId: recWf.workflow.id, occurrenceId: "occ-rec-exp", maxRuntimeMs: 60_000, save: async () => {},
      });
      expect(resumed.status).toBe("failed");
      expect(recState.runs.find((r) => r.id === "r-rec")?.status).toBe("failed");
      expect(writeCalls).toBe(0);

      // 2. Expiry during delayed account refresh (70ms budget, +100ms status delay) -> 0 writes, failed.
      const st2 = newOwnerState();
      st2.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const wf2 = createWorkflow(st2, "b1", graph)!;
      st2.runs.push({ id: "r-2", botId: "b1", prompt: "run", status: "running", createdAt: new Date(now).toISOString() });
      const run2 = await executeWorkflowRun({
        state: st2, connections, ownerId: "alice", botId: "b1", runId: "r-2",
        workflowId: wf2.workflow.id, occurrenceId: "occ-2", maxRuntimeMs: 70, save: async () => {},
      });
      const g2 = run2.steps.find((s) => s.nodeId === "g")!;
      statusHook = () => { now += 100; };
      const expRefresh = await decideWorkflowGate({
        state: st2, connections, ownerId: "alice", botId: "b1",
        workflowId: wf2.workflow.id, workflowRunId: run2.id, approvalId: g2.approvalId!,
        approved: true, maxRuntimeMs: 70, save: async () => {},
      });
      statusHook = undefined;
      expect(writeCalls).toBe(0);
      expect(expRefresh?.workflowRun.status).toBe("failed");
      expect(st2.runs[0].status).toBe("failed");

      // 3. Expiry during final provider validation inside respondApproval -> 0 writes, failed.
      const st3 = newOwnerState();
      st3.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const wf3 = createWorkflow(st3, "b1", graph)!;
      st3.runs.push({ id: "r-3", botId: "b1", prompt: "run", status: "running", createdAt: new Date(now).toISOString() });
      const run3 = await executeWorkflowRun({
        state: st3, connections, ownerId: "alice", botId: "b1", runId: "r-3",
        workflowId: wf3.workflow.id, occurrenceId: "occ-3", maxRuntimeMs: 70, save: async () => {},
      });
      const g3 = run3.steps.find((s) => s.nodeId === "g")!;
      let statusCalls = 0;
      statusHook = () => {
        statusCalls += 1;
        // Second status call happens inside respondApproval -> requireInTx!
        if (statusCalls === 2) now += 100;
      };
      const expFinal = await decideWorkflowGate({
        state: st3, connections, ownerId: "alice", botId: "b1",
        workflowId: wf3.workflow.id, workflowRunId: run3.id, approvalId: g3.approvalId!,
        approved: true, maxRuntimeMs: 70, save: async () => {},
      });
      statusHook = undefined;
      expect(writeCalls).toBe(0);
      expect(expFinal?.workflowRun.status).toBe("failed");

      // 4. Expiry during save right before dispatch -> 0 writes, failed.
      const st4 = newOwnerState();
      st4.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const wf4 = createWorkflow(st4, "b1", graph)!;
      st4.runs.push({ id: "r-4", botId: "b1", prompt: "run", status: "running", createdAt: new Date(now).toISOString() });
      const run4 = await executeWorkflowRun({
        state: st4, connections, ownerId: "alice", botId: "b1", runId: "r-4",
        workflowId: wf4.workflow.id, occurrenceId: "occ-4", maxRuntimeMs: 70, save: async () => {},
      });
      const g4 = run4.steps.find((s) => s.nodeId === "g")!;
      let bumpedInSave = false;
      const expSave = await decideWorkflowGate({
        state: st4, connections, ownerId: "alice", botId: "b1",
        workflowId: wf4.workflow.id, workflowRunId: run4.id, approvalId: g4.approvalId!,
        approved: true, maxRuntimeMs: 70, save: async () => { if (!bumpedInSave) { bumpedInSave = true; now += 100; } },
      });
      expect(writeCalls).toBe(0);
      expect(expSave?.workflowRun.status).toBe("failed");

      // Expiry during the provider's durable uncertainty write must also prevent dispatch.
      const persistedState = newOwnerState();
      persistedState.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const persistedWf = createWorkflow(persistedState, "b1", graph)!;
      persistedState.runs.push({ id: "r-persist", botId: "b1", prompt: "run", status: "running", createdAt: new Date(now).toISOString() });
      const persistedRun = await executeWorkflowRun({
        state: persistedState, connections, ownerId: "alice", botId: "b1",
        runId: "r-persist", workflowId: persistedWf.workflow.id,
        occurrenceId: "occ-persist", maxRuntimeMs: 70, save: async () => {},
      });
      const uncertaintyWrite = store.write.bind(store);
      store.write = async (namespace, id, data) => {
        await uncertaintyWrite(namespace, id, data);
        if (JSON.stringify(data).includes('"status":"uncertain"')) now += 100;
      };
      try {
        const expired = await decideWorkflowGate({
          state: persistedState, connections, ownerId: "alice", botId: "b1",
          workflowId: persistedWf.workflow.id, workflowRunId: persistedRun.id,
          approvalId: persistedRun.steps.find((step) => step.nodeId === "g")!.approvalId!,
          approved: true, save: async () => {},
        });
        expect(writeCalls).toBe(0);
        expect(expired?.workflowRun.status).toBe("failed");
        expect(persistedState.runs[0].status).toBe("failed");
      } finally {
        store.write = uncertaintyWrite;
      }

      // 5. Timely approval executes once; post-dispatch lost response stays uncertain/interrupted.
      const st5 = newOwnerState();
      st5.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const wf5 = createWorkflow(st5, "b1", graph)!;
      st5.runs.push({ id: "r-5", botId: "b1", prompt: "run", status: "running", createdAt: new Date(now).toISOString() });
      const run5 = await executeWorkflowRun({
        state: st5, connections, ownerId: "alice", botId: "b1", runId: "r-5",
        workflowId: wf5.workflow.id, occurrenceId: "occ-5", maxRuntimeMs: 5_000, save: async () => {},
      });
      const g5 = run5.steps.find((s) => s.nodeId === "g")!;
      loseResponse = true;
      const lost = await decideWorkflowGate({
        state: st5, connections, ownerId: "alice", botId: "b1",
        workflowId: wf5.workflow.id, workflowRunId: run5.id, approvalId: g5.approvalId!,
        approved: true, maxRuntimeMs: 5_000, save: async () => {},
      });
      expect(writeCalls).toBe(1);
      expect(lost?.status).toBe("uncertain");
      expect(lost?.workflowRun.status).toBe("interrupted");
      expect(st5.runs[0].status).toBe("interrupted");
      loseResponse = false;

      // 6. Denial remains available after expiry with zero writes.
      const st6 = newOwnerState();
      st6.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const wf6 = createWorkflow(st6, "b1", graph)!;
      st6.runs.push({ id: "r-6", botId: "b1", prompt: "run", status: "running", createdAt: new Date(now).toISOString() });
      const run6 = await executeWorkflowRun({
        state: st6, connections, ownerId: "alice", botId: "b1", runId: "r-6",
        workflowId: wf6.workflow.id, occurrenceId: "occ-6", maxRuntimeMs: 70, save: async () => {},
      });
      now += 100;
      const g6 = run6.steps.find((s) => s.nodeId === "g")!;
      const denied = await decideWorkflowGate({
        state: st6, connections, ownerId: "alice", botId: "b1",
        workflowId: wf6.workflow.id, workflowRunId: run6.id, approvalId: g6.approvalId!,
        approved: false, maxRuntimeMs: 70, save: async () => {},
      });
      expect(writeCalls).toBe(1);
      expect(denied?.status).toBe("denied");
    } finally {
      Date.now = realNow;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F01: payload-only edit and destination edit during final provider persistence prevent old writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loomy-f01-persist-race-"));
    try {
      const sent: { channel: string; text: string }[] = [];
      const store = new FixtureStore(dir);
      const connections = new ConnectionService(store, {
        startConnection: async () => ({ providerAccountId: "acct-s", connectLink: "https://connect.composio.dev/link/s" }),
        status: async () => "connected",
        revoke: async () => {},
        read: async () => [],
        createDraft: async () => {},
        proxy: async (_o, _a, _app, _url, _method, body) => {
          const payload = body as { channel: string; text: string };
          sent.push({ channel: payload.channel, text: payload.text });
          return { ok: true, ts: "1797690000.000100", channel: payload.channel } as never;
        },
      });
      await connections.connect("alice", "slack");
      await connections.list("alice", "slack");

      const makeGraph = (channel: string, text: string): WorkflowDraftBody => ({
        name: "Persist race DAG",
        nodes: [
          { id: "t", kind: "trigger", label: "Start", config: {} },
          { id: "g", kind: "approval", label: "Approve", config: {} },
          { id: "s", kind: "action", label: "Slack", app: "slack", capability: "slack.message.post", config: { channel, text } },
        ],
        edges: [
          { id: "e1", from: "t", fromOutput: "tick", to: "g", toInput: "trigger" },
          { id: "e2", from: "g", fromOutput: "approved", to: "s", toInput: "content" },
        ],
      });

      const state = newOwnerState();
      state.bots.push({ id: "b1", name: "Ops", instructions: "", createdAt: "" });
      const v1 = createWorkflow(state, "b1", makeGraph("C01234AAA", "Original body"))!;
      const wfId = v1.workflow.id;
      const origWrite = store.write.bind(store);

      // 1. Payload-only edit during final provider persistence -> 0 writes, stale/interrupted.
      state.runs.push({ id: "r-v1", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const run1 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r-v1", workflowId: wfId, versionNumber: 1,
        occurrenceId: "occ-1", save: async () => {},
      });
      let edited = false;
      store.write = async (ns, id, data) => {
        await origWrite(ns, id, data);
        if (!edited && JSON.stringify(data).includes('"status":"uncertain"')) {
          edited = true;
          updateWorkflow(state, "b1", wfId, 1, makeGraph("C01234AAA", "Edited body"));
        }
      };
      const payloadRace = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1", workflowId: wfId, workflowRunId: run1.id,
        approvalId: run1.steps.find((s) => s.nodeId === "g")!.approvalId!, approved: true, save: async () => {},
      });
      store.write = origWrite;
      expect(sent).toHaveLength(0);
      expect(payloadRace?.status).toBe("stale");
      expect(payloadRace?.workflowRun.status).toBe("interrupted");
      expect(state.runs.find((r) => r.id === "r-v1")?.status).toBe("interrupted");

      // Fresh v2 approval executes once with the edited payload.
      state.runs.push({ id: "r-v2", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const run2 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r-v2", workflowId: wfId, versionNumber: 2,
        occurrenceId: "occ-2", save: async () => {},
      });
      const v2Ok = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1", workflowId: wfId, workflowRunId: run2.id,
        approvalId: run2.steps.find((s) => s.nodeId === "g")!.approvalId!, approved: true, save: async () => {},
      });
      expect(v2Ok?.workflowRun.status).toBe("completed");
      expect(sent).toEqual([{ channel: "C01234AAA", text: "Edited body" }]);

      // 2. Destination edit during final provider persistence -> 0 old-destination writes, stale/interrupted.
      state.runs.push({ id: "r-v2-dest", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const run2b = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r-v2-dest", workflowId: wfId, versionNumber: 2,
        occurrenceId: "occ-2b", save: async () => {},
      });
      edited = false;
      store.write = async (ns, id, data) => {
        await origWrite(ns, id, data);
        if (!edited && JSON.stringify(data).includes('"status":"uncertain"')) {
          edited = true;
          updateWorkflow(state, "b1", wfId, 2, makeGraph("C01234BBB", "Edited body"));
        }
      };
      const destRace = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1", workflowId: wfId, workflowRunId: run2b.id,
        approvalId: run2b.steps.find((s) => s.nodeId === "g")!.approvalId!, approved: true, save: async () => {},
      });
      store.write = origWrite;
      expect(sent).toHaveLength(1);
      expect(destRace?.status).toBe("stale");
      expect(destRace?.workflowRun.status).toBe("interrupted");

      // Fresh v3 approval executes once to the new destination C01234BBB.
      state.runs.push({ id: "r-v3", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
      const run3 = await executeWorkflowRun({
        state, connections, ownerId: "alice", botId: "b1", runId: "r-v3", workflowId: wfId, versionNumber: 3,
        occurrenceId: "occ-3", save: async () => {},
      });
      const v3Ok = await decideWorkflowGate({
        state, connections, ownerId: "alice", botId: "b1", workflowId: wfId, workflowRunId: run3.id,
        approvalId: run3.steps.find((s) => s.nodeId === "g")!.approvalId!, approved: true, save: async () => {},
      });
      expect(v3Ok?.workflowRun.status).toBe("completed");
      expect(sent).toEqual([
        { channel: "C01234AAA", text: "Edited body" },
        { channel: "C01234BBB", text: "Edited body" },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("workflow planner preserves named days, 24-hour times and explicit timezone edits", () => {
  const state = newOwnerState();
  state.bots.push({id:"b",name:"Test",instructions:"",createdAt:""});
  const prompt = 'Every Friday at 15:30 UTC, read Calendar, search Drive for "notes" and post to Slack C01234ABC';
  const plan = planWorkflowFromChat(prompt)!;
  expect(plan.draft).toMatchObject({ cron:"30 15 * * 5", timezone:"UTC" });
  const snapshot = createWorkflow(state, "b", plan.draft)!;
  expect(planWorkflowFromChat("Move to Monday at 00:05 America/New_York", snapshot)?.draft)
    .toMatchObject({cron:"5 0 * * 1",timezone:"America/New_York"});
  expect(planWorkflowFromChat(prompt.replace("15:30","25:30"))).toBeUndefined();
});

test("active workflow chat edits reject disconnected apps and approval waits have a separate budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-approval-time-"));
  const original = Date.now;
  let clock = original();
  Date.now = () => clock;
  try {
    const connections = new ConnectionService(new FixtureStore(dir));
    for (const app of ["google-calendar", "google-drive", "slack"] as const) await connections.connect("user", app);
    const state = newOwnerState();
    state.bots.push({id:"b",name:"Test",instructions:"",createdAt:""});
    const workflowId = createWorkflow(state, "b", exampleWorkflow())!.workflow.id;
    setWorkflowStatus(state, "b", workflowId, "active");
    const options = {state,connections,ownerId:"user",botId:"b",workflowId,save:async()=>{}};
    await expect(draftAndEmitWorkflow({...options,runId:"edit",prompt:"replace Slack with a Notion page demo-page-9"})).rejects.toMatchObject({status:409});
    expect(getWorkflow(state,"b",workflowId)?.workflow.currentVersion).toBe(1);
    for (const delay of [61_000, 901_000]) {
      const runId = String(delay);
      state.runs.push({id:runId,botId:"b",status:"running",prompt:"run",createdAt:new Date(clock).toISOString()});
      const wf = await executeWorkflowRun({...options,runId,occurrenceId:runId});
      expect(wf.status).toBe("waiting");
      const approvalId = wf.steps.find(s => s.approvalId)!.approvalId!;
      clock += delay;
      await expireWorkflowApprovals(state,connections,"user",{});
      const result = await decideWorkflowGate({...options,workflowRunId:wf.id,approvalId,approved:true});
      if (delay === 61_000) expect(result?.workflowRun.status).toBe("completed");
      else {
        expect(result).toBeNull();
        expect(state.runs.at(-1)?.status).toBe("failed");
        expect(state.approvals.at(-1)?.status).toBe("stale");
      }
    }
  } finally { Date.now = original; await rm(dir,{recursive:true,force:true}); }
});

test("catalog actions pass results to the next step and bind the resolved write to approval", async () => {
  const { buildWorkflowDraft } = await import("./workflow-builder.js");
  const draft = buildWorkflowDraft({
    name: "Drive results to Docs",
    steps: [
      { capability: "drive.search", inputs: [{ field: "query", value: "Review" }] },
      { capability: "docs.create", inputs: [
        { field: "title", value: "Notes on {{step1.files.0.name}}" },
        { field: "text", value: "# File\n{{step1.files.0.webViewLink}}" },
      ] },
      { capability: "docs.read", inputs: [{ field: "documentId", value: "{{step2.documentId}}" }] },
    ],
  });
  const dir = await mkdtemp(join(tmpdir(), "loomy-handoff-"));
  const service = new ConnectionService(new FixtureStore(dir));
  try {
    const state = newOwnerState();
    state.bots.push({ id: "b", instructions: "", name: "Bot", createdAt: "" });
    for (const app of ["google-drive", "google-docs"] as const) await service.connect("a", app);
    const snap = createWorkflow(state, "b", draft)!;
    const params = { state, connections: service, ownerId: "a", botId: "b", workflowId: snap.workflow.id, save: async () => {} };
    const run = await executeWorkflowRun({ ...params, runId: "run1", occurrenceId: "one" });
    expect(run.status).toBe("waiting");
    const gate = run.steps.find(s => s.status === "waiting_approval")!;
    expect(gate.input).toEqual({ title: "Notes on Project brief (Review)", text: "# File\nhttps://drive.google.com/file/d/demo-file-1/view" });
    expect(state.approvals[0].preview).toContain("demo-file-1");
    await decideWorkflowGate({ ...params, workflowRunId: run.id, approvalId: gate.approvalId!, approved: true });
    expect(run.status).toBe("completed");
    expect(run.steps.at(-1)?.input).toMatchObject({ documentId: "demo-doc-created" });

    const output = draft.nodes.find(n => n.id === "step2")!;
    output.config.title = "{{step3.text}}";
    expect(validateWorkflowGraph(draft).ok).toBe(false);
    output.config.title = "{{step1.__proto__.constructor}}";
    expect(validateWorkflowGraph(draft).ok).toBe(false);
    output.config.title = "{{step1.files.7.name}}";
    const bad = createWorkflow(state, "b", draft)!;
    const invalid = await executeWorkflowRun({ ...params, workflowId: bad.workflow.id, runId: "run2", occurrenceId: "two" });
    expect(invalid.status).toBe("failed");
    expect(invalid.steps.find(step => step.error)?.error).toMatch(/step1.files.7.name/);
    expect(state.approvals).toHaveLength(1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Sheets row parsing preserves quoted commas, escaped quotes, and JSON arrays", async () => {
  const { buildWorkflowDraft } = await import("./workflow-builder.js");
  const { formatSheetRowValues, parseSheetRowValues } = await import("@loomy/contracts/workflow");
  expect(parseSheetRowValues('"Smith, John", Urgent')).toEqual(["Smith, John", "Urgent"]);
  expect(parseSheetRowValues('"Say ""hi""", ok')).toEqual(['Say "hi"', "ok"]);
  expect(parseSheetRowValues('["Smith, John", "Urgent", 42]')).toEqual(["Smith, John", "Urgent", "42"]);
  expect(formatSheetRowValues(["Smith, John", 'Say "hi"', "Urgent"])).toBe('"Smith, John", "Say ""hi""", Urgent');
  expect(parseSheetRowValues(formatSheetRowValues(["Smith, John", 'Say "hi"', "Urgent"]))).toEqual(["Smith, John", 'Say "hi"', "Urgent"]);
  const draft = buildWorkflowDraft({
    name: "Sheets CSV",
    steps: [{
      capability: "sheets.append",
      inputs: [
        { field: "spreadsheetId", value: "sheet123" },
        { field: "range", value: "Sheet1!A:B" },
        { field: "values", value: '"Smith, John", Urgent' },
      ],
    }],
  });
  expect(draft.nodes.find((n) => n.capability === "sheets.append")?.config.values).toEqual(["Smith, John", "Urgent"]);
});

test("read-only workflow steps retry 429/503 with bounded exponential backoff and Retry-After", async () => {
  const { parseRetryAfterMs } = await import("@loomy/providers");
  expect(parseRetryAfterMs("2")).toBe(2000);
  expect(parseRetryAfterMs("999")).toBe(30_000);
  expect(parseRetryAfterMs("0")).toBeUndefined();

  const dir = await mkdtemp(join(tmpdir(), "loomy-backoff-"));
  try {
    let attempts = 0;
    const delays: number[] = [];
    const broker = {
      startConnection: async () => ({ providerAccountId: "p1", connectLink: "https://connect.composio.dev/b" }),
      status: async () => "connected" as const,
      revoke: async () => {},
      read: async () => [],
      createDraft: async () => {},
      proxy: async <T>(): Promise<T> => {
        attempts += 1;
        if (attempts === 1) throw new ProviderError(429, "Rate limited", { retryAfterMs: 1200 });
        if (attempts === 2) throw new ProviderError(503, "Temp outage");
        return { title: "OK", body: { content: [] } } as T;
      },
    };
    const connections = new ConnectionService(new FixtureStore(dir), broker);
    await connections.connect("alice", "google-docs");
    const state = newOwnerState();
    state.bots.push({ id: "b1", name: "Bot", instructions: "", createdAt: "" });
    const wf = createWorkflow(state, "b1", {
      name: "Retry test",
      nodes: [
        { id: "t", kind: "trigger", label: "Manual", config: {} },
        { id: "d", kind: "action", label: "Read doc", app: "google-docs", capability: "docs.read", config: { documentId: "doc123" } },
      ],
      edges: [{ id: "e1", from: "t", fromOutput: "tick", to: "d", toInput: "trigger" }],
    })!;
    const run = await executeWorkflowRun({
      state,
      connections,
      ownerId: "alice",
      botId: "b1",
      runId: "r1",
      workflowId: wf.workflow.id,
      occurrenceId: "occ-backoff",
      save: async () => {},
      sleep: async (ms) => { delays.push(ms); },
      random: () => 0.5,
    });
    expect(run.status).toBe("completed");
    expect(attempts).toBe(3);
    expect(delays).toEqual([1200, 375]);

    // Exhausting 3 attempts on persistent 429 fails cleanly after two non-zero exponential delays.
    attempts = 0;
    const failDelays: number[] = [];
    broker.proxy = async () => {
      attempts += 1;
      throw new ProviderError(429, "Rate limited");
    };
    const failed = await executeWorkflowRun({
      state,
      connections,
      ownerId: "alice",
      botId: "b1",
      runId: "r2",
      workflowId: wf.workflow.id,
      occurrenceId: "occ-backoff-fail",
      save: async () => {},
      sleep: async (ms) => { failDelays.push(ms); },
      random: () => 0.5,
    });
    expect(failed.status).toBe("failed");
    expect(attempts).toBe(3);
    expect(failDelays).toEqual([188, 375]);
    expect(failDelays[1]).toBeGreaterThan(failDelays[0]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveWriteRequest preserves Gmail draft recipient and falls back on empty Slack text", async () => {
  const { resolveWriteRequest } = await import("./workflow-ports.js");
  expect(resolveWriteRequest({
    id: "g1", kind: "action", label: "Draft", app: "gmail", capability: "gmail.draft.create",
    config: { to: "Jane Doe <jane@example.com>", subject: "Reply", body: "Hello" },
  }, "fallback")).toEqual({
    destination: "drafts",
    payload: { to: "Jane Doe <jane@example.com>", subject: "Reply", body: "Hello" },
  });
  expect(resolveWriteRequest({
    id: "s1", kind: "action", label: "Slack", app: "slack", capability: "slack.message.post",
    config: { channel: "C12345", text: "   " },
  }, "Summary fallback")).toEqual({
    destination: "C12345",
    payload: { channel: "C12345", text: "Summary fallback" },
  });
});

test("decideWorkflowGate fails cleanly with stale approval on pre-flight ProviderError(400) and zero outbound calls", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loomy-wf-400-"));
  let proxyCalls = 0;
  try {
    const connections = new ConnectionService(new FixtureStore(dir), {
      startConnection: async () => ({ providerAccountId: "ca_cal", connectLink: "https://connect.composio.dev/cal" }),
      status: async () => "connected",
      revoke: async () => {},
      read: async () => [],
      createDraft: async () => {},
      proxy: async () => {
        proxyCalls += 1;
        throw new Error("Should not dispatch on pre-flight 400");
      },
    });
    const conn = await connections.connect("alice", "google-calendar");
    await connections.get("alice", conn.id);
    const state = newOwnerState();
    state.bots.push({ id: "b1", name: "Bot", instructions: "", createdAt: "" });
    const wf = createWorkflow(state, "b1", {
      name: "Bad calendar date gate",
      nodes: [
        { id: "t", kind: "trigger", label: "Manual", config: {} },
        { id: "g", kind: "approval", label: "Approve", config: {} },
        { id: "w", kind: "action", label: "Create event", app: "google-calendar", capability: "calendar.create", config: { calendarId: "primary", summary: "Review", start: "not-a-date", end: "2026-12-26" } },
      ],
      edges: [
        { id: "e1", from: "t", fromOutput: "tick", to: "g", toInput: "trigger" },
        { id: "e2", from: "g", fromOutput: "approved", to: "w", toInput: "gate" },
      ],
    })!;
    state.runs.push({ id: "r1", botId: "b1", prompt: "run", status: "running", createdAt: new Date().toISOString() });
    const wfRun = await executeWorkflowRun({
      state, connections, ownerId: "alice", botId: "b1", runId: "r1",
      workflowId: wf.workflow.id, occurrenceId: "occ-400", save: async () => {},
    });
    expect(wfRun.status).toBe("waiting");
    const gate = wfRun.steps.find((s) => s.nodeId === "g")!;
    const result = await decideWorkflowGate({
      state, connections, ownerId: "alice", botId: "b1",
      workflowId: wf.workflow.id, workflowRunId: wfRun.id, approvalId: gate.approvalId!,
      approved: true, save: async () => {},
    });
    expect(result?.status).toBe("failed");
    expect(result?.workflowRun.status).toBe("failed");
    expect(result?.workflowRun.steps.find((s) => s.nodeId === "w")?.status).toBe("failed");
    expect(state.approvals.find((a) => a.id === gate.approvalId)?.status).toBe("stale");
    expect(proxyCalls).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
