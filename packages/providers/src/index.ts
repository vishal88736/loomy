import { join } from "node:path";
import type { AppId, CatalogEntry } from "@loomy/contracts";
import { FIXTURE_INBOX_APP, REAL_APPS, isAppId } from "@loomy/contracts/apps";
import { visualRecordingEvents } from "./agentcore-recording.js";
import { createAgentCoreBrowser } from "./agentcore-browser.js";
import { BrowserService } from "./browser.js";
import { configuredConnections, configuredGmailConnections, ConnectionService, hashPayload } from "./connections.js";
import { ComposioClient, TOOLKIT_ALLOWLIST } from "./composio.js";
import { executeApprovedCapability, executeCapability, invokeAdapter } from "./adapters.js";
import { PhotoPickerService } from "./photos.js";
import { FixtureStore, parseRetryAfterMs, ProviderError } from "./store.js";
export { BrowserService, ComposioClient, configuredConnections, configuredGmailConnections, ConnectionService, executeApprovedCapability, executeCapability, FixtureStore, hashPayload, invokeAdapter, parseRetryAfterMs, PhotoPickerService, ProviderError, TOOLKIT_ALLOWLIST };
export type { PhotoPickerItem, PhotoPickerPollingConfig, PhotoPickerSessionView, PhotoPickerStatus } from "./photos.js";
export type { Connection, DraftApproval } from "@loomy/contracts";

function json(payload: unknown, status = 200) {
  return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}

function media(bytes: Uint8Array, contentType: string, download?: string) {
  const headers = new Headers({ "Content-Type": contentType, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  if (download) headers.set("Content-Disposition", `attachment; filename="${download}"`);
  return new Response(new Uint8Array(bytes), { headers });
}

async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const data: unknown = await req.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data as Record<string, unknown>;
  } catch {
    throw new ProviderError(400, "Invalid request body");
  }
}

async function optionalBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data as Record<string, unknown>;
  } catch {
    throw new ProviderError(400, "Invalid request body");
  }
}

function unconfiguredMessage(appId?: AppId) {
  const label = appId ? REAL_APPS.find((item) => item.id === appId)?.displayName : undefined;
  return `Connected apps are not configured yet. Add COMPOSIO_API_KEY on the server to enable ${label ?? "external app connections"}.`;
}

/** The API must verify the owner and resolve/authorize the run before routing a start. */
export function createHandlerOptions(toolProvider?: string) {
  return toolProvider ?? process.env.LOOMY_TOOL_PROVIDER ?? "fixture";
}

