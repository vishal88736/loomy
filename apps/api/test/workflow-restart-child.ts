/** Test-only Rivet child process harness for deterministic crash-recovery verification. */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createClient } from "rivetkit/client";
import { ConnectionService, createProviderRouter } from "@loomy/providers";
import { registry } from "../src/actor.js";
import { createHandler } from "../src/http.js";

const counterPath = process.env.TEST_COUNTER_PATH!;
const crashMode = process.env.TEST_CRASH_MODE ?? "none";

type Counters = { writes: number; calendarReads: number; driveReads: number };
function bump(key: keyof Counters): Counters {
  const current: Counters = existsSync(counterPath)
    ? JSON.parse(readFileSync(counterPath, "utf8")) as Counters
    : { writes: 0, calendarReads: 0, driveReads: 0 };
  current[key] += 1;
  writeFileSync(counterPath, JSON.stringify(current), "utf8");
  return current;
}

const origRespond = ConnectionService.prototype.respondApproval;
ConnectionService.prototype.respondApproval = async function (
  ownerId, approvalId, decision, runId, executor, expected, beforeDispatch,
) {
  return origRespond.call(
    this,
    ownerId,
    approvalId,
    decision,
    runId,
    executor
      ? async (pending, account) => {
          const result = await executor(pending, account);
          const counts = bump("writes");
          if (crashMode === "after-write" && counts.writes === 1) {
            process.stdout.write(JSON.stringify({ event: "crash", mode: crashMode }) + "\n");
            process.kill(process.pid, "SIGKILL");
          }
          return result;
        }
      : undefined,
    expected,
    beforeDispatch,
  );
};

const origRunWith = ConnectionService.prototype.runWithConnection;
ConnectionService.prototype.runWithConnection = async function (ownerId, connectionId, task) {
  return origRunWith.call(this, ownerId, connectionId, async (account) => {
    if (account.connection.app === "google-calendar") {
      bump("calendarReads");
    } else if (account.connection.app === "google-drive") {
      const counts = bump("driveReads");
      if (crashMode === "after-calendar-during-drive" && counts.driveReads === 1) {
        process.stdout.write(JSON.stringify({ event: "crash", mode: crashMode }) + "\n");
        process.kill(process.pid, "SIGKILL");
      }
    }
    return task(account);
  });
};

delete process.env.RIVET_ENDPOINT;
delete process.env.RIVET_TOKEN;
registry.config.enginePort = Number(process.env.LOOMY_TEST_ENGINE_PORT ?? "16421");
registry.config.startServices = false;
await registry.startAndWait();
const config = registry.parseConfig();
const client = createClient<typeof registry>({
  endpoint: config.endpoint,
  token: config.token,
  namespace: config.namespace,
});
const provider = createProviderRouter({
  dataDir: process.env.LOOMY_PROVIDER_DATA_DIR,
  browserProvider: "local",
  toolProvider: "fixture",
});
const handler = createHandler(client, provider);

const server = createServer(async (req, res) => {
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  try {
    const request = new Request(new URL(req.url ?? "/", "http://127.0.0.1"), {
      method: req.method,
      headers: req.headers as Record<string, string>,
      signal: abort.signal,
      ...(req.method !== "GET" && req.method !== "HEAD"
        ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" }
        : {}),
    });
    const response = await handler(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) {
      const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
      res.on("close", () => stream.destroy());
      stream.on("error", () => res.destroy()).pipe(res);
    } else {
      res.end();
    }
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const addr = server.address();
const port = typeof addr === "object" && addr ? addr.port : 0;
process.stdout.write(JSON.stringify({ event: "ready", apiUrl: `http://127.0.0.1:${port}` }) + "\n");

const shutdown = async () => {
  server.close();
  await provider.close();
  await client.dispose();
  await registry.shutdown();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
