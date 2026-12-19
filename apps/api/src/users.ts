/** Minimal zero-dependency DynamoDB user registry using AWS SigV4 + IMDSv2/env credentials. */
import { createHash, createHmac } from "node:crypto";
import type { VerifiedIdentity } from "./auth.js";

export type UserRecord = {
  ownerId: string;
  sub: string;
  email: string;
  name?: string;
  picture?: string;
  provider: string;
  plan: string;
  /** Positive integer token cap per 7 days, 0 to block AI runs until activated, or null for unlimited. */
  weeklyTokenLimit: number | null;
  status: "active" | "suspended";
  createdAt: string;
  lastLoginAt: string;
};

type AwsCreds = { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiresAt?: number };
let cachedCreds: AwsCreds | undefined;

async function awsCredentials(): Promise<AwsCreds> {
  if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    return {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      sessionToken: process.env.AWS_SESSION_TOKEN,
    };
  }
  if (cachedCreds && (!cachedCreds.expiresAt || cachedCreds.expiresAt > Date.now() + 300_000)) {
    return cachedCreds;
  }
  const tokenRes = await fetch("http://169.254.169.254/latest/api/token", {
    method: "PUT",
    headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
    signal: AbortSignal.timeout(3_000),
  });
  if (!tokenRes.ok) throw new Error("Unable to fetch IMDSv2 token");
  const token = await tokenRes.text();
  const roleRes = await fetch("http://169.254.169.254/latest/meta-data/iam/security-credentials/", {
    headers: { "X-aws-ec2-metadata-token": token },
    signal: AbortSignal.timeout(3_000),
  });
  if (!roleRes.ok) throw new Error("Unable to read instance IAM role");
  const role = (await roleRes.text()).trim();
  const credRes = await fetch(`http://169.254.169.254/latest/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, {
    headers: { "X-aws-ec2-metadata-token": token },
    signal: AbortSignal.timeout(3_000),
  });
  if (!credRes.ok) throw new Error("Unable to read instance credentials");
  const body = await credRes.json() as { AccessKeyId: string; SecretAccessKey: string; Token?: string; Expiration?: string };
  cachedCreds = {
    accessKeyId: body.AccessKeyId,
    secretAccessKey: body.SecretAccessKey,
    sessionToken: body.Token,
    expiresAt: body.Expiration ? Date.parse(body.Expiration) : undefined,
  };
  return cachedCreds;
}

const sha256Hex = (data: string) => createHash("sha256").update(data, "utf8").digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data, "utf8").digest();

async function dynamoCall<T>(target: string, payload: Record<string, unknown>): Promise<T> {
  const region = process.env.AWS_REGION?.trim() || "ap-south-1";
  const host = `dynamodb.${region}.amazonaws.com`;
  const service = "dynamodb";
  const creds = await awsCredentials();
  const body = JSON.stringify(payload);
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    "content-type": "application/x-amz-json-1.0",
    host,
    "x-amz-date": amzDate,
    "x-amz-target": `DynamoDB_20120810.${target}`,
  };
  if (creds.sessionToken) headers["x-amz-security-token"] = creds.sessionToken;
  const sortedNames = Object.keys(headers).sort();
  const canonicalHeaders = sortedNames.map(name => `${name}:${headers[name]}\n`).join("");
  const signedHeaders = sortedNames.join(";");
  const canonicalRequest = ["POST", "/", "", canonicalHeaders, signedHeaders, sha256Hex(body)].join("\n");
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${creds.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const response = await fetch(`https://${host}/`, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({})) as { __type?: string; message?: string };
    const error = new Error(err.__type || `DynamoDB ${target} failed (${response.status})`);
    (error as Error & { code?: string }).code = err.__type;
    throw error;
  }
  return await response.json() as T;
}

type DdbItem = Record<string, { S?: string; N?: string; NULL?: boolean }>;

