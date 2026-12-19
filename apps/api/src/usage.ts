/** Rolling account allowance, shared by interactive and scheduled model calls. */
import type { PlanUsage, PlanPercent } from "@loomy/contracts";
import type { OwnerState, UsageReceipt } from "./state.js";

const day = 86_400_000;
const week = 7 * day;
export const limitMessage = "You’ve used your weekly allowance. Open Profile → Settings → Usage to see when more becomes available.";
export const noPlanMessage = "Your account doesn’t have an active plan yet. Ask the administrator to activate your account to run AI tasks.";

export function weeklyLimit(value = process.env.LOOMY_WEEKLY_TOKEN_LIMIT ?? "4000000") {
  if (value === "unlimited") return null;
  if (!/^\d+$/.test(value)) throw new Error("Invalid LOOMY_WEEKLY_TOKEN_LIMIT");
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid LOOMY_WEEKLY_TOKEN_LIMIT");
  return limit;
}

export function resolveAllowance(state: OwnerState) {
  return state.weeklyTokenLimit !== undefined ? state.weeklyTokenLimit : weeklyLimit();
}

export type UsageBuffer = Record<string, UsageReceipt[]>;

/** Include unsettled calls in admission checks, even while a save is being retried. */
function recent(state: OwnerState, now: number, buffer: UsageBuffer = {}) {
  const unique = new Map<string, UsageReceipt>();
  for (const entry of [...state.usage, ...Object.values(buffer).flat()]) {
    if (entry.at > now - week) unique.set(entry.id, entry);
  }
  return [...unique.values()].sort((a, b) => a.at - b.at);
}

/** Apply the same account allowance to model turns and standalone dictation. */
export function hasAllowance(state: OwnerState, buffer: UsageBuffer, limit = resolveAllowance(state)) {
  if (limit === null) return true;
  if (limit <= 0) return false;
  return recent(state, Date.now(), buffer).reduce((sum, e) => sum + e.input + e.output, 0) < limit;
}

/** Check before each provider request, including continuations after tool calls. */
export function usageMeter(state: OwnerState, buffer: UsageBuffer, runId: string, botId: string, limit = resolveAllowance(state)) {
  return {
    available() {
      return hasAllowance(state, buffer, limit);
    },
    limit,
    blocked: false,
    reconcile: false,
    check() {
      if (!this.available()) {
        this.blocked = true;
        throw new Error(limit === 0 ? noPlanMessage : limitMessage);
      }
    },
    record(receipt: Omit<UsageReceipt, "botId">) {
      (buffer[runId] ??= []).push({...receipt, botId});
    },
  };
}

type Settlement = {
  state: OwnerState;
  buffer: UsageBuffer;
  recover(botId: string, base: number): Promise<UsageReceipt[]>;
  save(): Promise<void>;
  schedule(delay: number, attempt: number): Promise<unknown>;
  report(event: string, attempt: number): void;
};

/** Only retry accounting. A saved marker survives a crash until the ledger and its removal commit together. */
export async function settleUsage(job: Settlement, runId: string, attempt: number, reconcile: boolean) {
  const {state, buffer} = job;
  const pending = state.usagePending[runId];
  if (!pending || pending.attempt !== attempt) return;
  const marker = {...pending};
  let saving = false;
  try {
    // Dictation has no Pi turn to replay. Retry only its original receipt.
    if ("dictation" in marker) buffer[runId] = [marker.dictation];
    else if (reconcile) {
      const recovered = await job.recover(marker.botId, marker.base);
      // A wake-up and a scheduled retry can arrive together.
      if (state.usagePending[runId]?.attempt !== attempt) return;
      const combined = [...(buffer[runId] ?? []), ...recovered];
      buffer[runId] = [...new Map(combined.map(entry => [entry.id, entry])).values()];
    }
    state.usage = recent(state, Date.now(), {[runId]:buffer[runId] ?? []});
    delete state.usagePending[runId];
    saving = true;
    await job.save();
    delete buffer[runId];
  } catch {
    if (!saving && state.usagePending[runId]?.attempt !== attempt) return;
    const next = attempt + 1;
    const delay = Math.min(60_000, 1000 * 2 ** attempt);
    state.usagePending[runId] = {...marker, attempt:next, retryAt:Date.now() + delay};
    job.report(next >= 3 ? "UsageAccountingFailed" : "UsageAccountingRetry", next);
    try {
      await job.schedule(delay, next);
    } catch {
      job.report("UsageAccountingFailed", next);
    }
  }
}

export function usageSnapshot(state: OwnerState, now = Date.now(), limit = resolveAllowance(state), buffer: UsageBuffer = {}) {
  const days = Array.from({length: 7}, (_, i) => ({ end: now - (6 - i) * day, input: 0, output: 0 }));
  const totals = new Map<string, number>();
  const entries = recent(state, now, buffer);
  let input = 0, output = 0;
  for (const entry of entries) {
    const bucket = days[6 - Math.max(0, Math.floor((now - entry.at) / day))];
    bucket.input += entry.input;
    bucket.output += entry.output;
    input += entry.input;
    output += entry.output;
    totals.set(entry.botId, (totals.get(entry.botId) ?? 0) + entry.input + entry.output);
  }
  // A final request can cross the threshold. Show when another call can actually start.
  let remaining = input + output;
  let nextRecovery = null;
  if (limit === null || limit > 0) {
    for (const entry of entries) {
      remaining -= entry.input + entry.output;
      if (limit === null || remaining < limit) {
        nextRecovery = entry.at + week;
        break;
      }
    }
  }
  const bots = state.bots.filter(bot => totals.has(bot.id))
    .map(({id, name}) => ({id, name, tokens: totals.get(id)!}))
    .sort((a, b) => b.tokens - a.tokens);
  return { limit, input, output, days, bots, nextRecovery };
}

/** Explicitly select public fields so raw counts never reach the browser. */
export function planUsage(snapshot: ReturnType<typeof usageSnapshot>): PlanUsage {
  const {limit, input, output, nextRecovery, days, bots} = snapshot;
  if (limit === null) return {percent: null};
  if (limit <= 0) {
    return { percent: 100, nextRecovery: null, days: days.map(day => ({ end: day.end, percent: 0 })), bots: [] };
  }
  const share = (count: number): PlanPercent => {
    const tenths = Math.floor(count * 1000 / limit);
    return count && !tenths ? "<0.1" : Math.min(100, tenths / 10);
  };
  return {
    percent: share(input + output),
    nextRecovery,
    days: days.map(day => ({end: day.end, percent: share(day.input + day.output)})),
    bots: bots.map(({id, name, tokens}) => ({id, name, percent: share(tokens)})),
  };
}
