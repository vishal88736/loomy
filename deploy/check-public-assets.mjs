/** Reject private credentials in the files served to browsers. Never print matching bytes or paths. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const patterns = {
  "private key": /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/,
  "OAuth client secret": /\bGOCSPX-[\w-]{24,}/,
  "Google API key": /\bAIza[\w-]{35}\b/,
  "AWS access key": /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  "GitHub token": /\b(?:gh[pousr]_[\w]{35,}|github_pat_[\w]{50,})/,
  "Slack token": /\bxox[baprs]-[A-Za-z0-9-]{15,}/,
  "provider credential": /\b(?:sk-|tvly-|sb_secret_|ntn_)[\w-]{24,}/,
  "bearer token": /\bBearer\s+[\w.-]{32,}/i,
  "embedded credential": /\b[\w-]*(?:api[_-]?key|client[_-]?secret|private[_-]?key|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*["'][\w.+/-]{20,}={0,2}["']/i,
};

/** Only compare available server values. Never supply production secrets to a web build for this check. */
export function checkPublicAssets(roots, env = {}) {
  const privateKey = /(?:_API_KEY|_CLIENT_SECRET|_PRIVATE_KEY|_TOKEN_KEY|_DEV_PASS|_PASSWORD_TEST_ACCOUNT|^RIVET_TOKEN|^AWS_SECRET_ACCESS_KEY|^AWS_SESSION_TOKEN)$/;
  const needles = new Set();
  for (const [key, value] of Object.entries(env)) {
    if (!privateKey.test(key) || !value || value.length < 8) continue;
    needles.add(value);
    needles.add(encodeURIComponent(value));
    needles.add(JSON.stringify(value).slice(1, -1));
    needles.add(Buffer.from(value).toString("base64"));
    needles.add(Buffer.from(value).toString("base64url"));
  }
  const issues = new Set();
  let files = 0;
  for (const root of roots) {
    for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const text = readFileSync(join(file.parentPath, file.name), "utf8");
      files++;
      for (const needle of needles) if (text.includes(needle)) issues.add("server credential");
      for (const [label, pattern] of Object.entries(patterns)) if (pattern.test(text)) issues.add(label);
    }
  }
  if (!files) throw new Error("No public web assets were checked.");
  if (issues.size) throw new Error("Possible credential in public web assets (" + [...issues].join(", ") + ").");
  return files;
}

if (import.meta.main) {
  const files = checkPublicAssets(["apps/web/.next/static", "apps/web/public"], process.env);
  console.log("Checked " + files + " public web assets for credentials.");
}
