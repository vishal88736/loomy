/** Shared web/API payloads for the Loomy pilot. */
import type { BotAvatar } from "./avatar.js";
import type { ApprovalDecisionStatus } from "./apps.js";
import type { WorkflowSnapshot } from "./workflow.js";
export type {
  AppId,
  CapabilityId,
  ConnectionState,
  ApprovalDecisionStatus,
  CapabilityDefinition,
  AppDefinition,
  Connection,
  DraftApproval,
  ApprovalBinding,
  ExpectedApprovalBinding,
  ActionApproval,
  CatalogEntry,
  PhotoPickerStatus,
  PhotoPickerItem,
  PhotoPickerPollingConfig,
  PhotoPickerSessionView,
} from "./apps.js";
export type {
  WorkflowNodeKind,
  WorkflowStatus,
  StepStatus,
  WorkflowDataType,
  PortMap,
  NodePorts,
  WorkflowNode,
  WorkflowEdge,
  WorkflowVersion,
  Workflow,
  StepRun,
  WorkflowRun,
  AppConnectionStatuses,
  WorkflowSnapshot,
  WorkflowDraftBody,
  WorkflowDraftInput,
  WorkflowUpdateInput,
  GraphValidation,
} from "./workflow.js";

export type Bot = { id: string; name: string; instructions: string; createdAt: string; avatar?: BotAvatar };
export type RunStatus = "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted";
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ["completed", "failed", "cancelled", "interrupted"];
export type RunErrorCode =
  | "quota"
  | "provider_timeout"
  | "provider_rate_limit"
  | "provider_auth"
  | "empty_output"
  | "storage_failure"
  | "provider_error"
  | "interrupted";
export const chatImageLimits = { count: 10, bytes: 5 * 1024 * 1024, types: ["image/jpeg", "image/png", "image/webp"] };
/** A prompt belongs to the run itself. An assistant bubble starts at its first text event. */
export type ReplyTarget = { runId: string; eventId?: number };
export type ReplyQuote = ReplyTarget & { text: string };
export type Run = { id: string; botId: string; prompt: string; replyTo?: ReplyQuote; imageIds?: string[]; status: RunStatus; createdAt: string };
/** Newly acknowledged turns stream from scratch. History pages include saved events. */
export type ChatRun = Run & { events?: RunEvent[] };
export type ChatPage = { runs: ChatRun[]; before?: string; previousCreatedAt?: string };
export type ChatCursor = { before: string } | { after: string };
export type UserQuestion = { id: string; question: string; options: string[]; multiple: boolean };
export type QuestionAnswer = { choices: string[]; custom?: string };
export type Approval = {
  id: string;
  runId: string;
  summary: string;
  status: ApprovalDecisionStatus;
  preview?: string;
};
export type Schedule = {
  id: string;
  botId: string;
  prompt: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  lastRunId?: string;
  nextRunAt?: string;
  workflowId?: string;
  workflowVersion?: number;
};
export type ScheduleReceipt = { scheduleId: string; occurrenceId: string; runId: string };
export type BrowserSession = { id: string; runId: string; provider?: "agentcore"; status: "automating" | "taken-over" | "closed" | "expired" };
export type Artifact = { id: string; runId: string; kind: "screenshot" | "replay"; contentType: string };
export type BotScreen = { session?: BrowserSession; artifacts: Artifact[] };
export type RunEvent = { id: number; runId: string; at: string } & (
  | { type: "status"; status: RunStatus }
  | { type: "text"; text: string }
  | { type: "question"; question: UserQuestion }
  | { type: "answer"; questionId: string; answer: QuestionAnswer }
  | { type: "approval"; approval: Approval }
  | { type: "browser"; session: BrowserSession }
  | { type: "artifact"; artifact: Artifact }
  | { type: "error"; message: string; code?: RunErrorCode }
  | { type: "workflow"; workflow: WorkflowSnapshot }
);

/** Use the same bubble boundaries for streaming, history and resolving a reply. */
export function messageParts(events: RunEvent[]) {
  const parts: (UserQuestion | { eventId: number; at: string; text: string })[] = [];
  for (const event of events) {
    if (event.type === "question") parts.push(event.question);
    if (event.type !== "text") continue;
    const previous = parts.at(-1);
    if (previous && "text" in previous) previous.text += event.text;
    else parts.push({ eventId: event.id, at: event.at, text: event.text });
  }
  return parts;
}

/** Rounded shares of the weekly allowance. Exact metering stays on the server. */
export type PlanPercent = number | "<0.1";
export type PlanUsage = { percent: null } | {
  percent: PlanPercent;
  nextRecovery: number | null;
  days: { end: number; percent: PlanPercent }[];
  bots: { id: string; name: string; percent: PlanPercent }[];
};
