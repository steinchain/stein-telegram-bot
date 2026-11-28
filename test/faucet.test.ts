import { describe, expect, it } from "vitest";

import { walletCore } from "../src/core";
import { type FaucetConfig, type FaucetDeps, claim, parseSeed } from "../src/faucet";
import { type Deps, type Env, faucetConfig, handleUpdate } from "../src/index";
import { type Rules, decide } from "../src/telegram";

const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const NOW = Date.UTC(2026, 10, 28, 9, 0, 0);

/** A node with a funded faucet account, recording what it is sent. */
async function world(options: { balance?: bigint; refuse?: number; registered?: boolean; cap?: number } = {}) {
  const core = await walletCore();
  const from = core.addressFromSeed(SEED);
  const to = core.addressFromSeed(Uint8Array.from({ length: 32 }, () => 7));
  const store = new Map<string, { value: string; ttl?: number }>();
  const submitted: string[] = [];
  const slept: number[] = [];
  let nonce = 4;
  let refusals = options.refuse ?? 0;
  const deps: FaucetDeps = {
    core,
    ledger: {
      get: async (key) => store.get(key)?.value ?? null,
      put: async (key, value, o) => void store.set(key, { value, ttl: o?.expirationTtl }),
    },
    now: () => NOW,
    sleep: async (ms) => void slept.push(ms),
    fetcher: async (input, init) => {
      const path = input.replace("https://node.example", "");
      if (path === "/status") {
        return Response.json({ chain_id: 31337, height: 100, min_fee_per_byte: 10, max_tx_ttl_blocks: 600 });
      }
      if (path === `/account/${from}`) {
        return Response.json({
          balance: String(options.balance ?? 1_000_000_000_000n),
          nonce,
          key_registered: options.registered ?? true,
        });
      }
      if (path === "/tx" && init?.method === "POST") {
        if (refusals > 0) {
          refusals -= 1;
          return Response.json({ error: "bad nonce: expected 5, got 4" }, { status: 422 });
        }
        submitted.push(JSON.parse(String(init.body)).raw);
        nonce += 1;
        return Response.json({ id: "ignored" });
      }
      return new Response("{}", { status: 404 });
    },
  };
  const config: FaucetConfig = { seed: SEED, amountStein: 10n, dailyCap: options.cap ?? 50, rpc: "https://node.example/" };
  return { core, from, to, store, submitted, slept, deps, config };
}

