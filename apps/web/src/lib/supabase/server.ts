/** Sessions are bound to cookies. Pages verify claims before rendering user content. */
import { createServerClient } from "@supabase/ssr";
import { productionSessionAllowed, supabaseOwnerId, verifyCognitoIdToken } from "@loomy/contracts/auth";
import { cookies } from "next/headers";
import {
  authMode,
  cognitoConfig,
  cognitoIdCookie,
  fixtureAccount,
  fixtureCookie,
  supabaseConfig,
  type Account,
  type ClientAuth,
} from "./gate";

export async function createClient() {
  const config = supabaseConfig();
  if (config === null) throw new Error("Supabase is not configured.");
  const cookieStore = await cookies();
  return createServerClient(config.url, config.key, {
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll(values) {
        try {
          for (const { name, value, options } of values) cookieStore.set(name, value, options);
        } catch {
          // Server components are read-only. The proxy refreshes cookies.
        }
      },
    },
  });
}
export async function currentAccount(): Promise<{ account: Account; clientAuth: ClientAuth } | null> {
  const mode = authMode();
  if (mode === "fixture") {
    const account = fixtureAccount((await cookies()).get(fixtureCookie)?.value);
    return account ? { account, clientAuth: { mode: "fixture", token: `fixture-${account.id}` } } : null;
  }
  if (mode === "cognito") {
    const config = cognitoConfig();
    if (!config) return null;
    try {
      const token = (await cookies()).get(cognitoIdCookie)?.value;
      if (!token) return null;
      const claims = await verifyCognitoIdToken(token, config);
      if (!claims) return null;
      return {
        account: { id: claims.sub, name: claims.name, label: claims.email ?? "My account" },
        clientAuth: { mode: "cognito" },
      };
    } catch {
      return null;
    }
  }
  const config = supabaseConfig();
  if (!config) return null;
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.getClaims();
    if (error || typeof data?.claims.sub !== "string") return null;
    const issuer = new URL("/auth/v1", config.url).toString();
    if (mode === "oauth" &&
      !productionSessionAllowed(data.claims.amr, supabaseOwnerId(issuer, data.claims.sub), process.env.LOOMY_PASSWORD_TEST_ACCOUNT)) return null;
    const name = data.claims.user_metadata?.full_name ?? data.claims.user_metadata?.name;
    const account = { id: data.claims.sub, name: typeof name === "string" ? name : undefined, label: typeof data.claims.email === "string" ? data.claims.email : "My account" };
    return { account, clientAuth: { mode: "supabase", config } };
  } catch {
    return null;
  }
}
