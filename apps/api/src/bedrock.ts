import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { observeUsage, type Meter } from "./sarvam.js";

export const defaultBedrockModel = "apac.amazon.nova-lite-v1:0";

export function bedrockModelId() {
  return process.env.LOOMY_BEDROCK_MODEL?.trim() || defaultBedrockModel;
}

export function bedrockRef() {
  return { provider: "amazon-bedrock", modelId: bedrockModelId() };
}

/** Bedrock Converse adapter authenticated via the host IAM role / AWS credential chain. */
export function bedrockModels(onProviderEvent?: () => void, meter?: Meter) {
  const region = process.env.AWS_REGION?.trim() || "ap-south-1";
  const id = bedrockModelId();
  const models = createModels();
  const model: Model<"bedrock-converse-stream"> = {
    id,
    name: id,
    api: "bedrock-converse-stream",
    provider: "amazon-bedrock",
    baseUrl: `https://bedrock-runtime.${region}.amazonaws.com`,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4096,
  };
  const provider = createProvider({
    id: "amazon-bedrock",
    name: "Amazon Bedrock",
    models: [model],
    api: bedrockConverseStreamApi(),
    auth: {
      apiKey: {
        name: "AWS credentials",
        // Always allow ambient EC2 IMDSv2 / SDK default credential chain resolution.
        resolve: async () => ({ auth: {}, source: "AWS credential chain" }),
      },
    },
  });
  if (onProviderEvent || meter) {
    const original = provider.streamSimple.bind(provider);
    provider.streamSimple = (streamModel, context, options) => {
      meter?.check();
      const stream = original(streamModel, context, {
        ...options,
        onProviderStreamEvent: async (data, activeModel) => {
          onProviderEvent?.();
          await options?.onProviderStreamEvent?.(data, activeModel);
        },
      });
      if (meter) void observeUsage(stream.result(), meter);
      return stream;
    };
  }
  models.setProvider(provider);
  return models;
}