describe("the faucet", () => {
  it("sends the amount once, says where to see it, and remembers the claim for a day", async () => {
    const w = await world();
    const reply = await claim(w.deps, w.config, "42", w.to);
    expect(reply).toContain("Sent 10 STEIN");
    expect(reply).toMatch(/https:\/\/steinscan\.io\/#\/tx\/[0-9a-f]{64}/);
    expect(reply).toContain("no value");
    expect(w.submitted).toHaveLength(1);
    // A signed FN-DSA-512 transfer without a key attached is 790 bytes.
    expect(w.submitted[0]).toMatch(/^[0-9a-f]+$/);
    expect(w.submitted[0]!.length / 2).toBe(790);
    expect(w.store.get("person:42")).toEqual({ value: "1", ttl: 86400 });
    expect(w.store.get(`address:${w.to}`)).toEqual({ value: "1", ttl: 86400 });
    expect(w.store.get("day:2026-11-28")?.value).toBe("1");
  });

  it("attaches the key on the faucet account's first transaction", async () => {
    const first = await world({ registered: false });
    await claim(first.deps, first.config, "42", first.to);
    const later = await world({ registered: true });
    await claim(later.deps, later.config, "42", later.to);
    // The key is 898 bytes on the wire.
    expect(first.submitted[0]!.length / 2 - later.submitted[0]!.length / 2).toBe(898);
  });

  it("gives one claim a day to a person, and one to an address", async () => {
    const w = await world();
    const other = w.core.addressFromSeed(Uint8Array.from({ length: 32 }, () => 9));
    await claim(w.deps, w.config, "42", w.to);
    expect(await claim(w.deps, w.config, "42", other)).toContain("already used the faucet");
    expect(await claim(w.deps, w.config, "43", w.to)).toContain("already funded");
    expect(await claim(w.deps, w.config, "43", other)).toContain("Sent 10 STEIN");
    expect(w.submitted).toHaveLength(2);
  });

  it("stops for the day at its ceiling", async () => {
    const w = await world({ cap: 1 });
    const other = w.core.addressFromSeed(Uint8Array.from({ length: 32 }, () => 9));
    await claim(w.deps, w.config, "42", w.to);
    expect(await claim(w.deps, w.config, "43", other)).toContain("all it gives in one day");
    expect(w.submitted).toHaveLength(1);
  });

  it("refuses what is not an address, a mistyped one, and its own, without touching the node", async () => {
    const w = await world();
    const typo = w.to.slice(0, 20) + (w.to[20] === "a" ? "b" : "a") + w.to.slice(21);
    expect(await claim(w.deps, w.config, "42", "")).toContain("Send /faucet followed by your address");
    expect(await claim(w.deps, w.config, "42", "hello")).toContain("not a Stein address");
    expect(await claim(w.deps, w.config, "42", typo)).toContain("checksum");
    expect(await claim(w.deps, w.config, "42", w.from)).toBe("That is my own address.");
    expect(w.submitted).toHaveLength(0);
    expect(w.store.size).toBe(0);
  });

  it("tries once more when another claim took its nonce, and records nothing if that fails too", async () => {
    const once = await world({ refuse: 1 });
    expect(await claim(once.deps, once.config, "42", once.to)).toContain("Sent 10 STEIN");
    expect(once.slept).toEqual([1500]);
    expect(once.submitted).toHaveLength(1);

    const twice = await world({ refuse: 2 });
    expect(await claim(twice.deps, twice.config, "42", twice.to)).toContain("could not send it just now");
    expect(twice.store.size).toBe(0);
  });

  it("says it is empty, and records nothing, when it cannot cover a claim", async () => {
    const w = await world({ balance: 10_000_000_000n });
    expect(await claim(w.deps, w.config, "42", w.to)).toContain("empty right now");
    expect(w.submitted).toHaveLength(0);
    expect(w.store.size).toBe(0);
  });

  it("never puts the seed, or anything derived from it but the signature, in a reply", async () => {
    const w = await world({ refuse: 2 });
    const seedHex = Array.from(SEED, (b) => b.toString(16).padStart(2, "0")).join("");
    for (const address of [w.to, "junk", ""]) {
      expect(await claim(w.deps, w.config, "42", address)).not.toContain(seedHex);
    }
  });
});

describe("the faucet's configuration", () => {
  it("reads a seed of 64 hex characters and nothing else", () => {
    expect(parseSeed("ab".repeat(32))?.length).toBe(32);
    expect(parseSeed(` ${"AB".repeat(32)}\n`)?.[0]).toBe(0xab);
    for (const bad of [undefined, "", "ab".repeat(31), "zz".repeat(32), "ab".repeat(33)]) {
      expect(parseSeed(bad)).toBeNull();
    }
  });

  it("is off without a seed or a store, and has safe defaults", () => {
    const ledger = { get: async () => null, put: async () => undefined };
    const env = (extra: Partial<Env>) => ({ ...extra }) as Env;
    expect(faucetConfig(env({ FAUCET: ledger }))).toBeUndefined();
    expect(faucetConfig(env({ FAUCET_SEED: "ab".repeat(32) }))).toBeUndefined();
    expect(faucetConfig(env({ FAUCET_SEED: "ab".repeat(32), FAUCET: ledger }))).toMatchObject({
      amountStein: 10n,
      dailyCap: 50,
      rpc: "https://rpc.steinchain.com",
    });
    expect(
      faucetConfig(env({ FAUCET_SEED: "ab".repeat(32), FAUCET: ledger, FAUCET_AMOUNT_STEIN: "-5", FAUCET_DAILY_CAP: "x" })),
    ).toMatchObject({ amountStein: 10n, dailyCap: 50 });
    expect(
      faucetConfig(env({ FAUCET_SEED: "ab".repeat(32), FAUCET: ledger, FAUCET_AMOUNT_STEIN: "25", FAUCET_DAILY_CAP: "7" })),
    ).toMatchObject({ amountStein: 25n, dailyCap: 7 });
  });
});

describe("/faucet in Telegram", () => {
  const rules: Rules = { botUsername: "steinchainbot", allowedGroups: new Set([-100777]) };
  const message = (text: string, chat = { id: 42, type: "private" as const }) => ({
    update_id: 1,
    message: { message_id: 5, from: { id: 42 }, chat, text },
  });

  it("is a claim for the first word after it, by the person who sent it", () => {
    expect(decide(message("/faucet stabc extra words"), rules)).toEqual({
      kind: "faucet",
      address: "stabc",
      limitKey: "42",
    });
    expect(decide(message("/faucet"), rules)).toEqual({ kind: "faucet", address: "", limitKey: "42" });
    expect(decide(message("/faucet@steinchainbot stabc", { id: -100777, type: "supergroup" as never }), rules)).toMatchObject({
      kind: "faucet",
    });
  });

  it("is ignored in a group the bot was not set up for", () => {
    expect(decide(message("/faucet stabc", { id: -100123, type: "supergroup" as never }), rules)).toEqual({
      kind: "ignore",
    });
  });

  it("goes to the faucet and never to the model, and counts against the person's rate limit", async () => {
    const sent: string[] = [];
    const claims: Array<[string, string]> = [];
    let allowed = 1;
    const env = {
      TELEGRAM_BOT_TOKEN: "t",
      BOT_USERNAME: "steinchainbot",
      USER_LIMITER: { limit: async () => ({ success: allowed-- > 0 }) },
      GLOBAL_LIMITER: { limit: async () => ({ success: true }) },
    } as unknown as Env;
    const deps: Deps = {
      fetcher: async (_input, init) => {
        sent.push(JSON.parse(String(init?.body)).text);
        return new Response("{}");
      },
      answer: async () => {
        throw new Error("the model must not be asked");
      },
      faucet: async (person, address) => {
        claims.push([person, address]);
        return "Sent.";
      },
    };
    await handleUpdate(message("/faucet stabc"), env, deps);
    await handleUpdate(message("/faucet stabc"), env, deps);
    expect(claims).toEqual([["42", "stabc"]]);
    expect(sent[0]).toBe("Sent.");
    expect(sent[1]).toContain("faster than I can answer");

    allowed = 1;
    delete deps.faucet;
    await handleUpdate(message("/faucet stabc"), env, deps);
    expect(sent[2]).toBe("The faucet is not switched on at the moment.");
  });
});
