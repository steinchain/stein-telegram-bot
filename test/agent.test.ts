import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";

import {
  type AgentConfig,
  type AgentDeps,
  type Run,
  type Team,
  agentRules,
  agentTools,
  formatStein,
  hireTool,
  parseStein,
  runAgent,
} from "../src/agent";
import { walletCore } from "../src/core";
import { type Deps, type Env, agentConfig, handleUpdate, teamConfig } from "../src/index";
import { type Rules, decide } from "../src/telegram";

const TELLER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 11);
const SCHOLAR_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 51);
const NOW = Date.UTC(2026, 10, 30, 9, 0, 0);
const ONE = 1_000_000_000n;

type Request = { messages: Array<{ content: string }>; system: Array<{ text: string }>; tools: Array<{ name: string }> };

/** A node with two funded agent accounts, and a model that echoes what it was asked. */
async function world(options: { balance?: bigint; paymentGoesElsewhere?: boolean; neverIncluded?: boolean } = {}) {
  const core = await walletCore();
  const teller = core.addressFromSeed(TELLER_SEED);
  const scholar = core.addressFromSeed(SCHOLAR_SEED);
  const to = core.addressFromSeed(Uint8Array.from({ length: 32 }, () => 7));
  const store = new Map<string, string>();
  const submitted: string[] = [];
  const requests: Request[] = [];
  const nonces = new Map<string, number>();
  let clock = NOW;
  const config = (name: "teller" | "scholar", seed: Uint8Array): AgentConfig => ({
    name,
    seed,
    rpc: "https://node.example/",
    model: "test-model",
    maxPerTransfer: 1n * ONE,
    perPersonDaily: 2n * ONE,
    dailyCap: 3n * ONE,
  });
  const team: Team = {
    teller: config("teller", TELLER_SEED),
    scholar: config("scholar", SCHOLAR_SEED),
    hire: { price: ONE / 20n, perPersonDaily: 2, dailyCap: ONE / 10n },
  };
  const deps: AgentDeps = {
    core,
    skills: { teller: [], scholar: [] },
    client: {
      beta: {
        messages: {
          toolRunner: async (request: Request) => {
            requests.push(request);
            return {
              model: "test-model",
              stop_reason: "end_turn",
              usage: { input_tokens: 1, output_tokens: 1 },
              content: [{ type: "text", text: `answer to ${request.messages[0]!.content.replace(/<\/?message>|\n/g, "")}` }],
            };
          },
        },
      },
    } as unknown as Anthropic,
    ledger: {
      get: async (key) => store.get(key) ?? null,
      put: async (key, value) => void store.set(key, value),
    },
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    fetcher: async (input, init) => {
      const path = input.replace("https://node.example", "");
      if (path === "/status") return Response.json({ chain_id: 31337, height: 100, min_fee_per_byte: 10 });
      const account = /^\/account\/(st[0-9a-f]+)$/.exec(path)?.[1];
      if (account) {
        return Response.json({ balance: String(options.balance ?? 10n * ONE), nonce: nonces.get(account) ?? 0, key_registered: true });
      }
      if (path === "/tx" && init?.method === "POST") {
        submitted.push(JSON.parse(String(init.body)).raw);
        // Which account signed is not decoded here: both move on.
        for (const a of [teller, scholar]) nonces.set(a, (nonces.get(a) ?? 0) + 1);
        return Response.json({ id: "ignored" });
      }
      if (path.startsWith("/tx/")) {
        if (options.neverIncluded) return Response.json({ status: "pending" });
        return Response.json({
          status: "included",
          tx: { to: options.paymentGoesElsewhere ? to : scholar, amount: String(ONE / 20n) },
        });
      }
      return new Response("{}", { status: 404 });
    },
  };
  const run = (person = "42"): Run => ({ person, sent: [], jobs: [] });
  const tools = (person = "42", r: Run = run(person)) => {
    const [wallet, send] = agentTools(deps, team.teller!, r);
    return {
      wallet: () => wallet!.run({} as never) as Promise<string>,
      send: (args: { to: string; amount_stein: string; reason: string }) => send!.run(args as never) as Promise<string>,
    };
  };
  const hire = (r: Run = run()) => {
    const tool = hireTool(deps, team, team.teller!, team.scholar!, r);
    return (question: string) => tool.run({ question } as never) as Promise<string>;
  };
  return { teller, scholar, to, store, submitted, requests, deps, team, tools, hire, run };
}

describe("amounts", () => {
  it("are read as STEIN with up to 9 decimals, and written without trailing zeros", () => {
    expect(parseStein("1")).toBe(ONE);
    expect(parseStein("0.5")).toBe(ONE / 2n);
    expect(parseStein("0.000000001")).toBe(1n);
    expect(parseStein("0")).toBeNull();
    expect(parseStein("-1")).toBeNull();
    expect(parseStein("1.0000000001")).toBeNull();
    expect(parseStein("1e3")).toBeNull();
    expect(formatStein(1_500_000_000n)).toBe("1.5");
    expect(formatStein(2n * ONE)).toBe("2");
  });
});

