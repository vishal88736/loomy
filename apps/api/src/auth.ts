import { cognitoOwnerId, productionSessionAllowed, readCookie, supabaseOwnerId, verifyCognitoIdToken } from "@loomy/contracts/auth";

export const cognitoIdCookie = "loomy-cognito-id";

/** Read the authentication method only after Supabase has verified the bearer token. */
function authenticationMethods(token: string): unknown {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { amr?: unknown } | null;
    return claims?.amr;
  } catch {
    return undefined;
  }
}

/** Authenticate with fixture tokens, Cognito ID tokens (cookie or bearer), or Supabase. */
export async function verifyOwner(header: string | null, env = process.env, cookieHeader?: string | null): Promise<string | null> {
  const bearer = /^Bearer ([^\s]+)$/i.exec(header ?? "")?.[1];
  if (env.LOOMY_AUTH_MODE === "fixture") {
    return bearer && ["fixture-alice", "fixture-bob"].includes(bearer) ? bearer : null;
  }
  if (env.LOOMY_AUTH_MODE === "cognito") {
    const region = env.AWS_REGION?.trim();
    const userPoolId = env.LOOMY_COGNITO_USER_POOL_ID?.trim();
    const clientId = env.LOOMY_COGNITO_CLIENT_ID?.trim();
    if (!region || !userPoolId || !clientId) throw new Error("Cognito authentication is not configured");
    const token = bearer ?? readCookie(cookieHeader, cognitoIdCookie);
    if (!token) return null;
    const claims = await verifyCognitoIdToken(token, { region, userPoolId, clientId });
    return claims ? cognitoOwnerId(claims.issuer, claims.sub) : null;
  }
  if (!bearer) return null;
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error("Supabase authentication is not configured");
  const issuer = new URL("/auth/v1", url).toString();
  const response = await fetch(issuer + "/user", {
    headers: { Authorization: "Bearer " + bearer, apikey: key },
    signal: AbortSignal.timeout(8_000),
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error("Authentication service unavailable");
  const user = await response.json() as { id?: unknown };
  if (typeof user.id !== "string" || !user.id) return null;
  const owner = supabaseOwnerId(issuer, user.id);
  if (env.LOOMY_AUTH_MODE !== "development" &&
    !productionSessionAllowed(authenticationMethods(bearer), owner, env.LOOMY_PASSWORD_TEST_ACCOUNT)) return null;
  return owner;
}
