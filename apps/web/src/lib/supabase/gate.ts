/** The auth mode is server-selected. Fixture users exist only in explicit fixture mode. */
export type AuthMode = "development" | "oauth" | "fixture";
export type SupabaseConfig = { url: string; key: string };
export type Account = { id: string; name?: string; label: string };
export type ClientAuth = { mode: "fixture"; token: string } | { mode: "supabase"; config: SupabaseConfig };
export const fixtureCookie = "loomy-fixture-user";
export function authMode(): AuthMode {
  const mode = process.env.LOOMY_AUTH_MODE;
  if (mode === "development" || mode === "fixture") return mode;
  return "oauth";
}
export function supabaseConfig(): SupabaseConfig | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
  return url && key ? { url, key } : null;
}
export function fixtureAccount(user: string | undefined): Account | null {
  if (authMode() !== "fixture") return null;
  if (user === "alice" || user === "bob") return { id: user, label: user === "alice" ? "Alice (demo)" : "Bob (demo)" };
  return null;
}
export function publicOrigin(): URL {
  const configured = process.env.LOOMY_PUBLIC_ORIGIN;
  if (!configured && authMode() === "oauth") throw new Error("LOOMY_PUBLIC_ORIGIN is required for OAuth.");
  return new URL(configured || "http://localhost:3000");
}
