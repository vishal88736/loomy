/** Complete OAuth at the configured public origin, never a caller-controlled host. */
import { verifyCognitoIdToken } from "@loomy/contracts/auth";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  authMode,
  cognitoConfig,
  cognitoIdCookie,
  cognitoRefreshCookie,
  oauthStateCookie,
  oauthVerifierCookie,
  publicOrigin,
} from "@/lib/supabase/gate";

export async function GET(request: Request) {
  const mode = authMode();
  if (mode !== "oauth" && mode !== "cognito") return new Response("Not found", { status: 404 });
  const origin = publicOrigin();
  const url = new URL(request.url);
  const code = url.searchParams.get("code");

  if (mode === "cognito") {
    const config = cognitoConfig();
    const state = url.searchParams.get("state");
    const store = await cookies();
    const expectedState = store.get(oauthStateCookie)?.value;
    const verifier = store.get(oauthVerifierCookie)?.value;
    const fail = () => {
      const response = NextResponse.redirect(new URL("/sign-in?error=google", origin));
      response.cookies.delete({ name: oauthStateCookie, path: "/auth/callback" });
      response.cookies.delete({ name: oauthVerifierCookie, path: "/auth/callback" });
      return response;
    };
    if (!config?.googleEnabled || !config.domain || !code || !state || !expectedState || state !== expectedState || !verifier) {
      return fail();
    }
    try {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        code,
        redirect_uri: new URL("/auth/callback", origin).href,
        code_verifier: verifier,
      });
      const tokenRes = await fetch(`https://${config.domain}/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(8_000),
      });
      if (!tokenRes.ok) return fail();
      const tokens = await tokenRes.json() as { id_token?: string; refresh_token?: string; expires_in?: number };
      if (!tokens.id_token || !await verifyCognitoIdToken(tokens.id_token, config)) return fail();
      const secure = origin.protocol === "https:";
      const response = NextResponse.redirect(new URL("/bots", origin));
      response.cookies.delete({ name: oauthStateCookie, path: "/auth/callback" });
      response.cookies.delete({ name: oauthVerifierCookie, path: "/auth/callback" });
      response.cookies.set(cognitoIdCookie, tokens.id_token, {
        httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: tokens.expires_in ?? 3600,
      });
      if (tokens.refresh_token) {
        response.cookies.set(cognitoRefreshCookie, tokens.refresh_token, {
          httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 30 * 24 * 3600,
        });
      }
      return response;
    } catch {
      return fail();
    }
  }

  if (code) {
    try {
      const supabase = await createClient();
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      if (!error) return NextResponse.redirect(new URL("/bots", origin));
    } catch { /* Do not expose provider details. */ }
  }
  return NextResponse.redirect(new URL("/sign-in?error=google", origin));
}
