import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Connection, DraftApproval } from "@loomy/contracts";
import { ComposioGmail } from "./composio.js";
import { FixtureStore, ProviderError } from "./store.js";

type Draft = { operationId: string; subject: string; body: string };
type Pending = { approval: DraftApproval; draft: Draft; runId?: string };
type Account = {
  connection: Connection;
  providerAccountId?: string;
  attemptExpiresAt?: number;
  pending: Pending[];
  drafts: Draft[];
};

function draftInput(draft: Draft) {
  if (!draft.operationId || draft.operationId.length > 128 || !draft.subject.trim() || draft.subject.length > 512 ||
      /[\r\n\0]/.test(draft.subject) || typeof draft.body !== "string" || draft.body.length > 10_000) {
    throw new ProviderError(400, "Invalid draft");
  }
}

/** Per-owner brokerage shared by the API and native runner on the single host. */
export class ConnectionService {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly namespace: string;

  constructor(private readonly store: FixtureStore, private readonly gmail?: ComposioGmail) {
    this.namespace = gmail ? "gmail-accounts" : "accounts";
  }

  /** A per-owner serialized transaction avoids racing approval and revoke/reconnect. */
  private transaction<T>(ownerId: string, task: (account: Account | undefined) => Promise<T>): Promise<T> {
    const result = (this.queues.get(ownerId) ?? Promise.resolve()).then(async () =>
      task(await this.store.read<Account>(this.namespace, ownerId)));
    const settled = result.catch(() => {});
    this.queues.set(ownerId, settled);
    void settled.then(() => { if (this.queues.get(ownerId) === settled) this.queues.delete(ownerId); });
    return result;
  }

  private write(ownerId: string, account: Account) {
    return this.store.write(this.namespace, ownerId, account);
  }

  private markRevoked(account: Account) {
    account.connection.status = "revoked";
    delete account.connection.connectLink;
    for (const pending of account.pending) {
      if (pending.approval.status === "pending") pending.approval.status = "stale";
    }
  }

  private async refresh(ownerId: string, account: Account) {
    if (!this.gmail || !account.providerAccountId || account.connection.status === "revoked") return;
    const observed = await this.gmail.status(ownerId, account.providerAccountId);
    if (observed === "connected") {
      if (account.connection.status === "connected") return;
      account.connection.status = "connected";
      delete account.connection.connectLink;
    } else if (observed === "revoked" || account.connection.status === "connected" || Date.now() >= (account.attemptExpiresAt ?? 0)) {
      this.markRevoked(account);
    } else {
      return;
    }
    await this.write(ownerId, account);
  }

  async list(ownerId: string): Promise<Connection[]> {
    return this.transaction(ownerId, async account => {
      if (!account) return [];
      await this.refresh(ownerId, account);
      return [account.connection];
    });
  }

  /** Only an authenticated owner's explicit connect request can open a Gmail authorization. */
  async connect(ownerId: string): Promise<Connection> {
    return this.transaction(ownerId, async account => {
      if (account) {
        await this.refresh(ownerId, account);
        if (account.connection.status !== "revoked") return account.connection;
      }
      const attempt = await this.gmail?.startConnection(ownerId);
      const connection: Connection = attempt
        ? { id: randomUUID(), app: "gmail", status: "pending", connectLink: attempt.connectLink }
        : { id: randomUUID(), app: "fixture-inbox", status: "connected" };
      await this.write(ownerId, {
        connection, drafts: account?.drafts ?? [], pending: account?.pending ?? [],
        ...(attempt && { providerAccountId: attempt.providerAccountId, attemptExpiresAt: Date.now() + 15 * 60_000 }),
      });
      return connection;
    });
  }

  private owned(account: Account | undefined, connectionId: string): Account {
    if (!account || account.connection.id !== connectionId) throw new ProviderError(404, "Connection not found");
    return account;
  }

