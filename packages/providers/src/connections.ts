import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ActionApproval, AppId, ApprovalBinding, CapabilityId, Connection, ConnectionState, DraftApproval, ExpectedApprovalBinding } from "@loomy/contracts";
import { APP_BY_ID, isAppId, isGitHubRepository } from "@loomy/contracts/apps";
import { GoogleBroker } from "./google.js";
import { ComposioGmail } from "./composio.js";
import { PhotoPickerService } from "./photos.js";
import { normalizeRecipientEmail } from "./adapter-input.js";
import { FixtureStore, ProviderError, withTimeout } from "./store.js";

type Draft = { operationId: string; subject: string; body: string; to?: string };
type LegacyPending = { approval: DraftApproval; draft: Draft; runId?: string };
type LegacyAccount = {
  connection: Connection;
  providerAccountId?: string;
  attemptExpiresAt?: number;
  pending: LegacyPending[];
  drafts: Draft[];
};

export type { ApprovalBinding, ExpectedApprovalBinding };

export type StoredPending = {
  approval: DraftApproval;
  app: AppId;
  capability: CapabilityId;
  destination: string;
  payloadHash: string;
  payload: unknown;
  preview?: string;
  draft?: Draft;
  runId?: string;
  binding?: ApprovalBinding;
};

export type StoredAccount = {
  /** Synthetic Notion paragraphs persisted with the approval on this fixture account. */
  notionBlocks?: { pageId: string; text: string }[];
  connection: Connection;
  providerAccountId?: string;
  attemptExpiresAt?: number;
  drafts: Draft[];
  pending: StoredPending[];
};

type OwnerConnections = {
  version: 2;
  migratedLegacy?: boolean;
  accounts: Record<string, StoredAccount>;
};

export type AccountBroker = {
  startConnection(ownerId: string, app?: AppId): Promise<{ providerAccountId: string; connectLink: string }>;
  status(ownerId: string, accountId: string, app?: AppId): Promise<ConnectionState | undefined>;
  revoke(ownerId: string, accountId: string, app?: AppId): Promise<void>;
  read(ownerId: string, accountId: string): Promise<{ subject: string; body: string }[]>;
  createDraft(ownerId: string, accountId: string, draft: { subject: string; body: string; to?: string }): Promise<{ id?: string } | void>;
  proxy?<T = unknown>(ownerId: string, accountId: string, app: AppId, url: string, method: "GET" | "POST" | "PATCH" | "PUT", body?: unknown, headers?: Record<string, string>): Promise<T>;
};

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return "{" + entries.map(([key, val]) => JSON.stringify(key) + ":" + canonical(val)).join(",") + "}";
}

