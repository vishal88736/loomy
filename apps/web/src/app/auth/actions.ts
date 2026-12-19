"use server";
/** Server actions restrict password or fixture login to their configured mode. */
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { passwordTestAccount, passwordTestEmailHash, supabaseOwnerId } from "@loomy/contracts/auth";
import { createClient } from "@/lib/supabase/server";
import { authMode, fixtureAccount, fixtureCookie, publicOrigin, supabaseConfig } from "@/lib/supabase/gate";
export type SignInState = { error: string };
export async function signInWithPassword(_previous: SignInState, data: FormData): Promise<SignInState> {
  const mode = authMode();
  const testAccount = mode === "oauth" ? passwordTestAccount(process.env.LOOMY_PASSWORD_TEST_ACCOUNT) : null;
  if (mode !== "development" && !testAccount) return { error: "Password sign-in is disabled." };
  const email = data.get("email"), password = data.get("password");
  if (typeof email !== "string" || !email.trim() || typeof password !== "string" || !password) {
    return { error: "Enter an email and a password." };
  }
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
  if (authMode() !== "oauth") redirect("/sign-in");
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
  if (authMode() === "fixture") (await cookies()).delete(fixtureCookie);
  else {
    try { const supabase = await createClient(); await supabase.auth.signOut({ scope: "local" }); }
    catch { /* Login screen will handle unavailable provider. */ }
  }
  redirect("/");
}
