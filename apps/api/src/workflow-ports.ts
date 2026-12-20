/** Port value extraction, upstream summarization, write request resolution, and approval preview formatting. */
import { outputReference } from "@loomy/contracts/workflow";
import { ProviderError } from "@loomy/providers";
import type { AppId, WorkflowNode, StepRun } from "@loomy/contracts";
import { APP_BY_ID, CAPABILITY_BY_ID } from "@loomy/contracts/apps";
import { normalizeCapabilityConfig } from "./workflow-builder.js";
import { catalogWrite, validateDestination } from "./tools.js";

/** Resolve a single pass over original fields. Provider text stays data even if it contains a template. */
export function resolveWorkflowConfig(node: WorkflowNode, steps: Map<string, StepRun>) {
  const resolve = (input: unknown): unknown => {
    if (typeof input !== "string" || !input.includes("{{")) return input;
    let length = input.length;
    const output = input.replace(outputReference, (expression, path: string) => {
      const [source, ...keys] = path.split(".");
      const upstream = steps.get(source);
      let value = upstream?.status === "completed" ? upstream.output : undefined;
      for (const key of keys) {
        value = value && typeof value === "object" && Object.hasOwn(value, key)
          ? (value as Record<string, unknown>)[key] : undefined;
      }
      if (!["string", "number", "boolean"].includes(typeof value) || !String(value).trim()) {
        throw new ProviderError(400, "No value for " + path + ". Check the earlier step and field mapping.");
      }
      length += String(value).length - expression.length;
      if (length > 4000) throw new ProviderError(400, "Mapped field is too long. Select a shorter output.");
      return String(value);
    });
    return output;
  };
  return Object.fromEntries(Object.entries(node.config).map(([key, value]) =>
    [key, Array.isArray(value) ? value.map(resolve) : resolve(value)],
  ));
}

/** Read one named output port value from an upstream workflow step output. */
export function extractPortValue(node: WorkflowNode | undefined, rawOutput: unknown, port: string): unknown {
  if (rawOutput === null || typeof rawOutput !== "object" || Array.isArray(rawOutput)) return rawOutput;
  const record = rawOutput as Record<string, unknown>;
  if (port === "result") return rawOutput;
  if (Object.hasOwn(record, port)) return record[port];
  if (node?.kind === "summarize" && port === "summary" && typeof record.text === "string") return record.text;
  if (node?.kind === "trigger" && port === "tick") return rawOutput;
  if (node?.kind === "approval" && port === "approved") return Boolean(record.approved);
  if (port === "items" || port === "input") return rawOutput;
  return undefined;
}

function asArray(value: unknown, field: string): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && field in value && Array.isArray((value as Record<string, unknown>)[field])) {
    return (value as Record<string, unknown>)[field] as unknown[];
  }
  return undefined;
}

function formatRecordEntry(item: unknown, keys: readonly string[]): string {
  if (!item || typeof item !== "object") return String(item ?? "");
  const rec = item as Record<string, unknown>;
  for (const key of keys) {
    if (typeof rec[key] === "string" && rec[key]) return rec[key] as string;
  }
  return "";
}

