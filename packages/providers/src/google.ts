/** New Google grants go directly to Google. Previously linked accounts keep their original broker. */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { AppId, ConnectionState } from "@loomy/contracts";
import { allowedAlbumRequest, ComposioClient, TOOLKIT_ALLOWLIST } from "./composio.js";
import { FixtureStore, parseRetryAfterMs, ProviderError } from "./store.js";

export const googleCallback = "/api/loomy/connections/google/callback";
const namespace = "google-grants-v1";
const opaque = () => randomBytes(32).toString("base64url");
const direct = (id: string) => id.startsWith("google:");
type Grant = { app: AppId; expires: number; verifier?: string; access?: string; refresh?: string };
type TokenResponse = { access_token?: string; refresh_token?: string; scope?: string; expires_in?: number; error?: string };
type Settings = { client: string; secret: string; origin: string; encryptionKey: Buffer };

export class GoogleBroker extends ComposioClient {
  private readonly redirect: string;
  private readonly requests = new Map<string, Promise<Grant>>();

  constructor(apiKey: string, private readonly store: FixtureStore, private readonly settings: Settings, private readonly requestGoogle = fetch) {
    super(apiKey, requestGoogle);
    const origin = new URL(settings.origin);
    if (origin.protocol !== "https:" || settings.encryptionKey.length !== 32) throw new Error("Invalid Google OAuth configuration");
    this.redirect = origin.origin + googleCallback;
  }

  /** Encrypt both pending PKCE verifiers and renewable grants, bound to owner and connection. */
  private async save(owner: string, id: string, grant: Grant | null) {
    const key = JSON.stringify([owner, id]);
    if (!grant) return this.store.write(namespace, key, null);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.settings.encryptionKey, iv);
    cipher.setAAD(Buffer.from(key));
    const data = Buffer.concat([cipher.update(JSON.stringify(grant)), cipher.final()]);
    await this.store.write(namespace, key, Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64"));
  }

