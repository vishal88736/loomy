import { afterEach, expect, test, vi } from "vitest";
import { dictate } from "./dictation.js";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

test("only finished clips count, using provider duration even without token counts", async () => {
  vi.stubEnv("LOOMY_MODEL_PROVIDER", "sarvam");
  vi.stubEnv("SARVAM_API_KEY", "fixture");
  const clip = new File(["audio"], "clip.webm", {type:"audio/webm"});
  const response = {text:" Hello ", usage:{audio_duration_s:2.575}, degraded:null};
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json(response))
    .mockResolvedValueOnce(Response.json({...response, degraded:"timeout"}))
    .mockResolvedValueOnce(new Response("private provider details", {status:500})));
  expect(await dictate(clip)).toEqual({text:"Hello", seconds:2.575});
  expect(await dictate(clip)).toEqual({text:"Hello", seconds:0});
  await expect(dictate(clip)).rejects.toMatchObject({status:502, message:"Couldn’t transcribe audio. Try again."});
});

test("Bedrock chat uses the dedicated dictation credential", async () => {
  vi.stubEnv("LOOMY_MODEL_PROVIDER", "bedrock");
  vi.stubEnv("SARVAM_API_KEY", "");
  vi.stubEnv("SARVAM_DICTATION_API_KEY", "voice-only");
  const fetchClip = vi.fn().mockResolvedValue(Response.json({ text: "Hello", degraded: null, usage: { audio_duration_s: 2 } }));
  vi.stubGlobal("fetch", fetchClip);
  expect(await dictate(new File(["audio"], "clip.webm", { type: "audio/webm" }))).toEqual({ text: "Hello", seconds: 2 });
  expect(fetchClip.mock.calls[0][1].headers["api-subscription-key"]).toBe("voice-only");
});
