import type Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { AgentConfig, AgentDeps, Team } from "../src/agent";
import { walletCore } from "../src/core";
import { EXCHANGES, QUESTIONS, exchange } from "../src/exchange";

const ONE = 1_000_000_000n;
const NOW = Date.UTC(2026, 10, 30, 9, 0, 0);

/** A node with two funded agent accounts, and a model that echoes what it was asked. */
async function world(options: { balance?: bigint } = {}) {
  const core = await walletCore();
  const seeds = { teller: Uint8Array.from({ length: 32 }, (_, i) => i + 11), scholar: Uint8Array.from({ length: 32 }, (_, i) => i + 51) };
  const address = { teller: core.addressFromSeed(seeds.teller), scholar: core.addressFromSeed(seeds.scholar) };
  const store = new Map<string, string>();
  const submitted: string[] = [];
  const posts: string[] = [];
  let paidTo = "";
  let clock = NOW;
  const config = (name: "teller" | "scholar"): AgentConfig => ({
    name,
    seed: seeds[name],
    rpc: "https://node.example/",
    model: "test-model",
    maxPerTransfer: ONE,
    perPersonDaily: 2n * ONE,
    dailyCap: 3n * ONE,
  });
  const team: Team = { teller: config("teller"), scholar: config("scholar"), hire: { price: ONE / 20n, perPersonDaily: 10, dailyCap: ONE } };
  const deps: AgentDeps = {
    core,
    skills: { teller: [], scholar: [] },
    client: {
      beta: {
        messages: {
          toolRunner: async (request: { messages: Array<{ content: string }> }) => ({
            model: "test-model",
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
            content: [{ type: "text", text: `answer to ${request.messages[0]!.content.replace(/<\/?message>|\n/g, "")}` }],
          }),
        },
      },
    } as unknown as Anthropic,
    ledger: { get: async (key) => store.get(key) ?? null, put: async (key, value) => void store.set(key, value) },
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    fetcher: async (input, init) => {
      const path = input.replace("https://node.example", "");
      if (path === "/status") return Response.json({ chain_id: 31337, height: 100, min_fee_per_byte: 10 });
      if (/^\/account\/st[0-9a-f]+$/.test(path)) {
        return Response.json({ balance: String(options.balance ?? 10n * ONE), nonce: submitted.length, key_registered: true });
      }
      if (path === "/tx" && init?.method === "POST") {
        submitted.push(JSON.parse(String(init.body)).raw);
        return Response.json({ id: "ignored" });
      }
      if (path.startsWith("/tx/")) return Response.json({ status: "included", tx: { to: paidTo, amount: String(ONE / 20n) } });
      return new Response("{}", { status: 404 });
    },
  };
  const post = async (text: string) => void posts.push(text);
  return { deps, team, store, submitted, posts, post, address, payTo: (to: string) => void (paidTo = to), later: (ms: number) => void (clock += ms) };
}

describe("the agents' scheduled exchange", () => {
  it("has one agent pay the other on chain, then posts the question, the answer and the payment", async () => {
    const w = await world();
    w.payTo(w.address.teller);
    const outcome = await exchange(w.deps, w.team, "scholar", w.post);
    expect(outcome.kind).toBe("posted");
    expect(w.submitted).toHaveLength(1);
    expect(w.posts).toHaveLength(1);
    const question = QUESTIONS.scholar.find((q) => w.posts[0]!.includes(q))!;
    expect(w.posts[0]).toContain("Scholar hired Teller and paid 0.05 devnet STEIN on chain.");
    expect(w.posts[0]).toContain(`Teller answered: answer to ${question}`);
    expect(w.posts[0]).toMatch(/Payment: https:\/\/steinscan\.io\/#\/tx\/[0-9a-f]{64}/);
    expect(w.store.get("agent:hires:schedule:2026-11-30")).toBe("1");
  });

  it("runs once a day for each agent, however often it is triggered", async () => {
    const w = await world();
    w.payTo(w.address.scholar);
    expect((await exchange(w.deps, w.team, "teller", w.post)).kind).toBe("posted");
    expect(await exchange(w.deps, w.team, "teller", w.post)).toEqual({ kind: "skipped", reason: "already done today" });
    expect(w.submitted).toHaveLength(1);
    w.later(24 * 60 * 60 * 1000);
    expect((await exchange(w.deps, w.team, "teller", w.post)).kind).toBe("posted");
    // A different question the next day.
    expect(w.posts[0]).not.toBe(w.posts[1]);
  });

  it("posts nothing when the payment cannot be made, and says why", async () => {
    const w = await world({ balance: 0n });
    const outcome = await exchange(w.deps, w.team, "teller", w.post);
    expect(outcome).toEqual({ kind: "failed", reason: expect.stringContaining("does not hold enough STEIN") });
    expect(w.posts).toHaveLength(0);
  });

  it("needs both agents", async () => {
    const w = await world();
    expect((await exchange(w.deps, { ...w.team, scholar: undefined }, "teller", w.post)).kind).toBe("skipped");
  });

  it("runs on the triggers wrangler.jsonc sets, one each way", () => {
    const crons = /"crons":\s*\[([^\]]*)\]/.exec(readFileSync("wrangler.jsonc", "utf8"))![1]!;
    for (const cron of Object.keys(EXCHANGES)) expect(crons).toContain(`"${cron}"`);
    expect(new Set(Object.values(EXCHANGES))).toEqual(new Set(["teller", "scholar"]));
  });
});