describe("an agent's payments to people", () => {
  it("go through within the limits, and are recorded for the day", async () => {
    const w = await world();
    const r = w.run();
    const out = JSON.parse(await w.tools("42", r).send({ to: w.to, amount_stein: "0.5", reason: "try the wallet" }));
    expect(out.transaction_id).toMatch(/^[0-9a-f]{64}$/);
    expect(out.explorer).toBe(`https://steinscan.io/#/tx/${out.transaction_id}`);
    expect(r.sent).toEqual([out.transaction_id]);
    expect(w.submitted).toHaveLength(1);
    expect(w.store.get("agent:teller:person:42:2026-11-30")).toBe(String(ONE / 2n));
    expect(w.store.get("agent:teller:sent:2026-11-30")).toBe(String(ONE / 2n));
  });

  it("are refused over the limit for one transfer, and nothing is sent", async () => {
    const w = await world();
    expect(await w.tools().send({ to: w.to, amount_stein: "50", reason: "please" })).toBe(
      "Refused: 50 STEIN is over the limit of 1 STEIN for one transfer.",
    );
    expect(w.submitted).toHaveLength(0);
  });

  it("stop at one person's daily limit however they are split, and at the agent's", async () => {
    const w = await world();
    const t = w.tools("42");
    await t.send({ to: w.to, amount_stein: "1", reason: "a" });
    await t.send({ to: w.to, amount_stein: "1", reason: "b" });
    expect(await t.send({ to: w.to, amount_stein: "0.1", reason: "c" })).toMatch(/^Refused: this person has been sent 2 STEIN today/);
    expect(await w.tools("43").send({ to: w.to, amount_stein: "1", reason: "d" })).toContain("transaction_id");
    expect(await w.tools("44").send({ to: w.to, amount_stein: "1", reason: "e" })).toMatch(
      /^Refused: Teller has sent 3 STEIN today to everyone together/,
    );
    expect(w.submitted).toHaveLength(3);
  });

  it("asked for at once cannot both pass a limit only one fits", async () => {
    const w = await world();
    const t = w.tools();
    const results = await Promise.all([1, 2, 3].map((n) => t.send({ to: w.to, amount_stein: "1", reason: String(n) })));
    expect(results.filter((r) => r.startsWith("Refused"))).toHaveLength(1);
    expect(w.submitted).toHaveLength(2);
  });

  it("are refused to a mistyped address, to the agent itself, and for an amount that is not one", async () => {
    const w = await world();
    const t = w.tools();
    expect(await t.send({ to: `${w.to.slice(0, -1)}0`, amount_stein: "1", reason: "a" })).toMatch(/^Refused: that is not a Stein address/);
    expect(await t.send({ to: w.teller, amount_stein: "1", reason: "a" })).toBe("Refused: that is your own address.");
    expect(await t.send({ to: w.to, amount_stein: "lots", reason: "a" })).toMatch(/^Refused: the amount/);
    expect(w.submitted).toHaveLength(0);
  });

  it("fail plainly when the account cannot cover them", async () => {
    const w = await world({ balance: 1000n });
    expect(await w.tools().send({ to: w.to, amount_stein: "1", reason: "a" })).toMatch(/^Failed: Teller's account does not hold enough/);
    expect(w.store.size).toBe(0);
  });

  it("show in the wallet, which never holds the key", async () => {
    const w = await world();
    const t = w.tools();
    await t.send({ to: w.to, amount_stein: "0.25", reason: "a" });
    const wallet = JSON.parse(await t.wallet());
    expect(wallet).toMatchObject({
      agent: "Teller",
      address: w.teller,
      balance_stein: "10",
      limit_per_transfer_stein: "1",
      sent_to_this_person_today_stein: "0.25",
      sent_to_everyone_today_stein: "0.25",
    });
    expect(JSON.stringify(wallet)).not.toContain(Buffer.from(TELLER_SEED).toString("hex"));
  });
});

describe("one agent hiring the other", () => {
  it("pays the price on chain first, then the other answers, and the job is recorded", async () => {
    const w = await world();
    const r = w.run();
    const out = JSON.parse(await w.hire(r)("How does the node check a signature?"));
    expect(out.paid_stein).toBe("0.05");
    expect(out.payment_transaction_id).toMatch(/^[0-9a-f]{64}$/);
    expect(out.scholar_answered).toBe("answer to How does the node check a signature?");
    expect(w.submitted).toHaveLength(1);
    expect(r.jobs).toEqual([
      { hirer: "teller", hired: "scholar", question: "How does the node check a signature?", paid: "0.05", tx: out.payment_transaction_id },
    ]);
    // The hired agent is told it was hired, and is given no way to hire back or pay anyone.
    const hired = w.requests[0]!;
    expect(hired.system[0]!.text).toContain("you have been hired by Teller");
    expect(hired.tools.map((t) => t.name)).toEqual(["agent_wallet"]);
    expect(w.store.get("agent:teller:hire:2026-11-30")).toBe(String(ONE / 20n));
    expect(w.store.get("agent:hires:42:2026-11-30")).toBe("1");
  });

  it("does no work when the payment is not seen in a block, or went to someone else", async () => {
    for (const options of [{ neverIncluded: true }, { paymentGoesElsewhere: true }]) {
      const w = await world(options);
      const out = JSON.parse(await w.hire()("anything"));
      expect(out.answer).toBe("Scholar did not see the payment in a block in time, so it did not do the job.");
      expect(w.requests).toHaveLength(0);
    }
  });

  it("stops at the hires one person may cause and at the agent's daily spend", async () => {
    const w = await world();
    const hire = w.hire(w.run("42"));
    await hire("one");
    await hire("two");
    expect(await hire("three")).toBe("Refused: this person's messages have caused 2 hires today, and the limit is 2 a day.");
    expect(await w.hire(w.run("43"))("four")).toBe(
      "Refused: Teller has spent 0.1 STEIN on hiring today, and the limit is 0.1 STEIN a day.",
    );
    expect(w.submitted).toHaveLength(2);
  });

  it("is shown to the person after the agent's answer, with the payment's link", async () => {
    const w = await world();
    // The model asks to hire once, then answers.
    let calls = 0;
    w.deps.client = {
      beta: {
        messages: {
          toolRunner: async (request: { tools: Array<{ name: string; run: (a: unknown) => Promise<string> }> }) => {
            calls += 1;
            if (calls === 1) {
              const hire = request.tools.find((t) => t.name === "hire_scholar")!;
              await hire.run({ question: "Where is the fee charged?" });
              return { model: "m", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "Scholar says it is in the state machine." }] };
            }
            return { model: "m", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "In the state machine." }] };
          },
        },
      },
    } as unknown as Anthropic;
    const text = await runAgent(w.deps, w.team, "teller", "42", "Where is the fee charged?");
    expect(text).toMatch(/^Scholar says it is in the state machine\.\n\nBetween the agents:\n- Teller paid Scholar 0\.05 STEIN to ask: "Where is the fee charged\?"\n  https:\/\/steinscan\.io\/#\/tx\/[0-9a-f]{64}$/);
  });

  it("is offered only when the other agent is switched on", () => {
    expect(agentRules("teller", undefined, false)).toContain("Scholar, the other demo agent, cannot be hired right now.");
    expect(agentRules("teller", { price: ONE / 20n, perPersonDaily: 2, dailyCap: ONE }, false)).toContain("hire_scholar");
  });
});

