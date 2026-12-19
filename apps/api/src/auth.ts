import { cognitoOwnerId, productionSessionAllowed, readCookie, supabaseOwnerId, verifyCognitoIdToken } from "@loomy/contracts/auth";

export const cognitoIdCookie = "loomy-cognito-id";

export type VerifiedIdentity = {
  ownerId: string;
  sub: string;
  email?: string;
  name?: string;
  picture?: string;
  provider: "fixture" | "cognito" | "google" | "supabase";
};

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

/** Verify credentials and return stable owner identity + claims for user registry sync. */
export async function verifyIdentity(header: string | null, env = process.env, cookieHeader?: string | null): Promise<VerifiedIdentity | null> {
  const bearer = /^Bearer ([^\s]+)$/i.exec(header ?? "")?.[1];
  if (env.LOOMY_AUTH_MODE === "fixture") {
    if (!bearer || !["fixture-alice", "fixture-bob"].includes(bearer)) return null;
    return { ownerId: bearer, sub: bearer, email: `${bearer}@example.local`, provider: "fixture" };
  }
  if (env.LOOMY_AUTH_MODE === "cognito") {
    const region = env.AWS_REGION?.trim();
    const userPoolId = env.LOOMY_COGNITO_USER_POOL_ID?.trim();
    const clientId = env.LOOMY_COGNITO_CLIENT_ID?.trim();
    if (!region || !userPoolId || !clientId) throw new Error("Cognito authentication is not configured");
    const token = bearer ?? readCookie(cookieHeader, cognitoIdCookie);
    if (!token) return null;
    const claims = await verifyCognitoIdToken(token, { region, userPoolId, clientId });
    if (!claims) return null;
    return {
      ownerId: cognitoOwnerId(claims.issuer, claims.sub),
      sub: claims.sub,
      email: claims.email,
      name: claims.name,
      picture: claims.picture,
      provider: claims.provider,
    };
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
  const user = await response.json() as { id?: unknown; email?: unknown; user_metadata?: { full_name?: unknown; name?: unknown } };
  if (typeof user.id !== "string" || !user.id) return null;
  const owner = supabaseOwnerId(issuer, user.id);
  if (env.LOOMY_AUTH_MODE !== "development" &&
    !productionSessionAllowed(authenticationMethods(bearer), owner, env.LOOMY_PASSWORD_TEST_ACCOUNT)) return null;
  const name = typeof user.user_metadata?.full_name === "string" ? user.user_metadata.full_name
    : typeof user.user_metadata?.name === "string" ? user.user_metadata.name : undefined;
  return {
    ownerId: owner,
    sub: user.id,
    email: typeof user.email === "string" ? user.email : undefined,
    name,
    provider: "supabase",
  };
}

/** Authenticate with fixture tokens, Cognito ID tokens (cookie or bearer), or Supabase. */
export async function verifyOwner(header: string | null, env = process.env, cookieHeader?: string | null): Promise<string | null> {
  return (await verifyIdentity(header, env, cookieHeader))?.ownerId ?? null;
}
