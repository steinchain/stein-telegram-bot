// One question, one request to Claude.

import Anthropic from "@anthropic-ai/sdk";

import { RULES, documents, userTurn } from "./prompt";

export const DEFAULT_MODEL = "claude-haiku-5-5";

/** Said when the model declines, or returns no text. */
export const NO_ANSWER =
  "I can't help with that one. I answer questions about how Stein Chain, its wallet and its explorer work.";

export type Answerer = (question: string, context?: string) => Promise<string>;

/** An answerer that asks `model` through `client`. */
export function answerer(client: Anthropic, model: string): Answerer {
  // Server-side fallback re-runs a request the model's safety classifiers
  // declined on another model, inside the same call. Haiku has none.
  const fallback = !model.includes("haiku");
  return async (question, context) => {
    const response = await client.beta.messages.create({
      model,
      max_tokens: 4000,
      // A short factual answer from documents in the prompt: low effort.
      output_config: { effort: "low" },
      ...(fallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      system: [
        { type: "text", text: RULES },
        // The cache breakpoint: everything up to here is the same every time.
        { type: "text", text: documents(), cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
      messages: [{ role: "user", content: userTurn(question, context) }],
    });
    console.log(
      JSON.stringify({
        event: "answer",
        model: response.model,
        stop_reason: response.stop_reason,
        input_tokens: response.usage.input_tokens,
        cache_read_input_tokens: response.usage.cache_read_input_tokens,
        cache_creation_input_tokens: response.usage.cache_creation_input_tokens,
        output_tokens: response.usage.output_tokens,
      }),
    );
    if (response.stop_reason === "refusal") return NO_ANSWER;
    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    return text === "" ? NO_ANSWER : text;
  };
}

/** What to tell the person when the request to Claude failed. */
export function failureMessage(error: unknown): string {
  if (error instanceof Anthropic.RateLimitError) {
    return "I'm getting a lot of questions right now. Please ask again in a minute.";
  }
  if (error instanceof Anthropic.APIConnectionError || error instanceof Anthropic.InternalServerError) {
    return "I couldn't reach my answering service. Please ask again in a minute.";
  }
  // Bad request, authentication, not found: asking again will not help.
  return "I can't answer right now. The team has been told.";
}
