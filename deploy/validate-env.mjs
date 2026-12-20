/** Validate service configuration without printing credential values. */
export function validateEnv(env, service) {
  const problems = [];
  const read = (key) => env[key]?.trim();
  const require = (...keys) => {
    for (const key of keys) if (!read(key)) problems.push(`${key} is required`);
  };
  const choice = (key, ...allowed) => {
    if (!allowed.includes(read(key))) problems.push(`${key} must be one of: ${allowed.join(", ")}`);
  };
  const url = (key, httpsOnly = false) => {
    try {
      const parsed = new URL(read(key));
      if (!["http:", "https:"].includes(parsed.protocol) ||
          (httpsOnly && parsed.protocol !== "https:") ||
          parsed.username || parsed.password || parsed.search || parsed.hash ||
          parsed.pathname !== "/") throw new Error();
      return parsed;
    } catch {
      problems.push(`${key} must be an HTTP${httpsOnly ? "S" : "(S)"} origin without credentials`);
    }
  };

  if (service !== "api" && service !== "web") return ["Service must be api or web"];
  choice("LOOMY_AUTH_MODE", "fixture", "development", "oauth", "cognito");
  const mode = read("LOOMY_AUTH_MODE");
  const fixture = mode === "fixture";
  const oauth = mode === "oauth";
  const cognito = mode === "cognito";
  const passwordAccount = read("LOOMY_PASSWORD_TEST_ACCOUNT");
  if (passwordAccount && (!oauth || !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(passwordAccount))) {
    problems.push("Password testing requires OAuth mode and a valid LOOMY_PASSWORD_TEST_ACCOUNT");
  }
  const origin = url("LOOMY_PUBLIC_ORIGIN", oauth || cognito);
  if (fixture && origin && !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) {
    problems.push("Fixture authentication must use a loopback origin");
  }
  if (cognito) {
    require("AWS_REGION", "LOOMY_COGNITO_USER_POOL_ID", "LOOMY_COGNITO_CLIENT_ID");
    if (read("LOOMY_GOOGLE_AUTH_ENABLED") === "true") require("LOOMY_COGNITO_DOMAIN");
  } else if (!fixture) {
    url("NEXT_PUBLIC_SUPABASE_URL", oauth);
    require("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
  }
  if (service === "web") {
    url("LOOMY_API_ORIGIN");
  } else {
    choice("LOOMY_MODEL_PROVIDER", "fixture", "sarvam", "bedrock");
    choice("LOOMY_BROWSER_PROVIDER", "local", "agentcore");
    choice("LOOMY_TOOL_PROVIDER", "fixture", "composio", "none");
    const weekly = read("LOOMY_WEEKLY_TOKEN_LIMIT");
    if (weekly && weekly !== "unlimited" && !/^\d+$/.test(weekly)) {
      problems.push("LOOMY_WEEKLY_TOKEN_LIMIT must be a non-negative integer or unlimited");
    }
    const freeTokens = read("LOOMY_DEFAULT_FREE_TOKENS");
    if (freeTokens && !/^\d+$/.test(freeTokens)) {
      problems.push("LOOMY_DEFAULT_FREE_TOKENS must be a non-negative integer");
    }
    if (read("LOOMY_MODEL_PROVIDER") === "sarvam") require("SARVAM_API_KEY");
    if (read("LOOMY_MODEL_PROVIDER") === "bedrock") require("AWS_REGION");
    if (read("LOOMY_TOOL_PROVIDER") === "composio") require("COMPOSIO_API_KEY");
    const google = ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_TOKEN_KEY"];
    if (google.some(key => read(key))) {
      require(...google);
      if (origin?.protocol !== "https:") problems.push("Direct Google OAuth requires an HTTPS public origin");
      if (!/^[a-zA-Z0-9+/]{43}=$/.test(read("GOOGLE_OAUTH_TOKEN_KEY") ?? "")) {
        problems.push("GOOGLE_OAUTH_TOKEN_KEY must encode 32 random bytes as base64");
      }
    }
    if (read("LOOMY_BROWSER_PROVIDER") === "agentcore") {
      require("AWS_REGION", "LOOMY_AGENTCORE_BROWSER_IDENTIFIER", "LOOMY_ARTIFACTS_BUCKET", "LOOMY_ARTIFACTS_PREFIX");
    }
    if (oauth && (read("LOOMY_MODEL_PROVIDER") === "fixture" ||
      read("LOOMY_BROWSER_PROVIDER") !== "agentcore" ||
      read("LOOMY_TOOL_PROVIDER") === "fixture")) {
      problems.push("Production OAuth requires live model, browser, and tool providers");
    }
    if (cognito && (read("LOOMY_MODEL_PROVIDER") === "fixture" ||
      read("LOOMY_BROWSER_PROVIDER") !== "agentcore" ||
      read("LOOMY_TOOL_PROVIDER") === "fixture")) {
      problems.push("Production Cognito mode requires live model, browser, and tool configuration");
    }
    if (oauth || cognito || read("RIVET_ENDPOINT") || read("RIVET_TOKEN")) {
      url("RIVET_ENDPOINT");
      require("RIVET_TOKEN");
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const problems = validateEnv(process.env, process.argv[2]);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  }
}
