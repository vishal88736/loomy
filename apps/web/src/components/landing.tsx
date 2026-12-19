"use client";
/** Keep each sign-in method behind its configured auth mode. */
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { useActionState } from "react";
import { signInFixture, signInWithGoogle, signInWithPassword } from "@/app/auth/actions";
import type { AuthMode } from "@/lib/supabase/gate";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ThemeToggle } from "./theme-toggle";
import Image from "next/image";
import { Landscape } from "./loomy-art";

export function SignIn({ mode, notice, passwordTestEnabled, googleEnabled = false }: { mode: AuthMode; notice?: string; passwordTestEnabled: boolean; googleEnabled?: boolean }) {
  return <main className="flex min-h-svh flex-col items-center justify-center px-4 py-16">
    <Link href="/" className="absolute top-4 left-4 flex min-h-11 items-center gap-2 px-2 text-sm hover:underline"><ArrowLeft size={16} /> Back home</Link>
    <div className="absolute top-4 right-4"><ThemeToggle /></div>
    <div className="flex w-full max-w-sm flex-col items-center">
      <div aria-hidden className="flex items-end justify-center gap-2">
        <Image unoptimized src="/mascots/loomy-wink.png" alt="" width={72} height={74} className="size-[72px] object-contain" />
        <span className="loomy-mark size-28 bg-[url('/loomy.svg')] bg-contain bg-no-repeat" />
        <Image unoptimized src="/mascots/loomy-cheer.png" alt="" width={72} height={74} className="size-[72px] object-contain" />
      </div>
      <h1 className="greeting mt-5">Loomy</h1>
      <p className="mt-3 text-center text-[15px] text-muted-foreground">Your personal assistant. Here, even when you’re away.</p>
      {notice && <p role="alert" className="mt-4 text-sm text-destructive">{notice}</p>}
      {(mode === "oauth" || (mode === "cognito" && googleEnabled)) && <form className="mt-8 w-full" action={signInWithGoogle}><Button type="submit" variant="outline" className="h-11 w-full rounded-full">Sign in with Google</Button></form>}
      {(mode === "development" || (mode === "cognito" && !googleEnabled) || passwordTestEnabled) && <PasswordSignIn />}
      {mode === "fixture" && <form action={signInFixture} className="mt-8 grid w-full gap-3">
        <p className="text-center text-xs text-muted-foreground">Demo mode · local test accounts</p>
        <Button name="user" value="alice" type="submit" className="h-11 rounded-full">Continue as Alice</Button>
        <Button name="user" value="bob" type="submit" className="h-11 rounded-full" variant="outline">Continue as Bob</Button>
      </form>}
    </div>
    <Landscape className="landing-art fixed inset-x-0 bottom-0 mx-auto w-full max-w-lg" />
  </main>;
}
function PasswordSignIn() {
  const [state, action, pending] = useActionState(signInWithPassword, { error: "" });
  return <form action={action} className="mt-8 grid w-full gap-3">
    <label className="text-sm text-muted-foreground" htmlFor="email">Email</label>
    <Input id="email" name="email" type="email" autoComplete="username" required />
    <label className="text-sm text-muted-foreground" htmlFor="password">Password</label>
    <Input id="password" name="password" type="password" autoComplete="current-password" required />
    {state.error && <p className="text-sm text-destructive" role="alert">{state.error}</p>}
    <Button type="submit" disabled={pending}>{pending ? "Signing in…" : "Sign in"}</Button>
  </form>;
}
