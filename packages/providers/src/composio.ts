import type { AppId, ConnectionState } from "@loomy/contracts";
import { APP_BY_ID } from "@loomy/contracts/apps";
import type { AccountBroker } from "./connections.js";
import { encodeDraft, LOOMY_ALBUMS_URL } from "./adapter-input.js";
import { parseRetryAfterMs, ProviderError } from "./store.js";

/** Permit only the bounded list, create and rename requests for app-created albums. */
export function allowedAlbumRequest(app: AppId, url: URL, method: string) {
  if (app !== "google-photos" || url.origin !== "https://photoslibrary.googleapis.com" || url.hash) return false;
  return (method === "GET" && url.href === LOOMY_ALBUMS_URL) ||
    (method === "POST" && url.pathname === "/v1/albums" && !url.search) ||
    (method === "PATCH" && /^\/v1\/albums\/[A-Za-z0-9_-]{3,128}$/.test(url.pathname) && url.search === "?updateMask=title");
}

type InboxMessage = { subject: string; body: string };
type ConnectedAccount = {
  id?: string;
  status?: string;
  is_disabled?: boolean;
  toolkit?: { slug?: string };
  auth_config?: { is_disabled?: boolean };
};

export type ToolkitPolicy = {
  slug: string;
  allowedOrigins: readonly string[];
  requiredScopes: readonly string[];
};

const api = "https://backend.composio.dev/api/v3.1";
const gmailBase = "https://gmail.googleapis.com/gmail/v1/users/me";
const connectHosts = new Set(["app.composio.dev", "connect.composio.dev"]);

/** Server-owned allowlist mapping Loomy AppIds to Composio v3.1 toolkit slugs and API origins. */
export const TOOLKIT_ALLOWLIST: Readonly<Partial<Record<AppId, ToolkitPolicy>>> = {
  gmail: { slug: "gmail", allowedOrigins: ["https://gmail.googleapis.com"], requiredScopes: APP_BY_ID.get("gmail")!.requiredScopes },
  "google-drive": { slug: "googledrive", allowedOrigins: ["https://www.googleapis.com"], requiredScopes: APP_BY_ID.get("google-drive")!.requiredScopes },
  "google-docs": { slug: "googledocs", allowedOrigins: ["https://docs.googleapis.com"], requiredScopes: APP_BY_ID.get("google-docs")!.requiredScopes },
  "google-sheets": { slug: "googlesheets", allowedOrigins: ["https://sheets.googleapis.com"], requiredScopes: APP_BY_ID.get("google-sheets")!.requiredScopes },
  "google-slides": { slug: "googleslides", allowedOrigins: ["https://slides.googleapis.com"], requiredScopes: APP_BY_ID.get("google-slides")!.requiredScopes },
  "google-calendar": { slug: "googlecalendar", allowedOrigins: ["https://www.googleapis.com"], requiredScopes: APP_BY_ID.get("google-calendar")!.requiredScopes },
  "google-meet": { slug: "googlemeet", allowedOrigins: ["https://meet.googleapis.com"], requiredScopes: APP_BY_ID.get("google-meet")!.requiredScopes },
  "google-photos": { slug: "googlephotos", allowedOrigins: ["https://photospicker.googleapis.com"], requiredScopes: APP_BY_ID.get("google-photos")!.requiredScopes },
  "google-tasks": { slug: "googletasks", allowedOrigins: ["https://tasks.googleapis.com"], requiredScopes: APP_BY_ID.get("google-tasks")!.requiredScopes },
  "google-contacts": { slug: "googlecontacts", allowedOrigins: ["https://people.googleapis.com"], requiredScopes: APP_BY_ID.get("google-contacts")!.requiredScopes },
  "google-forms": { slug: "googleforms", allowedOrigins: ["https://forms.googleapis.com"], requiredScopes: APP_BY_ID.get("google-forms")!.requiredScopes },
  "google-chat": { slug: "google_chat", allowedOrigins: ["https://chat.googleapis.com"], requiredScopes: APP_BY_ID.get("google-chat")!.requiredScopes },
  slack: { slug: "slack", allowedOrigins: ["https://slack.com"], requiredScopes: APP_BY_ID.get("slack")!.requiredScopes },
  github: { slug: "github", allowedOrigins: ["https://api.github.com"], requiredScopes: APP_BY_ID.get("github")!.requiredScopes },
  notion: { slug: "notion", allowedOrigins: ["https://api.notion.com"], requiredScopes: APP_BY_ID.get("notion")!.requiredScopes },
};

function policyFor(app: AppId): ToolkitPolicy {
  const policy = TOOLKIT_ALLOWLIST[app];
  if (!policy) throw new ProviderError(400, "Unsupported connected app");
  return policy;
}

