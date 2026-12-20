/** Real REST adapters for all 15 connected apps via Composio proxy, with deterministic local fixture fallbacks. */
import type { AppId, CapabilityId, DraftApproval, ExpectedApprovalBinding, PhotoPickerPollingConfig } from "@loomy/contracts";
import { CAPABILITY_BY_ID, validatePhotoPickerUri } from "@loomy/contracts/apps";
import { assertApprovedExecution, type ConnectionService, type StoredAccount } from "./connections.js";
import { createDocument, fileActions } from "./file-actions.js";
import { workspaceActions } from "./workspace-actions.js";
import { collaborationActions, listNewIssues } from "./collaboration-actions.js";
import { ProviderError } from "./store.js";

import { assertRfc3339, CALENDAR_ID_RE, ID_RE, isValidDateOnly, normalizeRecipientEmail, RANGE_RE, SLACK_CH_RE, requireRepository, SPACE_RE, assertMatch, asText } from "./adapter-input.js";

function optionalText(value: unknown, max = 2000): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function asRowValues(value: unknown): (string | number | boolean)[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) {
    throw new ProviderError(400, "Provide 1-50 row values");
  }
  return value.map((item) => {
    if (typeof item === "string") return item.slice(0, 500);
    if (typeof item === "number" || typeof item === "boolean") return item;
    throw new ProviderError(400, "Row values must be strings, numbers, or booleans");
  });
}

function extractDocText(doc: { title?: string; body?: { content?: { paragraph?: { elements?: { textRun?: { content?: string } }[] } }[] } }) {
  const parts: string[] = [];
  for (const el of doc.body?.content ?? []) {
    for (const run of el.paragraph?.elements ?? []) {
      if (run.textRun?.content) parts.push(run.textRun.content);
    }
  }
  const fullText = parts.join("");
  if (fullText.length > 5000) {
    return { title: doc.title ?? "", text: fullText.slice(0, 5000), truncated: true, totalLength: fullText.length };
  }
  return { title: doc.title ?? "", text: fullText };
}

function resolveTaskListId(value: unknown): string {
  if (value === undefined || value === null) return "@default";
  if (typeof value === "string" && !value.trim()) return "@default";
  return assertMatch(value, /^(?:@default|[A-Za-z0-9_-]{3,128})$/, "taskListId");
}

function slackErrorCode(raw: unknown): string | undefined {
  return typeof raw === "string" && /^[a-z0-9_.-]{1,64}$/i.test(raw) ? raw : undefined;
}

function extractNotionTitle(properties: unknown): string {
  if (!properties || typeof properties !== "object") return "";
  for (const prop of Object.values(properties as Record<string, unknown>)) {
    if (!prop || typeof prop !== "object") continue;
    const record = prop as { type?: unknown; title?: unknown };
    if (record.type !== "title" || !Array.isArray(record.title)) continue;
    return record.title
      .map((item) => {
        if (!item || typeof item !== "object") return "";
        const rich = item as { plain_text?: unknown; text?: { content?: unknown } };
        if (typeof rich.plain_text === "string") return rich.plain_text;
        return typeof rich.text?.content === "string" ? rich.text.content : "";
      })
      .join("")
      .trim();
  }
  return "";
}

function assertValidTimeZone(value: unknown): string {
  const tz = asText(value, "timeZone", 100);
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); }
  catch { throw new ProviderError(400, "Invalid timeZone"); }
  return tz;
}

function extractSlideTitles(pres: { title?: string; slides?: { objectId?: string; pageElements?: { shape?: { placeholder?: { type?: string }; text?: { textElements?: { textRun?: { content?: string } }[] } } }[] }[] }) {
  return {
    title: pres.title ?? "",
    slides: (pres.slides ?? []).slice(0, 50).map((slide, index) => {
      const titleEl = (slide.pageElements ?? []).find((pe) => ["TITLE", "CENTERED_TITLE"].includes(pe.shape?.placeholder?.type ?? ""));
      const text = (titleEl?.shape?.text?.textElements ?? []).map((te) => te.textRun?.content ?? "").join("").trim();
      return { index: index + 1, id: slide.objectId ?? "", title: text || `Slide ${index + 1}` };
    }),
  };
}

