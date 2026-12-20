/** Short, ephemeral recordings. Only the transcript returns to the composer. */
import { ProviderError } from "@loomy/providers";
import { z } from "zod";
import { boundedForm } from "./multipart.js";

export async function audioClip(request: Request) {
  const tooLarge = new ProviderError(413, "Record up to 30 seconds of audio.");
  const form = await boundedForm(request, 10_000_000 + 4096, tooLarge);
  const file = form.get("audio");
  if (!(file instanceof File) || !file.size || [...form.keys()].length !== 1 ||
      !/^audio\/(webm|mp4|ogg)(;|$)/i.test(file.type)) {
    throw new ProviderError(400, "Send a single WebM, MP4 or Ogg recording.");
  }
  if (file.size > 10_000_000) throw tooLarge;
  return file;
}

const result = z.object({
  text: z.string(),
  degraded: z.string().nullable(),
  usage: z.object({audio_duration_s:z.number().nonnegative()}),
});

/** Derive the charge solely from Sarvam's response, even for an empty transcript. */
export async function dictate(file: File) {
  if (process.env.LOOMY_MODEL_PROVIDER === "fixture" || !process.env.LOOMY_MODEL_PROVIDER) {
    return {text:"Check my calendar", seconds:2};
  }
  const key = process.env.SARVAM_DICTATION_API_KEY?.trim() || process.env.SARVAM_API_KEY?.trim();
  if (!key) throw new ProviderError(503, "Voice dictation is unavailable. Contact the administrator.");
  const body = new FormData();
  body.set("file", file, "clip." + file.type.split(";")[0].slice(6));
  try {
    const response = await fetch("https://api.sarvam.ai/v2/dictate", {
      method:"POST", headers:{"api-subscription-key":key}, body, signal:AbortSignal.timeout(30_000),
    });
    if (response.status === 400 || response.status === 422) {
      throw new ProviderError(400, "Try a clear recording under 30 seconds.");
    }
    if (!response.ok) throw new Error();
    const clip = result.parse(await response.json());
    return {text:clip.text.trim(), seconds:clip.degraded === null ? clip.usage.audio_duration_s : 0};
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError(502, "Couldn’t transcribe audio. Try again.");
  }
}
