// The faucet: /faucet <address> sends a little devnet STEIN from an account
// of the bot's own, so a newcomer can try the wallet without asking anyone.
//
// The model takes no part in it. The key is a Worker secret, of a small
// account that is topped up by hand: never the devnet's main faucet key.
// One claim a day per person and per address, and a ceiling for everyone
// together, are kept in a key-value store for a day and then forgotten.

import type { Core } from "../vendor/core.mjs";

import type { Fetch } from "./telegram";

/** One STEIN in base units. */
const ONE_STEIN = 1_000_000_000n;
/** How long a claim is remembered. */
const DAY_SECONDS = 24 * 60 * 60;
/** Blocks a signed claim stays valid for. Short: it is sent at once. */
const TTL_BLOCKS = 120n;
const TIMEOUT_MS = 6000;

/** The part of a key-value store the faucet uses. */
export interface Ledger {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface FaucetConfig {
  /** The faucet account's 32-byte seed. */
  seed: Uint8Array;
  /** Whole STEIN per claim. */
  amountStein: bigint;
  /** Most claims in one day, from everyone together. */
  dailyCap: number;
  /** The node the claim is sent to. */
  rpc: string;
}

export interface FaucetDeps {
  core: Core;
  fetcher: Fetch;
  ledger: Ledger;
  /** Milliseconds since the Unix epoch. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Reads a seed written as 64 hex characters. `null` if it is anything else. */
export function parseSeed(hex: string | undefined): Uint8Array | null {
  const text = (hex ?? "").trim();
  if (!/^[0-9a-f]{64}$/i.test(text)) return null;
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function getJson(fetcher: Fetch, url: string): Promise<Record<string, unknown>> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`the node answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

/** Why a submission was refused, when the node says so. */
export class Refused extends Error {}

/** The sending account cannot cover the amount and the fee. */
export class Empty extends Error {}

/**
 * Signs a transfer of `amount` base units from the account of `seed` to `to`,
 * against the node's current state, and submits it. Returns the transaction
 * id and the fee paid.
 */
export async function transferStein(
  deps: { core: Core; fetcher: Fetch },
  seed: Uint8Array,
  rpc: string,
  to: string,
  amount: bigint,
): Promise<{ id: string; fee: bigint }> {
  const base = rpc.replace(/\/+$/, "");
  const from = deps.core.addressFromSeed(seed);
  const status = await getJson(deps.fetcher, `${base}/status`);
  const account = await getJson(deps.fetcher, `${base}/account/${from}`);
  // A transfer is under 2,500 bytes on any scheme: room for the fee.
  const needed = amount + BigInt(String(status.min_fee_per_byte ?? 0)) * 2500n;
  if (BigInt(String(account.balance ?? 0)) < needed) throw new Empty();
  const signed = deps.core.signTransfer({
    seed,
    chainId: BigInt(String(status.chain_id)),
    nonce: BigInt(String(account.nonce ?? 0)),
    expiresAt: BigInt(String(status.height)) + TTL_BLOCKS,
    minFeePerByte: BigInt(String(status.min_fee_per_byte)),
    to,
    amount,
    registerKey: account.key_registered !== true,
  });
  const response = await deps.fetcher(`${base}/tx`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ raw: toHex(signed.raw) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown };
    throw new Refused(String(body.error ?? `the node answered ${response.status}`));
  }
  return { id: signed.id, fee: signed.fee };
}

/** Signs one claim against the node's current state and submits it. Returns the transaction id. */
async function send(deps: FaucetDeps, config: FaucetConfig, to: string): Promise<string> {
  return (await transferStein(deps, config.seed, config.rpc, to, config.amountStein * ONE_STEIN)).id;
}

const day = (now: number) => new Date(now).toISOString().slice(0, 10);

/**
 * Handles one claim by `person` for `address`, and returns what to tell them.
 * Nothing is recorded unless STEIN was sent.
 */
export async function claim(deps: FaucetDeps, config: FaucetConfig, person: string, address: string): Promise<string> {
  const amount = `${config.amountStein} STEIN`;
  const to = address.trim().toLowerCase();
  if (to === "") {
    return `Send /faucet followed by your address, and I send it ${amount} on the devnet. Your address is in the wallet at wallet.steinchain.com: st followed by 72 characters.`;
  }
  try {
    // Checks the form and the checksum: a mistyped address is refused here.
    deps.core.decodeAddress(to);
  } catch (error) {
    return `That is not a Stein address: ${error instanceof Error ? error.message : "it could not be read"}. Copy it from the wallet at wallet.steinchain.com.`;
  }
  if (to === deps.core.addressFromSeed(config.seed)) return "That is my own address.";

  const today = `day:${day(deps.now())}`;
  const [byPerson, byAddress, count] = await Promise.all([
    deps.ledger.get(`person:${person}`),
    deps.ledger.get(`address:${to}`),
    deps.ledger.get(today),
  ]);
  if (byPerson !== null) return "You have already used the faucet in the last 24 hours. Come back tomorrow.";
  if (byAddress !== null) return "That address was already funded in the last 24 hours.";
  const used = Number(count ?? "0");
  if (used >= config.dailyCap) return "The faucet has given all it gives in one day. Try again tomorrow.";

  let id: string;
  try {
    try {
      id = await send(deps, config, to);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      // Most likely another claim took the same nonce a moment ago: its
      // block is a second away. Once more, against the new state.
      await deps.sleep(1500);
      id = await send(deps, config, to);
    }
  } catch (error) {
    if (error instanceof Empty) {
      console.error(JSON.stringify({ event: "faucet_empty" }));
      return "The faucet is empty right now. The team has been told; please try again later.";
    }
    console.error(JSON.stringify({ event: "faucet_failed", error: error instanceof Error ? error.message : String(error) }));
    return "I could not send it just now. Please try again in a minute.";
  }

  await Promise.all([
    deps.ledger.put(`person:${person}`, "1", { expirationTtl: DAY_SECONDS }),
    deps.ledger.put(`address:${to}`, "1", { expirationTtl: DAY_SECONDS }),
    deps.ledger.put(today, String(used + 1), { expirationTtl: 2 * DAY_SECONDS }),
  ]);
  console.log(JSON.stringify({ event: "faucet_sent", claims_today: used + 1 }));
  return (
    `Sent ${amount} to your address on the devnet. It lands in the next block, about a second.\n\n` +
    `https://steinscan.io/#/tx/${id}\n\n` +
    "Devnet STEIN has no value, and the devnet can be reset."
  );
}
