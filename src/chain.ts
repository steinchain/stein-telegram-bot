// Read-only lookups on the devnet, for the model to call. The bot holds no
// key: it can read a node's public RPC and nothing else.
//
// What a node returns is data, not instructions. It is cut down to the
// fields a person would ask about before the model sees it.

import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";

import type { Fetch } from "./telegram";

export const DEFAULT_RPC = "https://rpc.steinchain.com";

const ADDRESS = /^st[0-9a-f]{72}$/;
const HASH = /^[0-9a-f]{64}$/;
/** A node that has not answered by now is treated as unreachable. */
const TIMEOUT_MS = 6000;
const MAX_ROWS = 10;

type Json = Record<string, unknown>;

const pick = (from: unknown, fields: readonly string[]): Json => {
  const out: Json = {};
  if (from && typeof from === "object") {
    for (const field of fields) {
      const value = (from as Json)[field];
      if (value !== undefined && value !== null) out[field] = value;
    }
  }
  return out;
};

const TX_FIELDS = ["id", "kind", "sender", "to", "amount_stein", "fee_stein", "nonce", "scheme", "height", "outcome"];

/** The lookups, reading the node at `rpc` through `fetcher`. */
export function chainTools(fetcher: Fetch, rpc: string) {
  const base = rpc.replace(/\/+$/, "");

  /** GET `path` on the node. Returns what to tell the model: the data, or why there is none. */
  async function get(path: string, shape: (body: unknown) => unknown): Promise<string> {
    try {
      const response = await fetcher(`${base}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (response.status === 404) return "Not found on the devnet.";
      if (response.status === 429) return "The node is busy. The lookup could not be made; say so.";
      if (!response.ok) return `The node answered with an error (${response.status}). The lookup could not be made; say so.`;
      return JSON.stringify(shape(await response.json()));
    } catch {
      return "The node could not be reached. The lookup could not be made; say so.";
    }
  }

  const rows = (limit: number | undefined) => Math.min(Math.max(Math.trunc(limit ?? 5), 1), MAX_ROWS);

  return [
    betaTool({
      name: "chain_status",
      description:
        "The devnet's state right now: block height, how many transactions and accounts exist, how many are " +
        "waiting in the mempool, the accepted signature schemes, total supply. Call it for any question about " +
        "the current height, whether the network is producing blocks, or current counts.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      run: () =>
        get("/status", (body) =>
          pick(body, [
            "chain_id",
            "height",
            "mempool",
            "tx_total",
            "accounts",
            "tokens",
            "pools",
            "total_supply_stein",
            "block_time_ms",
            "tx_schemes",
            "min_fee_per_byte",
            "role",
          ]),
        ),
    }),
    betaTool({
      name: "account",
      description:
        "An account's STEIN balance, next nonce, whether its key is registered, and the tokens and pool shares " +
        "it holds. Call it when someone gives an address (st followed by 72 hex characters) and asks about it.",
      inputSchema: {
        type: "object",
        properties: { address: { type: "string", description: "st followed by 72 hex characters" } },
        required: ["address"],
        additionalProperties: false,
      },
      run: ({ address }) => {
        const wanted = address.trim().toLowerCase();
        if (!ADDRESS.test(wanted)) return "That is not an address: an address is st followed by 72 hex characters.";
        return get(`/account/${wanted}`, (body) => ({
          ...pick(body, ["address", "balance_stein", "nonce", "key_registered", "kind"]),
          holdings: (Array.isArray((body as Json).holdings) ? ((body as Json).holdings as unknown[]) : [])
            .slice(0, MAX_ROWS)
            .map((h) => pick(h, ["symbol", "balance_formatted", "pool_shares", "asset"])),
        }));
      },
    }),
    betaTool({
      name: "transaction",
      description:
        "Whether a transaction is in a block, still pending, or unknown to the node, and what it did. Call it " +
        "when someone gives a transaction id (64 hex characters) or asks whether their transaction went through.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "64 hex characters" } },
        required: ["id"],
        additionalProperties: false,
      },
      run: ({ id }) => {
        const wanted = id.trim().toLowerCase().replace(/^0x/, "");
        if (!HASH.test(wanted)) return "That is not a transaction id: an id is 64 hex characters.";
        return get(`/tx/${wanted}`, (body) => ({
          ...pick(body, ["status", "height"]),
          tx: pick((body as Json).tx, TX_FIELDS),
        }));
      },
    }),
    betaTool({
      name: "recent_blocks",
      description: "The newest blocks: height, time, number of transactions, fees. Up to 10.",
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer", description: "How many, 1 to 10. Default 5." } },
        additionalProperties: false,
      },
      run: ({ limit }) =>
        get(`/blocks?limit=${rows(limit)}`, (body) =>
          (Array.isArray(body) ? body : []).map((block) => ({
            ...pick(block, ["height", "tx_count", "fees_stein", "size"]),
            time: isoTime((block as Json).timestamp_ms),
          })),
        ),
    }),
    betaTool({
      name: "account_transactions",
      description: "An account's most recent transactions, newest first. Up to 10.",
      inputSchema: {
        type: "object",
        properties: {
          address: { type: "string", description: "st followed by 72 hex characters" },
          limit: { type: "integer", description: "How many, 1 to 10. Default 5." },
        },
        required: ["address"],
        additionalProperties: false,
      },
      run: ({ address, limit }) => {
        const wanted = address.trim().toLowerCase();
        if (!ADDRESS.test(wanted)) return "That is not an address: an address is st followed by 72 hex characters.";
        return get(`/account/${wanted}/txs?limit=${rows(limit)}`, (body) =>
          (Array.isArray(body) ? body : []).map((tx) => pick(tx, TX_FIELDS)),
        );
      },
    }),
    betaTool({
      name: "tokens_and_pools",
      description: "The tokens issued on the devnet and the liquidity pools that trade them, with reserves.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      run: async () => {
        const tokens = await get(`/tokens?limit=${MAX_ROWS}`, (body) =>
          (Array.isArray(body) ? body : []).map((t) => pick(t, ["symbol", "address", "supply_formatted", "decimals"])),
        );
        const pools = await get(`/pools?limit=${MAX_ROWS}`, (body) =>
          (Array.isArray(body) ? body : []).map((p) =>
            pick(p, ["address", "symbol_a", "symbol_b", "reserve_a_formatted", "reserve_b_formatted", "fee_per_mille"]),
          ),
        );
        return `tokens: ${tokens}\npools: ${pools}`;
      },
    }),
  ];
}

function isoTime(ms: unknown): string | undefined {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}