export function createProviderRouter(options: {dataDir?: string; browserProvider?: string; toolProvider?: string; connections?: ConnectionService} = {}) {
  const store = new FixtureStore(options.dataDir ?? process.env.LOOMY_PROVIDER_DATA_DIR ?? join(process.cwd(), ".rivet", "provider-data"));
  const browserProvider = options.browserProvider ?? process.env.LOOMY_BROWSER_PROVIDER ?? "local";
  const toolProvider = createHandlerOptions(options.toolProvider);
  const browser = browserProvider === "agentcore" ? createAgentCoreBrowser(store) : new BrowserService(store);
  const connections = options.connections ?? (toolProvider === "fixture" ? new ConnectionService(store) :
    toolProvider === "composio" ? configuredGmailConnections() : undefined);
  const photos = connections?.photos;

  async function catalog(ownerId: string): Promise<CatalogEntry[]> {
    const list = connections ? await connections.catalog(ownerId) : [];
    const byApp = new Map<AppId, typeof list>();
    for (const item of list) {
      const bucket = byApp.get(item.app) ?? [];
      bucket.push(item);
      byApp.set(item.app, bucket);
    }
    const defs = toolProvider === "fixture" ? [FIXTURE_INBOX_APP, ...REAL_APPS] : REAL_APPS;
    return defs.map((def) => ({
      ...def,
      enabled: Boolean(connections),
      ...(!connections ? { disabledReason: unconfiguredMessage(def.id) } : {}),
      connections: byApp.get(def.id) ?? [],
    }));
  }

  async function handle(ownerId: string, req: Request, context?: { runId: string }): Promise<Response | null> {
    const parts = new URL(req.url).pathname.split("/").filter(Boolean);
    if (parts[0] !== "api" || parts[1] !== "loomy") return null;
    const [, , resource, id, action] = parts;
    try {
      if (resource === "bots" && parts.length === 7 && parts[4] === "runs" && parts[6] === "browser") {
        if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
        if (!context || context.runId !== parts[5]) return json({ error: "Run not found" }, 404);
        if (browserProvider !== "local" && browserProvider !== "agentcore") {
          return json({ error: "Browser provider not available in this build" }, 503);
        }
        return json(await browser.start(ownerId, context.runId), 201);
      }
      if (resource === "browser" && id && parts.length <= 5) {
        if (!action && req.method === "GET") return json(await browser.get(ownerId, id));
        if (action === "live-view" && req.method === "GET") {
          return browser instanceof BrowserService
            ? media(await browser.liveView(ownerId, id), "image/png")
            : json(await browser.liveView(ownerId, id));
        }
        if (action === "preview" && req.method === "GET" && !(browser instanceof BrowserService)) {
          return media(await browser.preview(ownerId, id), "image/png");
        }
        if (req.method === "POST") {
          if (action === "takeover") return json(await browser.takeOver(ownerId, id));
          if (action === "hand-back") return json(await browser.handBack(ownerId, id));
          if (action === "fixture-sign-in" && browser instanceof BrowserService) return json(await browser.signIn(ownerId, id));
          if (action === "close") return json(await browser.close(ownerId, id));
          if (action === "screenshot") return json(await browser.screenshot(ownerId, id), 201);
        }
        return json({ error: "Browser action not found" }, 404);
      }
      if (resource === "artifacts" && id && parts.length === 4 && req.method === "GET") {
        if (browser instanceof BrowserService) {
          const artifact = await browser.readArtifact(ownerId, id);
          return media(artifact.bytes, artifact.artifact.contentType);
        }
        const query = new URL(req.url).searchParams;
        const artifact = await browser.readArtifact(ownerId, id, query.get("batch") ?? undefined);
        if (query.get("view") === "replay") {
          if (!artifact.download) throw new ProviderError(404, "Recording batch not found");
          return json({ events: visualRecordingEvents(artifact.bytes) });
        }
        return media(artifact.bytes, artifact.artifact.contentType, artifact.download);
      }
      if (resource === "catalog" && parts.length === 3 && req.method === "GET") {
        return json(await catalog(ownerId));
      }
      if (resource === "connections" && id && action === "photos" && parts[5] === "sessions" && (parts.length === 6 || parts.length === 7 || parts.length === 8)) {
        if (!photos) return json({ error: unconfiguredMessage("google-photos") }, 503);
        const sessionId = parts[6];
        const sessionAction = parts[7];
        if (!sessionId && req.method === "POST") return json(await photos.create(ownerId, id), 201);
        if (sessionId && !sessionAction && req.method === "GET") return json(await photos.get(ownerId, id, sessionId));
        if (sessionId && sessionAction === "cancel" && req.method === "POST") return json(await photos.cancel(ownerId, id, sessionId));
        if (sessionId && sessionAction === "fixture-complete" && req.method === "POST") return json(await photos.fixtureComplete(ownerId, id, sessionId));
        if (sessionId && sessionAction === "fixture-expire" && req.method === "POST") return json(await photos.fixtureExpire(ownerId, id, sessionId));
        return json({ error: "Picker action not found" }, 404);
      }
      if (resource === "connections" && parts.length <= 5) {
        if (!connections) {
          if (toolProvider === "none" && !id && req.method === "GET") return json([]);
          if (id === "connect" && !action && req.method === "POST") {
            const payload = await optionalBody(req);
            if (payload.app !== undefined && !isAppId(payload.app)) throw new ProviderError(400, "Unknown app");
            return json({ error: unconfiguredMessage(payload.app as AppId | undefined) }, 503);
          }
          return json({ error: unconfiguredMessage() }, 503);
        }
        if (id === "google" && action === "callback" && req.method === "GET") {
          const query = new URL(req.url).searchParams;
          const state = query.get("state") ?? "";
          const code = query.get("code") ?? "";
          const error = query.get("error");
          if (!/^[A-Za-z0-9_-]{43}$/.test(state)) {
            return json({ error: "Google authorization cancelled or invalid. Return to Loomy to retry." }, 400);
          }
          if (error === "access_denied") {
            await connections.cancelGoogle(ownerId, state);
            return json({ error: "Google authorization cancelled or invalid. Return to Loomy to retry." }, 400);
          }
          if (error || !code || code.length > 4096) {
            return json({ error: "Google authorization cancelled or invalid. Return to Loomy to retry." }, 400);
          }
          await connections.completeGoogle(ownerId, state, code);
          return new Response(null, { status: 303, headers: { Location: "/bots", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
        }
        if (!id && req.method === "GET") {
          const appParam = new URL(req.url).searchParams.get("app");
          if (appParam !== null && !isAppId(appParam)) throw new ProviderError(400, "Unknown app");
          return json(await connections.list(ownerId, appParam ?? undefined));
        }
        if (id === "connect" && !action && req.method === "POST") {
          const payload = await optionalBody(req);
          if (payload.app !== undefined && !isAppId(payload.app)) throw new ProviderError(400, "Unknown app");
          return json(await connections.connect(ownerId, payload.app as AppId | undefined), 201);
        }
        if (id && id !== "approvals" && !action && req.method === "GET") {
          return json(await connections.get(ownerId, id));
        }
        if (id && action === "read" && req.method === "GET") return json(await connections.read(ownerId, id));
        if (id && action === "revoke" && req.method === "POST") return json(await connections.revoke(ownerId, id));
        if (id === "approvals" && action && req.method === "POST") {
          const { decision } = await body(req);
          if (decision !== "approve" && decision !== "deny") throw new ProviderError(400, "Invalid approval decision");
          return json(await connections.respondApproval(ownerId, action, decision));
        }
        if (id && action === "drafts" && req.method === "POST") {
          const { subject, body: draftBody, operationId } = await body(req);
          if (typeof subject !== "string" || typeof draftBody !== "string" || typeof operationId !== "string") throw new ProviderError(400, "Invalid draft");
          return json(await connections.requestDraft(ownerId, id, { subject, body: draftBody, operationId }), 201);
        }
        return json({ error: "Connection action not found" }, 404);
      }
      return null;
    } catch (error) {
      if (error instanceof ProviderError) return json({ error: error.message }, error.status);
      return json({ error: "Provider unavailable" }, 503);
    }
  }
  return { handle, browser, connections, photos, drainRevokedApps: (ownerId: string) => connections?.drainRevokedApps(ownerId) ?? [], close: () => browser.shutdown() };
}
export { chatImages } from "./store.js";
