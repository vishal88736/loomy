/** Input validation and account-bound transport shared by the REST adapters. */
import { ProviderError } from "./store.js";
import type { AppId } from "@loomy/contracts";
import { isGitHubRepository } from "@loomy/contracts/apps";

export type AdapterProxy = <T>(app: AppId, url: string, method: "GET" | "POST" | "PATCH" | "PUT", body?: unknown, headers?: Record<string, string>) => Promise<T>;

export const ID_RE = /^[A-Za-z0-9_-]{3,128}$/;
export const RANGE_RE = /^[A-Za-z0-9 _'-]{1,64}![A-Za-z0-9:]{2,20}$/;
export const SLACK_CH_RE = /^[CGD][A-Z0-9]{4,32}$/;
export const SPACE_RE = /^spaces\/[A-Za-z0-9_-]{3,64}$/;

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
  if (draft.to && /[\r\n\0]/.test(draft.to)) throw new ProviderError(400, "Invalid recipient");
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
    ...(draft.to ? ["To: " + draft.to] : []),
    "Subject: " + parts.join("\r\n "),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    encodedBody.match(/.{1,76}/g)?.join("\r\n") ?? "",
  ].join("\r\n");
  return Buffer.from(mime).toString("base64url");
}
