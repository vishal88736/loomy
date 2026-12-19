/** Complete OAuth at the configured public origin, never a caller-controlled host. */
import { createClient } from "@/lib/supabase/server";
import { authMode, publicOrigin } from "@/lib/supabase/gate";
import { NextResponse } from "next/server";
export async function GET(request: Request) {
  if (authMode() !== "oauth") return new Response("Not found", { status: 404 });
  const origin = publicOrigin();
  const code = new URL(request.url).searchParams.get("code");
  if (code) {
    try {
      const supabase = await createClient();
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      if (!error) return NextResponse.redirect(new URL("/bots", origin));
    } catch { /* Do not expose provider details. */ }
  }
  return NextResponse.redirect(new URL("/sign-in?error=google", origin));
}
