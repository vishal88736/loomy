import { redirect } from "next/navigation";
import { SignIn } from "@/components/landing";
import { authMode, cognitoConfig } from "@/lib/supabase/gate";
import { currentAccount } from "@/lib/supabase/server";
import { passwordTestAccount } from "@loomy/contracts/auth";
import { connection } from "next/server";

/** Show only the credential options enabled for this deployment. */
export default async function SignInPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  await connection();
  const session = await currentAccount();
  if (session) redirect("/bots");
  const { error } = await searchParams;
  const mode = authMode();
  const googleEnabled = mode === "cognito" && Boolean(cognitoConfig()?.googleEnabled);
  return <SignIn
    mode={mode}
    googleEnabled={googleEnabled}
    passwordTestEnabled={mode === "oauth" && !!passwordTestAccount(process.env.LOOMY_PASSWORD_TEST_ACCOUNT)}
    notice={error === "google" ? "Sign-in did not finish." : undefined}
  />;
}
