/** Refresh auth cookies for sign-in and chat. The public homepage needs no session. */
import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";
import { authMode, supabaseConfig } from "@/lib/supabase/gate";
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  const config = supabaseConfig();
  if (!config || authMode() === "fixture") return response;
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
