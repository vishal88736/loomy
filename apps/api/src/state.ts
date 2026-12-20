import { visibleRunEvents } from "./reply.js";
import { newPushState, queuePush, type PushState } from "./push.js";
import { randomUUID } from "node:crypto";
import { messageParts, TERMINAL_RUN_STATUSES, type ReplyTarget, type ReplyQuote } from "@loomy/contracts";
import type { Approval, QuestionAnswer, Bot, BotScreen, ChatCursor, ChatPage, Run, RunEvent, RunStatus, Schedule, ScheduleReceipt } from "../../../packages/contracts/src/index.js";

export type UsageReceipt = { id: string; at: number; botId: string; input: number; output: number };

/** One owner's durable state. Actor keys are derived from verified identities. */
export type OwnerState = {
  deletionCleanup?: Record<string, import("./deletion.js").DeletionCleanup>;
  push: PushState;
  usage: UsageReceipt[];
  /** Per-owner weekly token cap synced from DynamoDB (undefined falls back to env default). */
  weeklyTokenLimit?: number | null;
  /** Recover a turn from Pi history or a standalone dictation from its receipt. */
  usagePending: Record<string, { attempt: number; retryAt?: number } & (
    { botId: string; base: number } | { dictation: UsageReceipt }
  )>;
  bots: Bot[];
  runs: Run[];
  events: RunEvent[];
  approvals: Approval[];
  /** IDs whose decision must be resolved by the Gmail broker. */
  gmailApprovalIds?: Record<string, true>;
  /** Bound non-Gmail write approvals resolved through the shared multi-app connection broker. */
  actionApprovals?: Record<string, {
    app: import("@loomy/contracts").AppId;
    capability: import("@loomy/contracts").CapabilityId;
    connectionId: string;
    destination: string;
    payloadHash: string;
    payload: Record<string, unknown>;
    operationId: string;
  }>;
  schedules: Schedule[];
  receipts: ScheduleReceipt[];
  workflows?: import("@loomy/contracts").Workflow[];
  workflowVersions?: Record<string, import("@loomy/contracts").WorkflowVersion[]>;
  workflowRuns?: import("@loomy/contracts").WorkflowRun[];
  /** Links admitted bot runs triggered manually or by cron to a pinned workflow version. */
  workflowTriggers?: Record<string, { workflowId: string; version: number; occurrenceId: string; issue?: import("@loomy/contracts/workflow").IssueEvent }>;
  issueWatches?: Record<string, { startedAt: number; checkedAt: number; version: number }>;
  nextEventId: number;
  /** Fixed harness per bot; bases make streamed replay relative to the admitted turn. */
  botEngines: Record<string,"fixture" | "sarvam" | "bedrock">;
  baseByRun: Record<string,number>;
  /** A recovered tool call must target the version shown when its edit began. */
  workflowEdits?: Record<string, { id: string; version: number }>;
};

export const newOwnerState = (): OwnerState => ({
  push: newPushState(),
  usage: [], usagePending: {}, bots: [], runs: [], events: [], approvals: [], schedules: [], receipts: [], nextEventId: 1, botEngines: {}, baseByRun: {},
});

export const terminal = (status: RunStatus) => TERMINAL_RUN_STATUSES.includes(status);

type WithoutEnvelope<T> = T extends unknown ? Omit<T, "id" | "runId" | "at"> : never;
type EventPayload = WithoutEnvelope<RunEvent>;

/** Event cursors are monotonic across the owner actor, never message counts. */
export function emit(state: OwnerState, runId: string, payload: EventPayload) {
  state.events.push({ id: state.nextEventId++, runId, at: new Date().toISOString(), ...payload });
}

/** Follow browser activity across turns, including actions after a run finished. */
export function botScreen(state: OwnerState, botId: string): BotScreen | null {
  if (!state.bots.some(bot => bot.id === botId)) return null;
  const runs = new Set(state.runs.filter(run => run.botId === botId).map(run => run.id));
  const screen: BotScreen = { artifacts: [] };
  for (const event of state.events) {
    if (!runs.has(event.runId)) continue;
    if (event.type === "browser") screen.session = event.session;
    if (event.type === "artifact") screen.artifacts.push(event.artifact);
  }
  return screen;
}

export function setStatus(state: OwnerState, run: Run, status: RunStatus) {
  run.status = status;
  if (terminal(status)) delete state.workflowEdits?.[run.id];
  emit(state, run.id, { type: "status", status });
  queuePush(state, run);
}

/** Resolve only messages from this bot and keep a bounded snapshot across history pages. */
export function resolveReply(state: OwnerState, botId: string, target: ReplyTarget): ReplyQuote | undefined {
  const { runId, eventId } = target;
  const source = state.runs.find(run => run.botId === botId && run.id === runId);
  if (!source) return;
  let text = source.prompt || "Image";
  if (eventId !== undefined) {
    const parts = messageParts(visibleRunEvents(state.events.filter(event => event.runId === runId)));
    const part = parts.find(item => "eventId" in item && item.eventId === eventId);
    if (!part || !("text" in part)) return;
    text = part.text;
  }
  return { ...target, text: text.length > 2000 ? text.slice(0, 2000) + "…" : text };
}

export function enqueue(state: OwnerState, botId: string, prompt: string, imageIds?: string[], replyTo?: ReplyQuote): Run {
  if (!state.bots.some((bot) => bot.id === botId)) throw new Error("Bot not found");
  const run: Run = { id: randomUUID(), botId, prompt, ...(replyTo ? { replyTo } : {}), ...(imageIds?.length ? {imageIds} : {}), createdAt: new Date().toISOString(), status: "queued" };
  state.runs.push(run);
  emit(state, run.id, { type: "status", status: "queued" });
  return run;
}

