import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { Artifact, BrowserSession } from "@loomy/contracts";
import { FixtureStore, ProviderError } from "./store.js";

type Profile = Awaited<ReturnType<BrowserContext["storageState"]>>;
type Frame = { at: string; image: string };
type StoredArtifact = { ownerId: string; artifact: Artifact; bytes: string };
type ActiveSession = {
  ownerId: string;
  session: BrowserSession;
  context: BrowserContext;
  page: Page;
  frames: Frame[];
  expires?: NodeJS.Timeout;
  tail: Promise<unknown>;
};

type BrowserOptions = { ttlMs?: number; executablePath?: string };

/** A localhost-only deterministic fixture, not an arbitrary navigation service. */
async function fixtureServer(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/login") {
      res.writeHead(303, { "Set-Cookie": "fixture-auth=1; HttpOnly; SameSite=Strict; Path=/", Location: "/" });
      res.end();
      return;
    }
    if (req.url !== "/" || req.method !== "GET") {
      res.writeHead(404); res.end(); return;
    }
    const signedIn = /(?:^|;\s*)fixture-auth=1(?:;|$)/.test(req.headers.cookie ?? "");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<!doctype html><html><head><title>Loomy demo</title><style>body{font-family:system-ui;background:#f6f4ff;display:grid;place-content:center;height:100vh;margin:0}main{background:white;padding:40px;border-radius:16px;box-shadow:0 12px 40px #dcd6ed}button{background:#553c9a;border:0;color:white;border-radius:8px;padding:12px 24px}</style></head><body><main><h1>Browser demo</h1>${signedIn ? '<p data-testid="authenticated">Signed in to the demo account.</p>' : '<form method="POST" action="/login"><p>This is a local test account.</p><button type="submit">Sign in to demo account</button></form>'}</main></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server unavailable");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

/** Fixture profile/session service. Only one session may own a writable profile. */
export class BrowserService {
  private browser?: Promise<Browser>;
  private fixture?: Promise<Awaited<ReturnType<typeof fixtureServer>>>;
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly owners = new Set<string>();
  private readonly ttl: number;
  constructor(private readonly store: FixtureStore, private readonly options: BrowserOptions = {}) {
    this.ttl = options.ttlMs ?? 30 * 60_000;
  }

  private getBrowser() {
    const executablePath = this.options.executablePath ?? process.env.LOOMY_CHROMIUM_PATH ??
      (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
    if (!this.browser) {
      const launch = chromium.launch({ headless: true, executablePath });
      this.browser = launch;
      const clear = () => { if (this.browser === launch) this.browser = undefined; };
      void launch.then(browser => browser.on("disconnected", clear), clear);
    }
    return this.browser;
  }

  async start(ownerId: string, runId: string): Promise<BrowserSession> {
    if (this.owners.has(ownerId)) throw new ProviderError(409, "Browser profile already in use");
    // Reserve before the first await, preventing overlapping starts for a profile.
    this.owners.add(ownerId);
    let context: BrowserContext | undefined;
    try {
      const fixture = await (this.fixture ??= fixtureServer());
      const state = await this.store.read<Profile>("profiles", ownerId);
      context = await (await this.getBrowser()).newContext({ storageState: state, viewport: { width: 960, height: 600 } });
      const origin = new URL(fixture.url).origin;
      await context.route("**/*", route => {
        if (new URL(route.request().url()).origin !== origin) return route.abort();
        return route.continue();
      });
      const page = await context.newPage();
      await page.goto(fixture.url);
      const session: BrowserSession = { id: randomUUID(), runId, status: "automating" };
      const active: ActiveSession = {
        ownerId, session, context, page, frames: [], tail: Promise.resolve(),
      };
      // Store before exposing the session, so an API restart can report expiry.
      await this.record(active);
      await this.persistSession(active);
      if (page.isClosed()) throw new ProviderError(503, "Browser closed during startup");
      this.sessions.set(session.id, active);
      context.on("close", () => {
        if (this.sessions.get(session.id) === active) void this.expire(ownerId, session.id).catch(() => {});
      });
      active.expires = setTimeout(() => { void this.expire(ownerId, session.id).catch(() => {}); }, this.ttl);
      active.expires.unref();
      return { ...session };
    } catch (error) {
      await context?.close().catch(() => {});
      this.owners.delete(ownerId);
      throw error;
    }
  }

  async get(ownerId: string, id: string): Promise<BrowserSession> {
    const active = this.sessions.get(id);
    const found = active ?? await this.store.read<{ ownerId: string; session: BrowserSession }>("sessions", id);
    if (!found || found.ownerId !== ownerId) throw new ProviderError(404, "Browser session not found");
    // A running session persisted by an earlier process no longer has a browser.
    const session = { ...found.session };
    if (!active && (session.status === "automating" || session.status === "taken-over")) {
      session.status = "expired";
    }
    return session;
  }

  /** Every action and takeover goes through one queue; no agent input overlaps handoff. */
  private async run<T>(ownerId: string, id: string, task: (session: ActiveSession) => Promise<T>): Promise<T> {
    const active = this.sessions.get(id);
    if (!active) {
      await this.get(ownerId, id);
      throw new ProviderError(409, "Browser session ended; start from saved profile");
    }
    if (active.ownerId !== ownerId) throw new ProviderError(404, "Browser session not found");
    const result = active.tail.then(() => {
      if (this.sessions.get(id) !== active) throw new ProviderError(409, "Browser session ended; start from saved profile");
      return task(active);
    });
    active.tail = result.catch(() => {});
    return result;
  }

  async takeOver(ownerId: string, id: string): Promise<BrowserSession> {
    return this.run(ownerId, id, async active => {
      if (active.session.status !== "automating") throw new ProviderError(409, "Browser already taken over");
      await this.persistSession(active, "taken-over");
      return { ...active.session };
    });
  }

  async handBack(ownerId: string, id: string): Promise<BrowserSession> {
    return this.run(ownerId, id, async active => {
      if (active.session.status !== "taken-over") throw new ProviderError(409, "Browser not taken over");
      await this.save(active);
      await this.persistSession(active, "automating");
      return { ...active.session };
    });
  }

  /** Fixture-only button, available exclusively while the human has control. */
  async signIn(ownerId: string, id: string): Promise<BrowserSession> {
    return this.run(ownerId, id, async active => {
      if (active.session.status !== "taken-over") throw new ProviderError(409, "Take over the browser first");
      if (!(await active.page.getByTestId("authenticated").isVisible())) {
        await active.page.getByRole("button", { name: "Sign in to demo account" }).click();
      }
      await active.page.getByTestId("authenticated").waitFor();
      await this.record(active);
      return { ...active.session };
    });
  }

  /** Read-only fixture tool, denied while the human holds the control lease. */
  async readFixture(ownerId: string, id: string): Promise<string> {
    return this.run(ownerId, id, async active => {
      if (active.session.status !== "automating") throw new ProviderError(409, "Automation paused during takeover");
      return await active.page.locator("main").innerText();
    });
  }

  async liveView(ownerId: string, id: string): Promise<Uint8Array> {
    return this.run(ownerId, id, async active => await active.page.screenshot());
  }

  private async record(active: ActiveSession): Promise<Uint8Array> {
    const bytes = await active.page.screenshot();
    // Bound fixture replays; do not accumulate unbounded browser images.
    if (active.frames.length >= 50) active.frames.shift();
    active.frames.push({ at: new Date().toISOString(), image: Buffer.from(bytes).toString("base64") });
    return bytes;
  }

  private async save(active: ActiveSession): Promise<void> {
    await this.store.write("profiles", active.ownerId, await active.context.storageState());
  }

  private async persistSession(active: ActiveSession, status = active.session.status): Promise<void> {
    const session = { ...active.session, status };
    await this.store.write("sessions", session.id, { ownerId: active.ownerId, session });
    active.session = session;
  }

  private async artifact(active: ActiveSession, kind: Artifact["kind"], contentType: string, bytes: Uint8Array): Promise<Artifact> {
    const artifact: Artifact = { id: randomUUID(), runId: active.session.runId, kind, contentType };
    const record: StoredArtifact = { ownerId: active.ownerId, artifact, bytes: Buffer.from(bytes).toString("base64") };
    await this.store.write("artifacts", artifact.id, record);
    return artifact;
  }

  async screenshot(ownerId: string, id: string): Promise<Artifact> {
    return this.run(ownerId, id, async active => {
      if (active.session.status !== "automating") throw new ProviderError(409, "Automation paused during takeover");
      return this.artifact(active, "screenshot", "image/png", await this.record(active));
    });
  }

  async readArtifact(ownerId: string, id: string): Promise<{artifact: Artifact; bytes: Uint8Array}> {
    const stored = await this.store.read<StoredArtifact>("artifacts", id);
    if (!stored || stored.ownerId !== ownerId) throw new ProviderError(404, "Artifact not found");
    return { artifact: stored.artifact, bytes: Buffer.from(stored.bytes, "base64") };
  }

  private async release(active: ActiveSession, status: "closed" | "expired") {
    clearTimeout(active.expires);
    active.session.status = status;
    this.sessions.delete(active.session.id);
    try {
      await this.persistSession(active);
    } finally {
      try { await active.context.close().catch(() => {}); }
      finally { this.owners.delete(active.ownerId); }
    }
  }

  async close(ownerId: string, id: string): Promise<{session: BrowserSession; replay: Artifact}> {
    return this.run(ownerId, id, async active => {
      await this.save(active);
      const replay = await this.artifact(active, "replay", "application/json", Buffer.from(JSON.stringify({ frames: active.frames })));
      await this.release(active, "closed");
      return { session: { ...active.session }, replay };
    });
  }

  /** Expiry does not implicitly persist unsaved changes; reopen from last saved profile. */
  async expire(ownerId: string, id: string): Promise<void> {
    return this.run(ownerId, id, async active => this.release(active, "expired"));
  }

  async shutdown(): Promise<void> {
    for (const { ownerId, session } of this.sessions.values()) await this.expire(ownerId, session.id).catch(() => {});
    if (this.browser) await (await this.browser).close();
    if (this.fixture) {
      const { server } = await this.fixture;
      await new Promise<void>(resolve => server.close(() => resolve()));
      this.fixture = undefined;
    }
  }
}
