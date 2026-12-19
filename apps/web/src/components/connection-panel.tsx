"use client";
/** Account-wide app connections and capability catalog, shared by all bots. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import type { AppId, CatalogEntry, Connection } from "@loomy/contracts";
import {
  Calendar, CheckSquare, FileText, GitBranch, Inbox, LayoutGrid, Mail,
  MessageSquare, Presentation, Search, Table2, Users, Video, XIcon, Image as ImageIcon,
  FolderOpen, ClipboardList,
} from "lucide-react";
import { useSwipeable } from "react-swipeable";
import { useWebHaptics } from "web-haptics/react";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "./ui/dialog";
import { type ApiClient, message, post } from "@/lib/api";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { PhotosPickerPanel } from "./photos-picker";

const bundledIcons = new Set(["gmail", "googledrive", "googlesheets", "googlecalendar", "slack", "notion", "figma", "linear"]);

function secureConnectLink(link?: string) {
  if (!link) return undefined;
  try {
    const url = new URL(link);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

function AppGlyph({ appId, icon }: { appId: AppId; icon: string }) {
  if (bundledIcons.has(icon)) {
    return <Image unoptimized src={`/art/apps/${icon}.svg`} width={24} height={24} alt="" className="size-6" />;
  }
  const icons: Partial<Record<AppId, typeof Mail>> = {
    "fixture-inbox": Inbox,
    "google-docs": FileText,
    "google-slides": Presentation,
    "google-drive": FolderOpen,
    "google-sheets": Table2,
    "google-calendar": Calendar,
    "google-meet": Video,
    "google-photos": ImageIcon,
    "google-tasks": CheckSquare,
    "google-contacts": Users,
    "google-forms": ClipboardList,
    "google-chat": MessageSquare,
    github: GitBranch,
  };
  const Icon = icons[appId] ?? Mail;
  return <Icon className="size-5 text-foreground/80" />;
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
    <DialogContent showCloseButton={false} className="overflow-hidden rounded-3xl p-0 max-md:top-auto max-md:bottom-0 sm:max-w-none max-md:max-w-none max-md:motion-safe:data-[state=open]:animate-[show-apps_180ms_ease-out] max-md:motion-safe:data-[state=closed]:animate-[hide-apps_150ms_ease-in] max-md:translate-y-0 max-md:rounded-b-none md:max-w-xl">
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
  const [entries, setEntries] = useState<CatalogEntry[]>();
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string>();
  const [busyKey, setBusyKey] = useState<string>();
  const [messages, setMessages] = useState<{ subject: string; body: string }[]>();

  const loadCatalog = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await api.json<CatalogEntry[]>("/catalog", { signal });
      if (!signal?.aborted) {
        setEntries(next);
        setError(undefined);
      }
    } catch (cause) {
      if (!signal?.aborted) setError(message(cause));
    }
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    const fetchCatalog = (signal?: AbortSignal) =>
      api.json<CatalogEntry[]>("/catalog", { signal }).then(
        (next) => { if (!signal?.aborted) { setEntries(next); setError(undefined); } },
        (cause) => { if (!signal?.aborted) setError(message(cause)); },
      );
    void fetchCatalog(controller.signal);
    const refreshOnReturn = () => {
      if (document.visibilityState === "visible") void fetchCatalog();
    };
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      controller.abort();
      window.removeEventListener("focus", refreshOnReturn);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [api]);

  async function connect(app: CatalogEntry) {
    setBusyKey(app.id);
    setError(undefined);
    try {
      await api.json<Connection>("/connections/connect", post({ app: app.id }));
      await loadCatalog();
    } catch (cause) { setError(message(cause)); }
    finally { setBusyKey(undefined); }
  }

  async function disconnect(connection: Connection) {
    setBusyKey(connection.id);
    setError(undefined);
    setMessages(undefined);
    try {
      await api.json<Connection>(`/connections/${encodeURIComponent(connection.id)}/revoke`, post());
      await loadCatalog();
    } catch (cause) { setError(message(cause)); }
    finally { setBusyKey(undefined); }
  }

  async function read(connection: Connection) {
    setBusyKey(connection.id);
    setError(undefined);
    setMessages(undefined);
    try {
      const response = await api.json<{ messages: { subject: string; body: string }[] }>(`/connections/${encodeURIComponent(connection.id)}/read`);
      setMessages(response.messages);
    } catch (cause) { setError(message(cause)); }
    finally { setBusyKey(undefined); }
  }

  const connectedCount = useMemo(
    () => (entries ?? []).reduce((sum, entry) => sum + entry.connections.filter((c) => c.status === "connected").length, 0),
    [entries],
  );
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return entries ?? [];
    return (entries ?? []).filter((entry) =>
      entry.displayName.toLowerCase().includes(term) ||
      entry.description.toLowerCase().includes(term) ||
      entry.capabilities.some((cap) => cap.label.toLowerCase().includes(term)),
    );
  }, [entries, query]);

  return <section {...swipe} className="flex max-h-[88dvh] min-w-0 flex-col pb-[max(1.5rem,env(safe-area-inset-bottom))]">
    <header className="touch-none px-5 pt-3 md:pt-5">
      <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-muted-foreground/35 md:hidden" />
      <div className="flex items-center gap-2 sm:gap-3">
        <DialogClose asChild>
          <Button aria-label="Close connections" size="icon-lg" variant="outline" className="size-10 rounded-full"><XIcon className="size-5" /></Button>
        </DialogClose>
        <DialogTitle>Connect apps</DialogTitle>
        {entries && <span className="ml-auto shrink-0 rounded-full bg-muted px-2.5 py-2 text-xs font-medium">{connectedCount} connected</span>}
      </div>
      <DialogDescription className="mt-3">All your bots can use apps connected to your account. Writes always require your approval.</DialogDescription>
      <div className="relative mt-3">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          aria-label="Search apps"
          placeholder="Search apps and capabilities…"
          className="pl-9"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
    </header>
    <div ref={list} className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-5 pt-4">
      {!entries && !error && <p role="status" className="text-sm text-muted-foreground">Loading apps…</p>}
      {entries && filtered.length === 0 && <p className="text-sm text-muted-foreground">No matching apps.</p>}
      {filtered.map((app) => {
        const accounts = app.connections;
        const primary = accounts.find((item) => item.status === "connected") ?? accounts.find((item) => item.status === "pending") ?? accounts.at(-1);
        const link = secureConnectLink(primary?.connectLink);
        const connectLabel = app.id === "fixture-inbox" ? "Connect demo inbox" : `Connect ${app.displayName}`;
        const busy = busyKey === app.id || (primary ? busyKey === primary.id : false);
        return <div key={app.id} data-app-id={app.id} className="rounded-2xl border p-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted">
              <AppGlyph appId={app.id} icon={app.icon} />
            </div>
            <div className="min-w-36 flex-1">
              <h3 className="text-sm font-medium">
                {app.displayName}{primary && <span className="text-xs text-muted-foreground"> · {primary.status}</span>}
              </h3>
              <p className="mt-0.5 text-xs text-muted-foreground">{app.description}</p>
              {!app.enabled && app.disabledReason && <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">{app.disabledReason}</p>}
              {app.enabled && app.limitations && <p className="mt-1 text-[11px] text-muted-foreground">{app.limitations}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {app.enabled && (!primary || primary.status === "revoked") && (
                <Button aria-label={connectLabel} className="h-9 rounded-full px-4" disabled={busy} onClick={() => void connect(app)}>
                  {primary?.status === "revoked" ? "Reconnect" : "Connect"}
                </Button>
              )}
              {app.enabled && primary?.status === "pending" && <>
                {link && <Button asChild className="h-9 rounded-full px-4"><a href={link} target="_blank" rel="noopener noreferrer">Authorize {app.displayName}</a></Button>}
                <Button variant="outline" className="h-9 rounded-full" disabled={busy} onClick={() => void loadCatalog()}>Check connection</Button>
              </>}
              {app.enabled && primary?.status === "connected" && <>
                {(app.id === "fixture-inbox" || app.id === "gmail") && (
                  <Button variant="secondary" className="h-9 rounded-full px-4" disabled={busy} onClick={() => void read(primary)}>Read inbox</Button>
                )}
                <Button variant="ghost" className="h-9" disabled={busy} onClick={() => void disconnect(primary)}>Disconnect</Button>
              </>}
            </div>
          </div>
          {app.enabled && app.id === "google-photos" && primary?.status === "connected" && (
            <PhotosPickerPanel key={primary.id} api={api} connectionId={primary.id} fixture={fixture} />
          )}
          {accounts.length > 1 && <ul className="mt-2 space-y-1 border-t pt-2 text-xs text-muted-foreground">
            {accounts.map((account) => <li key={account.id} className="flex items-center justify-between gap-2">
              <span>{account.label ?? account.id.slice(0, 8)} · {account.status}</span>
              {account.status !== "revoked" && (
                <Button variant="ghost" size="xs" disabled={busyKey === account.id} onClick={() => void disconnect(account)}>Disconnect</Button>
              )}
            </li>)}
          </ul>}
        </div>;
      })}
      {messages?.length === 0 && <p className="text-sm text-muted-foreground">No messages</p>}
      {messages?.map((item, index) => <div key={index} className="rounded-lg bg-muted p-3 wrap-anywhere"><p className="text-sm font-medium">{item.subject}</p><p className="whitespace-pre-wrap text-xs text-muted-foreground">{item.body}</p></div>)}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {error && <Button variant="outline" onClick={() => void loadCatalog()} disabled={busyKey !== undefined}>Retry</Button>}
    </div>
  </section>;
}
