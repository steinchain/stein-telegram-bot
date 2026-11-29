// The Worker: Telegram calls POST /telegram with each update.
//
// Secrets (wrangler secret put): TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET,
// ANTHROPIC_API_KEY. Nothing about a question or the person asking is stored;
// the log holds token counts and errors.

import Anthropic from "@anthropic-ai/sdk";

import { type AgentConfig, type AgentDeps, type AgentName, type Team, parseStein, runAgent } from "./agent";
import { type Answerer, DEFAULT_MODEL, answerer, failureMessage } from "./answer";
import { DEFAULT_RPC, chainTools } from "./chain";
import { codeTools } from "./code";
import { CODE } from "./code.generated";
import { walletCore } from "./core";
import { EXCHANGES, exchange } from "./exchange";
import { type FaucetConfig, type FaucetDeps, type Ledger, claim, parseSeed } from "./faucet";
import { type MonitorConfig, watch } from "./monitor";
import { type Fetch, type Rules, type TgUpdate, decide, reply, telegram } from "./telegram";
import { handleChat } from "./web";

export interface Env {
  TELEGRAM_BOT_TOKEN: string;
  /** Telegram sends this back in a header with every update. */
  TELEGRAM_WEBHOOK_SECRET: string;
  ANTHROPIC_API_KEY: string;
  /** The bot's username, without the @. */
  BOT_USERNAME: string;
  /** Comma-separated ids of the groups the bot answers in. */
  ALLOWED_GROUP_IDS?: string;
  MODEL?: string;
  /** The node the bot reads the devnet from, and sends faucet claims to. */
  RPC_URL?: string;
  /** The faucet account's seed, 64 hex characters. Without it there is no faucet. */
  FAUCET_SEED?: string;
  /** Whole STEIN per claim. */
  FAUCET_AMOUNT_STEIN?: string;
  /** Most claims in one day, from everyone together. */
  FAUCET_DAILY_CAP?: string;
  /** Who claimed in the last day, and how many answers the web page has had today. */
  FAUCET?: Ledger;
  /** Comma-separated origins whose pages may use the web chat. */
  WEB_ORIGINS?: string;
  /** Most web answers in one day, from all visitors together. */
  WEB_DAILY_CAP?: string;
  /** The team's Telegram chat, told of every problem. Without it nothing is watched. */
  ALERT_CHAT_ID?: string;
  /** The public status channel, told what a user would notice. */
  STATUS_CHAT_ID?: string;
  /** Comma-separated addresses of other followers to watch. */
  WATCH_FOLLOWERS?: string;
  /** Comma-separated pages that must load. */
  WATCH_SITES?: string;
  /** Whole STEIN below which the faucet is reported as low. */
  FAUCET_LOW_STEIN?: string;
  /** STEIN below which a demo agent's account is reported as low. */
  AGENT_LOW_STEIN?: string;
  /** Teller's account seed, 64 hex characters. Without it /agent is switched off. */
  AGENT_SEED?: string;
  /** Scholar's account seed, 64 hex characters. Without it /scholar is switched off. */
  SCHOLAR_SEED?: string;
  /** STEIN: what one agent pays the other for one job. */
  AGENT_HIRE_PRICE?: string;
  /** Hires one person's messages may cause in a day. */
  AGENT_HIRES_PER_PERSON?: string;
  /** STEIN: the most one agent spends on hiring in a day. */
  AGENT_HIRE_DAILY_CAP?: string;
  /** STEIN: the most one agent transfer may move. */
  AGENT_MAX_PER_TRANSFER?: string;
  /** STEIN: the most the agent sends one person in a day. */
  AGENT_PERSON_DAILY?: string;
  /** STEIN: the most the agent sends everyone together in a day. */
  AGENT_DAILY_CAP?: string;
  /** The chat the scheduled agent-to-agent exchange is posted to. Without it there is none. */
  AGENT_EXCHANGE_CHAT_ID?: string;
  /** Per person. */
  USER_LIMITER: RateLimit;
  /** Everyone together: a ceiling on what the bot can spend. */
  GLOBAL_LIMITER: RateLimit;
}

export interface Deps {
  fetcher: Fetch;
  answer: Answerer;
  /** Handles a faucet claim; absent when the faucet is not set up. */
  faucet?: (person: string, address: string) => Promise<string>;
  /** Runs one /agent message; absent when the agent is not set up. */
  agent?: (who: AgentName, person: string, message: string, context?: string) => Promise<string>;
}

const NO_AGENT = "The demo agents are not switched on at the moment.";

/** What the demo agents run with in this Worker. */
async function agentDeps(env: Env, fetcher: Fetch, ledger: Ledger): Promise<AgentDeps> {
  return {
    core: await walletCore(),
    fetcher,
    ledger,
    client: new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // Teller reads the devnet; Scholar reads the source code.
    skills: { teller: chainTools(fetcher, env.RPC_URL || DEFAULT_RPC), scholar: codeTools(CODE) },
  };
}

