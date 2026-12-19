import { defineConfig } from "@playwright/test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const storage = mkdtempSync(join(tmpdir(), "loomy-e2e-"));
const chromium = process.env.LOOMY_CHROMIUM_PATH ?? (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
const env = {
  LOOMY_AUTH_MODE: "fixture",
  LOOMY_MODEL_PROVIDER: "fixture",
  LOOMY_BROWSER_PROVIDER: "local",
  LOOMY_TOOL_PROVIDER: "fixture",
  LOOMY_PUBLIC_ORIGIN: "http://127.0.0.1:3010",
};
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:3010",
    browserName: "chromium",
    // Keep software rendering out of unrelated checks. Motion tests opt in where needed.
    reducedMotion: "reduce",
    launchOptions: { executablePath: chromium },
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: "pnpm --filter @loomy/api start",
      cwd: "../..",
      url: "http://127.0.0.1:3001/health",
      timeout: 60_000,
      reuseExistingServer: false,
      env: { ...env, LOOMY_API_PORT: "3001", LOOMY_FIXTURE_STEP_MS: "1000", RIVETKIT_STORAGE_PATH: join(storage, "rivet"), LOOMY_PROVIDER_DATA_DIR: join(storage, "providers"), ...(chromium ? { LOOMY_CHROMIUM_PATH: chromium } : {}) },
    },
    {
      command: "node node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3010",
      url: "http://127.0.0.1:3010/api/health",
      timeout: 60_000,
      reuseExistingServer: false,
      env,
    },
  ],
});
