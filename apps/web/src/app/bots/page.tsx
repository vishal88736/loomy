import { BotShell } from "@/components/bot-shell";
import { currentAccount } from "@/lib/supabase/server";
import { connection } from "next/server";
import { redirect } from "next/navigation";

/** The bot list and individual conversations share the same session guard and shell. */
export default async function BotsPage() {
  await connection();
  const session = await currentAccount();
  if (!session) redirect("/sign-in");
  return <BotShell key={session.account.id} {...session} />;
}
