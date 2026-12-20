"use client";
/** Inline visual node workflow card rendered from persisted run events. */
import { useMemo, useState } from "react";
import Image from "next/image";
import { AlertTriangle, CheckCircle2, Clock, Link2, List, Network, Pause, Play, Plus, Save, Trash2, ZoomIn, ZoomOut } from "lucide-react";
import type { AppId, Connection, Run, StepStatus, WorkflowEdge, WorkflowNode, WorkflowSnapshot } from "@loomy/contracts";
import { APP_BY_ID, CAPABILITY_BY_ID, REAL_APPS, appConnectionStatus, isCapabilityId } from "@loomy/contracts/apps";
import { formatSheetRowValues, validateWorkflowGraph, portsForNode, operationFields, isIssueTrigger, parseSheetRowValues } from "@loomy/contracts/workflow";
import { describeSchedule } from "@loomy/contracts/schedule";
import { type ApiClient, botPath, message, patch, post } from "@/lib/api";
import { useWorkflowRemoval } from "@/lib/use-chat-history";
import { useAppCatalog } from "@/lib/use-app-catalog";
import { DeleteConfirmation } from "./delete-confirmation";
import { PhotosPickerPanel } from "./photos-picker";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

const appSvg = new Set<string>(["gmail", "google-drive", "google-sheets", "google-calendar", "slack", "notion"]);
const svgName: Partial<Record<AppId, string>> = {
  gmail: "gmail",
  "google-drive": "googledrive",
  "google-sheets": "googlesheets",
  "google-calendar": "googlecalendar",
  slack: "slack",
  notion: "notion",
};

const NODE_W = 126;
const NODE_H = 54;

const statusLabel: Record<StepStatus, string> = {
  pending: "pending",
  running: "running",
  waiting_approval: "awaiting approval",
  completed: "done",
  failed: "failed",
  denied: "denied",
  stale: "stale",
  uncertain: "uncertain",
  skipped: "skipped",
};

function computePositions(nodes: WorkflowNode[], edges: WorkflowEdge[], order: string[]): Map<string, { x: number; y: number }> {
  const result = new Map<string, { x: number; y: number }>();
  const allPositioned = nodes.length > 0 && nodes.every((n) => n.position && Number.isFinite(n.position.x) && Number.isFinite(n.position.y));
  if (allPositioned) {
    const coords = new Set(nodes.map((n) => `${n.position!.x}:${n.position!.y}`));
    if (coords.size === nodes.length) {
      for (const n of nodes) result.set(n.id, n.position!);
      return result;
    }
  }
  const depth = new Map<string, number>();
  const incoming = new Map<string, string[]>();
  for (const node of nodes) {
    depth.set(node.id, 0);
    incoming.set(node.id, []);
  }
  for (const edge of edges) incoming.get(edge.to)?.push(edge.from);
  for (const id of order) {
    const parents = incoming.get(id) ?? [];
    depth.set(id, parents.reduce((max, parent) => Math.max(max, (depth.get(parent) ?? 0) + 1), 0));
  }
  const layers = new Map<number, string[]>();
  for (const id of order) {
    const col = depth.get(id) ?? 0;
    const list = layers.get(col) ?? [];
    list.push(id);
    layers.set(col, list);
  }
  const maxLayer = Math.max(1, ...[...layers.values()].map((list) => list.length));
  const midY = Math.max(96, ((maxLayer - 1) * 86) / 2 + 24);
  for (const [col, ids] of layers.entries()) {
    const startY = Math.max(24, Math.round(midY - ((ids.length - 1) * 86) / 2));
    ids.forEach((id, row) => result.set(id, { x: 16 + col * 168, y: startY + row * 86 }));
  }
  return result;
}

