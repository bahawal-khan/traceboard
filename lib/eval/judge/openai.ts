import { postJson, type JudgeClient } from "./client";

export const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

/** Chat Completions with a JSON object response. The key goes only into the Authorization header of this one request. */
export function openAiClient(apiKey: string, fetchImpl: typeof fetch = fetch): JudgeClient {
  return {
    async complete(i) {
      const raw = (await postJson(
        fetchImpl,
        OPENAI_URL,
        { Authorization: `Bearer ${apiKey}` },
        {
          model: i.model,
          temperature: i.temperature,
          max_completion_tokens: i.maxOutputTokens,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: i.system },
            { role: "user", content: i.user },
          ],
        },
        i.signal,
      )) as { choices?: Array<{ message?: { content?: unknown } }>; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
      const text = raw.choices?.[0]?.message?.content;
      return {
        text: typeof text === "string" ? text : "",
        inputTokens: Number(raw.usage?.prompt_tokens) || 0,
        outputTokens: Number(raw.usage?.completion_tokens) || 0,
      };
    },
  };
}
