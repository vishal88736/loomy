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
  | "tasks.list"
  | "tasks.create"
  | "contacts.search"
  | "forms.read"
  | "forms.summarize"
  | "chat.spaces.list"
  | "chat.message.create"
  | "slack.thread.read"
  | "slack.message.post"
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

export type CapabilityDefinition = {
  id: CapabilityId;
  app: AppId;
  kind: "read" | "write";
  label: string;
  description: string;
  requiresApproval: boolean;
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
    description: "Read inbox previews and create approved unsent drafts.",
    icon: "gmail",
    requiredScopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"],
    capabilities: [
      { id: "gmail.read", app: "gmail", kind: "read", label: "Read inbox", description: "Read the five latest inbox subjects and snippets.", requiresApproval: false },
      { id: "gmail.draft.create", app: "gmail", kind: "write", label: "Create draft", description: "Create an approved unsent Gmail draft.", requiresApproval: true },
    ],
    limitations: "Creates unsent drafts only; sending email is not enabled.",
  },
  {
    id: "google-drive",
    displayName: "Google Drive",
    toolkitSlug: "googledrive",
    description: "Search files and return authorized links.",
    icon: "googledrive",
    requiredScopes: ["https://www.googleapis.com/auth/drive.readonly"],
    capabilities: [
      { id: "drive.search", app: "google-drive", kind: "read", label: "Search files", description: "Search Drive files by query and return authorized links.", requiresApproval: false },
    ],
  },
  {
    id: "google-docs",
    displayName: "Google Docs",
    toolkitSlug: "googledocs",
    description: "Read selected documents and create approved documents.",
    icon: "googledocs",
    requiredScopes: ["https://www.googleapis.com/auth/documents.readonly", "https://www.googleapis.com/auth/documents"],
    capabilities: [
      { id: "docs.read", app: "google-docs", kind: "read", label: "Read document", description: "Read text from a selected Google Doc.", requiresApproval: false },
      { id: "docs.create", app: "google-docs", kind: "write", label: "Create document", description: "Create an approved Google Doc.", requiresApproval: true },
    ],
  },
  {
    id: "google-sheets",
    displayName: "Google Sheets",
    toolkitSlug: "googlesheets",
    description: "Read spreadsheet ranges and append approved rows once.",
    icon: "googlesheets",
    requiredScopes: ["https://www.googleapis.com/auth/spreadsheets.readonly", "https://www.googleapis.com/auth/spreadsheets"],
    capabilities: [
      { id: "sheets.read", app: "google-sheets", kind: "read", label: "Read range", description: "Read cell values from a selected range.", requiresApproval: false },
      { id: "sheets.append", app: "google-sheets", kind: "write", label: "Append row", description: "Append an approved row to a spreadsheet range.", requiresApproval: true },
    ],
  },
  {
    id: "google-slides",
    displayName: "Google Slides",
    toolkitSlug: "googleslides",
    description: "Read slide titles and create approved presentations.",
    icon: "googleslides",
    requiredScopes: ["https://www.googleapis.com/auth/presentations.readonly", "https://www.googleapis.com/auth/presentations"],
    capabilities: [
      { id: "slides.read", app: "google-slides", kind: "read", label: "Read slide titles", description: "Read slide titles from a selected presentation.", requiresApproval: false },
      { id: "slides.create", app: "google-slides", kind: "write", label: "Create presentation", description: "Create an approved Google Slides presentation.", requiresApproval: true },
    ],
  },
  {
    id: "google-calendar",
    displayName: "Google Calendar",
    toolkitSlug: "googlecalendar",
    description: "List upcoming events and create approved events.",
    icon: "googlecalendar",
    requiredScopes: ["https://www.googleapis.com/auth/calendar.readonly", "https://www.googleapis.com/auth/calendar.events"],
    capabilities: [
      { id: "calendar.list", app: "google-calendar", kind: "read", label: "List events", description: "List upcoming events in a bounded time window.", requiresApproval: false },
      { id: "calendar.create", app: "google-calendar", kind: "write", label: "Create event", description: "Create an approved calendar event.", requiresApproval: true },
    ],
  },
  {
    id: "google-meet",
    displayName: "Google Meet",
    toolkitSlug: "googlemeet",
    description: "Create approved meeting spaces and verify join links.",
    icon: "googlemeet",
    requiredScopes: ["https://www.googleapis.com/auth/meetings.space.created"],
    capabilities: [
      { id: "meet.create", app: "google-meet", kind: "write", label: "Create meeting space", description: "Create an approved Meet space and return its join link.", requiresApproval: true },
    ],
    limitations: "Requires a Google Workspace account and sensitive-scope OAuth verification for Meet REST API v2.",
    workspaceOnly: true,
  },
  {
    id: "google-photos",
    displayName: "Google Photos",
    toolkitSlug: "googlephotos",
    description: "Select existing photos via Google Photos Picker and retrieve the selection.",
    icon: "googlephotos",
    requiredScopes: ["https://www.googleapis.com/auth/photospicker.mediaitems.readonly"],
    capabilities: [
      { id: "photos.pick", app: "google-photos", kind: "write", label: "Open photo picker", description: "Create a Google Photos Picker session for user selection.", requiresApproval: false },
      { id: "photos.get_selection", app: "google-photos", kind: "read", label: "Get selected photos", description: "Retrieve media items selected by the user in the Picker session.", requiresApproval: false },
    ],
    limitations: "Uses the Photos Picker API. Broad Library listing scopes were retired on March 31, 2025. Web Picker handoff, polling, cancellation, expiry, and selection UI are implemented locally; live Picker API verification is pending R2.",
  },
  {
    id: "google-tasks",
    displayName: "Google Tasks",
    toolkitSlug: "googletasks",
    description: "List tasks and create approved tasks.",
    icon: "googletasks",
    requiredScopes: ["https://www.googleapis.com/auth/tasks.readonly", "https://www.googleapis.com/auth/tasks"],
    capabilities: [
      { id: "tasks.list", app: "google-tasks", kind: "read", label: "List tasks", description: "List tasks from the selected task list.", requiresApproval: false },
      { id: "tasks.create", app: "google-tasks", kind: "write", label: "Create task", description: "Create an approved task.", requiresApproval: true },
    ],
  },
  {
    id: "google-contacts",
    displayName: "Google Contacts",
    toolkitSlug: "googlecontacts",
    description: "Search authorized contacts.",
    icon: "googlecontacts",
    requiredScopes: ["https://www.googleapis.com/auth/contacts.readonly"],
    capabilities: [
      { id: "contacts.search", app: "google-contacts", kind: "read", label: "Search contacts", description: "Search authorized contacts by name or email.", requiresApproval: false },
    ],
  },
  {
    id: "google-forms",
    displayName: "Google Forms",
    toolkitSlug: "googleforms",
    description: "Read a selected form and summarize responses.",
    icon: "googleforms",
    requiredScopes: ["https://www.googleapis.com/auth/forms.body.readonly", "https://www.googleapis.com/auth/forms.responses.readonly"],
    capabilities: [
      { id: "forms.read", app: "google-forms", kind: "read", label: "Read form", description: "Read questions and metadata for a selected form.", requiresApproval: false },
      { id: "forms.summarize", app: "google-forms", kind: "read", label: "Summarize responses", description: "Read and summarize bounded form responses.", requiresApproval: false },
    ],
  },
  {
    id: "google-chat",
    displayName: "Google Chat",
    toolkitSlug: "google_chat",
    description: "List spaces and prepare approved messages.",
    icon: "googlechat",
    requiredScopes: ["https://www.googleapis.com/auth/chat.spaces.readonly", "https://www.googleapis.com/auth/chat.messages.create"],
    capabilities: [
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
    description: "Read permitted threads and post approved channel updates.",
    icon: "slack",
    requiredScopes: ["channels:history", "groups:history", "chat:write"],
    capabilities: [
      { id: "slack.thread.read", app: "slack", kind: "read", label: "Read thread", description: "Read messages in a permitted Slack thread.", requiresApproval: false },
      { id: "slack.message.post", app: "slack", kind: "write", label: "Post update", description: "Post an approved update to a Slack channel.", requiresApproval: true },
    ],
  },
  {
    id: "github",
    displayName: "GitHub",
    toolkitSlug: "github",
    description: "List repository issues and create approved issues.",
    icon: "github",
    requiredScopes: ["repo"],
    capabilities: [
      { id: "github.issues.list", app: "github", kind: "read", label: "List issues", description: "List issues in a selected repository.", requiresApproval: false },
      { id: "github.issue.create", app: "github", kind: "write", label: "Create issue", description: "Create an approved issue in a selected repository.", requiresApproval: true },
    ],
  },
  {
    id: "notion",
    displayName: "Notion",
    toolkitSlug: "notion",
    description: "Search shared pages and append approved content blocks.",
    icon: "notion",
    requiredScopes: ["search", "insert_content"],
    capabilities: [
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
