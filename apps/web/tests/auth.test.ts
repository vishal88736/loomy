import assert from "node:assert/strict";
import { test } from "node:test";
import { authMode, fixtureAccount, publicOrigin } from "../src/lib/supabase/gate";
test("fixture identities are never accepted in oauth/development modes", () => {
  const old = process.env.LOOMY_AUTH_MODE;
  try {
    for (const mode of ["oauth", "development", undefined]) {
      if (mode) process.env.LOOMY_AUTH_MODE = mode; else delete process.env.LOOMY_AUTH_MODE;
      assert.notEqual(authMode(), "fixture");
      assert.equal(fixtureAccount("alice"), null);
    }
    process.env.LOOMY_AUTH_MODE = "fixture";
    assert.equal(fixtureAccount("alice")?.id, "alice");
    assert.equal(fixtureAccount("someone-else"), null);
  } finally { if (old === undefined) delete process.env.LOOMY_AUTH_MODE; else process.env.LOOMY_AUTH_MODE = old; }
});
test("OAuth callback uses configured origin", () => {
  const old = process.env.LOOMY_PUBLIC_ORIGIN;
  try { process.env.LOOMY_PUBLIC_ORIGIN = "https://example.test"; assert.equal(publicOrigin().origin, "https://example.test"); }
  finally { if (old === undefined) delete process.env.LOOMY_PUBLIC_ORIGIN; else process.env.LOOMY_PUBLIC_ORIGIN = old; }
});
