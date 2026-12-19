"use client";
/** Account-wide app connections, shared by all bots. */
import { useEffect, useRef, useState } from "react";
import type { Connection } from "@loomy/contracts";
import { Inbox, Mail, LayoutGrid, XIcon } from "lucide-react";
import { useSwipeable } from "react-swipeable";
import { useWebHaptics } from "web-haptics/react";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "./ui/dialog";
import { type ApiClient, message, post } from "@/lib/api";
import { Button } from "./ui/button";

function secureConnectLink(link?: string) {
  if (!link) return undefined;
  try { const url = new URL(link); return url.protocol === "https:" ? url.href : undefined; } catch { return undefined; }
}
type Props = { api: ApiClient; fixture: boolean };

export function ConnectionPanel(props: Props) {
  const [open, setOpen] = useState(false);
  const { trigger } = useWebHaptics();
  function changeOpen(next: boolean) {
    void trigger("light");
    setOpen(next);
  }
  return <Dialog open={open} onOpenChange={changeOpen}>
    <DialogTrigger asChild>
      <Button aria-label="Connections" title="Connections" size="icon-lg" variant="outline" className="size-11 gap-2 rounded-full md:h-10 md:w-auto md:px-4"><LayoutGrid className="size-[18px]" /><span className="hidden md:inline">Apps</span></Button>
    </DialogTrigger>
    <DialogContent showCloseButton={false} className="overflow-hidden rounded-3xl p-0 max-md:top-auto max-md:bottom-0 sm:max-w-none max-md:max-w-none max-md:motion-safe:data-[state=open]:animate-[show-apps_180ms_ease-out] max-md:motion-safe:data-[state=closed]:animate-[hide-apps_150ms_ease-in] max-md:translate-y-0 max-md:rounded-b-none md:max-w-lg">
      <AppList {...props} onClose={() => changeOpen(false)} />
    </DialogContent>
  </Dialog>;
}

function AppList({ api, fixture, onClose }: Props & { onClose: () => void }) {
  const list = useRef<HTMLDivElement>(null);
  const atTop = useRef(false);
  const swipe = useSwipeable({
    delta: 64,
    swipeDuration: 700,
    onTouchStartOrOnMouseDown: () => { atTop.current = !list.current?.scrollTop; },
    onSwipedDown: ({ absX, absY }) => {
      if (atTop.current && absY > absX * 2) onClose();
    },
  });
  const [rows, setRows] = useState<Connection[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<{ subject: string; body: string }[]>();
  useEffect(() => {
    const controller = new AbortController();
    void api.json<Connection[]>("/connections", { signal: controller.signal }).then(setRows, (cause) => { if (!controller.signal.aborted) setError(message(cause)); });
    return () => controller.abort();
  }, [api]);
  async function connect() {
    setBusy(true); setError(undefined);
    try {
      const connected = await api.json<Connection>("/connections/connect", post());
      setRows([connected]);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  async function refresh() {
    setBusy(true); setError(undefined);
    try { setRows(await api.json<Connection[]>("/connections")); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  async function disconnect(connection: Connection) {
    setBusy(true); setError(undefined); setMessages(undefined);
    try {
      const disconnected = await api.json<Connection>(`/connections/${encodeURIComponent(connection.id)}/revoke`, post());
      setRows([disconnected]);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  async function read(connection: Connection) {
    setBusy(true); setError(undefined); setMessages(undefined);
    try { const response = await api.json<{ messages: { subject: string; body: string }[] }>(`/connections/${encodeURIComponent(connection.id)}/read`); setMessages(response.messages); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  const connection = rows?.[0];
  const demo = connection ? connection.app === "fixture-inbox" : fixture;
  const name = demo ? "Demo inbox" : "Gmail";
  const link = secureConnectLink(connection?.connectLink);
  const connected = connection?.status === "connected";

  return <section {...swipe} className="flex max-h-[88dvh] min-w-0 flex-col pb-[max(1.5rem,env(safe-area-inset-bottom))]">
    <header className="touch-none px-5 pt-3 md:pt-5">
      <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-muted-foreground/35 md:hidden" />
      <div className="flex items-center gap-2 sm:gap-3">
        <DialogClose asChild>
          <Button aria-label="Close connections" size="icon-lg" variant="outline" className="size-10 rounded-full"><XIcon className="size-5" /></Button>
        </DialogClose>
        <DialogTitle>Connect apps</DialogTitle>
        {rows && <span className="ml-auto shrink-0 rounded-full bg-muted px-2.5 py-2 text-xs font-medium">{connected ? 1 : 0} connected</span>}
      </div>
      <DialogDescription className="mt-4">All your bots can use apps connected to your account.</DialogDescription>
    </header>
    <div ref={list} className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-5 pt-5">
      {!rows && !error && <p role="status">Loading apps…</p>}
      {rows && <div className="flex flex-wrap items-center gap-3">
        <div className="flex size-11 items-center justify-center rounded-xl bg-muted">
          {demo ? <Inbox className="size-6 text-blue-500" /> : <Mail className="size-6 text-red-500" />}
        </div>
        <div className="min-w-28 flex-1">
          <h3 className="font-medium">{name}{connection && <span className="text-xs text-muted-foreground"> · {connection.status}</span>}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{demo ? "Try reading sample messages and drafting replies." : "Read messages and draft emails for approval."}</p>
        </div>
        {(!connection || connection.status === "revoked") &&
          <Button aria-label={demo ? "Connect demo inbox" : "Connect Gmail"} className="h-10 rounded-full px-4" disabled={busy} onClick={connect}>Connect</Button>}
        {connection?.status === "pending" && <>
          {link && <Button asChild className="h-10 rounded-full px-4"><a href={link} target="_blank" rel="noopener noreferrer">Authorize Gmail</a></Button>}
          <Button variant="outline" className="rounded-full" disabled={busy} onClick={refresh}>Check connection</Button>
        </>}
        {connected && <>
          <Button variant="secondary" className="h-10 rounded-full px-4" disabled={busy} onClick={() => void read(connection)}>Read inbox</Button>
          {!demo && <Button variant="ghost" disabled={busy} onClick={() => void disconnect(connection)}>Disconnect</Button>}
        </>}
      </div>}
      {messages?.length === 0 && <p>No messages</p>}
      {messages?.map((item, index) => <div key={index} className="rounded-lg bg-muted p-3 wrap-anywhere"><p className="font-medium">{item.subject}</p><p className="text-xs text-muted-foreground whitespace-pre-wrap">{item.body}</p></div>)}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!rows && error && <Button onClick={refresh} disabled={busy}>Retry</Button>}
    </div>
  </section>;
}
