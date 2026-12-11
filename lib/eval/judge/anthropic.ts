import { postJson, type JudgeClient } from "./client";

export const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

export function anthropicClient(apiKey: string, fetchImpl: typeof fetch = fetch): JudgeClient {
  return {
    async complete(i) {
      const raw = (await postJson(
        fetchImpl,
        ANTHROPIC_URL,
        { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        { model: i.model, max_tokens: i.maxOutputTokens, temperature: i.temperature, system: i.system, messages: [{ role: "user", content: i.user }] },
        i.signal,
      )) as { content?: Array<{ type?: string; text?: unknown }>; usage?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown } };
      const block = raw.content?.find((b) => b.type === "text");
      const u = raw.usage ?? {};
      return {
        text: typeof block?.text === "string" ? block.text : "",
        // Prompt-cache tokens are part of the prompt; counting them keeps the estimate on the safe side.
        inputTokens: (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0),
        outputTokens: Number(u.output_tokens) || 0,
      };
    },
  };
}