function parseUser(item: DdbItem): UserRecord {
  const limitAttr = item.weeklyTokenLimit;
  const weeklyTokenLimit = limitAttr?.NULL ? null
    : limitAttr?.N !== undefined ? Number(limitAttr.N)
    : 0;
  return {
    ownerId: item.ownerId?.S ?? "",
    sub: item.sub?.S ?? "",
    email: item.email?.S ?? "",
    name: item.name?.S,
    picture: item.picture?.S,
    provider: item.provider?.S ?? "cognito",
    plan: item.plan?.S ?? "none",
    weeklyTokenLimit: weeklyTokenLimit === null || (Number.isSafeInteger(weeklyTokenLimit) && weeklyTokenLimit >= 0) ? weeklyTokenLimit : 0,
    status: item.status?.S === "suspended" ? "suspended" : "active",
    createdAt: item.createdAt?.S ?? "",
    lastLoginAt: item.lastLoginAt?.S ?? "",
  };
}

const userCache = new Map<string, { record: UserRecord; expiresAt: number }>();

const defaultFreeTokens = () => {
  const raw = process.env.LOOMY_DEFAULT_FREE_TOKENS ?? "25000";
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 25_000;
};

/** Create new users with a small free weekly allowance (default 25,000 tokens). */
export async function syncUser(identity: VerifiedIdentity): Promise<UserRecord | null> {
  const table = process.env.LOOMY_USERS_TABLE?.trim();
  if (!table) return null;
  const cached = userCache.get(identity.ownerId);
  if (cached && cached.expiresAt > Date.now()) return cached.record;

  const now = new Date().toISOString();
  const existing = await dynamoCall<{ Item?: DdbItem }>("GetItem", {
    TableName: table,
    Key: { ownerId: { S: identity.ownerId } },
    ConsistentRead: true,
  });

  let record: UserRecord;
  if (!existing.Item) {
    const email = (identity.email ?? "").trim().toLowerCase();
    const freeLimit = defaultFreeTokens();
    const item: DdbItem = {
      ownerId: { S: identity.ownerId },
      sub: { S: identity.sub },
      email: { S: email },
      provider: { S: identity.provider },
      plan: { S: freeLimit > 0 ? "free" : "none" },
      weeklyTokenLimit: { N: String(freeLimit) },
      status: { S: "active" },
      createdAt: { S: now },
      lastLoginAt: { S: now },
    };
    if (identity.name) item.name = { S: identity.name };
    if (identity.picture) item.picture = { S: identity.picture };
    try {
      await dynamoCall("PutItem", {
        TableName: table,
        Item: item,
        ConditionExpression: "attribute_not_exists(ownerId)",
      });
      record = parseUser(item);
    } catch (error) {
      if ((error as { code?: string }).code?.includes("ConditionalCheckFailedException")) {
        const refetch = await dynamoCall<{ Item?: DdbItem }>("GetItem", {
          TableName: table,
          Key: { ownerId: { S: identity.ownerId } },
          ConsistentRead: true,
        });
        if (!refetch.Item) throw error;
        record = parseUser(refetch.Item);
      } else {
        throw error;
      }
    }
  } else {
    record = parseUser(existing.Item);
    const stale = !record.lastLoginAt || Date.now() - Date.parse(record.lastLoginAt) > 5 * 60_000;
    const nextEmail = (identity.email ?? record.email).trim().toLowerCase();
    if (stale || nextEmail !== record.email || (identity.name && identity.name !== record.name) || (identity.picture && identity.picture !== record.picture)) {
      const names: Record<string, string> = { "#ll": "lastLoginAt", "#em": "email" };
      const values: DdbItem = { ":ll": { S: now }, ":em": { S: nextEmail } };
      const sets = ["#ll = :ll", "#em = :em"];
      if (identity.name) { names["#nm"] = "name"; values[":nm"] = { S: identity.name }; sets.push("#nm = :nm"); }
      if (identity.picture) { names["#pc"] = "picture"; values[":pc"] = { S: identity.picture }; sets.push("#pc = :pc"); }
      await dynamoCall("UpdateItem", {
        TableName: table,
        Key: { ownerId: { S: identity.ownerId } },
        UpdateExpression: `SET ${sets.join(", ")}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      });
      record = { ...record, email: nextEmail, name: identity.name ?? record.name, picture: identity.picture ?? record.picture, lastLoginAt: now };
    }
  }
  userCache.set(identity.ownerId, { record, expiresAt: Date.now() + 60_000 });
  return record;
}
