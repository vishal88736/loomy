import { mkdir, readFile, writeFile } from "node:fs/promises";
import { generateVAPIDKeys } from "web-push";
import { vapidDetails } from "./push.js";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { createClient } from "rivetkit/client";
import { registry } from "./actor.js";
import { createHandler } from "./http.js";
import { createProviderRouter } from "@loomy/providers";

/** Start Rivet on the private runtime and expose only the authenticated API. */
if (process.env.LOOMY_MODEL_PROVIDER && !["fixture","sarvam","bedrock"].includes(process.env.LOOMY_MODEL_PROVIDER)) {
  throw new Error("Unsupported model provider");
}
if (process.env.LOOMY_MODEL_PROVIDER === "sarvam" && !process.env.SARVAM_API_KEY) throw new Error("SARVAM_API_KEY is required");
if (process.env.LOOMY_AUTH_MODE === "fixture" && process.env.LOOMY_PUBLIC_ORIGIN) {
  const origin = new URL(process.env.LOOMY_PUBLIC_ORIGIN);
  if (!["localhost","127.0.0.1","[::1]"].includes(origin.hostname)) throw new Error("Fixture authentication is localhost-only");
}
if (process.env.LOOMY_AUTH_MODE === "cognito") {
  if (!process.env.AWS_REGION || !process.env.LOOMY_COGNITO_USER_POOL_ID || !process.env.LOOMY_COGNITO_CLIENT_ID) {
    throw new Error("Cognito authentication configuration missing");
  }
} else if (process.env.LOOMY_AUTH_MODE !== "fixture" && (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY)) {
  throw new Error("Supabase authentication configuration missing");
}
process.env.RIVETKIT_STORAGE_PATH ??= resolve(".rivet");
// Keep local fixture subscriptions working across restarts without requiring production secrets.
if (process.env.LOOMY_AUTH_MODE === "fixture" && !process.env.LOOMY_VAPID_PRIVATE_KEY) {
  const path = resolve(process.env.RIVETKIT_STORAGE_PATH, "fixture-vapid.key");
  await mkdir(process.env.RIVETKIT_STORAGE_PATH, { recursive: true });
  try {
    await writeFile(path, generateVAPIDKeys().privateKey, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  process.env.LOOMY_VAPID_PRIVATE_KEY = await readFile(path, "utf8");
}
vapidDetails(); // Validate the optional signing key before serving traffic.
await registry.startAndWait();
const config = registry.parseConfig();
const client = createClient<typeof registry>({ endpoint: config.endpoint, token: config.token, namespace: config.namespace });
const provider = createProviderRouter();
const handler = createHandler(client, provider);
const port = Number(process.env.LOOMY_API_PORT ?? "3001");
const server = createServer(async (req, res) => {
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  try {
    const request = new Request(new URL(req.url ?? "/", "http://localhost"), {
      method:req.method, headers: req.headers as Record<string,string>, signal:abort.signal,
      ...(req.method !== "GET" && req.method !== "HEAD" ? {body:Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex:"half"} : {}),
    });
    const response = await handler(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) {
      const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
      res.on("close", () => stream.destroy());
      stream.on("error", () => res.destroy()).pipe(res);
    }
    else res.end();
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
server.listen(port, "0.0.0.0", () => console.log("Loomy API ready on port", port));
const shutdown = async () => {
  server.close();
  await provider.close();
  await client.dispose();
  await registry.shutdown();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