function validateConnectLink(raw: string): string {
  const link = URL.canParse(raw) ? new URL(raw) : undefined;
  if (!link || link.protocol !== "https:" || link.username || link.password || !connectHosts.has(link.host)) {
    throw new ProviderError(503, "Composio returned an invalid Connect Link");
  }
  return link.href;
}

/** Generalized Composio v3.1 client enforcing toolkit allowlists, owner binding, and SSRF guards. */
export class ComposioClient implements AccountBroker {
  constructor(private readonly apiKey: string, private readonly fetcher = fetch) {}

  private async request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(api + path, {
        method,
        headers: { "x-api-key": this.apiKey, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new ProviderError(503, "Composio is unavailable");
    }
    if (!response.ok) {
      if (response.status === 422) {
        const failure = await response.json().catch(() => ({})) as { error?: { slug?: unknown } };
        if (failure.error?.slug === "TOOL_AUTH_BadConnectedAccountState") {
          throw new ProviderError(409, "Connected account requires reconnection");
        }
      }
      if (response.status === 429 || response.status === 503) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        throw new ProviderError(response.status, "Composio rejected the request", { retryAfterMs });
      }
      throw new ProviderError(503, "Composio rejected the request");
    }
    if (response.status === 204) return undefined as T;
    try { return await response.json() as T; }
    catch { throw new ProviderError(503, "Composio returned an unexpected response"); }
  }

  /** Authenticate the provider from a session tied to Loomy's verified owner ID and allowlisted toolkit. */
  async startConnection(ownerId: string, app: AppId = "gmail") {
    const policy = policyFor(app);
    const session = await this.request<{ session_id?: string }>("/tool_router/session", "POST", {
      user_id: ownerId,
      toolkits: { enable: [policy.slug] },
      instant: false,
      workbench: { enable: false },
    });
    if (!session.session_id) throw new ProviderError(503, "Composio did not create a session");
    const attempt = await this.request<{ connected_account_id?: string; redirect_url?: string }>(
      "/tool_router/session/" + encodeURIComponent(session.session_id) + "/link",
      "POST",
      { toolkit: policy.slug },
    );
    if (!attempt.connected_account_id || !attempt.redirect_url) {
      throw new ProviderError(503, "Composio did not create a Connect Link");
    }
    return {
      providerAccountId: attempt.connected_account_id,
      connectLink: validateConnectLink(attempt.redirect_url),
    };
  }

  /** Require the stored attempt ID under a server-derived owner identity, private scope, and matching toolkit. */
  async status(ownerId: string, accountId: string, app: AppId = "gmail"): Promise<ConnectionState | undefined> {
    const policy = policyFor(app);
    const params = new URLSearchParams({
      user_ids: ownerId,
      connected_account_ids: accountId,
      toolkit_slugs: policy.slug,
      account_type: "PRIVATE",
    });
    const result = await this.request<{ items: ConnectedAccount[] }>("/connected_accounts?" + params);
    if (!Array.isArray(result.items)) throw new ProviderError(503, "Composio returned an invalid account list");
    const account = result.items.find((item) => item.id === accountId && item.toolkit?.slug === policy.slug);
    if (!account) return undefined;
    if (account.is_disabled === true || account.auth_config?.is_disabled === true) return "revoked";
    if (account.status === "ACTIVE") return "connected";
    if (account.status === "INITIATED" || account.status === "INITIALIZING") return "pending";
    return "revoked";
  }

  /** Validate an OAuth callback against the owner-bound attempt before querying authoritative provider state. */
  async verifyCallback(
    ownerId: string,
    attempt: { ownerId: string; app: AppId; providerAccountId: string; expiresAt: number },
    returned: { ownerId: string; accountId: string; toolkitSlug?: string },
  ): Promise<ConnectionState> {
    const policy = policyFor(attempt.app);
    if (ownerId !== attempt.ownerId || returned.ownerId !== attempt.ownerId) {
      throw new ProviderError(404, "Connection attempt not found");
    }
    if (returned.accountId !== attempt.providerAccountId) {
      throw new ProviderError(409, "Authorization account did not match the pending attempt");
    }
    if (returned.toolkitSlug && returned.toolkitSlug !== policy.slug) {
      throw new ProviderError(409, "Authorization toolkit did not match the requested app");
    }
    if (Date.now() >= attempt.expiresAt) return "revoked";
    const observed = await this.status(ownerId, attempt.providerAccountId, attempt.app);
    // Re-check expiry after async lookup so slow responses cannot promote an expired attempt.
    if (Date.now() >= attempt.expiresAt) return "revoked";
    return observed ?? "revoked";
  }

