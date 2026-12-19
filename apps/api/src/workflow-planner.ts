/** Deterministic natural-language workflow planner and timezone day-window calculation. */
import type { WorkflowEdge, WorkflowNode, WorkflowSnapshot, WorkflowVersion } from "@loomy/contracts";
import { validateWorkflowGraph } from "@loomy/contracts/workflow";
import { describeSchedule, describeTimeZone } from "@loomy/contracts/schedule";
import { validateTimezone } from "./state.js";

const timeRe = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i;

function parseTime(text: string): { hour: number; minute: number } | undefined {
  const m = timeRe.exec(text);
  if (!m) return undefined;
  const rawHour = Number(m[1]);
  const minute = Number(m[2] ?? "0");
  const period = m[3].toLowerCase();
  if (rawHour < 1 || rawHour > 12 || minute > 59) return undefined;
  return { hour: (rawHour % 12) + (period === "pm" ? 12 : 0), minute };
}

function parseZone(text: string): string {
  if (/asia\/kolkata|india(?:n standard)?|\bist\b/i.test(text)) return "Asia/Kolkata";
  if (/\butc\b/i.test(text)) return "UTC";
  const match = /\b([A-Za-z_]+\/[A-Za-z_+-]+)\b/.exec(text);
  if (match) {
    try { validateTimezone(match[1]); return match[1]; } catch { /* ignore */ }
  }
  return "Asia/Kolkata";
}

function extractSlackChannel(text: string): string | undefined {
  const m = /\b([CGD][A-Z0-9]{4,32})\b/.exec(text);
  return m?.[1];
}

function extractNotionPage(text: string): string | undefined {
  const m = /\bpage\s+([A-Za-z0-9-]{8,64})\b/i.exec(text);
  return m?.[1];
}

function extractDriveQuery(text: string): string {
  // Match paired double quotes or whitespace-delimited single quotes so apostrophes (e.g. "today's") are ignored.
  const quoted = /"([^"]{2,100})"|(?:^|\s)'([^']{2,100})'(?=\s|[.,;!?]|$)/.exec(text);
  return (quoted?.[1] ?? quoted?.[2] ?? "").trim();
}

/** Compute ISO UTC bounds for "today" in the given IANA timezone. */
export function dayWindowInTimezone(timeZone: string, now = new Date()): { timeMin: string; timeMax: string; timeZone: string } {
  const safeZone = (() => {
    try { validateTimezone(timeZone); return timeZone; } catch { return "UTC"; }
  })();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const localAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  const offsetMs = localAsUtc - now.getTime();
  const startUtc = new Date(Date.UTC(get("year"), get("month") - 1, get("day"), 0, 0, 0) - offsetMs);
  const endUtc = new Date(startUtc.getTime() + 86_400_000 - 1);
  return { timeMin: startUtc.toISOString(), timeMax: endUtc.toISOString(), timeZone: safeZone };
}