  private async load(owner: string, id: string, app: AppId): Promise<Grant | undefined> {
    const key = JSON.stringify([owner, id]);
    const saved = await this.store.read<string | null>(namespace, key);
    if (!saved) return;
    const raw = Buffer.from(saved, "base64");
    const cipher = createDecipheriv("aes-256-gcm", this.settings.encryptionKey, raw.subarray(0, 12));
    cipher.setAAD(Buffer.from(key));
    cipher.setAuthTag(raw.subarray(12, 28));
    const grant: Grant = JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString());
    if (grant.app === app) return grant;
  }

  override async startConnection(owner: string, app: AppId = "gmail") {
    if (app !== "gmail" && !app.startsWith("google-")) return super.startConnection(owner, app);
    const policy = TOOLKIT_ALLOWLIST[app];
    if (!policy) throw new ProviderError(400, "Unsupported Google app");
    const state = opaque();
    const id = "google:" + state;
    const verifier = opaque();
    await this.save(owner, id, { app, verifier, expires: Date.now() + 900_000 });
    const params = new URLSearchParams({
      client_id: this.settings.client, redirect_uri: this.redirect, response_type: "code",
      scope: policy.requiredScopes.join(" "), state, access_type: "offline", prompt: "consent select_account",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    });
    return { providerAccountId: id, connectLink: "https://accounts.google.com/o/oauth2/v2/auth?" + params };
  }

  /** Exchange a single-use code or renew a token without disclosing provider response bodies. */
  private async exchange(fields: Record<string, string>) {
    const response = await this.requestGoogle("https://oauth2.googleapis.com/token", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ ...fields, client_id: this.settings.client, client_secret: this.settings.secret }),
    }).catch(() => { throw new ProviderError(503, "Google authorization unavailable"); });
    const data = await response.json().catch(() => ({})) as TokenResponse;
    if (data.error === "invalid_grant") throw new ProviderError(409, "Reconnect this Google app.", { revoked: true });
    if (!response.ok || !data.access_token || !data.expires_in) throw new ProviderError(503, "Google authorization failed");
    return { access: data.access_token, refresh: data.refresh_token, scopes: data.scope?.split(" ") ?? [], expires: Date.now() + data.expires_in * 1000 };
  }

  /** Called under the same owner lock as disconnect and pending-account expiry. */
  async completeGoogle(owner: string, id: string, app: AppId, code: string, deadline: number) {
    const pending = await this.load(owner, id, app);
    if (!pending?.verifier || Date.now() >= Math.min(deadline, pending.expires)) throw new ProviderError(409, "Google link expired");
    const token = await this.exchange({ grant_type: "authorization_code", code, code_verifier: pending.verifier, redirect_uri: this.redirect });
    if (!token.refresh || Date.now() >= Math.min(deadline, pending.expires) ||
        !TOOLKIT_ALLOWLIST[app]?.requiredScopes.every(scope => token.scopes.includes(scope))) {
      throw new ProviderError(409, "Google permissions incomplete or expired. Reconnect and grant the requested permissions.");
    }
    await this.save(owner, id, { app, access: token.access, refresh: token.refresh, expires: token.expires });
  }

  override async status(owner: string, id: string, app: AppId = "gmail"): Promise<ConnectionState | undefined> {
    if (!direct(id)) return super.status(owner, id, app);
    const grant = await this.load(owner, id, app);
    if (grant?.refresh) return "connected";
    return grant?.verifier && grant.expires > Date.now() ? "pending" : "revoked";
  }

  override async revoke(owner: string, id: string, app: AppId = "gmail") {
    if (!direct(id)) return super.revoke(owner, id, app);
    // Google revocation can withdraw every grant in the project. Forget only this app's credentials.
    await this.requests.get(JSON.stringify([owner, id, app]))?.catch(() => {});
    if (await this.load(owner, id, app)) await this.save(owner, id, null);
  }

  private async access(owner: string, id: string, app: AppId, staleAccess?: string): Promise<Grant> {
    const grant = await this.load(owner, id, app);
    if (!grant?.refresh) throw new ProviderError(409, "Reconnect this Google app.", { revoked: true });
    const force = staleAccess !== undefined && grant.access === staleAccess;
    if (!force && grant.access && grant.expires > Date.now() + 60_000) return grant;
    const key = JSON.stringify([owner, id, app]);
    const active = this.requests.get(key);
    if (active) {
      const resolved = await active;
      if (staleAccess === undefined || resolved.access !== staleAccess) return resolved;
      // The in-flight refresh returned the token that just received 401; fall through for one fresh attempt.
      return this.access(owner, id, app, staleAccess);
    }
    const refresh = this.exchange({ grant_type: "refresh_token", refresh_token: grant.refresh }).then(async token => {
      const next = { app, refresh: token.refresh ?? grant.refresh, access: token.access, expires: token.expires };
      if (!(await this.load(owner, id, app))?.refresh) throw new ProviderError(409, "Connection revoked", { revoked: true });
      await this.save(owner, id, next);
      return next;
    }).catch(async error => {
      if (error instanceof ProviderError && error.status === 409) await this.save(owner, id, null);
      throw error;
    }).finally(() => this.requests.delete(key));
    this.requests.set(key, refresh);
    return refresh;
  }

  /** Send bearer tokens only to the selected app's approved API origins. Refresh once on 401 before revoking. */
  override async proxy<T = unknown>(owner: string, id: string, app: AppId, url: string, method: "GET" | "POST" | "PATCH" | "PUT", body?: unknown, headers?: Record<string, string>): Promise<T> {
    if (!direct(id)) return super.proxy<T>(owner, id, app, url, method, body, headers);
    const target = new URL(url);
    if (target.username || target.password || (!TOOLKIT_ALLOWLIST[app]?.allowedOrigins.includes(target.origin) && !allowedAlbumRequest(app, target, method))) {
      throw new ProviderError(400, "Invalid Google API origin");
    }
    const send = async (accessToken: string) => {
      const reqHeaders = new Headers();
      if (headers) {
        for (const [name, value] of Object.entries(headers)) {
          const lower = name.toLowerCase();
          if (lower === "authorization" || lower === "host" || lower === "content-length") continue;
          reqHeaders.set(name, value);
        }
      }
      reqHeaders.set("Authorization", "Bearer " + accessToken);
      if (!reqHeaders.has("content-type")) reqHeaders.set("Content-Type", "application/json");
      return this.requestGoogle(target.href, {
        method, redirect: "error", signal: AbortSignal.timeout(12_000),
        headers: reqHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      }).catch(() => { throw new ProviderError(503, "Google API unavailable"); });
    };
    let grant = await this.access(owner, id, app);
    let response = await send(grant.access!);
    if (response.status === 401) {
      // Retry exactly once after forcing a token refresh; never wipe the grant on transient refresh outages.
      grant = await this.access(owner, id, app, grant.access);
      response = await send(grant.access!);
    }
    if (response.status === 401) {
      await this.save(owner, id, null);
      throw new ProviderError(409, "Check Google permissions and reconnect this app.", { revoked: true });
    }
    if (response.status === 400 && app === "google-meet" && method === "PATCH") {
      const payload = await response.json().catch(() => undefined) as {
        error?: { status?: string; details?: { reason?: string }[] };
      } | undefined;
      const error = payload?.error;
      // Only a definitive rejection of this single update can rule out a completed write.
      if (error?.status === "FAILED_PRECONDITION" && Array.isArray(error.details) &&
          error.details.some(detail => detail?.reason === "FEATURE_NOT_AVAILABLE")) {
        throw new ProviderError(400, "Google Meet rejected this access setting. The feature is unavailable for this account. The meeting is unchanged.");
      }
    }
    if (response.status === 403) {
      const payload = await response.json().catch(() => undefined) as {
        error?: { status?: unknown; errors?: { reason?: unknown }[]; message?: unknown };
      } | undefined;
      const reasons = new Set((payload?.error?.errors ?? []).map((item) => typeof item.reason === "string" ? item.reason : ""));
      if (app === "google-drive" && (
        reasons.has("insufficientFilePermissions") ||
        reasons.has("appNotAuthorizedToFile") ||
        reasons.has("fileNotFound") ||
        reasons.has("insufficientPermissions") ||
        payload?.error?.status === "PERMISSION_DENIED"
      )) {
        throw new ProviderError(409, "Google Drive denied access. Loomy can only modify files created by or explicitly authorized for Loomy.");
      }
      if (app === "google-meet") {
        throw new ProviderError(409, "Google Meet access denied. A Google Workspace account with Meet REST API v2 access is required.");
      }
      if (app === "google-photos" && method === "GET" && allowedAlbumRequest(app, target, method)) {
        throw new ProviderError(409, "Reconnect Google Photos and grant read access to albums created by Loomy.");
      }
      if (app === "google-chat") {
        throw new ProviderError(409, "Google Chat access denied. A Google Workspace account with the Chat API enabled and space membership is required.");
      }
      throw new ProviderError(409, "Check Google permissions and reconnect this app.");
    }
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      throw new ProviderError(response.status === 429 ? 429 : 503, "Google API request failed", { retryAfterMs });
    }
    if (response.status === 204 || response.status === 205) return undefined as T;
    const text = await response.text().catch(() => { throw new ProviderError(502, "Google API returned an unexpected response"); });
    if (!text.trim()) return undefined as T;
    try { return JSON.parse(text) as T; }
    catch { throw new ProviderError(502, "Google API returned an unexpected response"); }
  }
}
