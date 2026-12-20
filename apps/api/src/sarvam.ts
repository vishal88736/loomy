import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { UsageReceipt } from "./state.js";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

export type Meter = {
  blocked?: boolean;
  limit?: number | null;
  check(): void;
  reconcile: boolean;
  record(receipt: Omit<UsageReceipt, "botId">): void;
};

type MeteredMessage = AssistantMessage & { loomyUsage?: {id: string; at: number} };

/** A local ID distinguishes retries even when the provider omits or reuses response IDs. */
export function receiptFor(message: MeteredMessage, fallback: {id:string; at:number}) {
  if (!message.usage) return;
  const {input, cacheRead = 0, cacheWrite = 0, output} = message.usage;
  const totalInput = input + cacheRead + cacheWrite;
  if (![totalInput, output].every(n => Number.isSafeInteger(n) && n >= 0) || !(totalInput + output)) return;
  return {...(message.loomyUsage ?? fallback), input:totalInput, output};
}

/** Observe without changing the provider result or rejecting the chat on an accounting error. */
export async function observeUsage(result: Promise<MeteredMessage>, meter: Meter) {
  try {
    const message = await result;
    const stamp = {id:randomUUID(), at:Date.now()};
    message.loomyUsage = stamp;
    const receipt = receiptFor(message, stamp);
    if (receipt) meter.record(receipt);
    else if (!["aborted", "error"].includes(message.stopReason)) meter.reconcile = true;
  } catch {
    meter.reconcile = true;
  }
}

export const flash = {provider:"sarvam", modelId:"glm5.3-flash"};

/** Verified Sarvam endpoint, with Pi-compatible OpenAI completion settings.
 * Resolve credentials per request; never put them in persisted model metadata.
 */
export function sarvamModels(onProviderEvent?: () => void, meter?: Meter) {
  const models = createModels();
  const model: Model<"openai-completions"> = {
    id:flash.modelId, name:"GLM 5.3 Flash", api:"openai-completions", provider:"sarvam",
    // Leave reasoning effort unset so Sarvam applies its own default.
    baseUrl:"https://api.sarvam.ai/v2", reasoning:false, input:["text","image"],
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:1048576, maxTokens:8192,
    compat:{supportsStore:false,supportsDeveloperRole:false,supportsReasoningEffort:false,maxTokensField:"max_tokens"},
  };
  const provider = createProvider({
    id:"sarvam", name:"Sarvam",
    // Keep the prior model resolvable for already prepared requests during recovery.
    models:[model, {...model, id:"glm5.3", name:"GLM 5.3", input:["text"]}], api:openAICompletionsApi(),
    auth:{apiKey:{name:"Sarvam",resolve:async ({ctx})=>{
      const key=await ctx.env("SARVAM_API_KEY");
      return key ? {auth:{apiKey:key,headers:{"api-subscription-key":key}}} : undefined;
    }}},
  });
  if (onProviderEvent || meter) {
    const original = provider.streamSimple.bind(provider);
    provider.streamSimple = (model, context, options) => {
      meter?.check();
      const stream = original(model, context, {
        ...options,
        onProviderStreamEvent: async (data, streamModel) => {
          onProviderEvent?.();
          await options?.onProviderStreamEvent?.(data,streamModel);
        },
      });
      // Observe the terminal response once, independent of Pi replay or UI subscriptions.
      if (meter) void observeUsage(stream.result(), meter);
      return stream;
    };
  }
  models.setProvider(provider);
  return models;
}