/** Never enqueue a second run when Rivet redelivers a cron occurrence. */
export function dispatchOccurrence(state: OwnerState, scheduleId: string, scheduledAt: number) {
  const schedule = state.schedules.find((item) => item.id === scheduleId && item.enabled);
  if (!schedule) return null;
  let pinnedWorkflowVersion: number | undefined;
  if (schedule.workflowId) {
    const workflow = state.workflows?.find((item) => item.id === schedule.workflowId && item.botId === schedule.botId);
    if (!workflow || workflow.status !== "active" || schedule.workflowVersion === undefined) return null;
    pinnedWorkflowVersion = schedule.workflowVersion;
    const exists = state.workflowVersions?.[workflow.id]?.some((v) => v.version === pinnedWorkflowVersion);
    if (!exists) return null;
  }
  const occurrenceId = String(scheduledAt);
  const previous = state.receipts.find((item) => item.scheduleId === scheduleId && item.occurrenceId === occurrenceId);
  if (previous) return previous;
  const run = enqueue(state, schedule.botId, schedule.prompt);
  if (schedule.workflowId && pinnedWorkflowVersion !== undefined) {
    (state.workflowTriggers ??= {})[run.id] = {
      workflowId: schedule.workflowId,
      version: pinnedWorkflowVersion,
      occurrenceId,
    };
  }
  const receipt: ScheduleReceipt = { scheduleId, occurrenceId, runId: run.id };
  state.receipts.push(receipt);
  schedule.lastRunId = run.id;
  return receipt;
}

export function validateTimezone(timezone: string) {
  try { new Intl.DateTimeFormat("en", { timeZone: timezone }); }
  catch { throw new Error("Invalid timezone"); }
}

/** Page by journal order so equal timestamps and newly appended turns cannot move a boundary. */
export function readHistory(state: OwnerState, botId: string, cursor?: ChatCursor): ChatPage | null {
  if (!state.bots.some(bot => bot.id === botId)) return null;
  const forward = cursor && "after" in cursor;
  const boundary = cursor && (forward ? cursor.after : cursor.before);
  let index = state.runs.length;
  if (cursor) {
    // Most requests poll just past the latest turn.
    while (--index >= 0 && state.runs[index].id !== boundary) continue;
    if (index < 0 || state.runs[index].botId !== botId) return null;
  }

  const runs: Run[] = [];
  const limit = 20;
  let before: string | undefined;
  // Preserve the first turn's timestamp grouping when the previous page is prepended.
  let previousCreatedAt: string | undefined;
  for (let i = forward ? index + 1 : index - 1; i >= 0 && i < state.runs.length; i += forward ? 1 : -1) {
    const run = state.runs[i];
    if (run.botId !== botId) continue;
    if (runs.length === limit) {
      if (!forward) {
        before = runs.at(-1)!.id;
        previousCreatedAt = run.createdAt;
      }
      break;
    }
    runs.push(run);
  }
  if (!runs.length) return { runs: [] };
  if (!forward) runs.reverse();
  const events = new Map<string, RunEvent[]>(runs.map(run => [run.id, []]));
  for (const event of state.events) events.get(event.runId)?.push(event);
  return { runs: runs.map(run => ({ ...run, events: presentedEvents(state, events.get(run.id)!) })), before, previousCreatedAt };
}

/** Preserve the graph and run that were shown, but display the current activation status after reload. */
function presentedEvents(state: OwnerState, events: RunEvent[]) {
  return visibleRunEvents(events).map(event => {
    if (event.type !== "workflow") return event;
    const workflow = state.workflows?.find(item => item.id === event.workflow.workflow.id);
    return workflow ? { ...event, workflow: { ...event.workflow, workflow: { ...workflow } } } : event;
  });
}

export function readEvents(state: OwnerState, botId: string, runId: string, cursor: number) {
  const run = state.runs.find((item) => item.id === runId && item.botId === botId);
  return run ? { run, events: presentedEvents(state, state.events.filter((event) => event.runId === runId)).filter(event => event.id > cursor) } : null;
}

/** Pending approvals cannot be decided twice or after their turn ends. */
export function decideApproval(state: OwnerState, botId: string, runId: string, id: string, approved: boolean) {
  const run = state.runs.find((item) => item.id === runId && item.botId === botId);
  const approval = state.approvals.find((item) => item.id === id && item.runId === runId);
  if (!run || !approval || approval.status !== "pending" || run.status !== "waiting") return null;
  approval.status = approved ? "approved" : "denied";
  emit(state, runId, { type: "approval", approval: { ...approval } });
  return approval;
}

/** Record one validated answer before the actor resumes this same run. */
export function answerQuestion(state: OwnerState, botId: string, runId: string, id: string, answer: QuestionAnswer) {
  const run = state.runs.find(item => item.botId === botId && item.id === runId);
  if (run?.status !== "waiting") return null;
  const pending = state.events.filter(event => event.runId === runId &&
    (event.type === "question" || event.type === "answer" || event.type === "approval")).at(-1);
  if (pending?.type !== "question" || pending.question.id !== id) return null;
  const { choices, custom } = answer;
  const count = choices.length + (custom?.trim() ? 1 : 0);
  if (!count || (!pending.question.multiple && count > 1) || new Set(choices).size !== choices.length ||
      choices.some(choice => !pending.question.options.includes(choice))) return null;
  emit(state, runId, { type: "answer", questionId: id, answer });
  setStatus(state, run, "queued");
  return run;
}
