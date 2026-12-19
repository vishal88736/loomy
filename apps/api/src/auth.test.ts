import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, expect, test } from "vitest";
import { verifyOwner } from "./auth.js";

let server: Server;
let env: NodeJS.ProcessEnv;
const tokenWithMethod = (method: string) => `header.${Buffer.from(JSON.stringify({amr:[{method}]})).toString("base64url")}.signature`;
const oauthToken = tokenWithMethod("oauth");
const passwordToken = tokenWithMethod("password");
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url !== "/auth/v1/user" || req.headers.apikey !== "test-publishable-key") {
      res.writeHead(404).end();
      return;
    }
    const token = req.headers.authorization;
    const subject = ["alice-token", "alice-refreshed-token", oauthToken, passwordToken].some(value => token === `Bearer ${value}`)
      ? "alice-subject" : token === "Bearer bob-token" ? "bob-subject" : undefined;
    if (!subject) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: subject }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Invalid test endpoint");
  env = {
    LOOMY_AUTH_MODE: "development",
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${address.port}`,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
  };
});

test("production rejects password sessions from the same Supabase project", async () => {
  const production = { ...env, LOOMY_AUTH_MODE: "oauth" };
  expect(await verifyOwner(`Bearer ${oauthToken}`, production)).toBe(await verifyOwner(`Bearer ${passwordToken}`, env));
  expect(await verifyOwner(`Bearer ${passwordToken}`, production)).toBeNull();
  expect(await verifyOwner("Bearer alice-token", production)).toBeNull();
});

test("production password testing permits only the configured verified owner", async () => {
  const owner = await verifyOwner(`Bearer ${passwordToken}`, env);
  const production = { ...env, LOOMY_AUTH_MODE: "oauth",
    LOOMY_PASSWORD_TEST_ACCOUNT: `${owner}:${"1".repeat(64)}` };
  expect(await verifyOwner(`Bearer ${passwordToken}`, production)).toBe(owner);
  expect(await verifyOwner("Bearer alice-token", production)).toBeNull();
  expect(await verifyOwner(`Bearer ${passwordToken}`, { ...production,
    LOOMY_PASSWORD_TEST_ACCOUNT: `${"2".repeat(64)}:${"1".repeat(64)}` })).toBeNull();
});
afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

test("verified Supabase subject maps to the same owner across refreshed tokens", async () => {
  const first = await verifyOwner("Bearer alice-token", env);
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(await verifyOwner("Bearer alice-refreshed-token", env)).toBe(first);
  expect(await verifyOwner("Bearer bob-token", env)).not.toBe(first);
});

test("fixture identity is rejected outside fixture mode and malformed tokens are denied", async () => {
  expect(await verifyOwner("Bearer fixture-alice", env)).toBeNull();
  expect(await verifyOwner("Bearer fixture-alice", { ...env, LOOMY_AUTH_MODE: "oauth" })).toBeNull();
  expect(await verifyOwner("Bearer invalid-token", env)).toBeNull();
  expect(await verifyOwner("invalid-token", env)).toBeNull();
  expect(await verifyOwner(null, env)).toBeNull();
});
