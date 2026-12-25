import { failure, request } from "./oauth.ts";
import type { Complete } from "./triage.ts";

export interface ModelConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string | undefined;
}

/** Any OpenAI-compatible chat endpoint: OpenAI, OpenRouter, Ollama, vLLM. */
export function httpComplete({ baseUrl, model, apiKey }: ModelConfig): Complete {
  return async (prompt) => {
    const response = await request(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey ?? "none"}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!response.ok) throw failure("model", response);
    const body = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("model response has no content");
    return content;
  };
}
