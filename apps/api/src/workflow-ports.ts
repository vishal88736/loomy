/** Port value extraction, upstream summarization, write request resolution, and approval preview formatting. */
import { outputReference } from "@loomy/contracts/workflow";
import { ProviderError } from "@loomy/providers";
import type { AppId, WorkflowNode, StepRun } from "@loomy/contracts";
import { APP_BY_ID, CAPABILITY_BY_ID } from "@loomy/contracts/apps";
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
  if (node?.kind === "trigger" && port === "tick") return rawOutput;
  if (node?.kind === "approval" && port === "approved") return Boolean(record.approved);
  if (port === "items" || port === "input") return rawOutput;
  return undefined;
}

/** Format upstream meeting, file, and port outputs into a bounded summary string. */
export function summarizeUpstream(upstream: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(upstream)) {
    const events = Array.isArray(value) && (key === "meetings" || key === "events")
      ? value
      : value && typeof value === "object" && "events" in value && Array.isArray((value as { events: unknown[] }).events)
        ? (value as { events: unknown[] }).events
        : undefined;
    const files = Array.isArray(value) && key === "files"
      ? value
      : value && typeof value === "object" && "files" in value && Array.isArray((value as { files: unknown[] }).files)
        ? (value as { files: unknown[] }).files
        : undefined;
    if (events) {
      const titles = events.map((e) => (e && typeof e === "object" && "summary" in e ? String((e as { summary?: string }).summary ?? "Untitled") : "Untitled")).join(", ");
      parts.push(`Meetings (${key}): ${titles || "None"}`);
    } else if (files) {
      const names = files.map((f) => (f && typeof f === "object" && "name" in f ? String((f as { name?: string }).name ?? "File") : "File")).join(", ");
      parts.push(`Files (${key}): ${names || "None"}`);
    } else if (value !== undefined) {
      parts.push(`${key}: ${(JSON.stringify(value) ?? "").slice(0, 300)}`);
    }
  }
  return parts.join("\n") || "No upstream items returned.";
}

/** Validate and resolve the outbound destination and payload for an approval-gated write node. */
export function resolveWriteRequest(node: WorkflowNode, summaryText: string): { destination: string; payload: Record<string, unknown> } {
  const cap = node.capability!;
  const app = node.app!;
  const definition = CAPABILITY_BY_ID.get(cap);
  if (definition?.fields && definition.requiresApproval) return catalogWrite(definition, node.config);
  switch (cap) {
    case "slack.message.post": {
      const channel = validateDestination(app, String(node.config.channel ?? ""));
      const text = typeof node.config.text === "string" && node.config.text.trim() ? node.config.text : summaryText;
      return { destination: channel, payload: { ...node.config, channel, text } };
    }
    case "notion.blocks.append": {
      const pageId = validateDestination(app, String(node.config.pageId ?? ""));
      return { destination: pageId, payload: { ...node.config, pageId, text: String(node.config.text ?? summaryText) } };
    }
    case "gmail.draft.create": {
      const to = typeof node.config.to === "string" && node.config.to.trim() ? node.config.to.trim() : undefined;
      return {
        destination: "drafts",
        payload: {
          subject: String(node.config.subject ?? node.label),
          body: String(node.config.body ?? summaryText),
          ...(to ? { to } : {}),
        },
      };
    }
    case "github.issue.create": {
      const repo = validateDestination(app, String(node.config.repo ?? ""));
      return { destination: repo, payload: { ...node.config, repo, title: String(node.config.title ?? node.label), body: String(node.config.body ?? summaryText) } };
    }
    case "chat.message.create": {
      const spaceName = validateDestination(app, String(node.config.spaceName ?? ""));
      return { destination: spaceName, payload: { ...node.config, spaceName, text: String(node.config.text ?? summaryText) } };
    }
    case "docs.create":
      return { destination: "new", payload: { ...node.config, title: String(node.config.title ?? node.label) } };
    case "slides.create":
      return { destination: "new", payload: { ...node.config, title: String(node.config.title ?? node.label) } };
    case "meet.create":
      return { destination: "new", payload: { ...node.config } };
    case "sheets.append": {
      const spreadsheetId = validateDestination(app, String(node.config.spreadsheetId ?? ""));
      return { destination: spreadsheetId, payload: { ...node.config, spreadsheetId } };
    }
    case "tasks.create": {
      const taskListId = validateDestination(app, String(node.config.taskListId ?? "@default"));
      return { destination: taskListId, payload: { ...node.config, taskListId, title: String(node.config.title ?? node.label) } };
    }
    case "calendar.create": {
      const calendarId = validateDestination(app, String(node.config.calendarId ?? "primary"));
      return { destination: calendarId, payload: { ...node.config, calendarId, summary: String(node.config.summary ?? node.label) } };
    }
    default: {
      const rawDest = String(node.config.spreadsheetId ?? node.config.taskListId ?? node.config.calendarId ?? node.app ?? "default");
      const destination = validateDestination(app, rawDest === "google-calendar" ? "primary" : rawDest);
      return { destination, payload: { ...node.config } };
    }
  }
}

/** Render a human-readable approval preview containing app, account, destination, and payload. */
export function formatApprovalPreview(app: AppId, destination: string, connectionId: string, payload: Record<string, unknown>) {
  const label = APP_BY_ID.get(app)?.displayName ?? app;
  const headerLines = [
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