/** Format upstream outputs from any of the 15 apps into a readable, bounded summary string. */
export function summarizeUpstream(upstream: Record<string, unknown>, sources: Record<string, AppId | undefined> = {}): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(upstream)) {
    if (value === undefined || value === null) continue;
    const source = sources[key];
    const sourceName = source && APP_BY_ID.get(source)?.displayName;
    const headingFor = (fallback: string) => sourceName || fallback;
    const obj = typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

    if (typeof value === "string" && value.trim()) {
      parts.push((sourceName ? sourceName + " — " : "") + value.trim().slice(0, 1500));
      continue;
    }
    if (obj && typeof obj.summary === "string" && obj.summary.trim()) {
      parts.push(`${headingFor("Summary")} — ${obj.summary.trim().slice(0, 1000)}`);
      continue;
    }
    if (obj && typeof obj.text === "string" && obj.text.trim()) {
      const heading = typeof obj.title === "string" && obj.title.trim() ? `${obj.title.trim()}: ` : "";
      parts.push((sourceName ? sourceName + " — " : "") + heading + obj.text.trim().slice(0, 1500));
      continue;
    }
    if (obj && typeof obj.meetingUri === "string" && obj.meetingUri.trim()) {
      parts.push(`Google Meet — ${obj.meetingUri}`);
      continue;
    }
    const events = key === "meetings" || key === "events" ? asArray(value, "events") : obj?.events ? asArray(value, "events") : undefined;
    if (events) {
      const titles = events.map((e) => formatRecordEntry(e, ["summary", "title"]) || "Untitled").join(", ");
      parts.push(`${headingFor("Meetings")} — ${titles || "None"}`);
      continue;
    }
    const files = key === "files" ? asArray(value, "files") : obj?.files ? asArray(value, "files") : undefined;
    if (files) {
      const names = files.map((f) => formatRecordEntry(f, ["name", "title"]) || "File").join(", ");
      parts.push(`${headingFor("Files")} — ${names || "None"}`);
      continue;
    }
    const messages = key === "messages" ? asArray(value, "messages") : obj?.messages ? asArray(value, "messages") : undefined;
    if (messages) {
      const lines = messages.map((m) => formatRecordEntry(m, ["subject", "text", "body"])).filter(Boolean).join("; ");
      parts.push(`${headingFor("Messages")} — ${lines || "None"}`);
      continue;
    }
    const repos = key === "repos" ? asArray(value, "repos") : obj?.repos ? asArray(value, "repos") : undefined;
    if (repos) {
      const names = repos.map((r) => formatRecordEntry(r, ["full_name", "name"])).filter(Boolean).join(", ");
      parts.push(`GitHub repositories — ${names || "None"}`);
      continue;
    }
    const issues = key === "issues" ? asArray(value, "issues") : obj?.issues ? asArray(value, "issues") : undefined;
    if (issues) {
      const lines = issues.map((i) => {
        const rec = i && typeof i === "object" ? i as { number?: unknown; title?: unknown } : undefined;
        return rec?.number ? `#${rec.number} ${String(rec.title ?? "")}`.trim() : String(rec?.title ?? "");
      }).filter(Boolean).join("; ");
      parts.push(`GitHub · Issues — ${lines || "None"}`);
      continue;
    }
    const pulls = key === "pulls" ? asArray(value, "pulls") : obj?.pulls ? asArray(value, "pulls") : undefined;
    if (pulls) {
      const lines = pulls.map((p) => {
        const rec = p && typeof p === "object" ? p as { number?: unknown; title?: unknown } : undefined;
        return rec?.number ? `PR #${rec.number} ${String(rec.title ?? "")}`.trim() : String(rec?.title ?? "");
      }).filter(Boolean).join("; ");
      parts.push(`GitHub · Pull requests — ${lines || "None"}`);
      continue;
    }
    const tasks = key === "tasks" ? asArray(value, "tasks") : obj?.tasks ? asArray(value, "tasks") : undefined;
    if (tasks) {
      const lines = tasks.map((t) => formatRecordEntry(t, ["title"])).filter(Boolean).join(", ");
      parts.push(`${headingFor("Tasks")} — ${lines || "None"}`);
      continue;
    }
    const contacts = key === "contacts" ? asArray(value, "contacts") : obj?.contacts ? asArray(value, "contacts") : undefined;
    if (contacts) {
      const lines = contacts.map((c) => {
        const rec = c && typeof c === "object" ? c as { name?: unknown; email?: unknown } : undefined;
        return [rec?.name, rec?.email].filter(Boolean).join(" <") + (rec?.name && rec?.email ? ">" : "");
      }).filter(Boolean).join(", ");
      parts.push(`${headingFor("Contacts")} — ${lines || "None"}`);
      continue;
    }
    const spaces = key === "spaces" ? asArray(value, "spaces") : obj?.spaces ? asArray(value, "spaces") : undefined;
    if (spaces) {
      const lines = spaces.map((s) => formatRecordEntry(s, ["displayName", "name"])).filter(Boolean).join(", ");
      parts.push(`${headingFor("Chat spaces")} — ${lines || "None"}`);
      continue;
    }
    const pages = key === "pages" ? asArray(value, "pages") : obj?.pages ? asArray(value, "pages") : undefined;
    if (pages) {
      const lines = pages.map((p) => formatRecordEntry(p, ["title", "url", "id"])).filter(Boolean).join(", ");
      parts.push(`${headingFor("Notion pages")} — ${lines || "None"}`);
      continue;
    }
    const slides = key === "slides" ? asArray(value, "slides") : obj?.slides ? asArray(value, "slides") : undefined;
    if (slides) {
      const lines = slides.map((s) => formatRecordEntry(s, ["title"])).filter(Boolean).join(", ");
      parts.push(`${headingFor("Slides")} — ${lines || "None"}`);
      continue;
    }
    const questions = key === "questions" || obj?.questions ? asArray(value, "questions") : undefined;
    if (questions) {
      const lines = questions.map((q) => formatRecordEntry(q, ["title"])).filter(Boolean).join("; ");
      parts.push(`${headingFor("Form questions")} — ${lines || "None"}`);
      continue;
    }
    const albums = key === "albums" || obj?.albums ? asArray(value, "albums") : undefined;
    if (albums) {
      const titles = albums.map(album => formatRecordEntry(album, ["title", "id"])).filter(Boolean);
      parts.push("Google Photos · Loomy albums — " + (titles.join(", ") || "None"));
      continue;
    }
    const photos = key === "photos" || key === "items" || obj?.items ? asArray(value, "items") : undefined;
    if (photos) {
      const lines = photos.map((p) => formatRecordEntry(p, ["filename", "title", "name", "id"])).filter(Boolean).join(", ");
      parts.push(`${headingFor("Items")} — ${lines || "None"}`);
      continue;
    }
    const rows = key === "values" ? asArray(value, "values") : obj?.values ? asArray(value, "values") : undefined;
    if (rows) {
      const preview = rows.slice(0, 5).map((r) => Array.isArray(r) ? r.join(" | ") : String(r)).join("; ");
      parts.push(`${headingFor("Sheet rows")} — ${preview || "None"}`);
      continue;
    }
    parts.push(`${headingFor(key)} — ${(JSON.stringify(value) ?? "").slice(0, 300)}`);
  }
  if (!parts.length) return "No upstream items returned.";
  // Reserve space for every source. Reuse space from short results for longer
  // ones so a large inbox or document cannot push the last apps out of the digest.
  let budget = 4000 - parts.length + 1;
  let remaining = parts.length;
  for (const { part, index } of parts.map((part, index) => ({ part, index })).sort((a, b) => a.part.length - b.part.length)) {
    const share = Math.floor(budget / remaining--);
    if (part.length > share) parts[index] = part.slice(0, share - 1) + "…";
    budget -= parts[index].length;
  }
  return parts.join("\n");
}