/** Deterministic planner translating the canonical workflow prompt and follow-up edits into validated graphs. */
export function planWorkflowFromChat(
  prompt: string,
  latest?: WorkflowSnapshot,
):
  | { kind: "create"; draft: Omit<WorkflowVersion, "version" | "createdAt">; reply: string }
  | { kind: "update"; workflowId: string; expectedVersion: number; draft: Omit<WorkflowVersion, "version" | "createdAt">; reply: string }
  | undefined {
  const text = prompt.trim();

  // Follow-up edit 1: "move this to 10 AM" / "change time to 10:30 AM"
  if (latest && /\b(?:move|change|reschedule)\b.*\bto\b/i.test(text) && timeRe.test(text)) {
    const t = parseTime(text);
    if (!t) return undefined;
    const prevCron = (latest.version.cron ?? "0 9 * * 1-5").split(/\s+/);
    const nextCron = `${t.minute} ${t.hour} ${prevCron[2] ?? "*"} ${prevCron[3] ?? "*"} ${prevCron[4] ?? "1-5"}`;
    const tz = latest.version.timezone ?? "Asia/Kolkata";
    const friendly = `${describeSchedule(nextCron)} (${describeTimeZone(tz)})`;
    const nodes = latest.version.nodes.map((node) =>
      node.kind === "trigger"
        ? { ...node, label: friendly, config: { ...node.config, cron: nextCron, timezone: tz } }
        : node,
    );
    return {
      kind: "update",
      workflowId: latest.workflow.id,
      expectedVersion: latest.workflow.currentVersion,
      draft: { name: latest.version.name, cron: nextCron, timezone: tz, nodes, edges: latest.version.edges },
      reply: `Updated workflow **${latest.version.name}** (v${latest.workflow.currentVersion + 1}) to run ${friendly}.`,
    };
  }

  // Follow-up edit 2: "replace Slack with a Notion page"
  if (latest && /\breplace\s+slack\s+with\b.*\bnotion\b/i.test(text)) {
    const pageId = extractNotionPage(text);
    const nodes = latest.version.nodes.map((node) =>
      node.app === "slack"
        ? {
            ...node,
            label: "Notion page append",
            app: "notion" as const,
            capability: "notion.blocks.append" as const,
            config: pageId ? { pageId } : {},
          }
        : node,
    );
    const notionId = nodes.find((n) => n.app === "notion")?.id;
    const edges = latest.version.edges.map((edge) =>
      edge.to === notionId
        ? { ...edge, toInput: "content" }
        : edge,
    );
    const missingText = pageId ? "" : " Provide the target Notion page ID before activating or running.";
    return {
      kind: "update",
      workflowId: latest.workflow.id,
      expectedVersion: latest.workflow.currentVersion,
      draft: { name: latest.version.name, cron: latest.version.cron, timezone: latest.version.timezone, nodes, edges },
      reply: `Replaced Slack with **Notion page append**${pageId ? ` (${pageId})` : ""} in **${latest.version.name}** (v${latest.workflow.currentVersion + 1}).${missingText}`,
    };
  }

  // Creation: multi-app connected workflow (Calendar + Drive -> Summary -> Approval -> Slack/Notion)
  const hasCalendar = /\bcalendar\b|\bmeeting/i.test(text);
  const hasDrive = /\bdrive\b|\bfiles?\b/i.test(text);
  const hasOutput = /\bslack\b|\bnotion\b/i.test(text);
  if (hasCalendar && hasDrive && hasOutput) {
    const t = parseTime(text) ?? { hour: 9, minute: 0 };
    const weekdays = /weekday/i.test(text) ? "1-5" : "*";
    const cron = `${t.minute} ${t.hour} * * ${weekdays}`;
    const timezone = parseZone(text);
    const friendly = `${describeSchedule(cron)} (${describeTimeZone(timezone)})`;
    const query = extractDriveQuery(text);
    const useNotion = /\bnotion\b/i.test(text) && !/\bslack\b/i.test(text);
    const channel = extractSlackChannel(text);
    const pageId = extractNotionPage(text);

    const nodes: WorkflowNode[] = [
      { id: "trigger", kind: "trigger", label: friendly, config: { cron, timezone }, position: { x: 12, y: 100 } },
      { id: "calendar", kind: "action", label: "Calendar events", app: "google-calendar", capability: "calendar.list", config: {}, position: { x: 162, y: 24 } },
      { id: "drive", kind: "action", label: "Drive search", app: "google-drive", capability: "drive.search", config: query ? { query } : {}, position: { x: 162, y: 176 } },
      { id: "summary", kind: "summarize", label: "Summary", config: {}, position: { x: 316, y: 100 } },
      { id: "approval", kind: "approval", label: "Approval", config: {}, position: { x: 468, y: 100 } },
      useNotion
        ? { id: "output", kind: "action", label: "Notion page append", app: "notion", capability: "notion.blocks.append", config: pageId ? { pageId } : {}, position: { x: 620, y: 100 } }
        : { id: "output", kind: "action", label: "Slack post", app: "slack", capability: "slack.message.post", config: channel ? { channel } : {}, position: { x: 620, y: 100 } },
    ];
    const edges: WorkflowEdge[] = [
      { id: "e1", from: "trigger", fromOutput: "tick", to: "calendar", toInput: "trigger", dataType: "schedule" },
      { id: "e2", from: "trigger", fromOutput: "tick", to: "drive", toInput: "trigger", dataType: "schedule" },
      { id: "e3", from: "calendar", fromOutput: "events", to: "summary", toInput: "meetings", dataType: "events" },
      { id: "e4", from: "drive", fromOutput: "files", to: "summary", toInput: "files", dataType: "files" },
      { id: "e5", from: "summary", fromOutput: "text", to: "approval", toInput: "preview", dataType: "text" },
      { id: "e6", from: "approval", fromOutput: "approved", to: "output", toInput: "content", dataType: "approval" },
    ];
    const missing = validateWorkflowGraph({ nodes, edges, cron, timezone });
    const missingText = missing.ok && missing.missingInputs.length
      ? ` Before activation, provide: ${missing.missingInputs.join("; ")}.`
      : "";
    return {
      kind: "create",
      draft: { name: "Weekday meeting brief", cron, timezone, nodes, edges },
      reply: `Created workflow draft **Weekday meeting brief** (v1) scheduled for ${friendly}. Calendar events and Drive search both feed Summary, gated by Approval before ${useNotion ? "Notion" : "Slack"}.${missingText}`,
    };
  }
  return undefined;
}
