"use server";
/** Server actions restrict password, Cognito, Google OAuth (PKCE), or fixture login to their configured mode. */
import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { passwordTestAccount, passwordTestEmailHash, supabaseOwnerId } from "@loomy/contracts/auth";
import { createClient } from "@/lib/supabase/server";
import {
  authMode,
  cognitoConfig,
  cognitoIdCookie,
  cognitoRefreshCookie,
  fixtureAccount,
  fixtureCookie,
  oauthStateCookie,
  oauthVerifierCookie,
  publicOrigin,
  supabaseConfig,
} from "@/lib/supabase/gate";
export type SignInState = { error: string };
export async function signInWithPassword(_previous: SignInState, data: FormData): Promise<SignInState> {
  const mode = authMode();
  const email = data.get("email"), password = data.get("password");
  if (typeof email !== "string" || !email.trim() || typeof password !== "string" || !password) {
    return { error: "Enter an email and a password." };
  }
  if (mode === "cognito") {
    const config = cognitoConfig();
    if (!config || config.googleEnabled) return { error: "Password sign-in is disabled." };
    try {
      const response = await fetch(`https://cognito-idp.${config.region}.amazonaws.com/`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-amz-json-1.1",
          "X-Amz-Target": "AWSCognitoIdentityProviderService.InitiateAuth",
        },
        body: JSON.stringify({
          AuthFlow: "USER_PASSWORD_AUTH",
          ClientId: config.clientId,
          AuthParameters: { USERNAME: email.trim(), PASSWORD: password },
        }),
        signal: AbortSignal.timeout(8_000),
      });
      const payload = await response.json().catch(() => ({})) as {
        ChallengeName?: string;
        AuthenticationResult?: { IdToken?: string; RefreshToken?: string; ExpiresIn?: number };
      };
      if (payload.ChallengeName === "NEW_PASSWORD_REQUIRED") {
        return { error: "Set a permanent password for this account first." };
      }
      const idToken = payload.AuthenticationResult?.IdToken;
      if (!response.ok || !idToken) return { error: "That email and password did not sign in." };
      const secure = publicOrigin().protocol === "https:";
      const store = await cookies();
      store.set(cognitoIdCookie, idToken, {
        httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: payload.AuthenticationResult?.ExpiresIn ?? 3600,
      });
      if (payload.AuthenticationResult?.RefreshToken) {
        store.set(cognitoRefreshCookie, payload.AuthenticationResult.RefreshToken, {
          httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 30 * 24 * 3600,
        });
      }
    } catch {
      return { error: "Sign-in is not available." };
    }
    redirect("/bots");
  }
  const testAccount = mode === "oauth" ? passwordTestAccount(process.env.LOOMY_PASSWORD_TEST_ACCOUNT) : null;
  if (mode !== "development" && !testAccount) return { error: "Password sign-in is disabled." };
  if (testAccount && passwordTestEmailHash(email) !== testAccount.emailHash) {
    return { error: "That email and password did not sign in." };
  }
  try {
    const config = supabaseConfig();
    if (!config) return { error: "Sign-in is not available." };
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (error) return { error: "That email and password did not sign in." };
    if (testAccount && (!data.user || supabaseOwnerId(new URL("/auth/v1", config.url).toString(), data.user.id) !== testAccount.ownerId)) {
      await supabase.auth.signOut({ scope: "local" });
      return { error: "That email and password did not sign in." };
    }
  } catch {
    return { error: "Sign-in is not available." };
  }
  redirect("/bots");
}
export async function signInWithGoogle() {
  const mode = authMode();
  if (mode === "cognito") {
    const config = cognitoConfig();
    if (!config?.googleEnabled || !config.domain) redirect("/sign-in?error=google");
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const secure = publicOrigin().protocol === "https:";
    const store = await cookies();
    store.set(oauthStateCookie, state, { httpOnly: true, sameSite: "lax", secure, path: "/auth/callback", maxAge: 600 });
    store.set(oauthVerifierCookie, verifier, { httpOnly: true, sameSite: "lax", secure, path: "/auth/callback", maxAge: 600 });
    const authorize = new URL(`https://${config.domain}/oauth2/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", config.clientId);
    authorize.searchParams.set("identity_provider", "Google");
    authorize.searchParams.set("redirect_uri", new URL("/auth/callback", publicOrigin()).href);
    authorize.searchParams.set("scope", "openid email profile");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    redirect(authorize.href);
  }
  if (mode !== "oauth") redirect("/sign-in");
  let destination: string | null = null;
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: new URL("/auth/callback", publicOrigin()).href },
    });
    if (!error) destination = data.url;
  } catch { /* Redirect to a generic configuration error below. */ }
  redirect(destination ?? "/sign-in?error=google");
}
export async function signInFixture(data: FormData) {
  const user = data.get("user");
  if (typeof user !== "string" || !fixtureAccount(user)) redirect("/sign-in");
  (await cookies()).set(fixtureCookie, user, { httpOnly: true, sameSite: "lax", secure: publicOrigin().protocol === "https:", path: "/" });
  redirect("/bots");
}
export async function signOut() {
  const mode = authMode();
  if (mode === "fixture") (await cookies()).delete(fixtureCookie);
  else if (mode === "cognito") {
    const store = await cookies();
    store.delete(cognitoIdCookie);
    store.delete(cognitoRefreshCookie);
    const config = cognitoConfig();
    if (config?.googleEnabled && config.domain) {
      const logout = new URL(`https://${config.domain}/logout`);
      logout.searchParams.set("client_id", config.clientId);
      logout.searchParams.set("logout_uri", new URL("/", publicOrigin()).href);
      redirect(logout.href);
    }
  } else {
    try { const supabase = await createClient(); await supabase.auth.signOut({ scope: "local" }); }
    catch { /* Login screen will handle unavailable provider. */ }
  }
  redirect("/");
}