describe("/agent and /scholar in Telegram", () => {
  const rules: Rules = { botUsername: "steinchainbot", allowedGroups: new Set([-100777]) };
  const msg = (text: string) => ({
    update_id: 1,
    message: { message_id: 5, from: { id: 42 }, chat: { id: 42, type: "private" as const }, text },
  });

  it("go to Teller and Scholar, and on their own explain the agents", () => {
    expect(decide(msg("/agent send 1 STEIN to st00"), rules)).toEqual({
      kind: "agent",
      who: "teller",
      message: "send 1 STEIN to st00",
      context: undefined,
      limitKey: "42",
    });
    expect(decide(msg("/scholar how are blocks made?"), rules)).toMatchObject({ kind: "agent", who: "scholar" });
    expect(decide(msg("/agent"), rules)).toMatchObject({ kind: "say" });
  });

  it("reach the agents when they are set up, and say they are off when not", async () => {
    const said: string[] = [];
    const limiter: RateLimit = { limit: async () => ({ success: true }) };
    const env: Env = {
      TELEGRAM_BOT_TOKEN: "t",
      TELEGRAM_WEBHOOK_SECRET: "s",
      ANTHROPIC_API_KEY: "k",
      BOT_USERNAME: "steinchainbot",
      USER_LIMITER: limiter,
      GLOBAL_LIMITER: limiter,
    };
    const deps: Deps = {
      fetcher: async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.text) said.push(body.text);
        return new Response('{"ok":true}');
      },
      answer: async () => "an answer",
    };
    await handleUpdate(msg("/agent hello"), env, deps);
    expect(said).toEqual(["The demo agents are not switched on at the moment."]);
    deps.agent = async (who, person, message) => `${who} for ${person}: ${message}`;
    await handleUpdate(msg("/scholar hello"), env, deps);
    expect(said[1]).toBe("scholar for 42: hello");
  });

  it("are switched on by their keys, with the limits from the settings", () => {
    const base = { BOT_USERNAME: "x" } as Env;
    const ledger = { get: async () => null, put: async () => undefined };
    expect(teamConfig(base)).toBeUndefined();
    const team = teamConfig({ ...base, FAUCET: ledger, AGENT_SEED: "ab".repeat(32), AGENT_MAX_PER_TRANSFER: "0.5" });
    expect(team?.teller?.maxPerTransfer).toBe(ONE / 2n);
    expect(team?.scholar).toBeUndefined();
    expect(team?.hire).toEqual({ price: ONE / 20n, perPersonDaily: 10, dailyCap: 5n * ONE });
    expect(agentConfig({ ...base, FAUCET: ledger, SCHOLAR_SEED: "cd".repeat(32) }, "scholar")?.name).toBe("scholar");
  });
});
