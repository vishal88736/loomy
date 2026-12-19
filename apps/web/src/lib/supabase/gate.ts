/** The auth mode is server-selected. Fixture users exist only in explicit fixture mode. */
export type AuthMode = "development" | "oauth" | "cognito" | "fixture";
export type SupabaseConfig = { url: string; key: string };
export type CognitoConfig = {
  region: string;
  userPoolId: string;
  clientId: string;
  domain?: string;
  googleEnabled: boolean;
};
export type Account = { id: string; name?: string; label: string };
export type ClientAuth =
  | { mode: "fixture"; token: string }
  | { mode: "cognito" }
  | { mode: "supabase"; config: SupabaseConfig };
export const fixtureCookie = "loomy-fixture-user";
export const cognitoIdCookie = "loomy-cognito-id";
export const cognitoRefreshCookie = "loomy-cognito-refresh";
export const oauthStateCookie = "loomy-oauth-state";
export const oauthVerifierCookie = "loomy-oauth-verifier";
export function authMode(): AuthMode {
  const mode = process.env.LOOMY_AUTH_MODE;
  if (mode === "development" || mode === "fixture" || mode === "cognito") return mode;
  return "oauth";
}
export function supabaseConfig(): SupabaseConfig | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
  return url && key ? { url, key } : null;
}
export function cognitoConfig(): CognitoConfig | null {
  const region = process.env.AWS_REGION?.trim();
  const userPoolId = process.env.LOOMY_COGNITO_USER_POOL_ID?.trim();
  const clientId = process.env.LOOMY_COGNITO_CLIENT_ID?.trim();
  const domain = process.env.LOOMY_COGNITO_DOMAIN?.trim() || undefined;
  const googleEnabled = process.env.LOOMY_GOOGLE_AUTH_ENABLED === "true" && Boolean(domain);
  return region && userPoolId && clientId ? { region, userPoolId, clientId, domain, googleEnabled } : null;
}
export function fixtureAccount(user: string | undefined): Account | null {
  if (authMode() !== "fixture") return null;
  if (user === "alice" || user === "bob") return { id: user, label: user === "alice" ? "Alice (demo)" : "Bob (demo)" };
  return null;
}
export function publicOrigin(): URL {
  const configured = process.env.LOOMY_PUBLIC_ORIGIN;
  if (!configured && (authMode() === "oauth" || authMode() === "cognito")) {
    throw new Error("LOOMY_PUBLIC_ORIGIN is required in production.");
  }
  return new URL(configured || "http://localhost:3000");
}
