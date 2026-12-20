/** Stable multi-app catalog, capability IDs, and connection state contracts shared across web and API. */

export type AppId =
  | "fixture-inbox"
  | "gmail"
  | "google-drive"
  | "google-docs"
  | "google-sheets"
  | "google-slides"
  | "google-calendar"
  | "google-meet"
  | "google-photos"
  | "google-tasks"
  | "google-contacts"
  | "google-forms"
  | "google-chat"
  | "slack"
  | "github"
  | "notion";

export type CapabilityId =
  | "gmail.draft.update"
  | "drive.create"
  | "drive.update"
  | "docs.update"
  | "sheets.update"
  | "slides.update"
  | "calendar.update"
  | "meet.read"
  | "meet.update"
  | "photos.album.create"
  | "photos.album.update"
  | "tasks.update"
  | "contacts.create"
  | "contacts.update"
  | "forms.create"
  | "forms.update"
  | "chat.message.update"
  | "slack.message.update"
  | "github.issue.update"
  | "notion.block.update"
  | "gmail.read"
  | "gmail.draft.create"
  | "drive.search"
  | "docs.read"
  | "docs.create"
  | "sheets.read"
  | "sheets.append"
  | "slides.read"
  | "slides.create"
  | "calendar.list"
  | "calendar.create"
  | "meet.create"
  | "photos.pick"
  | "photos.get_selection"
  | "photos.albums.list"
  | "tasks.list"
  | "tasks.create"
  | "contacts.search"
  | "forms.read"
  | "forms.summarize"
  | "chat.spaces.list"
  | "chat.message.create"
  | "slack.thread.read"
  | "slack.message.post"
  | "github.repos.list"
  | "github.pulls.list"
  | "github.issues.list"
  | "github.issue.create"
  | "notion.pages.search"
  | "notion.blocks.append";

export type ConnectionState = "pending" | "connected" | "revoked";
export type ApprovalDecisionStatus = "pending" | "approved" | "denied" | "stale" | "uncertain";

export type PhotoPickerStatus = "pending" | "ready" | "cancelled" | "expired";

export type PhotoPickerItem = {
  id: string;
  type: string;
  filename: string;
  mimeType?: string;
};

export type PhotoPickerPollingConfig = {
  pollInterval?: string;
  timeoutIn?: string;
};

export type PhotoPickerSessionView = {
  sessionId: string;
  pickerUri: string;
  expiresAt: string;
  status: PhotoPickerStatus;
  pollIntervalMs?: number;
  items?: PhotoPickerItem[];
  demo?: boolean;
};

/** Official Google-hosted origins allowed for Google Photos Picker handoff links. */
export const ALLOWED_PHOTO_PICKER_ORIGINS: readonly string[] = [
  "https://photospicker.google.com",
  "https://photos.google.com",
];

