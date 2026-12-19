import { createHash } from "node:crypto";

/** Bind Loomy ownership to a subject verified by the configured Supabase issuer. */
export function supabaseOwnerId(issuer: string, subject: string): string {
  return sha256(JSON.stringify([issuer, subject]));
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Compare the normalized login identifier without storing it in production configuration. */
export function passwordTestEmailHash(email: string): string {
  return sha256(email.trim().toLowerCase());
}

/** Parse the exact owner and email fingerprints permitted for password testing. */
export function passwordTestAccount(value: string | undefined) {
  const match = /^([a-f0-9]{64}):([a-f0-9]{64})$/.exec(value ?? "");
  return match ? { ownerId: match[1]!, emailHash: match[2]! } : null;
}

/** Evaluate the method claim only for a token the application has already verified. */
export function productionSessionAllowed(amr: unknown, ownerId: string, passwordAccount: string | undefined): boolean {
  if (!Array.isArray(amr)) return false;
  const methods = amr.flatMap((entry: unknown) =>
    typeof entry === "object" && entry !== null && "method" in entry ? [entry.method] : [],
  );
  return methods.includes("oauth") ||
    (methods.includes("password") && passwordTestAccount(passwordAccount)?.ownerId === ownerId);
}
