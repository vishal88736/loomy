/** Deterministic natural-language workflow planner and timezone day-window calculation. */
import type { WorkflowDraftBody, WorkflowEdge, WorkflowNode, WorkflowSnapshot } from "@loomy/contracts";
import { buildWorkflowDraft } from "./workflow-builder.js";
import { isGitHubRepository } from "@loomy/contracts/apps";
import { isIssueTrigger, validateWorkflowGraph } from "@loomy/contracts/workflow";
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

const buildRequest = /\b(?:create|make|start|draft|build|design|set\s*up|configure|plan|connect|want|need)\b[\s\S]{0,70}?\b(?:work\s*flows?|automation)\b|^\s*(?:work\s*flow|automate)\b/i;
const docsRequest = /\b(?:google\s*)?docs?\b|\b(?:google\s+)?documents?\b/i;
const githubRequest = /\bgit\s*hub\b/i;
const issueRequest = /\bis{1,3}ues?\b/i;
const createIssueAction = /\b(?:create|open|file|post|raise) (?:an? )?(?:new )?(?:github )?issue\b/i;
const futureIssue = /\b(?:new|upcoming|future|each|every)\s+(?:git\s*hub\s+)?is{1,3}ues?\b|\bis{1,3}ues?\s+(?:(?:is|are|gets?)\s+)?(?:created|opened|raised|added)\b|\b(?:opens|creates|files|raises)\s+(?:an?\s+)?(?:github\s+)?issues?\b/i;
const otherIssueEvent = /\bissues?\s+(?:(?:is|are|gets?|was|were)\s+)?(closed|reopened|updated|assigned|edited|deleted|labelled|labeled)\b|\b(closes|reopens|updates|assigns|edits|deletes|labels)\s+(?:an?\s+)?(?:github\s+)?issues?\b/i;
const aboutOnly = /^(?:please\s+)?(?:how|what|why|when (?:was|were|did|is|will)|explain|describe|don't|do not|cancel|stop|show me how|(?:can|could|would) you (?:explain|show me how))\b/i;
const workflowContext = /\b(?:git\s*hub|docs?|documents?|is{1,3}ues?|trigger|headings?|repository|repo|workflow|gmail|calendar|sheets|slack|notion|drive|photos|slides|forms|tasks|contacts|meet|google chat)\b/i;
const appMention = /\b(?:git\s*hub|docs?|documents?|gmail|calendar|sheets|slack|notion|drive|photos|slides|forms|tasks|contacts|meet|google chat)\b/gi;
const recurring = /\b(?:every (?:day|week|weekday|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hour)|daily|hourly|weekly|monthly|on weekdays)\b/i;

/** Separate standing event instructions from a one-off request to list or create an issue. */
function isPlanningRequest(text: string) {
  if (buildRequest.test(text)) return true;
  if (githubRequest.test(text) && issueRequest.test(text) &&
      /\b(?:when(?:ever)?|watch|monitor|upcoming|future|trigger|automatically|every time)\b|\b(?:on new|for new|each|every)\s+(?:new\s+)?(?:git\s*hub\s+)?issues?\b/i.test(text)) return true;
  if (!recurring.test(text)) return false;
  const apps = text.toLowerCase().match(appMention) ?? [];
  return new Set(apps.map(app => /^doc/.test(app) ? "docs" : app)).size >= 2;
}

const englishSlashWords = new Set([
  "and", "or", "yes", "no", "read", "write", "edit", "view", "create", "update", "delete",
  "on", "off", "in", "out", "up", "down", "am", "pm", "if", "else", "either", "neither",
  "true", "false", "docs", "doc", "sheets", "slides", "drive", "gmail", "slack", "notion",
  "github", "issues", "prs", "tasks", "notes", "files", "calendar", "meet", "chat", "forms",
  "contacts", "photos", "w", "o", "n", "a", "ci", "cd", "ui", "ux", "qa", "qc", "dev", "prod",
]);
const nonTriggerIssueAction = /\b(?:edit|rename|update|delete|close|reopen|label|assign|list|show|get|read|find|search|count|summarize)\s+(?:all\s+|every\s+|each\s+|my\s+|the\s+)?(?:git\s*hub\s+)?is{1,3}ues?\b/i;

/** Only use explicitly supplied GitHub URLs or owner/name pairs, never ratios, examples, slash phrases, or timezones. */
function repositoryIn(text: string) {
  const url = /(?:^|[\s(\x60])(?:https?:\/\/)?github\.com\/([\w-]+\/[\w.-]+)(?=$|[\s/),!?#\x60])/i.exec(text);
  if (url) {
    const repo = url[1].replace(/\.$/, "").replace(/\.git$/i, "");
    return isGitHubRepository(repo) ? repo : undefined;
  }
  const explicit = /\b(?:repo(?:sitory)?|github(?:\s+repo(?:sitory)?)?)(?:\s+is|\s*[:=])?\s+([\w-]+\/[\w.-]+)(?=$|[\s),!?\x60])/i.exec(text);
  if (explicit) {
    const value = explicit[1].replace(/\.$/, "").replace(/\.git$/i, "");
    if (isGitHubRepository(value)) {
      try { validateTimezone(value); } catch { return value; }
    }
  }
  for (const match of text.matchAll(/(?:^|[\s(\x60])([\w-]+\/[\w.-]+)(?=$|[\s),!?\x60])/gi)) {
    const value = match[1].replace(/\.$/, "").replace(/\.git$/i, "");
    if (!isGitHubRepository(value)) continue;
    const [owner, repo] = value.toLowerCase().split("/");
    if (englishSlashWords.has(owner) && englishSlashWords.has(repo)) continue;
    try { validateTimezone(value); } catch { return value; }
  }
}

/** Pin issue-trigger input to user text even when the model omits or guesses a repository. */
export function requestedIssueRepository(text: string) {
  if (isPlanningRequest(text) && githubRequest.test(text) && futureIssue.test(text) &&
      !otherIssueEvent.test(text) && !createIssueAction.test(text) && !nonTriggerIssueAction.test(text)) {
    return repositoryIn(text) ?? "";
  }
}

/** Keep short trigger clarifications with the user's unfinished request, never model or app output. */
export function workflowRequest(prompt: string, previous: string[] = []) {
  const text = prompt.trim();
  if (aboutOnly.test(text)) return;
  if (isPlanningRequest(text)) return text;
  if (text.length > 480 || (!workflowContext.test(text) && !repositoryIn(text))) return;
  if (/^(?:please\s+)?(?:create|open|edit|post|send|delete)\b/i.test(text)) return;
  const prior: string[] = [];
  for (const item of previous.slice(-5).reverse()) {
    if (aboutOnly.test(item)) break;
    if (isPlanningRequest(item)) return [item, ...prior, text].join("\n");
    if (!workflowContext.test(item) || item.length > 480) break;
    prior.unshift(item);
  }
}

/** Keep incomplete workflow setup in chat without issuing a one-off app command. */
export function workflowClarification(text: string) {
  const unsupported = otherIssueEvent.exec(text);
  if (githubRequest.test(text) && unsupported) {
    return "I can watch for newly created issues. This trigger is unsupported (“" + unsupported[0] + "”). No workflow was saved.";
  }
  if (!docsRequest.test(text)) return;
  if (githubRequest.test(text) && !futureIssue.test(text) && !/\b(?:existing|current|closed|updated|assigned|daily|weekly)\b/i.test(text)) {
    return "Which GitHub event should start the Google Doc workflow? I can watch for new issues. Include the repository link.";
  }
  if (!githubRequest.test(text) && !/\b(?:every|daily|weekly|manual|gmail|slack|notion|sheets|forms|drive|calendar)\b/i.test(text)) {
    return "What should trigger the Google Doc workflow? For example, a new GitHub issue or a specific schedule. No document has been created.";
  }
}

// Require explicit cadence phrasing and strip hyphenated tokens (e.g. second-page-2, monthly-report)
// so IDs and ordinals like "second doc" never trigger false unsupported-cadence rejections.
const unsupportedCadence = /(?:\bevery\s+(?:\d+\s+|other\s+)?(?:seconds?|secs?)\b|\b\d+\s+(?:seconds?|secs?)\b|\bper\s+(?:second|sec)\b|\bquarterly\b|\bmonthly\b|\bbiweekly\b|\bfortnight(?:ly)?\b|\btwice\s+a\b|\bevery\s+other\b|\bevery\s+\d+\s+(?:days?|weeks?|months?|years?|hours?|minutes?|mins?)\b)/i;

/** Parse sub-daily cadences accurately; return null when a cadence is unsupported so we never default to 9 AM daily. */
function parseCadenceCron(scheduleText: string, fallbackDays = "*"): string | null | undefined {
  const cadenceText = scheduleText.replace(/\b[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)+\b/g, " ");
  const everyMinutes = /\bevery\s+(\d+)\s+(?:minutes?|mins?)\b/i.exec(cadenceText);
  if (everyMinutes) {
    const n = Number(everyMinutes[1]);
    if (!Number.isInteger(n) || n < 1 || n > 59) return null;
    return `${n === 1 ? "*" : `*/${n}`} * * * ${recurrence(scheduleText, fallbackDays)}`;
  }
  if (/\bevery\s+minute\b/i.test(cadenceText)) {
    return `* * * * ${recurrence(scheduleText, fallbackDays)}`;
  }
  const everyHours = /\bevery\s+(\d+)\s+hours?\b/i.exec(cadenceText);
  if (everyHours) {
    const n = Number(everyHours[1]);
    if (!Number.isInteger(n) || n < 1 || n > 23) return null;
    return `0 ${n === 1 ? "*" : `*/${n}`} * * ${recurrence(scheduleText, fallbackDays)}`;
  }
  if (/\b(?:every\s+hour|hourly)\b/i.test(cadenceText)) {
    return `0 * * * ${recurrence(scheduleText, fallbackDays)}`;
  }
  if (unsupportedCadence.test(cadenceText)) return null;
  return undefined;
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
  if (aboutOnly.test(text)) return;
  const scheduleText = text.replace(quotedPayload, " ");

  const repo = repositoryIn(text);
  const trigger = latest?.version.nodes.find(isIssueTrigger);
  const repositoryReply = repo && /^(?:use\s+)?(?:(?:(?:my|the)\s+)?repo(?:sitory)?(?: is|:)?\s+)?(?:(?:https?:\/\/)?github\.com\/)?[\w-]+\/[\w.-]+(?:\/issues)?\/?[.!]?$/i.test(text);
  if (repositoryReply && latest && trigger && latest.workflow.status === "draft") {
    const { name, cron, timezone, nodes, edges } = latest.version;
    return {
      kind: "update", workflowId: latest.workflow.id, expectedVersion: latest.workflow.currentVersion,
      draft: { name, cron, timezone, nodes: nodes.map(node => node.id === trigger.id ? { ...node, config: { ...node.config, repo } } : node), edges },
      reply: "Set the draft to watch **" + repo + "**. Activate it to start checking for new issues.",
    };
  }
  if (requestedIssueRepository(text) !== undefined && docsRequest.test(text) &&
      !/\b(?:open issues only|(?:edit|append to|update) (?:an? |the )?(?:existing )?(?:google )?doc|slack|notion|sheets|gmail|calendar|drive|photos|slides|forms|tasks|contacts|meet|google chat)\b/i.test(text)) {
    const draft = buildWorkflowDraft({
      name: "New GitHub issue → Google Doc", githubRepository: repo ?? "",
      steps: [{ capability: "docs.create", inputs: [
        { field: "title", value: "Issue #{{trigger.number}} — {{trigger.title}}" },
        { field: "text", value: "# Issue\n{{trigger.title}}\n\n# Description\n{{trigger.body}}\n\n# Source\n{{trigger.url}}" },
      ] }],
    });
    return { kind: "create", draft, reply: "Drafted a workflow for **new GitHub issues only**. " +
      (repo ? "The repository is **" + repo + "**. " : "Which repository should I watch? Paste its GitHub URL here. ") +
      "Once activated, it checks every 15 minutes and asks for approval before creating each Google Doc with headings." };
  }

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
  if (latest?.version.nodes.some(node => node.app === "slack") && /\breplace\s+slack\s+with\b.*\bnotion\b/i.test(text)) {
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
    const cadenceCron = parseCadenceCron(scheduleText, "*");
    if (cadenceCron === null) return undefined;
    const parsed = parseTime(scheduleText);
    if (!parsed && timeRe.test(scheduleText)) return undefined;
    let cron: string;
    if (cadenceCron) {
      cron = cadenceCron;
    } else {
      const t = parsed ?? { hour: 9, minute: 0 };
      const weekdays = recurrence(scheduleText, "*");
      cron = `${t.minute} ${t.hour} * * ${weekdays}`;
    }
    const weekdays = cron.split(/\s+/)[4] ?? "*";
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
