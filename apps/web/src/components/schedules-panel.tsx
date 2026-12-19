"use client";
/** Right-hand schedule panel. Schedule edits happen through chat. */
import { useEffect, useState, type ReactNode } from "react";
import { CircleCheckIcon, CircleIcon, XIcon } from "lucide-react";
import { type ApiClient, botPath, patch, message } from "@/lib/api";
import type { Bot, Schedule } from "@/lib/contracts";
import { BotPortrait } from "./loomy-art";
import { BotAvatar } from "./bot-avatar";
import { describeSchedule, describeTimeZone } from "@loomy/contracts/schedule";
import { defaultAvatar } from "@loomy/contracts/avatar";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

export function SchedulesPanel({ api, bot, onClose, children }: { api: ApiClient; bot: Bot; onClose: () => void; children?: ReactNode }) {
  const [rows, setRows] = useState<Schedule[]>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<string>();
  const path = `${botPath(bot.id)}/schedules`;
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const data = await api.json<Schedule[]>(path, { signal: controller.signal });
        if (!controller.signal.aborted) setRows(data);
      } catch (cause) { if (!controller.signal.aborted) setError(message(cause)); }
    }
    void load();
    const interval = setInterval(() => { if (!pending) void load(); }, 4000);
    return () => { controller.abort(); clearInterval(interval); };
  }, [api, path, pending]);
  async function toggle(row: Schedule, enabled: boolean) {
    setPending(row.id); setError(undefined);
    try {
      const updated = await api.json<Schedule>(`${path}/${encodeURIComponent(row.id)}`, patch({ enabled }));
      setRows((current) => current?.map((item) => item.id === row.id ? updated : item));
    } catch (cause) { setError(message(cause)); }
    finally { setPending(undefined); }
  }
  return <aside aria-label="Schedules" className="fixed inset-0 z-30 flex w-full shrink-0 flex-col overflow-y-auto bg-background pb-[env(safe-area-inset-bottom)] max-md:motion-safe:animate-[show-details_180ms_ease-out] md:absolute md:left-auto md:max-w-80 md:border-l md:border-border/50 md:shadow-xl lg:static lg:shadow-none">
    <div className="relative flex shrink-0 flex-col items-center px-5 pt-10 pb-6">
      <Button aria-label="Close schedules" size="icon-lg" autoFocus className="absolute top-3 right-3 z-10 size-11 rounded-full" variant="ghost" onClick={onClose}><XIcon /></Button>
      <BotPortrait><BotAvatar avatar={bot.avatar ?? defaultAvatar} size={88} /></BotPortrait>
      <p className="max-w-full truncate text-lg font-semibold tracking-tight">{bot.name}</p>
    </div>
    <h2 className="px-5 py-1 font-semibold">Schedules</h2>
    <p className="px-5 pb-4 text-sm text-muted-foreground">Ask your bot in chat to create or edit schedules.</p>
    {error && <p role="alert" className="px-4 text-sm text-destructive">{error}</p>}
    <div className="px-1">
      {rows === undefined && !error && <p className="p-4 text-sm text-muted-foreground">Loading…</p>}
      {rows?.length === 0 && <p className="mx-4 mb-5 rounded-2xl bg-muted p-4 text-center text-sm text-muted-foreground">No schedules</p>}
      <ul>{rows?.map((row) => <li key={row.id} className="mx-3 mb-4 flex items-start gap-2 rounded-2xl border px-3 py-4">
        {row.enabled ? <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-emerald-600" /> : <CircleIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
        <div className="min-w-0 flex-1"><p className="break-words text-sm font-medium">{row.prompt}</p>
          <p className="mt-1 text-xs text-muted-foreground">{!row.enabled && "Paused · "}{describeSchedule(row.cron)} · {describeTimeZone(row.timezone)}</p>
          <p className="mt-1 text-xs text-muted-foreground">Next run: {formatWhen(row.nextRunAt, row.timezone)}</p>
          <p className="mt-1 text-xs text-muted-foreground">Last result: {row.lastRunId ? <a href={`#run-${row.lastRunId}`} className="underline">View run</a> : "None yet"}</p>
        </div>
        <Switch aria-label={`${row.enabled ? "Disable" : "Enable"} ${row.prompt}`} checked={row.enabled} disabled={pending !== undefined} onCheckedChange={(checked) => void toggle(row, checked)} />
      </li>)}</ul>
      {children}
    </div>
  </aside>;
}

/** Display scheduled instants in the schedule’s own timezone. */
function formatWhen(iso: string | undefined, timeZone: string) {
  if (!iso) return "None";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "None";
  try { return new Intl.DateTimeFormat(undefined, { timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date); } catch { return "None"; }
}