/** Return a normalized URL when `link` uses HTTPS on a verified Google Photos Picker origin. */
export function validatePhotoPickerUri(link: unknown): string | undefined {
  if (typeof link !== "string") return undefined;
  try {
    const parsed = new URL(link);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
    if (!ALLOWED_PHOTO_PICKER_ORIGINS.includes(parsed.origin)) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

const NON_REPO_SLASH_PHRASES = new Set([
  "owner/repo",
  "owner/repository",
  "org/repo",
  "user/repo",
  "username/repo",
  "your-org/your-repo",
  "and/or",
  "yes/no",
  "read/write",
  "ci/cd",
  "w/o",
  "n/a",
  "on/off",
  "true/false",
  "in/out",
  "up/down",
  "am/pm",
  "ui/ux",
  "qa/qc",
  "i/o",
  "r/d",
  "b/w",
  "s/n",
  "c/o",
]);

/** Keep examples, numeric ratios, and common slash phrases out of GitHub reads, approvals, and execution. */
export function isGitHubRepository(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(value)) return false;
  if (value.includes("..") || value.endsWith("/.")) return false;
  if (NON_REPO_SLASH_PHRASES.has(value.toLowerCase())) return false;
  const [owner, repo] = value.split("/");
  // Disallow purely numeric owner or repo segments such as 24/7, 365/24, or 12/25.
  return !/^\d+$/.test(owner) && !/^\d+$/.test(repo);
}

export type CapabilityDefinition = {
  id: CapabilityId;
  app: AppId;
  kind: "read" | "write";
  label: string;
  description: string;
  requiresApproval: boolean;
  /** Opening an interactive picker needs a person present, even for a read. */
  interactive?: boolean;
  /** Required string inputs shared by the editor, workflow runner and chat tool. */
  fields?: readonly string[];
  targetField?: string;
};

export type AppDefinition = {
  id: AppId;
  displayName: string;
  toolkitSlug: string;
  description: string;
  icon: string;
  requiredScopes: readonly string[];
  capabilities: readonly CapabilityDefinition[];
  limitations?: string;
  workspaceOnly?: boolean;
};

export type Connection = {
  id: string;
  app: AppId;
  status: ConnectionState;
  connectLink?: string;
  label?: string;
  scopes?: string[];
  attemptExpiresAt?: string;
  lastError?: string;
};

/** A revoked or pending grant never hides another connected account for the same app. */
export function appConnectionStatus(accounts: readonly Pick<Connection, "status">[]) {
  if (accounts.some(account => account.status === "connected")) return "connected";
  return accounts.some(account => account.status === "revoked") ? "revoked" : "disconnected";
}

export type DraftApproval = {
  id: string;
  connectionId: string;
  operationId: string;
  summary: string;
  status: ApprovalDecisionStatus;
};

export type ApprovalBinding = {
  botId?: string;
  occurrenceId?: string;
  workflowId?: string;
  workflowVersion?: number;
  nodeId?: string;
};

export type ExpectedApprovalBinding = {
  connectionId?: string;
  payloadHash?: string;
  destination?: string;
  capability?: CapabilityId;
  binding?: ApprovalBinding;
};

export type ActionApproval = DraftApproval & {
  app: AppId;
  capability: CapabilityId;
  destination: string;
  payloadHash: string;
  preview?: string;
  runId?: string;
};

export type CatalogEntry = AppDefinition & {
  enabled: boolean;
  disabledReason?: string;
  connections: Connection[];
};

export const FIXTURE_INBOX_APP: AppDefinition = {
  id: "fixture-inbox",
  displayName: "Demo inbox",
  toolkitSlug: "fixture-inbox",
  description: "Try reading sample messages and staging draft replies without external credentials.",
  icon: "gmail",
  requiredScopes: [],
  capabilities: [
    { id: "gmail.read", app: "fixture-inbox", kind: "read", label: "Read demo inbox", description: "Read sample inbox messages.", requiresApproval: false },
    { id: "gmail.draft.create", app: "fixture-inbox", kind: "write", label: "Create demo draft", description: "Stage an unsent demo draft for approval.", requiresApproval: true },
  ],
};

export const REAL_APPS: readonly AppDefinition[] = [
  {
    id: "gmail",
    displayName: "Gmail",
    toolkitSlug: "gmail",
    description: "Read inbox previews. Create and edit unsent drafts.",
    icon: "gmail",
    requiredScopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"],
    capabilities: [
      { id: "gmail.draft.update", app: "gmail", kind: "write", label: "Edit unsent Gmail draft", description: "Edit unsent Gmail draft.", requiresApproval: true, fields: ["draftId", "to", "subject", "body"] },
      { id: "gmail.read", app: "gmail", kind: "read", label: "Read inbox", description: "Read the five latest inbox subjects and snippets.", requiresApproval: false },
      { id: "gmail.draft.create", app: "gmail", kind: "write", label: "Create draft", description: "Create an approved unsent Gmail draft.", requiresApproval: true },
    ],
    limitations: "Creates unsent drafts only; sending email is not enabled.",
  },
  {
    id: "google-drive",
    displayName: "Google Drive",
    toolkitSlug: "googledrive",
    description: "Search files, create empty files and rename files authorized for Loomy.",
    icon: "googledrive",
    requiredScopes: ["https://www.googleapis.com/auth/drive.readonly", "https://www.googleapis.com/auth/drive.file"],
    capabilities: [
      { id: "drive.update", app: "google-drive", kind: "write", label: "Rename Drive file", description: "Rename Drive file.", requiresApproval: true, fields: ["fileId", "name"], targetField: "fileId" },
      { id: "drive.create", app: "google-drive", kind: "write", label: "Create empty Drive file", description: "Create empty Drive file.", requiresApproval: true, fields: ["name"] },
      { id: "drive.search", app: "google-drive", kind: "read", label: "Search files", description: "Search Drive files by query and return authorized links.", requiresApproval: false },
    ],
  },
  {
    id: "google-docs",
    displayName: "Google Docs",
    toolkitSlug: "googledocs",
    description: "Read documents, create new ones and append text.",
    icon: "googledocs",
    requiredScopes: ["https://www.googleapis.com/auth/documents.readonly", "https://www.googleapis.com/auth/documents"],
    capabilities: [
      { id: "docs.update", app: "google-docs", kind: "write", label: "Append document text", description: "Append document text.", requiresApproval: true, fields: ["documentId", "text"], targetField: "documentId" },
      { id: "docs.read", app: "google-docs", kind: "read", label: "Read document", description: "Read text from a selected Google Doc.", requiresApproval: false },
      { id: "docs.create", app: "google-docs", kind: "write", label: "Create document", description: "Create an approved Google Doc.", requiresApproval: true },
    ],
  },
  {
    id: "google-sheets",
    displayName: "Google Sheets",
    toolkitSlug: "googlesheets",
    description: "Read ranges, append rows and edit individual cells.",
    icon: "googlesheets",
    requiredScopes: ["https://www.googleapis.com/auth/spreadsheets.readonly", "https://www.googleapis.com/auth/spreadsheets"],
    capabilities: [
      { id: "sheets.update", app: "google-sheets", kind: "write", label: "Update one spreadsheet cell", description: "Update one spreadsheet cell.", requiresApproval: true, fields: ["spreadsheetId", "range", "value"], targetField: "spreadsheetId" },
      { id: "sheets.read", app: "google-sheets", kind: "read", label: "Read range", description: "Read cell values from a selected range.", requiresApproval: false },
      { id: "sheets.append", app: "google-sheets", kind: "write", label: "Append row", description: "Append an approved row to a spreadsheet range.", requiresApproval: true },
    ],
  },
  {
    id: "google-slides",
    displayName: "Google Slides",
    toolkitSlug: "googleslides",
    description: "Read slide titles, create decks and replace matching text.",
    icon: "googleslides",
    requiredScopes: ["https://www.googleapis.com/auth/presentations.readonly", "https://www.googleapis.com/auth/presentations"],
    capabilities: [
      { id: "slides.update", app: "google-slides", kind: "write", label: "Replace exact slide text", description: "Replace exact slide text.", requiresApproval: true, fields: ["presentationId", "find", "replacement"], targetField: "presentationId" },
      { id: "slides.read", app: "google-slides", kind: "read", label: "Read slide titles", description: "Read slide titles from a selected presentation.", requiresApproval: false },
      { id: "slides.create", app: "google-slides", kind: "write", label: "Create presentation", description: "Create an approved Google Slides presentation.", requiresApproval: true },
    ],
  },
  {
    id: "google-calendar",
    displayName: "Google Calendar",
    toolkitSlug: "googlecalendar",
    description: "List upcoming events, create events and rename them.",
    icon: "googlecalendar",
    requiredScopes: ["https://www.googleapis.com/auth/calendar.readonly", "https://www.googleapis.com/auth/calendar.events"],
    capabilities: [
      { id: "calendar.update", app: "google-calendar", kind: "write", label: "Rename calendar event", description: "Rename calendar event.", requiresApproval: true, fields: ["calendarId", "eventId", "summary"], targetField: "calendarId" },
      { id: "calendar.list", app: "google-calendar", kind: "read", label: "List events", description: "List upcoming events in a bounded time window.", requiresApproval: false },
      { id: "calendar.create", app: "google-calendar", kind: "write", label: "Create event", description: "Create an approved calendar event.", requiresApproval: true },
    ],
  },
  {
    id: "google-meet",
    displayName: "Google Meet",
    toolkitSlug: "googlemeet",
    description: "Create or inspect meeting spaces and change access settings.",
    icon: "googlemeet",
    requiredScopes: ["https://www.googleapis.com/auth/meetings.space.created"],
    capabilities: [
      { id: "meet.update", app: "google-meet", kind: "write", label: "Change meeting access", description: "Change meeting access.", requiresApproval: true, fields: ["spaceId", "accessType"], targetField: "spaceId" },
      { id: "meet.read", app: "google-meet", kind: "read", label: "Read meeting space", description: "Read meeting space.", requiresApproval: false, fields: ["spaceId"], targetField: "spaceId" },
      { id: "meet.create", app: "google-meet", kind: "write", label: "Create meeting space", description: "Create an approved Meet space and return its join link.", requiresApproval: true },
    ],
    limitations: "Requires a Google Workspace account and sensitive-scope OAuth verification for Meet REST API v2.",
    workspaceOnly: true,
  },
  {
    id: "google-photos",
    displayName: "Google Photos",
    toolkitSlug: "googlephotos",
    description: "Read selected photos with Picker. List, create and rename albums created by Loomy.",
    icon: "googlephotos",
    requiredScopes: ["https://www.googleapis.com/auth/photospicker.mediaitems.readonly", "https://www.googleapis.com/auth/photoslibrary.appendonly", "https://www.googleapis.com/auth/photoslibrary.edit.appcreateddata", "https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata"],
    capabilities: [
      { id: "photos.album.update", app: "google-photos", kind: "write", label: "Rename app-created album", description: "Rename app-created album.", requiresApproval: true, fields: ["albumId", "title"], targetField: "albumId" },
      { id: "photos.album.create", app: "google-photos", kind: "write", label: "Create photo album", description: "Create photo album.", requiresApproval: true, fields: ["title"] },
      { id: "photos.pick", app: "google-photos", kind: "read", interactive: true, label: "Open photo picker", description: "Create a Google Photos Picker session for user selection.", requiresApproval: false },
      { id: "photos.get_selection", app: "google-photos", kind: "read", label: "Get selected photos", description: "Retrieve media items selected by the user in the Picker session.", requiresApproval: false },
      { id: "photos.albums.list", app: "google-photos", kind: "read", label: "List Loomy albums", description: "List up to ten albums created by Loomy. Suitable for recurring checks without a Picker session.", requiresApproval: false },
    ],
    limitations: "Picker sessions are temporary. Scheduled album checks only see albums created by Loomy. Reconnect Google Photos if your connection predates album read access.",
  },
  {
    id: "google-tasks",
    displayName: "Google Tasks",
    toolkitSlug: "googletasks",
    description: "List, create and rename tasks.",
    icon: "googletasks",
    requiredScopes: ["https://www.googleapis.com/auth/tasks.readonly", "https://www.googleapis.com/auth/tasks"],
    capabilities: [
      { id: "tasks.update", app: "google-tasks", kind: "write", label: "Rename task", description: "Rename task.", requiresApproval: true, fields: ["taskListId", "taskId", "title"], targetField: "taskListId" },
      { id: "tasks.list", app: "google-tasks", kind: "read", label: "List tasks", description: "List tasks from the selected task list.", requiresApproval: false },
      { id: "tasks.create", app: "google-tasks", kind: "write", label: "Create task", description: "Create an approved task.", requiresApproval: true },
    ],
  },
  {
    id: "google-contacts",
    displayName: "Google Contacts",
    toolkitSlug: "googlecontacts",
    description: "Search contacts, create contacts and change names.",
    icon: "googlecontacts",
    requiredScopes: ["https://www.googleapis.com/auth/contacts.readonly", "https://www.googleapis.com/auth/contacts"],
    capabilities: [
      { id: "contacts.update", app: "google-contacts", kind: "write", label: "Change contact name", description: "Change contact name.", requiresApproval: true, fields: ["personId", "givenName", "familyName"], targetField: "personId" },
      { id: "contacts.create", app: "google-contacts", kind: "write", label: "Create contact", description: "Create contact.", requiresApproval: true, fields: ["givenName", "familyName"] },
      { id: "contacts.search", app: "google-contacts", kind: "read", label: "Search contacts", description: "Search authorized contacts by name or email.", requiresApproval: false },
    ],
  },
  {
    id: "google-forms",
    displayName: "Google Forms",
    toolkitSlug: "googleforms",
    description: "Read questions, summarize responses, create forms and edit titles.",
    icon: "googleforms",
    requiredScopes: ["https://www.googleapis.com/auth/forms.body.readonly", "https://www.googleapis.com/auth/forms.body", "https://www.googleapis.com/auth/forms.responses.readonly"],
    capabilities: [
      { id: "forms.update", app: "google-forms", kind: "write", label: "Rename form", description: "Rename form.", requiresApproval: true, fields: ["formId", "title"], targetField: "formId" },
      { id: "forms.create", app: "google-forms", kind: "write", label: "Create form", description: "Create form.", requiresApproval: true, fields: ["title"] },
      { id: "forms.read", app: "google-forms", kind: "read", label: "Read form", description: "Read questions and metadata for a selected form.", requiresApproval: false },
      { id: "forms.summarize", app: "google-forms", kind: "read", label: "Summarize responses", description: "Read and summarize bounded form responses.", requiresApproval: false },
    ],
  },
  {
    id: "google-chat",
    displayName: "Google Chat",
    toolkitSlug: "google_chat",
    description: "List spaces, post messages and edit your own messages.",
    icon: "googlechat",
    requiredScopes: ["https://www.googleapis.com/auth/chat.spaces.readonly", "https://www.googleapis.com/auth/chat.messages.create", "https://www.googleapis.com/auth/chat.messages"],
    capabilities: [
      { id: "chat.message.update", app: "google-chat", kind: "write", label: "Edit your Chat message", description: "Edit your Chat message.", requiresApproval: true, fields: ["space", "messageId", "text"], targetField: "space" },
      { id: "chat.spaces.list", app: "google-chat", kind: "read", label: "List spaces", description: "List Google Chat spaces accessible to the account.", requiresApproval: false },
      { id: "chat.message.create", app: "google-chat", kind: "write", label: "Send space message", description: "Post an approved message to a selected Chat space.", requiresApproval: true },
    ],
    limitations: "Requires a Google Workspace account with Chat API enabled and space membership.",
    workspaceOnly: true,
  },
  {
    id: "slack",
    displayName: "Slack",
    toolkitSlug: "slack",
    description: "Read threads, post messages and edit your own messages.",
    icon: "slack",
    requiredScopes: ["channels:history", "groups:history", "chat:write"],
    capabilities: [
      { id: "slack.message.update", app: "slack", kind: "write", label: "Edit your Slack message", description: "Edit your Slack message.", requiresApproval: true, fields: ["channel", "ts", "text"], targetField: "channel" },
      { id: "slack.thread.read", app: "slack", kind: "read", label: "Read thread", description: "Read messages in a permitted Slack thread.", requiresApproval: false },
      { id: "slack.message.post", app: "slack", kind: "write", label: "Post update", description: "Post an approved update to a Slack channel.", requiresApproval: true },
    ],
  },
  {
    id: "github",
    displayName: "GitHub",
    toolkitSlug: "github",
    description: "List repositories, issues and pull requests, open new issues and edit their titles.",
    icon: "github",
    requiredScopes: ["repo"],
    capabilities: [
      { id: "github.repos.list", app: "github", kind: "read", label: "List repositories", description: "List up to 10 recently updated repositories.", requiresApproval: false },
      { id: "github.pulls.list", app: "github", kind: "read", label: "List pull requests", description: "List open pull requests in a selected repository.", requiresApproval: false },
      { id: "github.issue.update", app: "github", kind: "write", label: "Rename issue", description: "Rename issue.", requiresApproval: true, fields: ["repo", "issueNumber", "title"], targetField: "repo" },
      { id: "github.issues.list", app: "github", kind: "read", label: "List issues", description: "List issues in a selected repository.", requiresApproval: false },
      { id: "github.issue.create", app: "github", kind: "write", label: "Create issue", description: "Create an approved issue in a selected repository.", requiresApproval: true },
    ],
  },
  {
    id: "notion",
    displayName: "Notion",
    toolkitSlug: "notion",
    description: "Search shared pages, append blocks and edit paragraph text.",
    icon: "notion",
    requiredScopes: ["search", "insert_content"],
    capabilities: [
      { id: "notion.block.update", app: "notion", kind: "write", label: "Replace Notion paragraph", description: "Replace Notion paragraph.", requiresApproval: true, fields: ["blockId", "text"], targetField: "blockId" },
      { id: "notion.pages.search", app: "notion", kind: "read", label: "Search pages", description: "Search pages shared with the connected integration.", requiresApproval: false },
      { id: "notion.blocks.append", app: "notion", kind: "write", label: "Append blocks", description: "Append approved blocks to a selected Notion page.", requiresApproval: true },
    ],
  },
];

export const ALL_APPS: readonly AppDefinition[] = [FIXTURE_INBOX_APP, ...REAL_APPS];
export const APP_BY_ID: ReadonlyMap<AppId, AppDefinition> = new Map(ALL_APPS.map((app) => [app.id, app]));
export const CAPABILITY_BY_ID: ReadonlyMap<CapabilityId, CapabilityDefinition> = new Map(
  ALL_APPS.flatMap((app) => app.capabilities.map((cap) => [cap.id, cap])),
);

export function isAppId(value: unknown): value is AppId {
  return typeof value === "string" && APP_BY_ID.has(value as AppId);
}

export function isCapabilityId(value: unknown): value is CapabilityId {
  return typeof value === "string" && CAPABILITY_BY_ID.has(value as CapabilityId);
}
