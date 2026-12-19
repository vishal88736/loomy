import { ProviderError } from "./store.js";

type AccountStatus = "pending" | "connected" | "revoked";
type InboxMessage = { subject: string; body: string };
type ConnectedAccount = {
  id?: string;
  status?: string;
  is_disabled?: boolean;
  toolkit?: { slug?: string };
  auth_config?: { is_disabled?: boolean };
};

const api = "https://backend.composio.dev/api/v3.1";
const gmail = "https://gmail.googleapis.com/gmail/v1/users/me";
const connectHosts = new Set(["app.composio.dev", "connect.composio.dev"]);

/** Fixed Gmail adapter. Neither the client nor a model chooses the upstream endpoint. */
export class ComposioGmail {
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
    if (!response.ok) throw new ProviderError(503, "Composio rejected the request");
    if (response.status === 204) return undefined as T;
    try { return await response.json() as T; }
    catch { throw new ProviderError(503, "Composio returned an unexpected response"); }
  }

  /** Authenticate the provider from a session tied to Loomy's verified owner ID. */
  async startConnection(ownerId: string) {
    const session = await this.request<{ session_id?: string }>("/tool_router/session", "POST", {
      user_id: ownerId,
      toolkits: { enable: ["gmail"] },
      instant: false,
      workbench: { enable: false },
    });
    if (!session.session_id) throw new ProviderError(503, "Composio did not create a session");
    const attempt = await this.request<{ connected_account_id?: string; redirect_url?: string }>(
      "/tool_router/session/" + encodeURIComponent(session.session_id) + "/link", "POST", { toolkit: "gmail" },
    );
    if (!attempt.connected_account_id || !attempt.redirect_url) {
      throw new ProviderError(503, "Composio did not create a Connect Link");
    }
    const link = URL.canParse(attempt.redirect_url) ? new URL(attempt.redirect_url) : undefined;
    if (!link || link.protocol !== "https:" || link.username || link.password || !connectHosts.has(link.host)) {
      throw new ProviderError(503, "Composio returned an invalid Connect Link");
    }
    return { providerAccountId: attempt.connected_account_id, connectLink: link.href };
  }

  /** Require the stored attempt ID under a server-derived identity and private account scope. */
  async status(ownerId: string, accountId: string): Promise<AccountStatus | undefined> {
    const params = new URLSearchParams({ user_ids: ownerId, connected_account_ids: accountId, toolkit_slugs: "gmail", account_type: "PRIVATE" });
    const result = await this.request<{ items: ConnectedAccount[] }>("/connected_accounts?" + params);
    if (!Array.isArray(result.items)) throw new ProviderError(503, "Composio returned an invalid account list");
    const account = result.items.find(item => item.id === accountId && item.toolkit?.slug === "gmail");
    if (!account) return undefined;
    if (account.is_disabled !== false || account.auth_config?.is_disabled !== false) return "revoked";
    if (account.status === "ACTIVE") return "connected";
    if (account.status === "INITIATED" || account.status === "INITIALIZING") return "pending";
    return "revoked";
  }

  async revoke(ownerId: string, accountId: string) {
    if (await this.status(ownerId, accountId) === "connected") {
      await this.request("/connected_accounts/" + encodeURIComponent(accountId) + "/revoke", "POST");
    }
  }

  private async google<T>(ownerId: string, accountId: string, path: string, method: "GET" | "POST", body?: unknown) {
    const result = await this.request<{ status?: number; data?: T }>("/tools/execute/proxy", "POST", {
      connected_account_id: accountId,
      user_id: ownerId,
      endpoint: gmail + path,
      method,
      ...(body === undefined ? {} : { body }),
    });
    if (result.status === 401 || result.status === 403) {
      throw new ProviderError(409, "Gmail access is unavailable. Reconnect Gmail and check the requested permissions.");
    }
    if (result.status == null || result.status < 200 || result.status >= 300 || result.data == null) {
      throw new ProviderError(503, "Gmail could not complete the request");
    }
    return result.data;
  }

  /** Return a bounded inbox preview, with untrusted HTML/attachments kept outside the model. */
  async read(ownerId: string, accountId: string): Promise<InboxMessage[]> {
    const result = await this.google<{ messages?: { id?: string }[] }>(
      ownerId, accountId, "/messages?labelIds=INBOX&maxResults=5", "GET",
    );
    return Promise.all((result.messages ?? []).slice(0, 5)
      .filter(item => typeof item.id === "string" && /^[A-Za-z0-9_-]+$/.test(item.id))
      .map(async ({ id }) => {
        const message = await this.google<{ snippet?: string; payload?: { headers?: {name?: string; value?: string}[] } }>(
          ownerId, accountId, "/messages/" + id + "?format=metadata&metadataHeaders=Subject", "GET",
        );
        const subject = message.payload?.headers?.find(header => header.name?.toLowerCase() === "subject")?.value;
        return { subject: subject?.slice(0, 512) || "(No subject)", body: message.snippet?.slice(0, 500) ?? "" };
      }));
  }

  /** Store an unsent plain-text draft. There is no mail-sending operation. */
  async createDraft(ownerId: string, accountId: string, draft: { subject: string; body: string }) {
    const parts: string[] = [];
    let chunk = "";
    for (const character of draft.subject) {
      if (Buffer.byteLength(chunk + character) > 42) {
        parts.push("=?UTF-8?B?" + Buffer.from(chunk).toString("base64") + "?=");
        chunk = "";
      }
      chunk += character;
    }
    if (chunk) parts.push("=?UTF-8?B?" + Buffer.from(chunk).toString("base64") + "?=");
    const encodedBody = Buffer.from(draft.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64");
    const mime = [
      "Subject: " + parts.join("\r\n "),
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      encodedBody.match(/.{1,76}/g)?.join("\r\n") ?? "",
    ].join("\r\n");
    const result = await this.google<{ id?: string }>(ownerId, accountId, "/drafts", "POST", {
      message: { raw: Buffer.from(mime).toString("base64url") },
    });
    if (!result.id) throw new ProviderError(503, "Gmail did not confirm that the draft was created");
  }
}