function nonEmptyString(value: unknown, fallback?: string): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  return fallback && fallback.trim() ? fallback : undefined;
}

function assertCleanPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const check = (value: unknown, field: string) => {
    if (typeof value === "string") {
      if (value === "undefined") {
        throw new ProviderError(400, `Missing value for ${field}.`);
      }
      if (/\{\{\s*[\w-]+(?:\.[\w-]+){1,8}\s*\}\}/.test(value)) {
        throw new ProviderError(400, `Unresolved template placeholder in ${field}.`);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => check(item, `${field}[${index}]`));
    }
  };
  for (const [key, value] of Object.entries(payload)) check(value, key);
  return payload;
}

/** Validate and resolve the outbound destination and payload for an approval-gated write node across all 15 apps. */
export function resolveWriteRequest(node: WorkflowNode, summaryText: string): { destination: string; payload: Record<string, unknown> } {
  const cap = node.capability!;
  const app = node.app!;
  const config = normalizeCapabilityConfig(cap, node.config);
  const safeSummary = summaryText.trim();
  const definition = CAPABILITY_BY_ID.get(cap);

  switch (cap) {
    case "gmail.draft.create": {
      const to = typeof config.to === "string" && config.to.trim() ? config.to.trim() : undefined;
      const subject = nonEmptyString(config.subject, node.label) ?? "Draft update";
      const body = nonEmptyString(config.body, safeSummary) ?? "";
      return {
        destination: "drafts",
        payload: assertCleanPayload({ subject, body, ...(to ? { to } : {}) }),
      };
    }
    case "gmail.draft.update": {
      const filled = {
        ...config,
        subject: nonEmptyString(config.subject, node.label),
        body: nonEmptyString(config.body, safeSummary),
      };
      const resolved = catalogWrite(definition!, filled);
      return { destination: resolved.destination, payload: assertCleanPayload(resolved.payload) };
    }
    case "docs.create": {
      const title = nonEmptyString(config.title, node.label) ?? "Workflow document";
      const text = nonEmptyString(config.text, safeSummary);
      return {
        destination: "new",
        payload: assertCleanPayload({ ...config, title, ...(text ? { text: text.slice(0, 4000) } : {}) }),
      };
    }
    case "docs.update": {
      const filled = { ...config, text: nonEmptyString(config.text, safeSummary?.slice(0, 4000)) };
      const resolved = catalogWrite(definition!, filled);
      return { destination: resolved.destination, payload: assertCleanPayload(resolved.payload) };
    }
    case "sheets.append": {
      const spreadsheetId = validateDestination(app, String(config.spreadsheetId ?? ""));
      const values = Array.isArray(config.values) && config.values.length > 0
        ? config.values
        : safeSummary ? [safeSummary.replace(/[\r\n]+/g, " ").slice(0, 500)] : undefined;
      return {
        destination: spreadsheetId,
        payload: assertCleanPayload({ ...config, spreadsheetId, ...(values ? { values } : {}) }),
      };
    }
    case "sheets.update": {
      const filled = { ...config, value: nonEmptyString(config.value, safeSummary.replace(/[\r\n]+/g, " ").slice(0, 500)) };
      const resolved = catalogWrite(definition!, filled);
      return { destination: resolved.destination, payload: assertCleanPayload(resolved.payload) };
    }
    case "slides.create": {
      const title = nonEmptyString(config.title, node.label) ?? "Workflow deck";
      return { destination: "new", payload: assertCleanPayload({ ...config, title }) };
    }
    case "slides.update": {
      const filled = { ...config, replacement: nonEmptyString(config.replacement, safeSummary.slice(0, 1000)) };
      const resolved = catalogWrite(definition!, filled);
      return { destination: resolved.destination, payload: assertCleanPayload(resolved.payload) };
    }
    case "calendar.create": {
      const calendarId = validateDestination(app, nonEmptyString(config.calendarId, "primary")!);
      const summary = nonEmptyString(config.summary, node.label) ?? "Workflow event";
      return { destination: calendarId, payload: assertCleanPayload({ ...config, calendarId, summary }) };
    }
    case "meet.create": {
      return { destination: "new", payload: assertCleanPayload({ ...config }) };
    }
    case "tasks.create": {
      const taskListId = validateDestination(app, nonEmptyString(config.taskListId, "@default")!);
      const title = nonEmptyString(config.title, node.label) ?? "Follow-up task";
      const notes = nonEmptyString(config.notes, safeSummary.slice(0, 1000));
      return {
        destination: taskListId,
        payload: assertCleanPayload({ ...config, taskListId, title, ...(notes ? { notes } : {}) }),
      };
    }
    case "chat.message.create": {
      const spaceName = validateDestination(app, String(config.spaceName ?? ""));
      const text = nonEmptyString(config.text, safeSummary.slice(0, 2000)) ?? "";
      return { destination: spaceName, payload: assertCleanPayload({ ...config, spaceName, text }) };
    }
    case "chat.message.update": {
      const filled = { ...config, text: nonEmptyString(config.text, safeSummary.slice(0, 2000)) };
      const resolved = catalogWrite(definition!, filled);
      return { destination: resolved.destination, payload: assertCleanPayload(resolved.payload) };
    }
    case "slack.message.post": {
      const channel = validateDestination(app, String(config.channel ?? ""));
      const text = nonEmptyString(config.text, safeSummary.slice(0, 3000)) ?? "";
      return { destination: channel, payload: assertCleanPayload({ ...config, channel, text }) };
    }
    case "slack.message.update": {
      const filled = { ...config, text: nonEmptyString(config.text, safeSummary.slice(0, 3000)) };
      const resolved = catalogWrite(definition!, filled);
      return { destination: resolved.destination, payload: assertCleanPayload(resolved.payload) };
    }
    case "github.issue.create": {
      const repo = validateDestination(app, String(config.repo ?? ""));
      const title = nonEmptyString(config.title, node.label) ?? "Workflow issue";
      const body = nonEmptyString(config.body, safeSummary.slice(0, 4000)) ?? "";
      return { destination: repo, payload: assertCleanPayload({ ...config, repo, title, body }) };
    }
    case "notion.blocks.append": {
      const pageId = validateDestination(app, String(config.pageId ?? ""));
      const text = nonEmptyString(config.text, safeSummary.slice(0, 2000)) ?? "";
      return { destination: pageId, payload: assertCleanPayload({ ...config, pageId, text }) };
    }
    case "notion.block.update": {
      const filled = { ...config, text: nonEmptyString(config.text, safeSummary.slice(0, 2000)) };
      const resolved = catalogWrite(definition!, filled);
      return { destination: resolved.destination, payload: assertCleanPayload(resolved.payload) };
    }
    default: {
      if (definition?.fields && definition.requiresApproval) {
        const resolved = catalogWrite(definition, config);
        return { destination: resolved.destination, payload: assertCleanPayload(resolved.payload) };
      }
      const rawDest = String(config.spreadsheetId ?? config.taskListId ?? config.calendarId ?? app ?? "default");
      const destination = validateDestination(app, rawDest === "google-calendar" ? "primary" : rawDest);
      return { destination, payload: assertCleanPayload({ ...config }) };
    }
  }
}

/** Render a human-readable approval preview containing app, account, destination, and payload. */
export function formatApprovalPreview(app: AppId, destination: string, connectionId: string, payload: Record<string, unknown>) {
  const label = APP_BY_ID.get(app)?.displayName ?? app;
  const headerLines = [
    ...(typeof payload.to === "string" && payload.to ? [`To: ${payload.to}`] : []),
    ...(typeof payload.subject === "string" && payload.subject ? [`Subject: ${payload.subject}`] : []),
    ...(typeof payload.title === "string" && payload.title ? [`Title: ${payload.title}`] : []),
  ];
  const content = payload.draftId || payload.messageId || payload.ts
    ? JSON.stringify(payload, null, 2)
    : typeof payload.text === "string"
      ? payload.text
      : typeof payload.body === "string"
        ? payload.body
        : JSON.stringify(payload);
  return [`App: ${label}`, `Account: ${connectionId}`, `Destination: ${destination}`, ...headerLines, "", content].join("\n");
}