/** Stable SHA-256 hash tying an approval to the exact destination and payload. */
export function hashPayload(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function draftInput(draft: Draft) {
  if (!draft.operationId || draft.operationId.length > 128 || !draft.subject.trim() || draft.subject.length > 512 ||
      /[\r\n\0]/.test(draft.subject) || typeof draft.body !== "string" || draft.body.length > 10_000) {
    throw new ProviderError(400, "Invalid draft");
  }
  if (draft.to !== undefined && draft.to !== "") {
    normalizeRecipientEmail(draft.to);
  }
}

/** Per-owner multi-app brokerage shared by the API and native runner on the single host. */
export type ApprovedExecutionContext = {
  ownerId: string;
  connectionId: string;
  app: AppId;
  capability: CapabilityId;
  destination: string;
  payloadHash: string;
  approvalId: string;
  payload: unknown;
};

// Only ConnectionService.respondApproval enters approvedExecution; runWithConnection enters readOnlyScope.
const approvedExecution = new AsyncLocalStorage<ApprovedExecutionContext>();
const readOnlyScope = new AsyncLocalStorage<boolean>();

/** Enforce defense-in-depth at the adapter boundary: mutations require an active, hash-bound approval context. */
export function assertApprovedExecution(
  ownerId: string,
  account: StoredAccount,
  capability: CapabilityId,
  args: Record<string, unknown>,
): void {
  const ctx = approvedExecution.getStore();
  if (!ctx || readOnlyScope.getStore() === true) {
    throw new ProviderError(403, `Write capability "${capability}" requires an explicit approved execution context.`);
  }
  if (
    ctx.ownerId !== ownerId ||
    ctx.connectionId !== account.connection.id ||
    ctx.app !== account.connection.app ||
    ctx.capability !== capability ||
    hashPayload(args) !== hashPayload(ctx.payload)
  ) {
    throw new ProviderError(403, `Write capability "${capability}" does not match the approved execution context.`);
  }
}

/** True when executing inside ConnectionService.runWithConnection without an approval grant. */
export function isInReadOnlyScope(): boolean {
  return readOnlyScope.getStore() === true && !approvedExecution.getStore();
}

export class ConnectionService {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly namespace: string;
  private readonly legacyNamespace: string;
  private readonly revokedApps = new Map<string, Set<AppId>>();
  private onRevoked?: (ownerId: string, app: AppId) => void | Promise<void>;

  private readonly statusTimeoutMs: number;
  readonly photos: PhotoPickerService;

  constructor(
    private readonly store: FixtureStore,
    readonly broker?: AccountBroker,
    options?: { statusTimeoutMs?: number; onRevoked?: (ownerId: string, app: AppId) => void | Promise<void> },
  ) {
    this.namespace = broker ? "gmail-connections-v2" : "connections-v2";
    this.legacyNamespace = broker ? "gmail-accounts" : "accounts";
    this.statusTimeoutMs = options?.statusTimeoutMs ?? 5_000;
    this.onRevoked = options?.onRevoked;
    this.photos = new PhotoPickerService(this.store, this);
  }

  /** Register a listener notified whenever a connected account transitions to revoked. */
  setRevokedHandler(handler: (ownerId: string, app: AppId) => void | Promise<void>) {
    this.onRevoked = handler;
  }

  /** Return and clear apps whose connected accounts transitioned to revoked for this owner. */
  drainRevokedApps(ownerId: string): AppId[] {
    const apps = this.revokedApps.get(ownerId);
    if (!apps?.size) return [];
    this.revokedApps.delete(ownerId);
    return [...apps];
  }

  private recordRevokedApp(ownerId: string, app: AppId) {
    let apps = this.revokedApps.get(ownerId);
    if (!apps) {
      apps = new Set();
      this.revokedApps.set(ownerId, apps);
    }
    apps.add(app);
    void Promise.resolve(this.onRevoked?.(ownerId, app)).catch(() => {});
  }

  /** A per-owner serialized transaction avoids racing migration, connect, approval, and revoke. */
  private transaction<T>(ownerId: string, task: (record: OwnerConnections) => Promise<T>): Promise<T> {
    const result = (this.queues.get(ownerId) ?? Promise.resolve()).then(async () => {
      let record = await this.store.read<OwnerConnections>(this.namespace, ownerId);
      if (!record || record.version !== 2) {
        record = { version: 2, migratedLegacy: false, accounts: {} };
      }
      if (!record.migratedLegacy) {
        const legacy = await this.store.read<LegacyAccount>(this.legacyNamespace, ownerId);
        if (legacy?.connection?.id && !record.accounts[legacy.connection.id]) {
          record.accounts[legacy.connection.id] = {
            connection: { ...legacy.connection },
            providerAccountId: legacy.providerAccountId,
            attemptExpiresAt: legacy.attemptExpiresAt,
            drafts: [...(legacy.drafts ?? [])],
            pending: (legacy.pending ?? []).map((item) => ({
              approval: { ...item.approval },
              app: legacy.connection.app,
              capability: "gmail.draft.create",
              destination: `${legacy.connection.app}:drafts`,
              payloadHash: hashPayload({ destination: `${legacy.connection.app}:drafts`, payload: item.draft }),
              payload: item.draft,
              preview: item.draft.body,
              draft: { ...item.draft },
              runId: item.runId,
            })),
          };
        }
        record.migratedLegacy = true;
        await this.store.write(this.namespace, ownerId, record);
      }
      return task(record);
    });
    const settled = result.catch(() => {});
    this.queues.set(ownerId, settled);
    void settled.then(() => { if (this.queues.get(ownerId) === settled) this.queues.delete(ownerId); });
    return result;
  }

  private write(ownerId: string, record: OwnerConnections) {
    return this.store.write(this.namespace, ownerId, record);
  }

  private markRevoked(account: StoredAccount, ownerId?: string) {
    const wasConnected = account.connection.status === "connected";
    account.connection.status = "revoked";
    delete account.connection.connectLink;
    for (const pending of account.pending) {
      if (pending.approval.status === "pending") pending.approval.status = "stale";
    }
    if (wasConnected && ownerId) this.recordRevokedApp(ownerId, account.connection.app);
  }

  private async observeStatus(ownerId: string, providerAccountId: string, app: AppId): Promise<ConnectionState | undefined> {
    const label = APP_BY_ID.get(app)?.displayName ?? app;
    try {
      return await withTimeout(
        this.broker!.status(ownerId, providerAccountId, app),
        this.statusTimeoutMs,
        `${label} status check timed out. Try again shortly.`,
        504,
      );
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(503, `${label} is temporarily unavailable. Try again shortly.`);
    }
  }

  private async refresh(ownerId: string, record: OwnerConnections, account: StoredAccount): Promise<boolean> {
    if (!this.broker || !account.providerAccountId || account.connection.status === "revoked") return false;
    // Enforce authorization attempt expiry before polling or promoting a pending attempt.
    if (account.connection.status === "pending" && Date.now() >= (account.attemptExpiresAt ?? 0)) {
      this.markRevoked(account);
      await this.write(ownerId, record);
      return true;
    }
    let observed = await this.observeStatus(ownerId, account.providerAccountId, account.connection.app);
    // A single incomplete page must not permanently revoke a previously verified grant.
    if (observed === undefined && account.connection.status === "connected") {
      observed = await this.observeStatus(ownerId, account.providerAccountId, account.connection.app);
    }
    if (observed === "connected") {
      if (account.connection.status === "connected") return false;
      // Re-check pending expiry after network round-trip so slow polls cannot promote expired attempts.
      if (account.connection.status === "pending" && Date.now() >= (account.attemptExpiresAt ?? 0)) {
        this.markRevoked(account);
      } else {
        account.connection.status = "connected";
        delete account.connection.connectLink;
      }
    } else if (observed === "revoked" || account.connection.status === "connected") {
      this.markRevoked(account, ownerId);
    } else {
      return false;
    }
    await this.write(ownerId, record);
    return true;
  }

  /** Return persisted connection records without waiting on live status refreshes or mutation locks. */
  async listCached(ownerId: string, app?: AppId): Promise<Connection[]> {
    const record = await this.store.read<OwnerConnections>(this.namespace, ownerId);
    const items: Connection[] = record?.version === 2
      ? Object.values(record.accounts).map((item) => ({ ...item.connection }))
      : [];
    if (!record?.migratedLegacy) {
      const legacy = await this.store.read<LegacyAccount>(this.legacyNamespace, ownerId);
      if (legacy?.connection?.id && !items.some((item) => item.id === legacy.connection.id)) {
        items.push({ ...legacy.connection });
      }
    }
    return items.filter((item) => !app || item.app === app);
  }

  /** Refresh pending authorizations separately and sync local direct Google grants so catalog never shows stale connected state. */
  async catalog(ownerId: string) {
    const cached = await this.listCached(ownerId);
    const localGoogleIds = this.broker instanceof GoogleBroker
      ? await this.store.read<OwnerConnections>(this.namespace, ownerId).then((rec) => {
          const map = new Map<string, string>();
          if (rec?.version === 2) {
            for (const [id, acct] of Object.entries(rec.accounts)) {
              if (acct.connection.status === "connected" && acct.providerAccountId?.startsWith("google:")) {
                map.set(id, acct.providerAccountId);
              }
            }
          }
          return map;
        })
      : new Map<string, string>();
    return Promise.all(cached.map(async item => {
      if (item.status === "connected" && localGoogleIds.has(item.id) && this.broker instanceof GoogleBroker) {
        const providerAccountId = localGoogleIds.get(item.id)!;
        // Direct Google status checks read local encrypted storage only (no network calls).
        const localStatus = await this.broker.status(ownerId, providerAccountId, item.app);
        if (localStatus === "revoked") {
          return this.transaction(ownerId, async (record) => {
            const account = record.accounts[item.id];
            if (!account) return { ...item, status: "revoked" as const };
            if (account.connection.status === "connected") {
              this.markRevoked(account, ownerId);
              await this.write(ownerId, record);
            }
            return { ...account.connection };
          });
        }
        return item;
      }
      if (item.status !== "pending") return item;
      try { return await this.get(ownerId, item.id); }
      catch (error) {
        if (!(error instanceof ProviderError) || error.status < 500) throw error;
        return item;
      }
    }));
  }

  private pendingGoogle(record: OwnerConnections, id: string) {
    const account = Object.values(record.accounts).find(item => item.providerAccountId === id);
    if (!(this.broker instanceof GoogleBroker) || !account || account.connection.status !== "pending" ||
        !account.attemptExpiresAt || Date.now() >= account.attemptExpiresAt) {
      throw new ProviderError(409, "Google authorization expired or already handled");
    }
    return { account, broker: this.broker, expiresAt: account.attemptExpiresAt };
  }

  /** Accept a callback only for this signed-in owner's current, unexpired attempt. */
  async completeGoogle(ownerId: string, state: string, code: string) {
    return this.transaction(ownerId, async record => {
      const id = "google:" + state;
      const { account, broker, expiresAt } = this.pendingGoogle(record, id);
      if (!code) throw new ProviderError(409, "Google authorization expired or already handled");
      await broker.completeGoogle(ownerId, id, account.connection.app, code, expiresAt);
      await this.refresh(ownerId, record, account);
      if (account.connection.status !== ("connected" as ConnectionState)) {
        await broker.revoke(ownerId, id, account.connection.app);
        throw new ProviderError(409, "Reconnect this app.");
      }
    });
  }

  /** Close only this signed-in owner's current pending Google attempt after denial. */
  async cancelGoogle(ownerId: string, state: string) {
    return this.transaction(ownerId, async record => {
      const id = "google:" + state;
      const { account, broker } = this.pendingGoogle(record, id);
      await broker.revoke(ownerId, id, account.connection.app);
      this.markRevoked(account);
      await this.write(ownerId, record);
    });
  }

  async list(ownerId: string, app?: AppId): Promise<Connection[]> {
    return this.transaction(ownerId, async (record) => {
      const items = Object.values(record.accounts).filter((item) => !app || item.connection.app === app);
      for (const account of items) {
        await this.refresh(ownerId, record, account);
      }
      return items.map((item) => ({ ...item.connection }));
    });
  }

  async get(ownerId: string, connectionId: string): Promise<Connection> {
    return this.transaction(ownerId, async (record) => {
      const account = this.owned(record, connectionId);
      await this.refresh(ownerId, record, account);
      return { ...account.connection };
    });
  }

  /** Only an authenticated owner's explicit connect request can open a provider authorization. */
  async connect(ownerId: string, app?: AppId): Promise<Connection> {
    const requested: AppId = app ?? (this.broker ? "gmail" : "fixture-inbox");
    if (!isAppId(requested) || !APP_BY_ID.has(requested)) {
      throw new ProviderError(400, "Unknown app");
    }
    if (this.broker && requested === "fixture-inbox") {
      throw new ProviderError(400, "Demo inbox is only available in fixture mode");
    }
    return this.transaction(ownerId, async (record) => {
      const existing = Object.values(record.accounts).filter((item) => item.connection.app === requested);
      for (const item of existing) {
        await this.refresh(ownerId, record, item);
        if (item.connection.status !== "revoked") return { ...item.connection };
      }
      const attempt = this.broker ? await this.broker.startConnection(ownerId, requested) : undefined;
      const connection: Connection = attempt
        ? { id: randomUUID(), app: requested, status: "pending", connectLink: attempt.connectLink }
        : { id: randomUUID(), app: requested, status: "connected" };
      const prior = existing.at(-1);
      record.accounts[connection.id] = {
        connection,
        drafts: prior ? [...prior.drafts] : [],
        pending: prior ? [...prior.pending] : [],
        ...(attempt && { providerAccountId: attempt.providerAccountId, attemptExpiresAt: Date.now() + 15 * 60_000 }),
      };
      await this.write(ownerId, record);
      return { ...connection };
    });
  }

  private owned(record: OwnerConnections, connectionId: string): StoredAccount {
    const account = record.accounts[connectionId];
    if (!account) throw new ProviderError(404, "Connection not found");
    return account;
  }

  async requireAccount(ownerId: string, connectionId: string): Promise<StoredAccount> {
    return this.transaction(ownerId, async (record) => this.requireInTx(ownerId, record, connectionId));
  }

  private async requireInTx(ownerId: string, record: OwnerConnections, connectionId: string) {
    const current = this.owned(record, connectionId);
    await this.refresh(ownerId, record, current);
    if (current.connection.status !== "connected") {
      const name = APP_BY_ID.get(current.connection.app)?.displayName ?? "your app";
      throw new ProviderError(409, `Connect ${name} in Connections first`);
    }
    return current;
  }

  async revoke(ownerId: string, connectionId: string): Promise<Connection> {
    return this.transaction(ownerId, async (record) => {
      const current = this.owned(record, connectionId);
      if (current.providerAccountId) await this.broker?.revoke(ownerId, current.providerAccountId, current.connection.app);
      this.markRevoked(current, ownerId);
      await this.write(ownerId, record);
      return { ...current.connection };
    });
  }

  private requireMailAccount(account: StoredAccount) {
    if (account.connection.app !== "gmail" && account.connection.app !== "fixture-inbox") {
      throw new ProviderError(400, "Selected connection is not a mailbox account.");
    }
  }

  async read(ownerId: string, connectionId: string): Promise<{ messages: { subject: string; body: string }[]; drafts: Draft[] }> {
    return this.transaction(ownerId, async (record) => {
      const target = this.owned(record, connectionId);
      this.requireMailAccount(target);
      const current = await this.requireInTx(ownerId, record, connectionId);
      const messages = this.broker && current.providerAccountId
        ? await this.broker.read(ownerId, current.providerAccountId)
        : [{ subject: "Welcome to the demo inbox", body: "This test message is not from an external account." }];
      return { messages, drafts: current.drafts };
    });
  }

  /** Operation IDs deduplicate staging of a draft across a durable model retry. */
  async requestDraft(ownerId: string, connectionId: string, draft: Draft, runId?: string): Promise<DraftApproval> {
    draftInput(draft);
    return this.transaction(ownerId, async (record) => {
      const target = this.owned(record, connectionId);
      this.requireMailAccount(target);
      const current = await this.requireInTx(ownerId, record, connectionId);
      const destination = `${current.connection.app}:drafts`;
      const digest = hashPayload({ destination, payload: draft });
      const existing = current.pending.find((item) => item.approval.operationId === draft.operationId);
      if (existing) {
        if (existing.payloadHash !== digest || existing.approval.connectionId !== connectionId || existing.runId !== runId) {
          throw new ProviderError(409, "Operation ID already used with a different payload");
        }
        return { ...existing.approval };
      }
      const approval: DraftApproval = {
        id: randomUUID(),
        connectionId,
        operationId: draft.operationId,
        summary: "Create draft: " + draft.subject,
        status: "pending",
      };
      current.pending.push({
        approval,
        app: current.connection.app,
        capability: "gmail.draft.create",
        destination,
        payloadHash: digest,
        payload: { ...draft },
        preview: draft.body,
        draft: { ...draft },
        runId,
      });
      await this.write(ownerId, record);
      return { ...approval };
    });
  }

  /** Stage any write action with a payload hash bound to owner, run, app, capability, destination, and optional workflow context. */
  async requestAction(
    ownerId: string,
    connectionId: string,
    input: {
      operationId: string;
      capability: CapabilityId;
      destination: string;
      payload: unknown;
      summary: string;
      preview?: string;
      binding?: ApprovalBinding;
    },
    runId?: string,
  ): Promise<ActionApproval> {
    if (!input.operationId || input.operationId.length > 200 || !input.destination.trim() || !input.summary.trim()) {
      throw new ProviderError(400, "Invalid action approval request");
    }
    if (input.capability === "github.issue.create" || input.capability === "github.issue.update") {
      const repo = (input.payload as { repo?: unknown } | null)?.repo;
      if (!isGitHubRepository(repo) || repo !== input.destination) {
        throw new ProviderError(400, "Choose the GitHub repository before requesting approval.");
      }
    }
    return this.transaction(ownerId, async (record) => {
      const current = await this.requireInTx(ownerId, record, connectionId);
      const digest = hashPayload({
        ownerId,
        runId: runId ?? null,
        connectionId,
        app: current.connection.app,
        capability: input.capability,
        destination: input.destination,
        payload: input.payload,
        ...(input.binding ? { binding: input.binding } : {}),
      });
      const existing = current.pending.find((item) => item.approval.operationId === input.operationId);
      if (existing) {
        if (existing.payloadHash !== digest || existing.approval.connectionId !== connectionId || existing.runId !== runId) {
          throw new ProviderError(409, "Operation ID already used with a different payload");
        }
        return {
          ...existing.approval,
          app: existing.app,
          capability: existing.capability,
          destination: existing.destination,
          payloadHash: existing.payloadHash,
          preview: existing.preview,
          runId: existing.runId,
        };
      }
      const approval: DraftApproval = {
        id: randomUUID(),
        connectionId,
        operationId: input.operationId,
        summary: input.summary.slice(0, 500),
        status: "pending",
      };
      const stored: StoredPending = {
        approval,
        app: current.connection.app,
        capability: input.capability,
        destination: input.destination,
        payloadHash: digest,
        payload: input.payload,
        preview: input.preview?.slice(0, 4000),
        runId,
        ...(input.binding ? { binding: input.binding } : {}),
      };
      current.pending.push(stored);
      await this.write(ownerId, record);
      return {
        ...approval,
        app: stored.app,
        capability: stored.capability,
        destination: stored.destination,
        payloadHash: stored.payloadHash,
        preview: stored.preview,
        runId: stored.runId,
      };
    });
  }

  /** Persist uncertainty before a non-idempotent upstream call, including crashes after it commits. */
  async respondApproval(
    ownerId: string,
    approvalId: string,
    decision: "approve" | "deny",
    runId?: string,
    executor?: (pending: StoredPending, account: StoredAccount) => Promise<unknown>,
    expected?: ExpectedApprovalBinding,
    beforeDispatch?: () => "stale" | "expired" | undefined,
  ): Promise<DraftApproval> {
    return this.transaction(ownerId, async (record) => {
      let account: StoredAccount | undefined;
      let pending: StoredPending | undefined;
      for (const candidate of Object.values(record.accounts)) {
        const hit = candidate.pending.find((item) => item.approval.id === approvalId && item.runId === runId);
        if (hit) {
          account = candidate;
          pending = hit;
          break;
        }
      }
      if (!account || !pending) throw new ProviderError(404, "Approval not found");
      const approval = pending.approval;
      if (expected) {
        const bindingMismatch = expected.binding && (
          pending.binding?.botId !== expected.binding.botId ||
          pending.binding?.occurrenceId !== expected.binding.occurrenceId ||
          pending.binding?.workflowId !== expected.binding.workflowId ||
          pending.binding?.workflowVersion !== expected.binding.workflowVersion ||
          pending.binding?.nodeId !== expected.binding.nodeId
        );
        if ((expected.connectionId && approval.connectionId !== expected.connectionId) ||
            (expected.payloadHash && pending.payloadHash !== expected.payloadHash) ||
            (expected.destination && pending.destination !== expected.destination) ||
            (expected.capability && pending.capability !== expected.capability) ||
            bindingMismatch) {
          throw new ProviderError(409, "Approval binding no longer matches the requested action");
        }
      }
      if (approval.status !== "pending") {
        if (runId && (approval.status === "uncertain" || approval.status === "stale" ||
            approval.status === (decision === "approve" ? "approved" : "denied"))) return { ...approval };
        throw new ProviderError(409, "Approval no longer pending");
      }
      if (decision === "deny") {
        approval.status = "denied";
      } else {
        try { await this.requireInTx(ownerId, record, approval.connectionId); }
        catch (error) {
          if (runId && pending.approval.status === "stale") return { ...approval };
          throw error;
        }
        // Recheck caller-owned invariants (e.g., superseded workflow version or expired deadline) immediately before dispatch.
        const blocked = beforeDispatch?.();
        if (blocked === "stale" || blocked === "expired") {
          approval.status = "stale";
          await this.write(ownerId, record);
          return { ...approval };
        }
        if (executor) {
          approval.status = "uncertain";
          await this.write(ownerId, record);
          // Persistence can outlast the workflow deadline or race with a version edit.
          if (beforeDispatch?.()) {
            approval.status = "stale";
            await this.write(ownerId, record);
            return { ...approval };
          }
          const grant: ApprovedExecutionContext = {
            ownerId,
            connectionId: account.connection.id,
            app: pending.app,
            capability: pending.capability,
            destination: pending.destination,
            payloadHash: pending.payloadHash,
            approvalId: pending.approval.id,
            payload: pending.payload,
          };
          try {
            await readOnlyScope.run(false, () => approvedExecution.run(grant, () => executor(pending, account)));
          }
          catch (error) {
            if (error instanceof ProviderError && error.revoked) {
              this.markRevoked(account, ownerId);
              await this.write(ownerId, record);
            }
            if (error instanceof ProviderError && error.status === 400) {
              // Pre-flight validation fails before any upstream HTTP dispatch, so mark stale instead of uncertain.
              approval.status = "stale";
              await this.write(ownerId, record);
              console.warn("Connected write rejected before dispatch", {
                app: pending.app, capability: pending.capability, workflow: Boolean(pending.binding?.workflowId),
                status: 400,
              });
              throw error;
            }
            // Record only the operation and a safe category. A lost response must never cause a second dispatch.
            console.warn("Connected write unconfirmed", {
              app: pending.app, capability: pending.capability, workflow: Boolean(pending.binding?.workflowId),
              status: error instanceof ProviderError ? error.status : "unknown",
            });
            return { ...approval };
          }
        } else if (this.broker && account.providerAccountId && pending.draft) {
          approval.status = "uncertain";
          await this.write(ownerId, record);
          try { await this.broker.createDraft(ownerId, account.providerAccountId, pending.draft); }
          catch (error) {
            if (error instanceof ProviderError && error.status === 400) {
              approval.status = "stale";
              await this.write(ownerId, record);
              throw error;
            }
            return { ...approval };
          }
        } else if (pending.draft) {
          account.drafts.push(pending.draft);
        }
        approval.status = "approved";
      }
      await this.write(ownerId, record);
      return { ...approval };
    });
  }

  /** Remove only the deleted conversation's approval payloads. Keep grants and app artifacts. */
  async forgetRunApprovals(ownerId: string, runIds: string[]) {
    const deleted = new Set(runIds);
    if (!deleted.size) return;
    await this.transaction(ownerId, async record => {
      let changed = false;
      for (const account of Object.values(record.accounts)) {
        const keep = account.pending.filter(item => !item.runId || !deleted.has(item.runId));
        if (keep.length === account.pending.length) continue;
        account.pending = keep;
        changed = true;
      }
      if (changed) await this.write(ownerId, record);
    });
  }

  /** Durably mark a superseded pending approval stale so provider storage matches actor state. */
  async markApprovalStale(ownerId: string, approvalId: string, runId?: string): Promise<boolean> {
    return this.transaction(ownerId, async (record) => {
      for (const account of Object.values(record.accounts)) {
        const hit = account.pending.find((item) => item.approval.id === approvalId && item.runId === runId);
        if (!hit) continue;
        if (hit.approval.status !== "pending") return false;
        hit.approval.status = "stale";
        await this.write(ownerId, record);
        return true;
      }
      return false;
    });
  }

  /** Execute a read-only call against an owner's active connection. Writes are blocked inside this scope. */
  async runWithConnection<T>(ownerId: string, connectionId: string, task: (account: StoredAccount) => Promise<T>): Promise<T> {
    return this.transaction(ownerId, async (record) => {
      const account = await this.requireInTx(ownerId, record, connectionId);
      try {
        return await readOnlyScope.run(true, () => task(account));
      } catch (error) {
        if (error instanceof ProviderError && error.revoked) {
          this.markRevoked(account, ownerId);
          await this.write(ownerId, record);
        }
        throw error;
      }
    });
  }
}

let configured: ConnectionService | undefined;

/** Use one broker for HTTP and actor actions so both share the same approval queue. */
export function configuredGmailConnections() {
  if (process.env.LOOMY_TOOL_PROVIDER !== "composio" || !process.env.COMPOSIO_API_KEY) return undefined;
  const directory = process.env.LOOMY_PROVIDER_DATA_DIR ?? join(process.cwd(), ".rivet", "provider-data");
  if (!configured) {
    const store = new FixtureStore(directory);
    const { GOOGLE_OAUTH_CLIENT_ID: client, GOOGLE_OAUTH_CLIENT_SECRET: secret, GOOGLE_OAUTH_TOKEN_KEY: tokenKey, LOOMY_PUBLIC_ORIGIN: origin } = process.env;
    const broker = client && secret && tokenKey && origin
      ? new GoogleBroker(process.env.COMPOSIO_API_KEY, store, { client, secret, origin, encryptionKey: Buffer.from(tokenKey, "base64") })
      : new ComposioGmail(process.env.COMPOSIO_API_KEY);
    configured = new ConnectionService(store, broker);
  }
  return configured;
}

const fixtureByDir = new Map<string, ConnectionService>();

/** Resolve the shared fixture or Composio broker matching LOOMY_TOOL_PROVIDER. */
export function configuredConnections(): ConnectionService | undefined {
  const mode = process.env.LOOMY_TOOL_PROVIDER ?? "fixture";
  if (mode === "composio") return configuredGmailConnections();
  if (mode === "fixture") {
    const directory = process.env.LOOMY_PROVIDER_DATA_DIR ?? join(process.cwd(), ".rivet", "provider-data");
    let service = fixtureByDir.get(directory);
    if (!service) {
      service = new ConnectionService(new FixtureStore(directory));
      fixtureByDir.set(directory, service);
    }
    return service;
  }
  return undefined;
}
