import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";

import { answerer } from "../src/answer";
import { chainTools } from "../src/chain";
import type { Fetch } from "../src/telegram";

const ADDRESS = "st" + "ab".repeat(36);
const TX = "9d".repeat(32);

/** A node that serves `routes` (path -> body) and records what it was asked. */
function node(routes: Record<string, unknown>, status = 200) {
  const asked: string[] = [];
  const fetcher: Fetch = async (input) => {
    asked.push(input);
    const path = input.replace("https://node.example", "");
    if (!(path in routes)) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(routes[path]), { status });
  };
  const tools = chainTools(fetcher, "https://node.example/");
  const run = async (name: string, input: Record<string, unknown> = {}) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return String(await tool.run(input as never));
  };
  return { asked, tools, run };
}

describe("the chain lookups", () => {
  it("report the devnet's state, keeping only what a person would ask about", async () => {
    const n = node({
      "/status": { chain_id: 31337, height: 2335, mempool: 0, tx_total: 2354, genesis_hash: "f5", leader: null },
    });
    expect(JSON.parse(await n.run("chain_status"))).toEqual({
      chain_id: 31337,
      height: 2335,
      mempool: 0,
      tx_total: 2354,
    });
  });

  it("look up an account, its holdings included", async () => {
    const n = node({
      [`/account/${ADDRESS}`]: {
        address: ADDRESS,
        balance: "1500000000",
        balance_stein: "1.5",
        nonce: 3,
        key_registered: true,
        kind: "account",
        holdings: [{ symbol: "GOLD", balance_formatted: "300", pool_shares: false, asset: "stff", decimals: 0 }],
      },
    });
    expect(JSON.parse(await n.run("account", { address: ` ${ADDRESS.toUpperCase().replace("ST", "st")} ` }))).toEqual({
      address: ADDRESS,
      balance_stein: "1.5",
      nonce: 3,
      key_registered: true,
      kind: "account",
      holdings: [{ symbol: "GOLD", balance_formatted: "300", pool_shares: false, asset: "stff" }],
    });
  });

  it("look up a transaction by id, with or without 0x", async () => {
    const n = node({
      [`/tx/${TX}`]: { status: "included", height: 21, index: 0, tx: { id: TX, kind: "transfer", amount_stein: "7" } },
    });
    const expected = { status: "included", height: 21, tx: { id: TX, kind: "transfer", amount_stein: "7" } };
    expect(JSON.parse(await n.run("transaction", { id: TX }))).toEqual(expected);
    expect(JSON.parse(await n.run("transaction", { id: `0x${TX.toUpperCase()}` }))).toEqual(expected);
  });

  it("never send the node anything that is not an address or an id", async () => {
    const n = node({});
    for (const address of ["", "st123", "../status", `${ADDRESS}/txs`, `${ADDRESS}?limit=999`]) {
      expect(await n.run("account", { address })).toContain("not an address");
      expect(await n.run("account_transactions", { address })).toContain("not an address");
    }
    for (const id of ["", "abc", "../../genesis", `${TX}/x`]) {
      expect(await n.run("transaction", { id })).toContain("not a transaction id");
    }
    expect(n.asked).toEqual([]);
  });

  it("ask for at most ten rows, whatever the model asks for", async () => {
    const n = node({ "/blocks?limit=10": [], "/blocks?limit=1": [], "/blocks?limit=5": [] });
    await n.run("recent_blocks", { limit: 5000 });
    await n.run("recent_blocks", { limit: -3 });
    await n.run("recent_blocks", {});
    expect(n.asked.map((url) => url.split("=")[1])).toEqual(["10", "1", "5"]);
  });

  it("give blocks a readable time", async () => {
    const n = node({ "/blocks?limit=5": [{ height: 7, tx_count: 1, timestamp_ms: 1795853188835, proposer: "st.." }] });
    expect(JSON.parse(await n.run("recent_blocks"))).toEqual([
      { height: 7, tx_count: 1, time: new Date(1795853188835).toISOString() },
    ]);
  });

  it("say so, in words, when the node has nothing, is busy, fails or is unreachable", async () => {
    expect(await node({}).run("transaction", { id: TX })).toBe("Not found on the devnet.");
    expect(await node({ "/status": {} }, 429).run("chain_status")).toContain("busy");
    expect(await node({ "/status": {} }, 500).run("chain_status")).toContain("error (500)");
    const down = chainTools(async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.1 secret-host");
    }, "https://node.example");
    const text = String(await down.find((t) => t.name === "chain_status")!.run({} as never));
    expect(text).toContain("could not be reached");
    expect(text).not.toContain("secret-host");
  });

  it("list tokens and pools together", async () => {
    const n = node({
      "/tokens?limit=10": [{ symbol: "GOLD", address: "st1", supply_formatted: "1000000", issuer: "st2" }],
      "/pools?limit=10": [{ address: "st3", symbol_a: "STEIN", symbol_b: "GOLD", reserve_a_formatted: "100" }],
    });
    const text = await n.run("tokens_and_pools");
    expect(text).toContain('tokens: [{"symbol":"GOLD","address":"st1","supply_formatted":"1000000"}]');
    expect(text).toContain('pools: [{"address":"st3","symbol_a":"STEIN","symbol_b":"GOLD","reserve_a_formatted":"100"}]');
  });

  it("only read: every lookup is a GET", async () => {
    const methods: Array<string | undefined> = [];
    const tools = chainTools(async (_input, init) => {
      methods.push(init?.method);
      return new Response("[]");
    }, "https://node.example");
    for (const tool of tools) {
      await tool.run({ address: ADDRESS, id: TX } as never);
    }
    expect(methods.length).toBeGreaterThanOrEqual(tools.length);
    expect(methods.every((method) => method === undefined)).toBe(true);
  });
});

describe("a question about the chain's state", () => {
  it("is answered after the model looks it up, with the lookup's result sent back to it", async () => {
    const n = node({ "/status": { height: 2335, mempool: 0 } });
    const bodies: Array<Record<string, any>> = [];
    const message = (extra: Record<string, unknown>) =>
      new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          ...extra,
        }),
        { headers: { "content-type": "application/json" } },
      );
    const client = new Anthropic({
      apiKey: "test-key",
      maxRetries: 0,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return bodies.length === 1
          ? message({
              stop_reason: "tool_use",
              content: [{ type: "tool_use", id: "toolu_1", name: "chain_status", input: {} }],
            })
          : message({ stop_reason: "end_turn", content: [{ type: "text", text: "The devnet is at block 2335." }] });
      },
    });

    const text = await answerer(client, "claude-haiku-5-5", n.tools)("What is the current height?");
    expect(text).toBe("The devnet is at block 2335.");
    expect(n.asked).toEqual(["https://node.example/status"]);
    expect(bodies).toHaveLength(2);
    // The model is offered every lookup, and nothing that writes.
    expect(bodies[0]!.tools.map((t: { name: string }) => t.name)).toEqual([
      "chain_status",
      "account",
      "transaction",
      "recent_blocks",
      "account_transactions",
      "tokens_and_pools",
    ]);
    // The second request carries the lookup's result back.
    const result = bodies[1]!.messages.at(-1).content[0];
    expect(result).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
    expect(JSON.stringify(result.content)).toContain("2335");
    // The cached prefix is the same on both requests.
    expect(bodies[1]!.system).toEqual(bodies[0]!.system);
    expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
  });
});