function fieldLabel(field: string, app?: AppId): string {
  switch (field) {
    case "repo": return "GitHub repository";
    case "pageId": return "Notion page ID";
    case "blockId": return "Notion block ID";
    case "channel": return "Slack channel";
    case "threadTs": return "Thread timestamp";
    case "spaceId": return "Meeting space ID";
    case "spaceName":
    case "space": return "Google Chat space ID";
    case "documentId": return "Document ID";
    case "spreadsheetId": return "Spreadsheet ID";
    case "presentationId": return "Presentation ID";
    case "formId": return "Form ID";
    case "sessionId": return "Photos Picker session ID";
    case "taskListId": return "Task list ID";
    case "to": return "To (recipient)";
    case "query": return app === "google-drive" ? "Drive query" : "Query";
    default: return field.replace(/([A-Z])/g, " $1").replace(/^./, (ch) => ch.toUpperCase());
  }
}

export function WorkflowCard({ api, botId, initial, fixture, onRunStarted }: {
  api: ApiClient;
  botId: string;
  fixture: boolean;
  initial: WorkflowSnapshot;
  onRunStarted?: (run: Run) => void;
}) {
  const [snap, setSnap] = useState<WorkflowSnapshot>(initial);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const removal = useWorkflowRemoval(botId, initial.workflow.id);
  const [nodes, setNodes] = useState<WorkflowNode[]>(initial.version.nodes);
  const [edges, setEdges] = useState<WorkflowEdge[]>(initial.version.edges);
  const [selectedId, setSelectedId] = useState<string>(initial.version.nodes[0]?.id ?? "");
  const [zoom, setZoom] = useState(1);
  const [view, setView] = useState<"graph" | "list" | "auto">(initial.version.nodes.length > 8 ? "list" : "auto");
  const [connectTo, setConnectTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [photosAccount, setPhotosAccount] = useState<string>();

  const validation = useMemo(
    () => validateWorkflowGraph({ nodes, edges, cron: snap.version.cron, timezone: snap.version.timezone }),
    [nodes, edges, snap.version.cron, snap.version.timezone],
  );
  // Keep setup inputs mounted while the owner types. Recompute after saving a new version.
  const setup = useMemo(() => {
    const saved = validateWorkflowGraph(snap.version);
    return saved.ok && saved.missingFields.length > 3 ? saved.missingFields : [];
  }, [snap.version]);
  const orderedIds = validation.ok ? validation.order : nodes.map((n) => n.id);
  const nodeMap = useMemo(() => new Map(nodes.map((n, i) => [n.id, { node: n, index: i }])), [nodes]);
  const stepStatus = useMemo(() => {
    const map = new Map<string, StepStatus>();
    // Overlay step badges only when the recorded run matches the version displayed on this card.
    if (snap.latestRun?.version === snap.version.version) {
      for (const step of snap.latestRun.steps) map.set(step.nodeId, step.status);
    }
    return map;
  }, [snap.latestRun, snap.version.version]);
  const selected = nodes.find((n) => n.id === selectedId);
  const dirty = JSON.stringify(nodes) !== JSON.stringify(snap.version.nodes) || JSON.stringify(edges) !== JSON.stringify(snap.version.edges);
  const executedVersion = snap.latestRun?.version ?? snap.version.version;
  const summaries = executedVersion !== snap.version.version || dirty ? [] : (snap.latestRun?.steps ?? []).flatMap(step => {
    const node = nodeMap.get(step.nodeId)?.node;
    if (node?.kind !== "summarize" || step.status !== "completed" || !step.output ||
        typeof step.output !== "object" || !("text" in step.output) || typeof step.output.text !== "string") return [];
    return [{ id: node.id, label: node.label, text: step.output.text.slice(0, 4000) }];
  });
  const issueTrigger = nodes.some(isIssueTrigger);
  const activate = snap.workflow.status === "draft";
  const basePath = `${botPath(botId)}/workflows/${encodeURIComponent(snap.workflow.id)}`;

  const positions = useMemo(() => computePositions(nodes, edges, orderedIds), [nodes, edges, orderedIds]);
  const posOf = (id: string, index: number) => positions.get(id) ?? { x: 16 + index * 168, y: 96 };
  const canvasW = Math.max(760, ...nodes.map((n, i) => posOf(n.id, i).x + NODE_W + 16));
  const canvasH = Math.max(256, ...nodes.map((n, i) => posOf(n.id, i).y + NODE_H + 24));

  function updateNode(id: string, change: Partial<WorkflowNode>) {
    setNodes((prev) => prev.map((node) => node.id === id ? { ...node, ...change } : node));
    setNotice(undefined);
    setError(undefined);
  }

  function renderField(node: WorkflowNode, field: string, setupLabel?: string) {
    const label = fieldLabel(field, node.app);
    const value = node.config[field];
    const multiline = ["text", "body", "notes"].includes(field);
    const Field = multiline ? Textarea : Input;
    const accessibleName = setupLabel ? setupLabel + " · " + label : label;
    return <label key={node.id + "." + field} className={setupLabel ? "grid min-w-0 gap-1 text-xs" :
      "flex min-w-44 items-center gap-1.5 " + (multiline ? "basis-full" : "flex-1")}>
      <span className="text-muted-foreground">{accessibleName}</span>
      <Field aria-label={accessibleName} className={multiline ? "min-h-20 max-h-52 min-w-0 text-xs" : "h-8 min-w-0 text-xs"}
        placeholder={field === "values" ? 'e.g. "Smith, John", Urgent' : field === "accessType" ? "OPEN, TRUSTED, or RESTRICTED" : undefined}
        value={Array.isArray(value) ? formatSheetRowValues(value) : String(value ?? "")}
        onChange={event => {
          const config = { ...node.config };
          const raw = event.target.value;
          if (!raw) delete config[field];
          else config[field] = field === "values" ? parseSheetRowValues(raw, { preserveEmpty: true }) : raw;
          updateNode(node.id, { config });
        }} />
    </label>;
  }

  /** Start an independent branch from the trigger, with a private gate for each mutation. */
  function addOperation(value: string) {
    const trigger = nodes.find(n => n.kind === "trigger");
    const cap = isCapabilityId(value) && CAPABILITY_BY_ID.get(value);
    if (!trigger || !cap) return;
    const id = crypto.randomUUID();
    const gate = "approve-" + id;
    const additions: WorkflowNode[] = [];
    const links: WorkflowEdge[] = [{ id: "start-" + id, from: trigger.id, fromOutput: "tick", to: cap.requiresApproval ? gate : id, toInput: "trigger" }];
    if (cap.requiresApproval) {
      additions.push({ id: gate, kind: "approval", label: "Approve " + cap.label, config: {} });
      links.push({ id: "gate-" + id, from: gate, fromOutput: "approved", to: id, toInput: "approved" });
    }
    additions.push({ id, kind: "action", app: cap.app, capability: cap.id, label: cap.label, config: {} });
    setNodes([...nodes, ...additions]);
    setEdges([...edges, ...links]);
    setSelectedId(id);
    setNotice(undefined);
    setError(undefined);
  }

  const operation = selected?.kind === "action" && selected.capability && CAPABILITY_BY_ID.get(selected.capability);
  const fields = selected && isIssueTrigger(selected) ? ["repo"] : operation ? operationFields(operation.id) : [];

  /** Resolve an owned account only when the owner asks to select specific photos. */
  async function preparePicker() {
    setBusy(true);
    setError(undefined);
    try {
      const accounts = await api.json<Connection[]>("/connections?app=google-photos");
      const account = accounts.find(item => item.app === "google-photos" && item.status === "connected");
      if (account) setPhotosAccount(account.id);
      else setError("Connect Google Photos in Apps first.");
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  function addEdge() {
    if (!selected || !connectTo || connectTo === selected.id) return;
    if (edges.some((e) => e.from === selected.id && e.to === connectTo)) return;
    const target = nodes.find((n) => n.id === connectTo);
    if (!target) return;
    const outPorts = Object.entries(portsForNode(selected).outputs);
    const inPorts = Object.entries(portsForNode(target).inputs);
    const usedInputs = new Set(edges.filter((e) => e.to === target.id).map((e) => e.toInput));
    const match = outPorts.flatMap(([outName, outType]) =>
      inPorts
        .filter(([inName, inType]) => !usedInputs.has(inName) && (outType === "any" || inType === "any" || outType === inType))
        .map(([inName, inType]) => ({ fromOutput: outName, toInput: inName, dataType: outType === "any" ? inType : outType })),
    )[0];
    if (!match) {
      setError(`No compatible free input port on "${target.label}" for "${selected.label}".`);
      return;
    }
    const candidate: WorkflowEdge[] = [
      ...edges,
      { id: `e-${crypto.randomUUID()}`, from: selected.id, fromOutput: match.fromOutput, to: connectTo, toInput: match.toInput, dataType: match.dataType },
    ];
    const check = validateWorkflowGraph({ nodes, edges: candidate, cron: snap.version.cron, timezone: snap.version.timezone });
    if (!check.ok) {
      setError(check.errors.join(" "));
      return;
    }
    setEdges(candidate);
    setConnectTo("");
    setError(undefined);
  }

  function removeEdge(edgeId: string) {
    setEdges((prev) => prev.filter((e) => e.id !== edgeId));
    setError(undefined);
  }

  async function save() {
    if (!validation.ok) { setError(validation.errors.join(" ")); return; }
    setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const updated = await api.json<WorkflowSnapshot>(basePath, patch({
        // A historical run can carry newer workflow metadata than the graph being edited.
        expectedVersion: snap.version.version,
        name: snap.version.name,
        ...(snap.version.cron ? { cron: snap.version.cron } : {}),
        ...(snap.version.timezone ? { timezone: snap.version.timezone } : {}),
        nodes,
        edges,
      }));
      setSnap(updated);
      setNodes(updated.version.nodes);
      setEdges(updated.version.edges);
      setNotice(`Saved v${updated.version.version}.`);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  async function togglePause() {
    setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const resume = activate || snap.workflow.status === "paused";
      const next = await api.json<WorkflowSnapshot>(`${basePath}/${resume ? "resume" : "pause"}`,
        resume && (activate || issueTrigger) ? post({ version: snap.version.version }) : post());
      // Pause and resume return the latest graph. Keep the displayed draft and its base together,
      // while refreshing hydrated alerts when the displayed version matches the returned version.
      setSnap((prev) => ({
        ...prev,
        workflow: next.workflow,
        ...(prev.version.version === next.version.version
          ? { missingConnections: next.missingConnections, missingInputs: next.missingInputs, connectionStatuses: next.connectionStatuses }
          : {}),
      }));
      const versionNote = snap.version.version !== next.workflow.currentVersion ? ` (applies to v${next.workflow.currentVersion})` : "";
      setNotice(`${next.workflow.status === "paused" ? "Workflow paused" : "Workflow active"}${versionNote}.`);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  async function runNow() {
    setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const run = await api.json<Run>(`${basePath}/run`, post({ version: snap.version.version }));
      setNotice(run.status === "completed" ? "Check complete." : `Workflow run queued (v${snap.version.version}).`);
      onRunStarted?.(run);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  // Editing a draft should survive connecting accounts, including a return from OAuth in another tab.
  const { data: catalog } = useAppCatalog(api);
  const statusByApp = { ...snap.connectionStatuses };
  for (const app of catalog ?? []) statusByApp[app.id] = appConnectionStatus(app.connections);
  const needed = [...new Set(nodes.flatMap(node => node.app ? [node.app] : []))];
  const missingConns = needed.filter(app => statusByApp[app] ? statusByApp[app] !== "connected" : snap.missingConnections?.includes(app));
  const revokedApps = missingConns.filter(app => statusByApp[app] === "revoked");
  const workspaceApps = missingConns.filter(app => APP_BY_ID.get(app)?.workspaceOnly);
  const missingInputs = validation.ok ? validation.missingFields : [];
  const needsSetup = dirty || !validation.ok || !!missingInputs.length || !!missingConns.length;
  const cannotActivate = activate && (needsSetup || snap.workflow.currentVersion !== snap.version.version);
  const setupFields = setup.flatMap(({ nodeId, fields }) => {
    const node = nodeMap.get(nodeId)?.node;
    const original = snap.version.nodes.find(n => n.id === nodeId);
    if (!node?.app || node.capability !== original?.capability) return [];
    const name = APP_BY_ID.get(node.app)?.displayName ?? node.label;
    return fields.map(field => renderField(node, field, name));
  });
  const otherMissing = missingInputs.filter(item => !setup.some(saved =>
    saved.nodeId === item.nodeId && saved.message === item.message && nodeMap.get(item.nodeId)?.node.capability ===
      snap.version.nodes.find(node => node.id === item.nodeId)?.capability,
  ));
  if (removal.deleted) return null;

  return <section aria-label={`Workflow ${snap.version.name}`} data-testid="workflow-card" data-workflow-version={snap.version.version} className="min-w-0 w-full max-w-4xl rounded-2xl border bg-card p-3 text-sm shadow-xs [overflow-wrap:anywhere]">
    <header className="flex flex-wrap items-center gap-2 border-b pb-2.5">
      <div className="min-w-48 flex-1">
        <h3 className="flex flex-wrap items-center gap-2 font-semibold">
          <span>{snap.version.name}</span>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">v{snap.version.version}</span>
          {executedVersion !== snap.version.version && (
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">last run v{executedVersion}</span>
          )}
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs capitalize text-muted-foreground">{snap.workflow.status}</span>
        </h3>
        {snap.version.cron && (
          <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
            <Clock className="size-3.5 shrink-0" />
            <span>{describeSchedule(snap.version.cron)} ({snap.version.timezone ?? "UTC"}) <code className="ml-1 text-[10px]">{snap.version.cron}</code></span>
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button type="button" size="xs" variant="outline" aria-label="Toggle graph or list view" onClick={() => setView(view === "auto" ? (window.matchMedia("(min-width: 768px)").matches ? "list" : "graph") : view === "graph" ? "list" : "graph")}>
          <span className={view === "auto" ? "hidden items-center gap-1 md:inline-flex" : view === "graph" ? "inline-flex items-center gap-1" : "hidden"}><List className="size-3.5" /> List</span>
          <span className={view === "auto" ? "inline-flex items-center gap-1 md:hidden" : view === "list" ? "inline-flex items-center gap-1" : "hidden"}><Network className="size-3.5" /> Graph</span>
        </Button>
        {view !== "list" && <span className="hidden items-center gap-1 md:inline-flex">
          <Button type="button" size="xs" variant="ghost" aria-label="Zoom out workflow" onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.1).toFixed(1))))}><ZoomOut className="size-3.5" /></Button>
          <span className="text-[11px] tabular-nums text-muted-foreground">{Math.round(zoom * 100)}%</span>
          <Button type="button" size="xs" variant="ghost" aria-label="Zoom in workflow" onClick={() => setZoom((z) => Math.min(1.4, Number((z + 0.1).toFixed(1))))}><ZoomIn className="size-3.5" /></Button>
        </span>}
        <Button type="button" size="xs" variant="outline" disabled={busy || !dirty} onClick={() => void save()}><Save className="size-3.5" /> Save</Button>
        {snap.version.cron && <Button type="button" size="xs" variant="outline" disabled={busy || cannotActivate} onClick={() => void togglePause()}>
          {activate ? <><Play className="size-3.5" /> Activate</> : snap.workflow.status === "paused" ? <><Play className="size-3.5" /> Resume</> : <><Pause className="size-3.5" /> Pause</>}
        </Button>}
        <Button type="button" size="xs" disabled={busy || needsSetup || (issueTrigger && snap.workflow.status !== "active")} onClick={() => void runNow()}><Play className="size-3.5" /> {issueTrigger ? "Check now" : "Run"}</Button>
        <Button type="button" aria-label="Delete workflow" title="Delete workflow" size="icon-sm" variant="ghost"
          className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive" disabled={busy}
          onClick={() => setConfirmDelete(true)}><Trash2 /></Button>
      </div>
    </header>

    {summaries.map(summary => <details key={summary.id} open className="mt-3 rounded-xl bg-muted/50 p-3 text-xs">
      <summary className="cursor-pointer font-semibold">{summaries.length > 1 ? summary.label : "Latest summary"}</summary>
      <div className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap leading-5">{summary.text}</div>
    </details>)}

    <select className="mt-2 h-8 max-w-full rounded-md border bg-background px-2 text-xs" aria-label="Add app action" value="" disabled={busy} onChange={event => addOperation(event.target.value)}>
      <option value="">+ Add app action</option>
      {REAL_APPS.map(app => <optgroup key={app.id} label={app.displayName}>
        {app.capabilities.map(cap => <option key={cap.id} value={cap.id}>{cap.label}{cap.requiresApproval ? " · approval" : ""}</option>)}
      </optgroup>)}
    </select>

    {issueTrigger && <p className="mt-2 text-xs text-muted-foreground">Only issues opened after activation are included. Each write needs your approval.</p>}
    {(missingConns.length > 0 || revokedApps.length > 0 || otherMissing.length > 0) && (
      <div className="mt-2 space-y-1 rounded-xl border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-200">
        {(missingConns.length > 0 || revokedApps.length > 0) && (
          <p className="flex items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span>
              Missing app connection(s): {(missingConns.length > 0 ? missingConns : revokedApps).join(", ")}. Connect them in Apps before running.
              {revokedApps.length > 0 ? ` Reconnect revoked: ${revokedApps.map((app) => APP_BY_ID.get(app)?.displayName ?? app).join(", ")}.` : ""}
            </span>
          </p>
        )}
        {workspaceApps.length > 0 && <p className="flex items-center gap-1.5"><AlertTriangle className="size-3.5 shrink-0" /> Workspace-only app(s): {workspaceApps.map((app) => APP_BY_ID.get(app)?.displayName ?? app).join(", ")} (requires Google Workspace).</p>}
        {otherMissing.map(({ nodeId, message: msg }, idx) => {
          const target = nodeMap.get(nodeId)?.node;
          return (
            <div key={`${idx}-${msg}`} className="flex flex-wrap items-center gap-1.5">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>Needed before activation: {msg}</span>
              {target && (
                <button type="button" onClick={() => setSelectedId(target.id)} title={`Select ${target.label}`}
                  className="rounded-full border border-amber-500/40 bg-background/80 px-2 py-0.5 text-[11px] font-medium hover:bg-background">
                  Edit
                </button>
              )}
            </div>
          );
        })}
      </div>
    )}

    {setupFields.length > 0 && <details className="mt-2 rounded-xl border p-2.5">
      <summary className="cursor-pointer text-xs font-medium">
        Set up app inputs · {missingInputs.length ? missingInputs.length + " still needed" : "Ready to save"}
      </summary>
      <div className="mt-3 grid gap-x-3 gap-y-2.5 sm:grid-cols-2">{setupFields}</div>
      {nodes.some(n => n.capability === "photos.get_selection") && <p className="mt-2 text-xs text-muted-foreground">
        Select the Photos step to choose specific photos. Picker sessions expire.
      </p>}
      <Button type="button" size="xs" className="mt-3" disabled={busy || !dirty || !validation.ok} onClick={() => void save()}>Save inputs</Button>
    </details>}

    <div className={`mt-3 max-h-96 overflow-auto rounded-xl bg-muted/40 p-2 ${view === "list" ? "hidden" : view === "auto" ? "hidden md:block" : "block"}`}>
      <div style={{ width: canvasW * zoom, height: canvasH * zoom }}>
        <div className="relative origin-top-left" style={{ width: canvasW, height: canvasH, transform: `scale(${zoom})` }}>
          <svg width={canvasW} height={canvasH} className="pointer-events-none absolute inset-0" aria-hidden>
            <defs>
              <marker id={`arrow-${snap.workflow.id}`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,0 L8,4 L0,8 Z" className="fill-muted-foreground" />
              </marker>
            </defs>
            {edges.map((edge) => {
              const fromEntry = nodeMap.get(edge.from);
              const toEntry = nodeMap.get(edge.to);
              if (!fromEntry || !toEntry) return null;
              const p1 = posOf(fromEntry.node.id, fromEntry.index);
              const p2 = posOf(toEntry.node.id, toEntry.index);
              const x1 = p1.x + NODE_W;
              const y1 = p1.y + NODE_H / 2;
              const x2 = p2.x;
              const y2 = p2.y + NODE_H / 2;
              const mx = (x1 + x2) / 2;
              return <path key={edge.id} d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`} fill="none" strokeWidth="2" className="stroke-muted-foreground/70" markerEnd={`url(#arrow-${snap.workflow.id})`} />;
            })}
          </svg>
          {nodes.map((node, index) => {
            const pos = posOf(node.id, index);
            const active = node.id === selectedId;
            const st = stepStatus.get(node.id);
            const appStatus = node.app ? statusByApp[node.app] : undefined;
            const isRevoked = appStatus === "revoked";
            const missing = node.app ? missingConns.includes(node.app) : false;
            const isWorkspace = Boolean(node.app && APP_BY_ID.get(node.app)?.workspaceOnly);
            return <button
              key={node.id}
              type="button"
              onClick={() => setSelectedId(node.id)}
              style={{ left: pos.x, top: pos.y, width: NODE_W, height: NODE_H }}
              aria-pressed={active}
              className={`absolute flex flex-col justify-center rounded-xl border bg-card px-2.5 py-1.5 text-left shadow-xs transition ${active ? "border-primary ring-2 ring-primary/25" : "border-border hover:border-primary/50"} ${isRevoked ? "border-destructive" : missing ? "border-amber-500" : ""}`}
            >
              <span className="flex items-center gap-1.5 truncate text-xs font-medium">
                {node.app && appSvg.has(node.app) && svgName[node.app] && (
                  <Image unoptimized src={`/art/apps/${svgName[node.app]}.svg`} width={14} height={14} alt="" className="size-3.5 shrink-0" />
                )}
                <span className="truncate">{node.label}</span>
              </span>
              <span className="mt-0.5 flex items-center gap-1 truncate text-[10px] text-muted-foreground">
                <span>{node.kind}</span>
                {isRevoked && <span className="rounded bg-destructive/15 px-1 font-medium text-destructive">revoked</span>}
                {!isRevoked && missing && <span className="rounded bg-amber-500/15 px-1 font-medium text-amber-700 dark:text-amber-300">connect</span>}
                {isWorkspace && <span className="rounded bg-muted px-1 font-medium">WS</span>}
                {st && <span className="rounded bg-muted px-1 font-medium">{statusLabel[st]}</span>}
                {st === "completed" && <CheckCircle2 className="size-3 text-emerald-600" />}
              </span>
            </button>;
          })}
        </div>
      </div>
    </div>

    <ol aria-label="Workflow steps" className={`mt-3 max-h-96 space-y-2 overflow-y-auto ${view === "list" ? "block" : view === "graph" ? "hidden" : "md:hidden"}`}>
      {orderedIds.map((id, idx) => {
        const entry = nodeMap.get(id);
        if (!entry) return null;
        const { node } = entry;
        const st = stepStatus.get(node.id);
        const appStatus = node.app ? statusByApp[node.app] : undefined;
        const isRevoked = appStatus === "revoked";
        const isMissing = node.app ? missingConns.includes(node.app) : false;
        const app = node.app && APP_BY_ID.get(node.app);
        const showAppName = app && node.kind === "action" &&
          !node.label.toLowerCase().includes(app.displayName.replace(/^Google /, "").toLowerCase());
        return <li key={node.id}>
          <button type="button" onClick={() => setSelectedId(node.id)} aria-pressed={node.id === selectedId}
            className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs ${node.id === selectedId ? "border-primary bg-muted/60" : "border-border"}`}>
            <span className="font-medium">{idx + 1}. {showAppName && app.displayName + " · "}{node.label}</span>
            <span className="flex shrink-0 flex-col items-end gap-1 text-muted-foreground sm:flex-row sm:items-center">
              {isRevoked && <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">revoked</span>}
              {!isRevoked && isMissing && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">connect</span>}
              {app?.workspaceOnly && isMissing && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium">Workspace</span>}
              <span>{st ? statusLabel[st] : node.kind}</span>
            </span>
          </button>
        </li>;
      })}
    </ol>

    {selected && (
      <div className="mt-3 rounded-xl border bg-muted/30 p-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex flex-1 items-center gap-1.5 min-w-44">
            <span className="shrink-0 text-muted-foreground">Label</span>
            <Input aria-label="Node label" className="h-8 text-xs" value={selected.label} onChange={(e) => updateNode(selected.id, { label: e.target.value })} />
          </label>
          {operation && <select aria-label="App operation" className="h-8 max-w-full rounded-md border bg-background px-2" value={operation.id} onChange={event => {
            const value = event.target.value;
            const cap = isCapabilityId(value) && CAPABILITY_BY_ID.get(value);
            if (!cap || cap.kind !== operation.kind) return;
            updateNode(selected.id, { app: cap.app, capability: cap.id, label: cap.label, config: {} });
          }}>
            {REAL_APPS.map(app => <optgroup key={app.id} label={app.displayName}>
              {app.capabilities.filter(cap => cap.kind === operation.kind).map(cap => <option key={cap.id} value={cap.id}>{cap.label}</option>)}
            </optgroup>)}
          </select>}
          {fields.map(field => renderField(selected, field))}
          {operation && <Button type="button" variant="outline" size="xs" onClick={() => {
            const removed = new Set([selected.id]);
            for (const edge of edges) {
              if (edge.to === selected.id && nodeMap.get(edge.from)?.node.kind === "approval" && edges.filter(e => e.from === edge.from).length === 1) removed.add(edge.from);
            }
            setEdges(edges.filter(edge => !removed.has(edge.from) && !removed.has(edge.to)));
            setNodes(nodes.filter(node => !removed.has(node.id)));
            setSelectedId(nodes.find(n => n.kind === "trigger")?.id ?? "");
          }}>Remove action</Button>}
        </div>
        {selected.capability === "photos.get_selection" && <div className="mt-2 space-y-1">
          <p className="text-muted-foreground">Picker selections expire. For recurring checks, use List Loomy albums.</p>
          {photosAccount
            ? <PhotosPickerPanel key={selected.id} api={api} connectionId={photosAccount} fixture={fixture}
                onUseSelection={sessionId => updateNode(selected.id, { config: { ...selected.config, sessionId } })} />
            : <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => void preparePicker()}>Choose photos</Button>}
        </div>}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Link2 className="size-3.5 text-muted-foreground" />
          <select aria-label="Connect to node" className="h-8 max-w-full rounded-md border bg-background px-2 text-xs" value={connectTo} onChange={(e) => setConnectTo(e.target.value)}>
            <option value="">Connect outgoing edge to…</option>
            {nodes.filter((n) => n.id !== selected.id).map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}
          </select>
          <Button type="button" size="xs" variant="outline" disabled={!connectTo} onClick={addEdge}><Plus className="size-3.5" /> Connect</Button>
          {edges.filter((e) => e.from === selected.id).map((edge) => (
            <span key={edge.id} className="inline-flex max-w-full items-center gap-1 rounded-full bg-background px-2 py-0.5 border">
              → {nodeMap.get(edge.to)?.node.label ?? edge.to}
              <button type="button" aria-label={`Disconnect ${selected.label} from ${edge.to}`} onClick={() => removeEdge(edge.id)}><Trash2 className="size-3 text-muted-foreground hover:text-destructive" /></button>
            </span>
          ))}
        </div>
      </div>
    )}

    {!validation.ok && <p role="alert" className="mt-2 text-xs text-destructive">{validation.errors.join(" ")}</p>}
    {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
    {notice && <p role="status" className="mt-2 text-xs text-emerald-700 dark:text-emerald-400">{notice}</p>}
    {confirmDelete && <DeleteConfirmation kind="workflow" name={snap.version.name} onClose={() => setConfirmDelete(false)}
      onConfirm={async () => {
        await api.request(basePath + "?version=" + snap.version.version, { method: "DELETE" });
        removal.remove();
      }} />}
  </section>;
}
