import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPublicAssets } from "./check-public-assets.mjs";
import { validateEnv } from "./validate-env.mjs";

const fixture = {
  LOOMY_AUTH_MODE: "fixture", LOOMY_PUBLIC_ORIGIN: "http://localhost:3000",
  LOOMY_API_ORIGIN: "http://api:3001", LOOMY_MODEL_PROVIDER: "fixture",
  LOOMY_BROWSER_PROVIDER: "local", LOOMY_TOOL_PROVIDER: "fixture",
};

test("fixture requires no secrets", () => {
  assert.deepEqual(validateEnv(fixture, "api"), []);
  assert.deepEqual(validateEnv(fixture, "web"), []);
});

test("public build permits client IDs and publishable keys but rejects credentials without printing them", t => {
  const root = mkdtempSync(join(tmpdir(), "loomy-public-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "bundle.js");
  const key = "synthetic-only/with+symbols=";
  const env = { GOOGLE_OAUTH_CLIENT_SECRET: key, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_public", LOOMY_COGNITO_CLIENT_ID: "public-client-id" };
  writeFileSync(file, "public-client-id sb_publishable_public");
  assert.equal(checkPublicAssets([root], env), 1);
  for (const exposed of [key, encodeURIComponent(key), Buffer.from(key).toString("base64"), "ghp_" + "x".repeat(36), "apiKey='" + "a".repeat(30) + "'"]) {
    writeFileSync(file, exposed);
    assert.throws(() => checkPublicAssets([root], env), error =>
      error.message.includes("Possible credential") && !error.message.includes(exposed) && !error.message.includes(file));
  }
});

test("public fixture origin fails closed", () => {
  assert.match(validateEnv({...fixture, LOOMY_PUBLIC_ORIGIN: "https://example.com"}, "api").join(), /loopback/);
});

test("OAuth refuses insecure origins and fixture tools", () => {
  const problems = validateEnv({...fixture, LOOMY_AUTH_MODE: "oauth"}, "api").join();
  assert.match(problems, /HTTPS origin/);
  assert.match(problems, /live model/);
  assert.match(problems, /RIVET_TOKEN is required/);
  assert.match(problems, /NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is required/);
});

test("configuration errors never echo credentials", () => {
  const problems = validateEnv({...fixture, RIVET_ENDPOINT: "http://user:private-value@rivet:6420"}, "api").join();
  assert.match(problems, /RIVET_ENDPOINT/);
  assert.doesNotMatch(problems, /private-value/);
});

test("password test configuration is scoped to valid production fingerprints", () => {
  const account = `${"a".repeat(64)}:${"b".repeat(64)}`;
  assert.match(validateEnv({ ...fixture, LOOMY_PASSWORD_TEST_ACCOUNT: account }, "web").join(), /Password testing requires/);
  const production = {
    ...fixture, LOOMY_AUTH_MODE: "oauth", LOOMY_PUBLIC_ORIGIN: "https://example.com",
    NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "test-key",
  };
  assert.deepEqual(validateEnv({ ...production, LOOMY_PASSWORD_TEST_ACCOUNT: account }, "web"), []);
  assert.match(validateEnv({ ...production, LOOMY_PASSWORD_TEST_ACCOUNT: "not-a-fingerprint" }, "web").join(), /Password testing requires/);
});

test("AWS-only cognito and bedrock mode validates without Supabase or Composio", () => {
  const awsOnly = {
    LOOMY_AUTH_MODE: "cognito",
    LOOMY_PUBLIC_ORIGIN: "https://d123.cloudfront.net",
    LOOMY_API_ORIGIN: "http://api:3001",
    AWS_REGION: "ap-south-1",
    LOOMY_COGNITO_USER_POOL_ID: "ap-south-1_abc123",
    LOOMY_COGNITO_CLIENT_ID: "client-id",
    LOOMY_MODEL_PROVIDER: "bedrock",
    LOOMY_BROWSER_PROVIDER: "agentcore",
    LOOMY_AGENTCORE_BROWSER_IDENTIFIER: "browser-1",
    LOOMY_ARTIFACTS_BUCKET: "bucket-1",
    LOOMY_ARTIFACTS_PREFIX: "loomy/artifacts/",
    LOOMY_TOOL_PROVIDER: "none",
    RIVET_ENDPOINT: "http://rivet:6420",
    RIVET_TOKEN: "token-1",
  };
  assert.deepEqual(validateEnv(awsOnly, "api"), []);
  assert.deepEqual(validateEnv(awsOnly, "web"), []);
  assert.match(validateEnv({ ...awsOnly, LOOMY_GOOGLE_AUTH_ENABLED: "true" }, "web").join(), /LOOMY_COGNITO_DOMAIN/);
  assert.match(validateEnv({ ...awsOnly, LOOMY_WEEKLY_TOKEN_LIMIT: "abc" }, "api").join(), /LOOMY_WEEKLY_TOKEN_LIMIT/);
  assert.deepEqual(validateEnv({ ...awsOnly, LOOMY_WEEKLY_TOKEN_LIMIT: "0", LOOMY_DEFAULT_FREE_TOKENS: "25000" }, "api"), []);
});

test("direct Google grants require a complete HTTPS configuration and a 32-byte key", () => {
  const partial = { ...fixture, GOOGLE_OAUTH_CLIENT_ID: "example" };
  assert.match(validateEnv(partial, "api").join(), /GOOGLE_OAUTH_CLIENT_SECRET/);
  const full = {...partial, LOOMY_PUBLIC_ORIGIN:"https://localhost", GOOGLE_OAUTH_CLIENT_SECRET:"test",
    GOOGLE_OAUTH_TOKEN_KEY:Buffer.alloc(32).toString("base64")};
  assert.deepEqual(validateEnv(full, "api"), []);
  assert.match(validateEnv({...full,GOOGLE_OAUTH_TOKEN_KEY:"bad"}, "api").join(), /32 random bytes/);
});