  async revoke(ownerId: string, accountId: string, app: AppId = "gmail") {
    if (await this.status(ownerId, accountId, app) === "connected") {
      await this.request("/connected_accounts/" + encodeURIComponent(accountId) + "/revoke", "POST");
    }
  }

  /** Proxy an allowlisted upstream API request through Composio without exposing tokens outside the server. */
  async proxy<T = unknown>(
    ownerId: string,
    accountId: string,
    app: AppId,
    url: string,
    method: "GET" | "POST" | "PATCH" | "PUT",
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<T> {
    const policy = policyFor(app);
    const parsed = URL.canParse(url) ? new URL(url) : undefined;
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password ||
        (!policy.allowedOrigins.includes(parsed.origin) && !allowedAlbumRequest(app, parsed, method))) {
      throw new ProviderError(400, "Disallowed provider endpoint");
    }
    const payload: Record<string, unknown> = {
      connected_account_id: accountId,
      user_id: ownerId,
      endpoint: parsed.href,
      method,
      ...(body === undefined ? {} : { body }),
      ...(headers ? { parameters: Object.entries(headers).map(([name, value]) => ({ name, value, type: "header" })) } : {}),
    };
    const name = APP_BY_ID.get(app)?.displayName ?? "Connected app";
    const reconnectError = () =>
      new ProviderError(409, `${name} access is unavailable. Reconnect ${name} and check the requested permissions.`);
    let result: { status?: number; data?: T; headers?: Record<string, string | string[]> };
    try {
      result = await this.request<{ status?: number; data?: T; headers?: Record<string, string | string[]> }>("/tools/execute/proxy", "POST", payload);
    } catch (error) {
      if (error instanceof ProviderError && error.status === 409) throw reconnectError();
      throw error;
    }
    if (result.status === 401 || result.status === 403) {
      throw reconnectError();
    }
    if (result.status === 429) {
      const retryHeader = Object.entries(result.headers ?? {}).find(([k]) => k.toLowerCase() === "retry-after")?.[1];
      const retryAfterMs = parseRetryAfterMs(Array.isArray(retryHeader) ? retryHeader[0] : retryHeader);
      throw new ProviderError(429, `${name} rate limit reached. Try again shortly.`, { retryAfterMs });
    }
    if (result.status == null || result.status < 200 || result.status >= 300 || result.data == null) {
      const retryHeader = Object.entries(result.headers ?? {}).find(([k]) => k.toLowerCase() === "retry-after")?.[1];
      const retryAfterMs = result.status === 503
        ? parseRetryAfterMs(Array.isArray(retryHeader) ? retryHeader[0] : retryHeader)
        : undefined;
      throw new ProviderError(503, `${name} could not complete the request`, { retryAfterMs });
    }
    return result.data;
  }

  /** Return a bounded Gmail inbox preview, with untrusted HTML/attachments kept outside the model. */
  async read(ownerId: string, accountId: string): Promise<InboxMessage[]> {
    const result = await this.proxy<{ messages?: { id?: string }[] }>(
      ownerId, accountId, "gmail", gmailBase + "/messages?labelIds=INBOX&maxResults=5", "GET",
    );
    return Promise.all((result.messages ?? []).slice(0, 5)
      .filter((item) => typeof item.id === "string" && /^[A-Za-z0-9_-]+$/.test(item.id))
      .map(async ({ id }) => {
        const message = await this.proxy<{ snippet?: string; payload?: { headers?: { name?: string; value?: string }[] } }>(
          ownerId, accountId, "gmail", gmailBase + "/messages/" + id + "?format=metadata&metadataHeaders=Subject", "GET",
        );
        const subject = message.payload?.headers?.find((header) => header.name?.toLowerCase() === "subject")?.value;
        return { subject: subject?.slice(0, 512) || "(No subject)", body: message.snippet?.slice(0, 500) ?? "" };
      }));
  }

  /** Store an unsent plain-text Gmail draft. There is no mail-sending operation. */
  async createDraft(ownerId: string, accountId: string, draft: { subject: string; body: string; to?: string }): Promise<{ id: string }> {
    const result = await this.proxy<{ id?: string }>(ownerId, accountId, "gmail", gmailBase + "/drafts", "POST", {
      message: { raw: encodeDraft(draft) },
    });
    if (!result.id) throw new ProviderError(503, "Gmail did not confirm that the draft was created");
    return { id: result.id };
  }
}

/** Backward-compatible Gmail-specialized alias over the generalized Composio client. */
export class ComposioGmail extends ComposioClient {}