/** Execute one capability against an already verified, owner-scoped StoredAccount. */
export async function invokeAdapter(
  connections: ConnectionService,
  ownerId: string,
  account: StoredAccount,
  capability: CapabilityId,
  args: Record<string, unknown>,
): Promise<unknown> {
  const broker = connections.broker;
  const cap = CAPABILITY_BY_ID.get(capability);
  const expectedApp = cap?.app;
  if (!cap || !expectedApp || (account.connection.app !== expectedApp && !(account.connection.app === "fixture-inbox" && expectedApp === "gmail"))) {
    throw new ProviderError(400, "Capability does not match the selected account");
  }
  if (cap.kind !== "read" || cap.requiresApproval) {
    assertApprovedExecution(ownerId, account, capability, args);
  }
  const isLive = Boolean(broker?.proxy && account.providerAccountId);
  const proxy = <T>(app: AppId, url: string, method: "GET" | "POST" | "PATCH" | "PUT", body?: unknown, headers?: Record<string, string>) =>
    broker!.proxy!<T>(ownerId, account.providerAccountId!, app, url, method, body, headers);

  switch (capability) {
    case "gmail.draft.update":
    case "drive.create":
    case "drive.update":
    case "docs.update":
    case "sheets.update":
    case "slides.update":
      return fileActions(capability, args, isLive, proxy);
    case "calendar.update":
    case "meet.read":
    case "meet.update":
    case "photos.albums.list":
    case "photos.album.create":
    case "photos.album.update":
    case "tasks.update":
    case "contacts.create":
    case "contacts.update":
      return workspaceActions(capability, args, isLive, proxy);
    case "forms.create":
    case "forms.update":
    case "chat.message.update":
    case "slack.message.update":
    case "github.issue.update":
    case "notion.block.update":
      return collaborationActions(capability, args, isLive, proxy);
    case "gmail.read":
      return isLive
        ? { messages: await broker!.read(ownerId, account.providerAccountId!) }
        : { messages: [{ subject: "Welcome to the demo inbox", body: "This test message is not from an external account." }] };

    case "gmail.draft.create": {
      const subject = asText(args.subject, "subject", 512);
      const body = optionalText(args.body, 10_000);
      const to = args.to !== undefined && args.to !== "" ? normalizeRecipientEmail(args.to) : undefined;
      if (isLive) {
        const created = await broker!.createDraft(ownerId, account.providerAccountId!, { subject, body, ...(to ? { to } : {}) });
        const draftId = created && typeof created.id === "string" && created.id.trim() ? created.id.trim() : undefined;
        return { created: true, ...(draftId ? { draftId } : {}), subject, ...(to ? { to } : {}) };
      }
      return { created: true, demo: true, draftId: "demo_draft_1", subject, ...(to ? { to } : {}) };
    }

    case "drive.search": {
      const query = asText(args.query, "Drive query", 200);
      if (!isLive) {
        return {
          files: [{
            id: "demo-file-1",
            name: `Project brief (${query})`,
            mimeType: "application/vnd.google-apps.document",
            webViewLink: "https://drive.google.com/file/d/demo-file-1/view",
            modifiedTime: "2026-12-19T09:00:00Z",
          }],
        };
      }
      const escaped = query.replace(/['\\]/g, "\\$&");
      const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name contains '${escaped}' and trashed = false`)}&pageSize=10&fields=files(id,name,mimeType,webViewLink,modifiedTime)`;
      const res = await proxy<{ files?: { id?: string; name?: string; mimeType?: string; webViewLink?: string; modifiedTime?: string }[] }>("google-drive", url, "GET");
      return {
        files: (res.files ?? []).slice(0, 10).map((file) => ({
          id: file.id ?? "",
          name: file.name ?? "",
          mimeType: file.mimeType ?? "",
          webViewLink: file.webViewLink ?? "",
          modifiedTime: file.modifiedTime ?? "",
        })),
      };
    }

    case "docs.read": {
      const docId = assertMatch(args.documentId, ID_RE, "documentId");
      if (!isLive) return { documentId: docId, title: "Demo Document", text: "Sample document content for local testing." };
      const res = await proxy<{ title?: string; body?: { content?: { paragraph?: { elements?: { textRun?: { content?: string } }[] } }[] } }>(
        "google-docs", `https://docs.googleapis.com/v1/documents/${encodeURIComponent(docId)}`, "GET",
      );
      return { documentId: docId, ...extractDocText(res) };
    }

    case "docs.create": return createDocument(args, isLive, proxy);

    case "sheets.read": {
      const sheetId = assertMatch(args.spreadsheetId, ID_RE, "spreadsheetId");
      const range = assertMatch(args.range, RANGE_RE, "range");
      if (!isLive) return { spreadsheetId: sheetId, range, values: [["Date", "Note"], ["2026-12-19", "Demo row"]] };
      const res = await proxy<{ range?: string; values?: unknown[][] }>(
        "google-sheets", `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}`, "GET",
      );
      return { spreadsheetId: sheetId, range: res.range ?? range, values: (res.values ?? []).slice(0, 50) };
    }

    case "sheets.append": {
      const sheetId = assertMatch(args.spreadsheetId, ID_RE, "spreadsheetId");
      const range = assertMatch(args.range, RANGE_RE, "range");
      const values = asRowValues(args.values);
      if (!isLive) return { spreadsheetId: sheetId, range, updatedRows: 1, demo: true };
      const res = await proxy<{ updates?: { updatedRange?: string; updatedRows?: number } }>(
        "google-sheets",
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        "POST",
        { values: [values] },
      );
      if (res.updates?.updatedRows !== 1 || !res.updates.updatedRange) throw new ProviderError(503, "Sheets did not confirm the appended row");
      return { spreadsheetId: sheetId, updatedRange: res.updates.updatedRange, updatedRows: res.updates.updatedRows };
    }

    case "slides.read": {
      const presentationId = assertMatch(args.presentationId, ID_RE, "presentationId");
      if (!isLive) return { presentationId, title: "Demo Deck", slides: [{ index: 1, id: "s1", title: "Overview" }] };
      const res = await proxy<Parameters<typeof extractSlideTitles>[0]>(
        "google-slides", `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(presentationId)}`, "GET",
      );
      return { presentationId, ...extractSlideTitles(res) };
    }

    case "slides.create": {
      const title = asText(args.title, "presentation title", 200);
      if (!isLive) return { presentationId: "demo-slides-created", title, demo: true };
      const res = await proxy<{ presentationId?: string; title?: string }>(
        "google-slides", "https://slides.googleapis.com/v1/presentations", "POST", { title },
      );
      if (!res.presentationId) throw new ProviderError(503, "Google Slides did not confirm creation");
      return { presentationId: res.presentationId, title: res.title ?? title };
    }

    case "calendar.list": {
      const now = new Date().toISOString();
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const calendarId = typeof args.calendarId === "string" && args.calendarId.trim()
        ? assertMatch(args.calendarId, CALENDAR_ID_RE, "calendarId")
        : args.calendarId !== undefined ? assertMatch(args.calendarId, CALENDAR_ID_RE, "calendarId") : "primary";
      const timeMin = args.timeMin !== undefined ? assertRfc3339(args.timeMin, "timeMin") : now;
      const timeMax = args.timeMax !== undefined ? assertRfc3339(args.timeMax, "timeMax") : tomorrow;
      const timeZone = args.timeZone !== undefined ? assertValidTimeZone(args.timeZone) : undefined;
      if (!isLive) {
        return {
          events: [
            { id: "demo-evt-1", summary: "Product roadmap sync", start: "2026-12-19T05:00:00Z", end: "2026-12-19T05:30:00Z", htmlLink: "https://calendar.google.com/event?eid=demo1" },
            { id: "demo-evt-2", summary: "Design review", start: "2026-12-19T08:30:00Z", end: "2026-12-19T09:00:00Z", htmlLink: "https://calendar.google.com/event?eid=demo2" },
          ],
        };
      }
      const params = new URLSearchParams({
        timeMin,
        timeMax,
        singleEvents: "true",
        orderBy: "startTime",
        maxResults: "20",
        ...(timeZone ? { timeZone } : {}),
      });
      const res = await proxy<{ items?: { id?: string; summary?: string; start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string }; htmlLink?: string }[] }>(
        "google-calendar", `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params}`, "GET",
      );
      return {
        events: (res.items ?? []).slice(0, 20).map((evt) => ({
          id: evt.id ?? "",
          summary: evt.summary ?? "(Untitled)",
          start: evt.start?.dateTime ?? evt.start?.date ?? "",
          end: evt.end?.dateTime ?? evt.end?.date ?? "",
          htmlLink: evt.htmlLink ?? "",
        })),
      };
    }

    case "calendar.create": {
      const summary = asText(args.summary, "event summary", 200);
      const start = asText(args.start, "event start", 64);
      const end = asText(args.end, "event end", 64);
      const startIsDate = isValidDateOnly(start);
      const endIsDate = isValidDateOnly(end);
      if (startIsDate !== endIsDate) {
        throw new ProviderError(400, "Event start and end must both be dates or both be RFC 3339 timestamps");
      }
      const timeZone = args.timeZone !== undefined ? assertValidTimeZone(args.timeZone) : undefined;
      const startPayload = startIsDate
        ? { date: start }
        : { dateTime: assertRfc3339(start, "event start"), ...(timeZone ? { timeZone } : {}) };
      const endPayload = endIsDate
        ? { date: end }
        : { dateTime: assertRfc3339(end, "event end"), ...(timeZone ? { timeZone } : {}) };
      const calendarId = typeof args.calendarId === "string" && args.calendarId.trim()
        ? assertMatch(args.calendarId, CALENDAR_ID_RE, "calendarId")
        : args.calendarId !== undefined ? assertMatch(args.calendarId, CALENDAR_ID_RE, "calendarId") : "primary";
      if (!isLive) return { id: "demo-evt-created", calendarId, summary, start, end, demo: true };
      const res = await proxy<{ id?: string; htmlLink?: string }>(
        "google-calendar",
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
        "POST",
        { summary, start: startPayload, end: endPayload },
      );
      if (!res.id) throw new ProviderError(503, "Google Calendar did not confirm event creation");
      return { id: res.id, calendarId, summary, htmlLink: res.htmlLink ?? "" };
    }

    case "meet.create": {
      if (!isLive) return { name: "spaces/demo-meet", meetingUri: "https://meet.google.com/abc-defg-hij", verified: true, demo: true };
      const created = await proxy<{ name?: string; meetingUri?: string }>(
        "google-meet", "https://meet.googleapis.com/v2/spaces", "POST", {},
      );
      if (!created.name || !created.meetingUri) {
        throw new ProviderError(503, "Google Meet did not return a meeting space");
      }
      // Read back the space to verify its join link exists.
      const readBack = await proxy<{ name?: string; meetingUri?: string }>(
        "google-meet", `https://meet.googleapis.com/v2/${created.name}`, "GET",
      );
      return { name: readBack.name ?? created.name, meetingUri: readBack.meetingUri ?? created.meetingUri, verified: Boolean(readBack.meetingUri) };
    }

    case "photos.pick": {
      if (!isLive) {
        return { sessionId: "demo-picker-session", pickerUri: "https://photospicker.google.com/demo", demo: true };
      }
      const session = await proxy<{ id?: string; pickerUri?: string; expireTime?: string; pollingConfig?: PhotoPickerPollingConfig }>(
        "google-photos", "https://photospicker.googleapis.com/v1/sessions", "POST", {},
      );
      if (!session.id || !session.pickerUri) throw new ProviderError(503, "Google Photos Picker did not return a session");
      const pickerUri = validatePhotoPickerUri(session.pickerUri);
      if (!pickerUri) throw new ProviderError(503, "Google Photos Picker returned an unsafe URL");
      return {
        sessionId: session.id,
        pickerUri,
        ...(session.expireTime ? { expireTime: session.expireTime } : {}),
        ...(session.pollingConfig ? { pollingConfig: session.pollingConfig } : {}),
      };
    }

    case "photos.get_selection": {
      const sessionId = assertMatch(args.sessionId, ID_RE, "sessionId");
      if (!isLive) {
        return { sessionId, items: [{ id: "demo-photo-1", type: "PHOTO", filename: "sample.jpg" }], demo: true };
      }
      const res = await proxy<{ mediaItems?: { id?: string; type?: string; mediaFile?: { filename?: string; mimeType?: string } }[] }>(
        "google-photos",
        `https://photospicker.googleapis.com/v1/mediaItems?sessionId=${encodeURIComponent(sessionId)}&pageSize=25`,
        "GET",
      );
      return {
        sessionId,
        items: (res.mediaItems ?? []).slice(0, 25).map((item) => ({
          id: item.id ?? "",
          type: item.type ?? "PHOTO",
          filename: item.mediaFile?.filename ?? "",
          mimeType: item.mediaFile?.mimeType ?? "",
        })),
      };
    }

    case "tasks.list": {
      const listId = resolveTaskListId(args.taskListId);
      if (!isLive) return { tasks: [{ id: "demo-task-1", title: "Review release checklist", status: "needsAction" }] };
      const res = await proxy<{ items?: { id?: string; title?: string; status?: string; due?: string }[] }>(
        "google-tasks", `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks?maxResults=20`, "GET",
      );
      return {
        tasks: (res.items ?? []).slice(0, 20).map((task) => ({
          id: task.id ?? "",
          title: task.title ?? "",
          status: task.status ?? "",
          ...(task.due ? { due: task.due } : {}),
        })),
      };
    }

    case "tasks.create": {
      const title = asText(args.title, "task title", 200);
      const listId = resolveTaskListId(args.taskListId);
      if (!isLive) return { id: "demo-task-created", title, status: "needsAction", demo: true };
      const res = await proxy<{ id?: string; title?: string; status?: string }>(
        "google-tasks",
        `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks`,
        "POST",
        { title, ...(typeof args.notes === "string" ? { notes: args.notes.slice(0, 1000) } : {}) },
      );
      if (!res.id) throw new ProviderError(503, "Google Tasks did not confirm task creation");
      return { id: res.id, title: res.title ?? title, status: res.status ?? "needsAction" };
    }

    case "contacts.search": {
      const query = asText(args.query, "contact query", 120);
      if (!isLive) return { contacts: [{ personId: "demo_contact_1", name: "Demo Contact", email: "demo@example.com" }] };
      const params = new URLSearchParams({ query, readMask: "names,emailAddresses", pageSize: "10" });
      const res = await proxy<{ results?: { person?: { resourceName?: string; names?: { displayName?: string }[]; emailAddresses?: { value?: string }[] } }[] }>(
        "google-contacts", `https://people.googleapis.com/v1/people:searchContacts?${params}`, "GET",
      );
      return {
        contacts: (res.results ?? []).slice(0, 10).map((item) => ({
          personId: item.person?.resourceName?.split("/")[1],
          name: item.person?.names?.[0]?.displayName ?? "",
          email: item.person?.emailAddresses?.[0]?.value ?? "",
        })),
      };
    }

    case "forms.read": {
      const formId = assertMatch(args.formId, ID_RE, "formId");
      if (!isLive) return { formId, title: "Demo Survey", questions: [{ title: "Satisfaction?" }] };
      const res = await proxy<{ formId?: string; info?: { title?: string }; items?: { title?: string; questionItem?: unknown }[] }>(
        "google-forms", `https://forms.googleapis.com/v1/forms/${encodeURIComponent(formId)}`, "GET",
      );
      return {
        formId: res.formId ?? formId,
        title: res.info?.title ?? "",
        questions: (res.items ?? []).filter((item) => item.questionItem).slice(0, 30).map((item) => ({ title: item.title ?? "" })),
      };
    }

    case "forms.summarize": {
      const formId = assertMatch(args.formId, ID_RE, "formId");
      if (!isLive) {
        return {
          formId,
          responseCount: 2,
          answeredQuestions: { q1: { Great: 1, Good: 1 } },
          summary: "2 demo responses: q1: Great (1), Good (1).",
        };
      }
      type FormResponse = {
        responseId?: string;
        createTime?: string;
        answers?: Record<string, { questionId?: string; textAnswers?: { answers?: { value?: string }[] } }>;
      };
      const res = await proxy<{ responses?: FormResponse[] }>(
        "google-forms", `https://forms.googleapis.com/v1/forms/${encodeURIComponent(formId)}/responses?pageSize=25`, "GET",
      );
      const responses = (res.responses ?? []).slice(0, 25);
      const answeredQuestions: Record<string, Record<string, number>> = {};
      for (const response of responses) {
        for (const [qKey, answer] of Object.entries(response.answers ?? {})) {
          const qId = (answer.questionId ?? qKey).slice(0, 64);
          const counts = (answeredQuestions[qId] ??= {});
          for (const item of answer.textAnswers?.answers ?? []) {
            const val = typeof item.value === "string" ? item.value.trim().slice(0, 120) : "";
            if (!val) continue;
            if (Object.keys(counts).length >= 20 && !(val in counts)) continue;
            counts[val] = (counts[val] ?? 0) + 1;
          }
        }
      }
      const segments = Object.entries(answeredQuestions).slice(0, 10).map(([qId, counts]) => {
        const top = Object.entries(counts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([val, n]) => `${val} (${n})`)
          .join(", ");
        return `${qId}: ${top || "no text answers"}`;
      });
      const summary = segments.length
        ? `${responses.length} form response(s): ${segments.join("; ")}.`
        : `${responses.length} form response(s) with no text answers.`;
      return { formId, responseCount: responses.length, answeredQuestions, summary: summary.slice(0, 1500) };
    }

    case "chat.spaces.list": {
      if (!isLive) return { spaces: [{ name: "spaces/demo-team", displayName: "Demo Team" }] };
      const res = await proxy<{ spaces?: { name?: string; displayName?: string }[] }>(
        "google-chat", "https://chat.googleapis.com/v1/spaces?pageSize=20", "GET",
      );
      return {
        spaces: (res.spaces ?? []).slice(0, 20).map((space) => ({
          name: space.name ?? "",
          displayName: space.displayName ?? "",
        })),
      };
    }

    case "chat.message.create": {
      const spaceName = assertMatch(args.spaceName, SPACE_RE, "spaceName");
      const text = asText(args.text, "message text", 2000);
      if (!isLive) return { spaceName, name: `${spaceName}/messages/demo-1`, text, demo: true };
      const res = await proxy<{ name?: string; text?: string }>(
        "google-chat", `https://chat.googleapis.com/v1/${spaceName}/messages`, "POST", { text },
      );
      if (!res.name) throw new ProviderError(503, "Google Chat did not confirm message creation");
      return { name: res.name, spaceName };
    }

    case "slack.thread.read": {
      const channel = assertMatch(args.channel, SLACK_CH_RE, "Slack channel");
      const threadTs = asText(args.threadTs, "threadTs", 40);
      if (!isLive) return { channel, threadTs, messages: [{ user: "demo", text: "Sample Slack thread message." }] };
      const params = new URLSearchParams({ channel, ts: threadTs, limit: "20" });
      const res = await proxy<{ ok?: boolean; error?: unknown; messages?: { user?: string; text?: string; ts?: string }[] }>(
        "slack", `https://slack.com/api/conversations.replies?${params}`, "GET",
      );
      if (res?.ok !== true) {
        const code = slackErrorCode(res?.error);
        throw new ProviderError(503, code ? `Slack could not read the thread (${code})` : "Slack could not read the thread");
      }
      return {
        channel,
        threadTs,
        messages: (res.messages ?? []).slice(0, 20).map((msg) => ({
          user: msg.user ?? "",
          text: msg.text ?? "",
          ts: msg.ts ?? "",
        })),
      };
    }

    case "slack.message.post": {
      const channel = assertMatch(args.channel, SLACK_CH_RE, "Slack channel");
      const text = asText(args.text, "Slack message", 3000);
      if (!isLive) return { channel, ts: "1797690000.000100", text, demo: true };
      const res = await proxy<{ ok?: boolean; error?: unknown; ts?: string; channel?: string }>(
        "slack", "https://slack.com/api/chat.postMessage", "POST", { channel, text },
      );
      if (!res.ok || !res.ts) {
        const code = slackErrorCode(res.error);
        throw new ProviderError(503, code ? `Slack did not confirm the message (${code})` : "Slack did not confirm the message");
      }
      return { channel: res.channel ?? channel, ts: res.ts };
    }

    case "github.repos.list": {
      if (!isLive) {
        return {
          repos: [
            { id: 101, name: "demo-repo", full_name: "acme/demo-repo", default_branch: "main", html_url: "https://github.com/acme/demo-repo", private: false },
          ],
        };
      }
      const res = await proxy<{ id?: number; name?: string; full_name?: string; default_branch?: string; html_url?: string; private?: boolean }[]>(
        "github",
        "https://api.github.com/user/repos?sort=updated&direction=desc&per_page=10",
        "GET",
      );
      return {
        repos: (Array.isArray(res) ? res : []).slice(0, 10).map((repo) => ({
          id: repo.id ?? 0,
          name: repo.name ?? "",
          full_name: repo.full_name ?? "",
          default_branch: repo.default_branch ?? "main",
          html_url: repo.html_url ?? "",
          private: Boolean(repo.private),
        })),
      };
    }

    case "github.pulls.list": {
      const repo = requireRepository(args.repo);
      if (!isLive) {
        return {
          repo,
          pulls: [{ number: 10, title: "Demo pull request", state: "open", html_url: `https://github.com/${repo}/pull/10`, user: "demo" }],
        };
      }
      const res = await proxy<{ number?: number; title?: string; state?: string; html_url?: string; user?: { login?: string } }[]>(
        "github",
        `https://api.github.com/repos/${repo}/pulls?state=open&per_page=15`,
        "GET",
      );
      return {
        repo,
        pulls: (Array.isArray(res) ? res : []).slice(0, 15).map((pr) => ({
          number: pr.number ?? 0,
          title: pr.title ?? "",
          state: pr.state ?? "open",
          html_url: pr.html_url ?? "",
          user: typeof pr.user?.login === "string" ? pr.user.login : "",
        })),
      };
    }

    case "github.issues.list": {
      const repo = requireRepository(args.repo);
      if (typeof args.after === "number" && typeof args.through === "number") {
        return { repo, issues: isLive ? await listNewIssues(proxy, repo, args.after, args.through) : [] };
      }
      if (!isLive) return { repo, issues: [{ number: 1, title: "Demo issue", state: "open", html_url: `https://github.com/${repo}/issues/1` }] };
      const res = await proxy<{ number?: number; title?: string; state?: string; html_url?: string; body?: string | null; pull_request?: unknown }[]>(
        "github", `https://api.github.com/repos/${repo}/issues?state=open&per_page=15`, "GET",
      );
      return {
        repo,
        issues: (Array.isArray(res) ? res : [])
          .filter((item) => !item?.pull_request)
          .slice(0, 15)
          .map((item) => ({
            number: item.number ?? 0,
            title: item.title ?? "",
            state: item.state ?? "open",
            html_url: item.html_url ?? "",
            ...(typeof item.body === "string" && item.body.trim() ? { body: item.body.trim().slice(0, 1000) } : {}),
          })),
      };
    }

    case "github.issue.create": {
      const repo = requireRepository(args.repo);
      const title = asText(args.title, "issue title", 240);
      const body = optionalText(args.body, 4000);
      if (!isLive) return { repo, number: 42, title, html_url: `https://github.com/${repo}/issues/42`, demo: true };
      const res = await proxy<{ number?: number; title?: string; html_url?: string }>(
        "github", `https://api.github.com/repos/${repo}/issues`, "POST", { title, body },
      );
      if (!res.number) throw new ProviderError(503, "GitHub did not confirm issue creation");
      return { repo, number: res.number, title: res.title ?? title, html_url: res.html_url ?? "" };
    }

    case "notion.pages.search": {
      const query = asText(args.query, "Notion query", 200);
      if (!isLive) return { pages: [{ id: "demo-page-1", title: `Meeting notes (${query})`, url: "https://notion.so/demo-page-1" }] };
      const res = await proxy<{ results?: { id?: string; url?: string; properties?: unknown }[] }>(
        "notion",
        "https://api.notion.com/v1/search",
        "POST",
        { query, filter: { value: "page", property: "object" }, page_size: 10 },
        { "Notion-Version": "2022-06-28" },
      );
      return {
        pages: (res.results ?? []).slice(0, 10).map((page) => ({
          id: page.id ?? "",
          url: page.url ?? "",
          title: extractNotionTitle(page.properties),
        })),
      };
    }

    case "notion.blocks.append": {
      const pageId = assertMatch(args.pageId, ID_RE, "pageId");
      const text = asText(args.text, "Notion content", 2000);
      if (!isLive) {
        if (broker) throw new ProviderError(409, "Reconnect Notion before appending content");
        // The approval transaction persists the account and decision together.
        (account.notionBlocks ??= []).push({ pageId, text });
        return { pageId, appended: 1, demo: true };
      }
      const res = await proxy<{ results?: { id?: string }[] }>(
        "notion",
        `https://api.notion.com/v1/blocks/${encodeURIComponent(pageId)}/children`,
        "PATCH",
        {
          children: [{
            object: "block",
            type: "paragraph",
            paragraph: { rich_text: [{ type: "text", text: { content: text } }] },
          }],
        },
        { "Notion-Version": "2022-06-28" },
      );
      if (res.results?.length !== 1 || !res.results[0]?.id) throw new ProviderError(503, "Notion did not confirm the appended block");
      return { pageId, appended: res.results.length, blockId: res.results[0].id };
    }
  }
}

/** Resolve an owner's active connection for `app` and execute one read-only capability safely. */
export async function executeCapability(
  connections: ConnectionService,
  ownerId: string,
  app: AppId,
  capability: CapabilityId,
  args: Record<string, unknown>,
): Promise<unknown> {
  const cap = CAPABILITY_BY_ID.get(capability);
  if (!cap) throw new ProviderError(400, "Unknown capability");
  if (cap.app !== app && !(app === "fixture-inbox" && cap.app === "gmail")) {
    throw new ProviderError(400, "Capability does not match the selected account");
  }
  if (cap.kind !== "read" || cap.requiresApproval) {
    throw new ProviderError(403, `Write capability "${capability}" requires an explicit approved execution context.`);
  }
  if (app === "google-photos" && capability === "photos.get_selection") {
    const sessionId = assertMatch(args.sessionId, ID_RE, "sessionId");
    return connections.photos.getSelection(ownerId, sessionId);
  }
  const list = await connections.list(ownerId, app);
  const active = list.find((item) => item.status === "connected");
  if (!active) throw new ProviderError(409, `Connect ${app} in Connections first`);
  if (app === "google-photos" && capability === "photos.pick") {
    return connections.photos.create(ownerId, active.id);
  }
  return connections.runWithConnection(ownerId, active.id, (account) =>
    invokeAdapter(connections, ownerId, account, capability, args));
}

/** Execute one mutating capability strictly through a verified, hash-bound approval decision. */
export async function executeApprovedCapability(
  connections: ConnectionService,
  ownerId: string,
  approvalId: string,
  runId?: string,
  expected?: ExpectedApprovalBinding,
  beforeDispatch?: () => "stale" | "expired" | undefined,
): Promise<{ status: DraftApproval["status"]; result?: unknown }> {
  let result: unknown;
  const decision = await connections.respondApproval(
    ownerId,
    approvalId,
    "approve",
    runId,
    async (stored, account) => {
      const payload = stored.payload && typeof stored.payload === "object" && !Array.isArray(stored.payload)
        ? stored.payload as Record<string, unknown>
        : {};
      result = await invokeAdapter(connections, ownerId, account, stored.capability, payload);
      return result;
    },
    expected,
    beforeDispatch,
  );
  return { status: decision.status, ...(decision.status === "approved" ? { result } : {}) };
}