  private async requireConnection(ownerId: string, account: Account | undefined, connectionId: string) {
    const current = this.owned(account, connectionId);
    await this.refresh(ownerId, current);
    if (current.connection.status !== "connected") throw new ProviderError(409, "Connect your inbox in Connections first");
    return current;
  }

  async revoke(ownerId: string, connectionId: string): Promise<Connection> {
    return this.transaction(ownerId, async account => {
      const current = this.owned(account, connectionId);
      if (current.providerAccountId) await this.gmail?.revoke(ownerId, current.providerAccountId);
      this.markRevoked(current);
      await this.write(ownerId, current);
      return current.connection;
    });
  }

  async read(ownerId: string, connectionId: string): Promise<{ messages: {subject: string; body: string}[]; drafts: Draft[] }> {
    return this.transaction(ownerId, async account => {
      const current = await this.requireConnection(ownerId, account, connectionId);
      const messages = this.gmail && current.providerAccountId
        ? await this.gmail.read(ownerId, current.providerAccountId)
        : [{ subject: "Welcome to the demo inbox", body: "This test message is not from an external account." }];
      return { messages, drafts: current.drafts };
    });
  }

  /** Operation IDs deduplicate staging of a draft across a durable model retry. */
  async requestDraft(ownerId: string, connectionId: string, draft: Draft, runId?: string): Promise<DraftApproval> {
    draftInput(draft);
    return this.transaction(ownerId, async account => {
      const current = await this.requireConnection(ownerId, account, connectionId);
      const existing = current.pending.find(p => p.approval.operationId === draft.operationId);
      if (existing) {
        if (existing.draft.subject !== draft.subject || existing.draft.body !== draft.body ||
            existing.approval.connectionId !== connectionId || existing.runId !== runId) {
          throw new ProviderError(409, "Operation ID already used with a different payload");
        }
        return existing.approval;
      }
      const approval: DraftApproval = {
        id: randomUUID(), connectionId, operationId: draft.operationId,
        summary: "Create draft: " + draft.subject, status: "pending",
      };
      current.pending.push({ approval, draft: { ...draft }, runId });
      await this.write(ownerId, current);
      return approval;
    });
  }

  /** Persist uncertainty before a non-idempotent upstream call, including crashes after it commits. */
  async respondApproval(ownerId: string, approvalId: string, decision: "approve" | "deny", runId?: string): Promise<DraftApproval> {
    return this.transaction(ownerId, async account => {
      const pending = account?.pending.find(p => p.approval.id === approvalId && p.runId === runId);
      if (!account || !pending) throw new ProviderError(404, "Approval not found");
      const approval = pending.approval;
      if (approval.status !== "pending") {
        if (runId && (approval.status === "uncertain" || approval.status === "stale" ||
            approval.status === (decision === "approve" ? "approved" : "denied"))) return approval;
        throw new ProviderError(409, "Approval no longer pending");
      }
      if (decision === "deny") {
        approval.status = "denied";
      } else {
        try { await this.requireConnection(ownerId, account, approval.connectionId); }
        catch (error) {
          if (runId && pending.approval.status === "stale") return approval;
          throw error;
        }
        if (this.gmail && account.providerAccountId) {
          approval.status = "uncertain";
          await this.write(ownerId, account);
          try { await this.gmail.createDraft(ownerId, account.providerAccountId, pending.draft); }
          catch { return approval; }
        } else {
          account.drafts.push(pending.draft);
        }
        approval.status = "approved";
      }
      await this.write(ownerId, account);
      return approval;
    });
  }
}

let configured: ConnectionService | undefined;

/** Use one broker for HTTP and actor actions so both share the same approval queue. */
export function configuredGmailConnections() {
  if (process.env.LOOMY_TOOL_PROVIDER !== "composio" || !process.env.COMPOSIO_API_KEY) return undefined;
  const directory = process.env.LOOMY_PROVIDER_DATA_DIR ?? join(process.cwd(), ".rivet", "provider-data");
  configured ??= new ConnectionService(new FixtureStore(directory), new ComposioGmail(process.env.COMPOSIO_API_KEY));
  return configured;
}
