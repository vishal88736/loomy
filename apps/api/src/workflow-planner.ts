/** Deterministic natural-language workflow planner and timezone day-window calculation. */
import type { WorkflowDraftBody, WorkflowEdge, WorkflowNode, WorkflowSnapshot } from "@loomy/contracts";
import { validateWorkflowGraph } from "@loomy/contracts/workflow";
import { describeSchedule, describeTimeZone } from "@loomy/contracts/schedule";
import { validateTimezone } from "./state.js";

const timeRe = /\b(?:(\d{1,2})(?::(\d{2}))?\s*(am|pm)|(\d{1,2}):(\d{2}))\b/i;
const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Keep explicit weekdays and recurrence edits instead of silently scheduling daily. */
function recurrence(text: string, fallback: string) {
  if (/\bweekdays?\b/i.test(text)) return "1-5";
  if (/\bweekends?\b/i.test(text)) return "0,6";
  if (/\b(daily|every day)\b/i.test(text)) return "*";
  const named = [...text.toLowerCase().matchAll(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\b/g)];
  return [...new Set(named.map(m => days.indexOf(m[1])))].join(",") || fallback;
}

function parseTime(text: string): { hour: number; minute: number } | undefined {
  const m = timeRe.exec(text);
  if (!m) return undefined;
  if (m[4]) {
    const hour = Number(m[4]), minute = Number(m[5]);
    return hour <= 23 && minute <= 59 ? { hour, minute } : undefined;
  }
  const rawHour = Number(m[1]);
  const minute = Number(m[2] ?? "0");
  const period = m[3].toLowerCase();
  if (rawHour < 1 || rawHour > 12 || minute > 59) return undefined;
  return { hour: (rawHour % 12) + (period === "pm" ? 12 : 0), minute };
}

function parseZone(text: string, fallback = "Asia/Kolkata"): string {
  if (/asia\/kolkata|india(?:n standard)?|\bist\b/i.test(text)) return "Asia/Kolkata";
  if (/\butc\b/i.test(text)) return "UTC";
  const match = /\b([A-Za-z_]+\/[A-Za-z_+-]+)\b/.exec(text);
  if (match) {
    try { validateTimezone(match[1]); return match[1]; } catch { /* ignore */ }
  }
  return fallback;
}

function extractSlackChannel(text: string): string | undefined {
  const m = /\b([CGD][A-Z0-9]{4,32})\b/.exec(text);
  return m?.[1];
}

function extractNotionPage(text: string): string | undefined {
  const m = /\bpage\s+([A-Za-z0-9-]{8,64})\b/i.exec(text);
  return m?.[1];
}

// A single quote inside a word is an apostrophe, not a payload boundary.
const quotedPayload = /"((?:\\.|[^"\\])*)"|(?:^|[\s(])'((?:\\.|[^'\\]|'(?=\w))*)'(?=\s|[.,;:!?)]|$)/g;

