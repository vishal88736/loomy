/** Input validation and account-bound transport shared by the REST adapters. */
import { ProviderError } from "./store.js";
import type { AppId } from "@loomy/contracts";
import { isGitHubRepository } from "@loomy/contracts/apps";

export type AdapterProxy = <T>(app: AppId, url: string, method: "GET" | "POST" | "PATCH" | "PUT", body?: unknown, headers?: Record<string, string>) => Promise<T>;

export const ID_RE = /^[A-Za-z0-9_-]{3,128}$/;
/** Fixed first page of app-created albums. Neither the model nor the owner supplies a URL. */
export const LOOMY_ALBUMS_URL = "https://photoslibrary.googleapis.com/v1/albums?pageSize=10&excludeNonAppCreatedData=true";
export const CALENDAR_ID_RE = /^(?:primary|[A-Za-z0-9_-]{3,128}|[A-Za-z0-9._%+#-]{1,128}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,63})$/;
export const RANGE_RE = /^(?:'(?:[^'\x00-\x1f/\\]|''){1,100}'|[\p{L}\p{M}\p{N} _-]{1,64})!(?:[A-Za-z]{1,3}[1-9][0-9]{0,6}(?::[A-Za-z]{1,3}[1-9][0-9]{0,6})?|[A-Za-z]{1,3}:[A-Za-z]{1,3})$/u;
export const SLACK_CH_RE = /^[CGD][A-Z0-9]{4,32}$/;
export const SPACE_RE = /^spaces\/[A-Za-z0-9_-]{3,64}$/;
export const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
export const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const BARE_EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

/** Validate a bare email or RFC 5322 display-name mailbox ("Jane Doe <jane@example.com>"). */
export function normalizeRecipientEmail(value: unknown): string {
  if (typeof value === "string" && /[\x00-\x1F\x7F]/.test(value)) {
    throw new ProviderError(400, "Invalid recipient email");
  }
  const raw = asText(value, "recipient email", 320);
  if (BARE_EMAIL_RE.test(raw)) return raw;
  const display = /^(?:"([^"\\]{1,120})"|([^<>",;@]{1,120}))\s*<([^<>@\s]+@[^<>\s]+)>$/.exec(raw);
  if (!display) throw new ProviderError(400, "Invalid recipient email");
  const name = (display[1] ?? display[2]).trim();
  const address = display[3].trim();
  if (!name || !BARE_EMAIL_RE.test(address)) throw new ProviderError(400, "Invalid recipient email");
  return raw;
}

/** Validate an RFC 3339 timestamp, rejecting malformed strings and impossible calendar dates. */
export function assertRfc3339(value: unknown, label: string): string {
  const raw = asText(value, label, 64);
  if (!RFC3339_RE.test(raw) || !Number.isFinite(Date.parse(raw))) {
    throw new ProviderError(400, `Invalid ${label}`);
  }
  return raw;
}

/** Validate a YYYY-MM-DD calendar date without allowing overflow like 2026-02-31. */
export function isValidDateOnly(value: string): boolean {
  if (!DATE_ONLY_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Resolve an explicit GitHub repository before making any provider request. */
export function requireRepository(value: unknown): string {
  if (!isGitHubRepository(value)) throw new ProviderError(400, "Enter the actual GitHub owner and repository.");
  return value;
}

export function assertMatch(value: unknown, re: RegExp, label: string): string {
  if (typeof value !== "string" || !re.test(value.trim())) {
    throw new ProviderError(400, `Invalid ${label}`);
  }
  return value.trim();
}

export function asText(value: unknown, label: string, max = 4000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new ProviderError(400, `Invalid ${label}`);
  }
  return value.trim();
}

/** Encode an unsent Gmail draft with folded UTF-8 headers and a plain-text body. */
export function encodeDraft(draft: { subject: string; body: string; to?: string }) {
  const to = draft.to !== undefined ? normalizeRecipientEmail(draft.to) : undefined;
  const parts: string[] = [];
  let chunk = "";
  for (const character of draft.subject) {
    if (Buffer.byteLength(chunk + character) > 42) {
      parts.push("=?UTF-8?B?" + Buffer.from(chunk).toString("base64") + "?=");
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) parts.push("=?UTF-8?B?" + Buffer.from(chunk).toString("base64") + "?=");
  const encodedBody = Buffer.from(draft.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64");
  const mime = [
    ...(to ? ["To: " + to] : []),
    "Subject: " + parts.join("\r\n "),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    encodedBody.match(/.{1,76}/g)?.join("\r\n") ?? "",
  ].join("\r\n");
  return Buffer.from(mime).toString("base64url");
}