const stein = (text: string | undefined, fallback: string) => parseStein(text ?? "") ?? parseStein(fallback)!;

/** Both demo agents and the terms on which they hire each other; nothing if neither is set up. */
export function teamConfig(env: Env): Team | undefined {
  const teller = agentConfig(env, "teller");
  const scholar = agentConfig(env, "scholar");
  if (!teller && !scholar) return undefined;
  const perPerson = Number(env.AGENT_HIRES_PER_PERSON);
  return {
    teller,
    scholar,
    hire: {
      price: stein(env.AGENT_HIRE_PRICE, "0.05"),
      perPersonDaily: Number.isSafeInteger(perPerson) && perPerson > 0 ? perPerson : 10,
      dailyCap: stein(env.AGENT_HIRE_DAILY_CAP, "5"),
    },
  };
}

/** One demo agent as configured in `env`, or nothing if it is not set up. */
export function agentConfig(env: Env, name: AgentName = "teller"): AgentConfig | undefined {
  const seed = parseSeed(name === "teller" ? env.AGENT_SEED : env.SCHOLAR_SEED);
  if (!seed || !env.FAUCET) return undefined;
  return {
    name,
    seed,
    rpc: env.RPC_URL || DEFAULT_RPC,
    model: env.MODEL || DEFAULT_MODEL,
    maxPerTransfer: stein(env.AGENT_MAX_PER_TRANSFER, "1"),
    perPersonDaily: stein(env.AGENT_PERSON_DAILY, "2"),
    dailyCap: stein(env.AGENT_DAILY_CAP, "20"),
  };
}

const NO_FAUCET = "The faucet is not switched on at the moment.";

/** The faucet as configured in `env`, or nothing if it is not set up. */
export function faucetConfig(env: Env): FaucetConfig | undefined {
  const seed = parseSeed(env.FAUCET_SEED);
  if (!seed || !env.FAUCET) return undefined;
  const amount = /^\d{1,6}$/.test(env.FAUCET_AMOUNT_STEIN ?? "") ? BigInt(env.FAUCET_AMOUNT_STEIN!) : 10n;
  const cap = Number(env.FAUCET_DAILY_CAP);
  return {
    seed,
    amountStein: amount > 0n ? amount : 10n,
    dailyCap: Number.isSafeInteger(cap) && cap > 0 ? cap : 50,
    rpc: env.RPC_URL || DEFAULT_RPC,
  };
}

const SLOW_DOWN = "You're asking faster than I can answer. Please wait a minute.";

export function rules(env: Env): Rules {
  const ids = (env.ALLOWED_GROUP_IDS ?? "")
    .split(",")
    .map((id) => Number(id.trim()))
    .filter((id) => Number.isSafeInteger(id) && id !== 0);
  return { botUsername: env.BOT_USERNAME.replace(/^@/, ""), allowedGroups: new Set(ids) };
}

