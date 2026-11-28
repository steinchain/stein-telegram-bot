// The same assistant, for the project's web pages: POST /chat with a
// question, get an answer. A web page has no account behind it, as a
// Telegram message has, so the limits here do the work:
//
// * only the project's own pages may call it from a browser;
// * each visitor's address is held to the per-person rate limit;
// * everyone together is held to the global one, and to a number of
//   answers a day, after which the page says to come back tomorrow;
// * questions are short, each is answered on its own, and there is no
//   faucet here.
//
// Nothing about a visitor is stored. The day's count is a single number.

import type { Answerer } from "./answer";
import { failureMessage } from "./answer";
import type { Ledger } from "./faucet";
import { MAX_QUESTION_CHARS } from "./telegram";

export const DEFAULT_WEB_ORIGINS = "https://steinchain.com,https://www.steinchain.com";
const DEFAULT_DAILY_CAP = 300;
/** A question and its JSON wrapping: nothing larger is read. */
const MAX_BODY_BYTES = 8 * 1024;

export interface WebEnv {
  /** Comma-separated origins whose pages may ask. */
  WEB_ORIGINS?: string;
  /** Most answers in one day, from all visitors together. */
  WEB_DAILY_CAP?: string;
  USER_LIMITER: RateLimit;
  GLOBAL_LIMITER: RateLimit;
  /** Holds the day's count. Without it the web chat is off. */
  FAUCET?: Ledger;
}

export interface WebDeps {
  answer: Answerer;
  now: () => number;
}

export function allowedOrigins(env: WebEnv): Set<string> {
  return new Set(
    (env.WEB_ORIGINS || DEFAULT_WEB_ORIGINS)
      .split(",")
      .map((origin) => origin.trim().replace(/\/+$/, ""))
      .filter((origin) => origin.startsWith("https://")),
  );
}

function reply(status: number, body: Record<string, string>, origin: string | null): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    vary: "Origin",
  };
  if (origin) headers["access-control-allow-origin"] = origin;
  return new Response(JSON.stringify(body), { status, headers });
}

/** Handles a request to /chat. */
export async function handleChat(request: Request, env: WebEnv, deps: WebDeps): Promise<Response> {
  const given = request.headers.get("origin");
  const origin = given !== null && allowedOrigins(env).has(given) ? given : null;
  // A browser on another site is refused, and told nothing it could read.
  if (origin === null) return reply(403, { error: "This assistant answers on steinchain.com." }, null);

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "86400",
        vary: "Origin",
      },
    });
  }
  if (request.method !== "POST") return reply(405, { error: "Send a question with POST." }, origin);
  if (!env.FAUCET) return reply(503, { error: "The assistant is not available right now." }, origin);

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return reply(413, { error: "That is too long." }, origin);
  let question: unknown;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return reply(413, { error: "That is too long." }, origin);
    question = (JSON.parse(text) as { question?: unknown }).question;
  } catch {
    return reply(400, { error: "Send JSON with a question." }, origin);
  }
  if (typeof question !== "string" || question.trim() === "") {
    return reply(400, { error: "Ask a question." }, origin);
  }
  const asked = question.replace(/\s+/g, " ").trim();
  if (asked.length > MAX_QUESTION_CHARS) {
    return reply(400, { error: `Please keep a question under ${MAX_QUESTION_CHARS} characters.` }, origin);
  }

  // The visitor's address as Cloudflare saw it: a page cannot set this header.
  const visitor = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (!(await env.USER_LIMITER.limit({ key: `web:${visitor}` })).success) {
    return reply(429, { error: "You're asking faster than I can answer. Please wait a minute." }, origin);
  }
  if (!(await env.GLOBAL_LIMITER.limit({ key: "all" })).success) {
    return reply(429, { error: "I'm getting a lot of questions right now. Please ask again in a minute." }, origin);
  }

  const cap = Number(env.WEB_DAILY_CAP);
  const dailyCap = Number.isSafeInteger(cap) && cap > 0 ? cap : DEFAULT_DAILY_CAP;
  const today = `web:${new Date(deps.now()).toISOString().slice(0, 10)}`;
  const used = Number((await env.FAUCET.get(today)) ?? "0");
  if (used >= dailyCap) {
    console.log(JSON.stringify({ event: "web_daily_cap" }));
    return reply(
      429,
      { error: "I've answered all I answer on this page in one day. Ask me in Telegram: https://t.me/steinchainbot" },
      origin,
    );
  }
  // Counted before the answer: a question that fails still used the model.
  await env.FAUCET.put(today, String(used + 1), { expirationTtl: 2 * 24 * 60 * 60 });

  try {
    return reply(200, { answer: await deps.answer(asked) }, origin);
  } catch (error) {
    console.error(JSON.stringify({ event: "web_answer_failed", error: error instanceof Error ? error.message : String(error) }));
    return reply(502, { error: failureMessage(error) }, origin);
  }
}
