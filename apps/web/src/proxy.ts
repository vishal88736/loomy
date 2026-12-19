/** Refresh auth cookies for sign-in and chat. The public homepage needs no session. */
import { createServerClient } from "@supabase/ssr";
import { verifyCognitoIdToken } from "@loomy/contracts/auth";
import { type NextRequest, NextResponse } from "next/server";
import {
  authMode,
  cognitoConfig,
  cognitoIdCookie,
  cognitoRefreshCookie,
  publicOrigin,
  supabaseConfig,
} from "@/lib/supabase/gate";

async function refreshCognito(request: NextRequest) {
  const response = NextResponse.next({ request });
  const config = cognitoConfig();
  if (!config) return response;
  const currentId = request.cookies.get(cognitoIdCookie)?.value;
  if (currentId) {
    try {
      const claims = await verifyCognitoIdToken(currentId, config);
      if (claims && claims.exp > Math.floor(Date.now() / 1000) + 60) return response;
    } catch { /* Attempt refresh below. */ }
  }
  const refreshToken = request.cookies.get(cognitoRefreshCookie)?.value;
  if (!refreshToken) return response;
  try {
    const res = await fetch(`https://cognito-idp.${config.region}.amazonaws.com/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "AWSCognitoIdentityProviderService.InitiateAuth",
      },
      body: JSON.stringify({
        AuthFlow: "REFRESH_TOKEN_AUTH",
        ClientId: config.clientId,
        AuthParameters: { REFRESH_TOKEN: refreshToken },
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return response;
    const data = await res.json() as { AuthenticationResult?: { IdToken?: string; ExpiresIn?: number } };
    const idToken = data.AuthenticationResult?.IdToken;
    if (!idToken) return response;
    request.cookies.set(cognitoIdCookie, idToken);
    const updated = NextResponse.next({ request });
    updated.cookies.set(cognitoIdCookie, idToken, {
      httpOnly: true,
      sameSite: "lax",
      secure: publicOrigin().protocol === "https:",
      path: "/",
      maxAge: data.AuthenticationResult?.ExpiresIn ?? 3600,
    });
    return updated;
  } catch {
    return response;
  }
}

export async function proxy(request: NextRequest) {
  const mode = authMode();
  if (mode === "fixture") return NextResponse.next({ request });
  if (mode === "cognito") return refreshCognito(request);
  let response = NextResponse.next({ request });
  const config = supabaseConfig();
  if (!config) return response;
  const supabase = createServerClient(config.url, config.key, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll(values, headers) {
        for (const { name, value } of values) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of values) response.cookies.set(name, value, options);
        for (const [key, value] of Object.entries(headers || {})) response.headers.set(key, value);
      },
    },
  });
  try { await supabase.auth.getClaims(); } catch { /* Pages handle signed-out state. */ }
  return response;
}
export const config = { matcher: ["/sign-in", "/bots/:path*"] };
