import { boundedForm } from "./multipart.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import sharp from "sharp";
import { chatImageLimits as limits } from "@loomy/contracts";
import { chatImages, ProviderError } from "@loomy/providers";

const replyTarget = z.object({ runId: z.uuid(), eventId: z.int().positive().optional() }).strict();
export const textMessage = z.object({
  prompt: z.string().trim().min(1).max(20_000),
  replyTo: replyTarget.optional(),
}).strict();

/** Decode the actual format, apply camera orientation and strip metadata before storage. */
async function prepare(file: File) {
  if (file.size > limits.bytes) throw new ProviderError(413, "Each image must be 5 MB or smaller.");
  try {
    const image = sharp(await file.arrayBuffer(), {limitInputPixels: 50_000_000, failOn:"warning"});
    const {format, pages} = await image.metadata();
    if (!limits.types.includes(file.type) || file.type !== "image/" + format || (pages ?? 1) > 1) throw new Error();
    // Leave room for ten inline base64 images plus the text and tool definitions.
    for (const edge of [1800, 1280, 800, 512]) {
      const bytes = await image.clone().autoOrient().flatten({background:"white"})
        .resize(edge, edge, {fit:"inside", withoutEnlargement:true}).jpeg({quality:85}).toBuffer();
      if (bytes.length <= 450_000) return bytes;
    }
  } catch {
    throw new ProviderError(400, "Use a valid still JPEG, PNG or WebP image up to 50 megapixels.");
  }
  throw new ProviderError(400, "Could not resize image.");
}

export async function imageMessage(request: Request, ownerId: string, botId: string) {
  const max = limits.count * limits.bytes + 1024 * 1024;
  const tooLarge = new ProviderError(413, "Send up to 10 images of 5 MB each.");
  const form = await boundedForm(request, max, tooLarge);
  const prompt = form.get("prompt") ?? "";
  const files = form.getAll("images");
  const reply = form.get("replyTo");
  if (typeof prompt !== "string" || prompt.trim().length > 20_000 || !files.length || files.length > limits.count ||
      form.getAll("prompt").length > 1 || form.getAll("replyTo").length > 1 ||
      [...form.keys()].some(key => !["prompt", "images", "replyTo"].includes(key))) {
    throw new ProviderError(400, "Send a message with 1 to 10 images.");
  }
  const replyTo = reply === null ? undefined : replyTarget.parse(JSON.parse(z.string().parse(reply)));
  const images = [];
  for (const file of files) {
    if (typeof file === "string") throw new ProviderError(400, "Expected an image file.");
    images.push(await prepare(file));
  }
  const store = chatImages(ownerId, botId);
  const imageIds = await Promise.all(images.map(async bytes => {
    const id = randomUUID();
    await store.write(id, bytes);
    return id;
  }));
  return {prompt:prompt.trim(), imageIds, replyTo};
}
