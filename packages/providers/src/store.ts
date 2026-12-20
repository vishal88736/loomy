import { DeleteObjectCommand, GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Fixture storage keys never include raw account identifiers or request paths. */
export function key(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class ProviderError extends Error {
  readonly retryAfterMs?: number;
  readonly revoked: boolean;
  constructor(
    readonly status: number,
    message: string,
    options?: { retryAfterMs?: number; revoked?: boolean },
  ) {
    super(message);
    this.retryAfterMs = options?.retryAfterMs;
    this.revoked = Boolean(options?.revoked);
  }
}

/** Parse an HTTP Retry-After header (seconds or HTTP-date), bounded to avoid stalling workers. */
export function parseRetryAfterMs(
  header: string | null | undefined,
  now = Date.now(),
  maxMs = 30_000,
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms, maxMs) : undefined;
  }
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  const delta = at - now;
  return delta > 0 ? Math.min(delta, maxMs) : undefined;
}

/** Bound an asynchronous provider call with a cleared timeout, mapping expiry to a ProviderError. */
export async function withTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  message: string,
  status = 504,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProviderError(status, message)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Minimal private fixture storage; atomic renames prevent partial profile writes. */
export class FixtureStore {
  constructor(private readonly directory: string) {}

  /** Idempotent deletion of one private fixture object. */
  async remove(namespace: string, id: string) {
    await rm(join(this.directory, namespace, key(id)), { force: true });
  }

  async read<T>(namespace: string, id: string): Promise<T | undefined> {
    try {
      return JSON.parse(await readFile(join(this.directory, namespace, key(id)), "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async write<T>(namespace: string, id: string, data: T): Promise<void> {
    const dir = join(this.directory, namespace);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, key(id));
    const temp = path + "." + randomUUID();
    try {
      await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  }
}

/** Keep chat media outside the run index, scoped to the authenticated owner and bot. */
export function chatImages(owner: string, bot: string) {
  const bucket = process.env.LOOMY_ARTIFACTS_BUCKET;
  const local = new FixtureStore(process.env.LOOMY_PROVIDER_DATA_DIR ?? join(process.cwd(), ".rivet", "provider-data"));
  const path = (id: string) => (process.env.LOOMY_ARTIFACTS_PREFIX ?? "loomy/artifacts/") +
    "chat/" + key(owner) + "/" + key(bot) + "/" + key(id) + ".jpg";
  return {
    async remove(id: string) {
      if (!bucket) return local.remove("chat", path(id));
      await imageClient().send(new DeleteObjectCommand({ Bucket: bucket, Key: path(id) }));
    },
    async write(id: string, bytes: Buffer) {
      if (!bucket) return local.write("chat", path(id), bytes.toString("base64"));
      await imageClient().send(new PutObjectCommand({Bucket:bucket, Key:path(id), Body:bytes, ContentType:"image/jpeg"}));
    },
    async read(id: string) {
      if (!bucket) return local.read<string>("chat", path(id));
      try {
        const result = await imageClient().send(new GetObjectCommand({Bucket:bucket, Key:path(id)}));
        return result.Body?.transformToString("base64");
      } catch (error) {
        if (error instanceof NoSuchKey) return undefined;
        throw error;
      }
    },
  };
}

let client: S3Client | undefined;
function imageClient() {
  return client ??= new S3Client({region:process.env.AWS_REGION});
}