/** Read the first bounded search term using the same quote boundaries as the scheduler. */
function extractDriveQuery(text: string): string {
  for (const match of text.matchAll(quotedPayload)) {
    const query = (match[1] ?? match[2]).replace(/\\(["'\\])/g, "$1").trim();
    if (query.length >= 2 && query.length <= 100) return query;
  }
  return "";
}

function formatLocalParts(utcMs: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute"), second: get("second") };
}

function timezoneOffsetMs(utcMs: number, timeZone: string): number {
  const wholeSecUtc = Math.floor(utcMs / 1000) * 1000;
  const p = formatLocalParts(wholeSecUtc, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - wholeSecUtc;
}

function localMidnightUtcMs(year: number, month: number, day: number, timeZone: string): number {
  const targetLocalAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  let guess = targetLocalAsUtc - timezoneOffsetMs(targetLocalAsUtc, timeZone);
  guess = targetLocalAsUtc - timezoneOffsetMs(guess, timeZone);
  // Handle zones whose spring-forward DST gap skips 00:00 by finding the first UTC instant on that local date.
  const check = formatLocalParts(guess, timeZone);
  if (Date.UTC(check.year, check.month - 1, check.day) < targetLocalAsUtc) {
    let lo = guess;
    let hi = guess + 3 * 3_600_000;
    while (hi - lo > 1_000) {
      const mid = Math.floor((lo + hi) / 2000) * 1000;
      const mp = formatLocalParts(mid, timeZone);
      if (Date.UTC(mp.year, mp.month - 1, mp.day) < targetLocalAsUtc) lo = mid;
      else hi = mid;
    }
    return hi;
  }
  // If autumn fall-back repeats local midnight, use the earlier occurrence.
  const earlier = guess - 3_600_000;
  const ep = formatLocalParts(earlier, timeZone);
  if (Date.UTC(ep.year, ep.month - 1, ep.day) === targetLocalAsUtc && ep.hour === 0 && ep.minute === 0) {
    return earlier;
  }
  return guess;
}

/** Compute ISO UTC bounds for "today" in the given IANA timezone, resolving both midnight boundaries independently across DST. */
export function dayWindowInTimezone(timeZone: string, now = new Date()): { timeMin: string; timeMax: string; timeZone: string } {
  const safeZone = (() => {
    try { validateTimezone(timeZone); return timeZone; } catch { return "UTC"; }
  })();
  const localNow = formatLocalParts(now.getTime(), safeZone);
  const startMs = localMidnightUtcMs(localNow.year, localNow.month, localNow.day, safeZone);
  const nextDate = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + 1));
  const nextStartMs = localMidnightUtcMs(nextDate.getUTCFullYear(), nextDate.getUTCMonth() + 1, nextDate.getUTCDate(), safeZone);
  return {
    timeMin: new Date(startMs).toISOString(),
    timeMax: new Date(nextStartMs - 1).toISOString(),
    timeZone: safeZone,
  };
}

/** Deterministic planner translating the canonical workflow prompt and follow-up edits into validated graphs. */
export function planWorkflowFromChat(
  prompt: string,
  latest?: WorkflowSnapshot,
):
  | { kind: "create"; draft: WorkflowDraftBody; reply: string }
  | { kind: "update"; workflowId: string; expectedVersion: number; draft: WorkflowDraftBody; reply: string }
  | undefined {
  const text = prompt.trim();
  const scheduleText = text.replace(quotedPayload, " ");

  // Follow-up edit 1: "move this to 10 AM" / "change time to 10:30 AM"
  if (latest && /\b(?:move|change|reschedule)\b.*\bto\b/i.test(scheduleText) && timeRe.test(scheduleText)) {
    const t = parseTime(scheduleText);
    if (!t) return undefined;
    const prevCron = (latest.version.cron ?? "0 9 * * 1-5").split(/\s+/);
    const nextCron = `${t.minute} ${t.hour} ${prevCron[2] ?? "*"} ${prevCron[3] ?? "*"} ${recurrence(scheduleText, prevCron[4] ?? "1-5")}`;
    const tz = parseZone(scheduleText, latest.version.timezone);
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

  // Follow-up edit 3: payload-only edit, e.g. 'change message to "Updated summary"'
  const messageMatch = latest && /\b(?:change|update|set)\s+(?:the\s+)?(?:message|text|body)\s+to\s+"([^"]{1,2000})"/i.exec(text);
  if (latest && messageMatch) {
    const nextText = messageMatch[1];
    let updated = false;
    const nodes = latest.version.nodes.map((node) => {
      if (node.capability === "slack.message.post" || node.capability === "notion.blocks.append" || node.capability === "chat.message.create") {
        updated = true;
        return { ...node, config: { ...node.config, text: nextText } };
      }
      if (node.capability === "gmail.draft.create" || node.capability === "github.issue.create") {
        updated = true;
        return { ...node, config: { ...node.config, body: nextText } };
      }
      return node;
    });
    if (updated) {
      return {
        kind: "update",
        workflowId: latest.workflow.id,
        expectedVersion: latest.workflow.currentVersion,
        draft: { name: latest.version.name, cron: latest.version.cron, timezone: latest.version.timezone, nodes, edges: latest.version.edges },
        reply: `Updated outbound message text in **${latest.version.name}** (v${latest.workflow.currentVersion + 1}).`,
      };
    }
  }

  // Creation: multi-app connected workflow (Calendar + Drive -> Summary -> Approval -> Slack/Notion)
  const hasCalendar = /\bcalendar\b|\bmeeting/i.test(text);
  const hasDrive = /\bdrive\b|\bfiles?\b/i.test(text);
  const hasOutput = /\bslack\b|\bnotion\b/i.test(text);
  if (hasCalendar && hasDrive && hasOutput) {
    const parsed = parseTime(scheduleText);
    if (!parsed && timeRe.test(scheduleText)) return undefined;
    const t = parsed ?? { hour: 9, minute: 0 };
    const weekdays = recurrence(scheduleText, "*");
    const cron = `${t.minute} ${t.hour} * * ${weekdays}`;
    const timezone = parseZone(scheduleText);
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
      draft: { name: weekdays === "1-5" ? "Weekday meeting brief" : "Meeting brief", cron, timezone, nodes, edges },
      reply: `Created workflow draft **${weekdays === "1-5" ? "Weekday meeting brief" : "Meeting brief"}** (v1) scheduled for ${friendly}. Calendar events and Drive search both feed Summary, gated by Approval before ${useNotion ? "Notion" : "Slack"}.${missingText}`,
    };
  }
  return undefined;
}