/** Whether `given` is the webhook secret, compared without an early exit. */
export function secretMatches(given: string | null, expected: string): boolean {
  if (given === null || expected === "" || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** Acts on one update. Every failure ends here: Telegram is never asked to retry. */
export async function handleUpdate(update: TgUpdate, env: Env, deps: Deps): Promise<void> {
  const decision = decide(update, rules(env));
  const message = update.message;
  if (decision.kind === "ignore" || !message) return;
  const say = (text: string) => reply(deps.fetcher, env.TELEGRAM_BOT_TOKEN, message, text);
  try {
    if (decision.kind === "say") return await say(decision.text);

    const person = await env.USER_LIMITER.limit({ key: decision.limitKey });
    if (!person.success) return await say(SLOW_DOWN);
    if (decision.kind === "faucet") {
      return await say(deps.faucet ? await deps.faucet(decision.limitKey, decision.address) : NO_FAUCET);
    }
    const everyone = await env.GLOBAL_LIMITER.limit({ key: "all" });
    if (!everyone.success) {
      console.log(JSON.stringify({ event: "global_limit" }));
      return await say("I'm getting a lot of questions right now. Please ask again in a minute.");
    }

    // "typing…" while the answer is written. Cosmetic: its failure is not ours.
    await telegram(deps.fetcher, env.TELEGRAM_BOT_TOKEN, "sendChatAction", {
      chat_id: message.chat.id,
      message_thread_id: message.message_thread_id,
      action: "typing",
    }).catch(() => undefined);

    let text: string;
    try {
      if (decision.kind === "agent") {
        text = deps.agent ? await deps.agent(decision.who, decision.limitKey, decision.message, decision.context) : NO_AGENT;
        return await say(text);
      }
      text = await deps.answer(decision.question, decision.context);
    } catch (error) {
      console.error(JSON.stringify({ event: "answer_failed", error: describe(error) }));
      text = failureMessage(error);
    }
    await say(text);
  } catch (error) {
    console.error(JSON.stringify({ event: "update_failed", error: describe(error) }));
  }
}

function describe(error: unknown): string {
  if (error instanceof Anthropic.APIError) return `${error.status ?? "connection"} ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("stein-telegram-bot\n");
    }
    const fetcher: Deps["fetcher"] = (input, init) => fetch(input, init);
    // What the model may look up: the devnet's state and the public source.
    const answer = () =>
      answerer(new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }), env.MODEL || DEFAULT_MODEL, [
        ...chainTools(fetcher, env.RPC_URL || DEFAULT_RPC),
        ...codeTools(CODE),
      ]);
    if (url.pathname === "/chat") {
      return handleChat(request, env, { answer: answer(), now: () => Date.now() });
    }
    if (request.method !== "POST" || url.pathname !== "/telegram") {
      return new Response("not found\n", { status: 404 });
    }
    if (!secretMatches(request.headers.get("x-telegram-bot-api-secret-token"), env.TELEGRAM_WEBHOOK_SECRET)) {
      return new Response("forbidden\n", { status: 403 });
    }
    let update: TgUpdate;
    try {
      update = (await request.json()) as TgUpdate;
    } catch {
      return new Response("bad request\n", { status: 400 });
    }
    const deps: Deps = { fetcher, answer: answer() };
    const config = faucetConfig(env);
    if (config && env.FAUCET) {
      const ledger = env.FAUCET;
      deps.faucet = async (person, address) => {
        const faucet: FaucetDeps = {
          core: await walletCore(),
          fetcher,
          ledger,
          now: () => Date.now(),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        };
        return claim(faucet, config, person, address);
      };
    }
    const team = teamConfig(env);
    if (team && env.FAUCET) {
      const ledger = env.FAUCET;
      deps.agent = async (who, person, message, context) =>
        runAgent(await agentDeps(env, fetcher, ledger), team, who, person, message, context);
    }
    // Telegram is answered at once and the work goes on after: an update it
    // has to wait for is one it sends again.
    ctx.waitUntil(handleUpdate(update, env, deps));
    return new Response("ok\n");
  },

  /** On the schedule in wrangler.jsonc: the watch (src/monitor.ts), and the agents' exchange (src/exchange.ts). */
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const fetcher: Deps["fetcher"] = (input, init) => fetch(input, init);
    const hirer = EXCHANGES[controller.cron];
    if (hirer) return runExchange(env, fetcher, hirer);
    const chat = env.ALERT_CHAT_ID?.trim();
    if (!chat || !env.FAUCET) return;
    const list = (text: string | undefined) => (text ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const status = env.STATUS_CHAT_ID?.trim();
    const send = (to: string, text: string) =>
      telegram(fetcher, env.TELEGRAM_BOT_TOKEN, "sendMessage", {
        chat_id: to,
        text,
        link_preview_options: { is_disabled: true },
      });
    const faucet = faucetConfig(env);
    const team = teamConfig(env);
    const core = await walletCore();
    const config: MonitorConfig = {
      rpc: env.RPC_URL || DEFAULT_RPC,
      followers: list(env.WATCH_FOLLOWERS),
      sites: list(env.WATCH_SITES),
      faucetAddress: faucet ? core.addressFromSeed(faucet.seed) : undefined,
      faucetLowStein: Number(env.FAUCET_LOW_STEIN) || 100,
      agents: [team?.teller, team?.scholar]
        .filter((agent) => agent !== undefined)
        .map((agent) => ({
          name: agent.name === "teller" ? "Teller" : "Scholar",
          address: core.addressFromSeed(agent.seed),
        })),
      agentLowStein: Number(env.AGENT_LOW_STEIN) || 3,
    };
    await watch({
      fetcher,
      ledger: env.FAUCET,
      config,
      now: () => Date.now(),
      tell: (text) => send(chat, text),
      tellPublic: status ? (text) => send(status, text) : undefined,
    });
  },
} satisfies ExportedHandler<Env>;

/** One scheduled agent-to-agent job, posted to its chat; a failure goes to the team. */
async function runExchange(env: Env, fetcher: Fetch, hirer: AgentName): Promise<void> {
  const chat = env.AGENT_EXCHANGE_CHAT_ID?.trim();
  const team = teamConfig(env);
  if (!chat || !team || !env.FAUCET) return;
  const send = (to: string, text: string) =>
    telegram(fetcher, env.TELEGRAM_BOT_TOKEN, "sendMessage", { chat_id: to, text, link_preview_options: { is_disabled: true } });
  try {
    const outcome = await exchange(await agentDeps(env, fetcher, env.FAUCET), team, hirer, (text) => send(chat, text));
    console.log(JSON.stringify({ event: "agent_exchange", hirer, ...outcome }));
    const alerts = env.ALERT_CHAT_ID?.trim();
    if (outcome.kind === "failed" && alerts) await send(alerts, `The agents' scheduled exchange (${hirer} hiring) did not happen: ${outcome.reason}`);
  } catch (error) {
    console.error(JSON.stringify({ event: "agent_exchange_failed", hirer, error: describe(error) }));
  }
}
