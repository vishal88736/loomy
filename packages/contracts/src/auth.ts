import { createHash, createPublicKey, verify as cryptoVerify, type JsonWebKey } from "node:crypto";

/** Bind Loomy ownership to a subject verified by the configured identity issuer. */
export function supabaseOwnerId(issuer: string, subject: string): string {
  return sha256(JSON.stringify([issuer, subject]));
}

/** Stable owner ID derived from the verified Cognito issuer and subject. */
export function cognitoOwnerId(issuer: string, subject: string): string {
  return sha256(JSON.stringify([issuer, subject]));
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Compare the normalized login identifier without storing it in production configuration. */
export function passwordTestEmailHash(email: string): string {
  return sha256(email.trim().toLowerCase());
}

/** Parse the exact owner and email fingerprints permitted for password testing. */
export function passwordTestAccount(value: string | undefined) {
  const match = /^([a-f0-9]{64}):([a-f0-9]{64})$/.exec(value ?? "");
  return match ? { ownerId: match[1]!, emailHash: match[2]! } : null;
}

/** Evaluate the method claim only for a token the application has already verified. */
export function productionSessionAllowed(amr: unknown, ownerId: string, passwordAccount: string | undefined): boolean {
  if (!Array.isArray(amr)) return false;
  const methods = amr.flatMap((entry: unknown) =>
    typeof entry === "object" && entry !== null && "method" in entry ? [entry.method] : [],
  );
  return methods.includes("oauth") ||
    (methods.includes("password") && passwordTestAccount(passwordAccount)?.ownerId === ownerId);
}

/** Read a single named cookie value from an HTTP Cookie header. */
export function readCookie(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

export type CognitoSettings = { region: string; userPoolId: string; clientId: string };
export type VerifiedCognitoClaims = {
  issuer: string;
  sub: string;
  email?: string;
  name?: string;
  picture?: string;
  provider: "google" | "cognito";
  exp: number;
};

const jwksCache = new Map<string, { keys: (JsonWebKey & { kid?: string })[]; expiresAt: number }>();

async function cognitoJwks(issuer: string, forceRefresh = false) {
  const cached = jwksCache.get(issuer);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.keys;
  const response = await fetch(`${issuer}/.well-known/jwks.json`, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error("Unable to load Cognito signing keys");
  const body = await response.json() as { keys?: (JsonWebKey & { kid?: string })[] };
  if (!Array.isArray(body.keys)) throw new Error("Invalid Cognito JWKS response");
  jwksCache.set(issuer, { keys: body.keys, expiresAt: Date.now() + 3_600_000 });
  return body.keys;
}

/** Verify a Cognito RS256 ID token against the pool's public JWKS using Node crypto. */
export async function verifyCognitoIdToken(token: string, config: CognitoSettings): Promise<VerifiedCognitoClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [rawHeader, rawPayload, rawSignature] = parts;
  let header: { alg?: unknown; kid?: unknown };
  let payload: {
    iss?: unknown; aud?: unknown; token_use?: unknown; sub?: unknown;
    exp?: unknown; nbf?: unknown; email?: unknown; name?: unknown;
    picture?: unknown; identities?: unknown;
  };
  try {
    header = JSON.parse(Buffer.from(rawHeader, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(rawPayload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null;
  const issuer = `https://cognito-idp.${config.region}.amazonaws.com/${config.userPoolId}`;
  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== issuer || payload.aud !== config.clientId || payload.token_use !== "id" ||
      typeof payload.sub !== "string" || !payload.sub ||
      typeof payload.exp !== "number" || payload.exp <= now ||
      (typeof payload.nbf === "number" && payload.nbf > now + 30)) {
    return null;
  }
  let keys = await cognitoJwks(issuer);
  let jwk = keys.find(entry => entry.kid === header.kid);
  if (!jwk) {
    keys = await cognitoJwks(issuer, true);
    jwk = keys.find(entry => entry.kid === header.kid);
  }
  if (!jwk) return null;
  try {
    const publicKey = createPublicKey({ key: jwk, format: "jwk" });
    const valid = cryptoVerify("RSA-SHA256", Buffer.from(`${rawHeader}.${rawPayload}`), publicKey, Buffer.from(rawSignature, "base64url"));
    if (!valid) return null;
  } catch {
    return null;
  }
  const hasGoogle = Array.isArray(payload.identities) && payload.identities.some(
    (entry: unknown) => typeof entry === "object" && entry !== null &&
      "providerName" in entry && String((entry as { providerName?: unknown }).providerName).toLowerCase() === "google",
  );
  return {
    issuer,
    sub: payload.sub,
    email: typeof payload.email === "string" ? payload.email : undefined,
    name: typeof payload.name === "string" ? payload.name : undefined,
    picture: typeof payload.picture === "string" ? payload.picture : undefined,
    provider: hasGoogle ? "google" : "cognito",
    exp: payload.exp,
  };
}
