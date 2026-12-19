import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, test, vi } from "vitest";
import { webSearchExtension } from "./web-search.js";

test("Pi stores bounded Tavily results and can cite them after reopening SQLite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "loomy-web-search-"));
  const path = join(directory, "transcript.sqlite");
  const url = "https://example.com/source";
  const citation = "[Public source](" + url + ")";
  const source = { title: "Public source", url, content: "x".repeat(1_000), score: 0.9 };
  const fetchSearch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    answer: "Generated answer",
    results: [
      { ...source, url: "javascript:void(0)" },
      { ...source, raw_content: "Full page" },
      ...Array.from({ length: 5 }, () => source),
    ],
  }));
  vi.stubGlobal("fetch", fetchSearch);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(webSearchExtension("fixture-key"));

  async function turn(prompt: string) {
    const harness = await Harness.open(await openNodeSqliteStorage(path), { models, registry }, context);
    try {
      const model = faux.getModel();
      const root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id } } });
      const submission = await root.submit({ type: "input", content: prompt }, context);
      const settled = await submission.wait(context);
      if (settled.status !== "done" || settled.type !== "input") throw new Error("Search turn did not settle");
      return await root.commit(tx => tx.entry(AssistantEntry, settled.answer), context);
    } finally {
      await harness.close(context);
    }
  }

  const citeStoredResult: Parameters<typeof faux.setResponses>[0][number] = transcript => {
    const result = transcript.messages.find(message => message.role === "toolResult");
    const output = result?.content[0];
    expect(result?.isError).toBe(false);
    expect(output?.type === "text" && JSON.parse(output.text)).toEqual(
      Array.from({ length: 4 }, () => ({ title: source.title, url, excerpt: "x".repeat(800) })),
    );
    return fauxAssistantMessage(citation);
  };

  try {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("web_search", { query: "  public search query  " }), { stopReason: "toolUse" }),
      citeStoredResult,
      citeStoredResult,
    ]);
    expect((await turn("Search the public web"))?.model?.[0].content).toEqual([{ type: "text", text: citation }]);
    expect((await turn("Repeat the source link"))?.model?.[0].content).toEqual([{ type: "text", text: citation }]);
    expect(fetchSearch).toHaveBeenCalledExactlyOnceWith("https://api.tavily.com/search", expect.objectContaining({
      method: "POST",
      headers: { Authorization: "Bearer fixture-key", "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "public search query",
        search_depth: "basic",
        max_results: 5,
        auto_parameters: false,
        include_answer: false,
        include_raw_content: false,
      }),
      signal: expect.any(AbortSignal),
    }));
  } finally {
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  }
});
