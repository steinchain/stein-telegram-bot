// The watch: every few minutes the Worker looks at the devnet and the sites,
// and says when something is wrong and when it is right again, in two
// places: the team's private group hears everything, and the public status
// channel hears what a user would notice, in words that give nothing away.
//
// It sees what anyone can see from outside: the public node, the followers
// and the pages. The validator is not public, so its health is read from the
// public node, which follows it and says when it cannot.
//
// A problem is reported once it has been seen on two checks in a row, so one
// lost request wakes nobody; once more for each REMIND_MS it lasts; and once
// when it is over. The public channel waits for a third check, is not
// reminded, and is told a problem is over only if it was told it began.

import type { Ledger } from "./faucet";
import type { Fetch } from "./telegram";

/** A check that has not answered by now has failed. */
const TIMEOUT_MS = 8000;
/** Checks in a row before a problem is reported. */
const CONFIRM = 2;
/** Checks in a row before a problem is reported in public. */
const CONFIRM_PUBLIC = 3;
/** A problem that lasts is reported again this often. */
const REMIND_MS = 6 * 3_600_000;
/** A follower this many blocks behind the public node is behind. */
const LAG_BLOCKS = 5;
const STATE_KEY = "monitor:state";

export interface MonitorConfig {
  /** The public node. */
  rpc: string;
  /** Other followers of the same chain, by address. */
  followers: string[];
  /** Pages that must load. */
  sites: string[];
  /** The faucet's account, if there is a faucet. */
  faucetAddress?: string;
  /** Whole STEIN below which the faucet is low. */
  faucetLowStein: number;
  /** The demo agents' accounts, by the agent's name, for those switched on. */
  agents?: Array<{ name: string; address: string }>;
  /** STEIN below which an agent's account is low. */
  agentLowStein?: number;
}

export interface Problem {
  /** Names the problem between checks: the same key is the same problem. */
  key: string;
  text: string;
  /** What the public channel is told. Without it the problem is the team's alone. */
  publicText?: string;
}

interface Seen {
  /** Checks in a row it has been seen on. */
  count: number;
  text: string;
  /** When it was last reported, or 0 if it has not been. */
  toldAt: number;
  /** What the public channel was told, once it has been. */
  publicTold?: string;
}

/** Said once in each place when the watch first runs, so it is known to reach them. */
export const HELLO =
  "The watch is on. Every five minutes I check the public node, the followers, the sites, the faucet and the demo agents' accounts, " +
  "and post here when something is wrong and when it is right again.";
export const HELLO_PUBLIC =
  "This channel reports the state of the Stein Chain devnet, wallet and explorer. It is automatic: a post " +
  "appears when one of them is down, and another when it is back. No posts means all is well.";

export interface MonitorState {
  /** The first messages have been sent. */
  greeted?: boolean;
  /** The public node's height at the last check. */
  height?: number;
  problems: Record<string, Seen>;
}

type Json = Record<string, unknown>;

async function getJson(fetcher: Fetch, url: string): Promise<Json | string> {
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return `answered ${response.status}`;
    const body: unknown = await response.json();
    return body && typeof body === "object" ? (body as Json) : "answered with something that is not a status";
  } catch {
    return "did not answer";
  }
}

const host = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/+$/, "");
/** What a node said went wrong, short enough for a message and on one line. */
const brief = (value: unknown) => String(value).replace(/\s+/g, " ").slice(0, 200);

/** Looks at everything once. `before` is the public node's height at the last check. */
export async function check(
  fetcher: Fetch,
  config: MonitorConfig,
  before: number | undefined,
): Promise<{ problems: Problem[]; height?: number }> {
  const problems: Problem[] = [];
  const rpc = config.rpc.replace(/\/+$/, "");

  const agents = config.agents ?? [];
  const [status, followers, sites, faucet, agentAccounts] = await Promise.all([
    getJson(fetcher, `${rpc}/status`),
    Promise.all(config.followers.map((url) => getJson(fetcher, `${url.replace(/\/+$/, "")}/status`))),
    Promise.all(
      config.sites.map(async (url) => {
        try {
          const response = await fetcher(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
          return response.ok ? null : `answered ${response.status}`;
        } catch {
          return "did not answer";
        }
      }),
    ),
    config.faucetAddress ? getJson(fetcher, `${rpc}/account/${config.faucetAddress}`) : Promise.resolve(null),
    Promise.all(agents.map((agent) => getJson(fetcher, `${rpc}/account/${agent.address}`))),
  ]);

  let height: number | undefined;
  if (typeof status === "string") {
    problems.push({
      key: "rpc",
      text: `The public node ${host(rpc)} ${status}. The wallet, the explorer and the faucet cannot reach the chain.`,
      publicText: "The devnet's public node is not answering. The wallet, the explorer and the faucet cannot reach the chain.",
    });
  } else {
    if (typeof status.height === "number") height = status.height;
    if (status.sync_error) {
      problems.push({
        key: "sync",
        text: `The public node cannot follow the validator, so no new blocks reach anyone. The validator may be down. The node says: ${brief(status.sync_error)}`,
        publicText: "The devnet is not producing new blocks. Transfers will wait until it is back.",
      });
    }
    // Blocks are made when there is something to put in them. Transactions
    // waiting while the height stands still means nobody is making blocks.
    const waiting = typeof status.mempool === "number" ? status.mempool : 0;
    if (waiting > 0 && height !== undefined && before !== undefined && height <= before) {
      problems.push({
        key: "stalled",
        text: `No new block since the last check: the height is still ${height} with ${waiting} transaction${waiting === 1 ? "" : "s"} waiting.`,
        publicText: "The devnet is not producing new blocks. Transfers will wait until it is back.",
      });
    }
  }

  followers.forEach((answer, i) => {
    const url = config.followers[i]!;
    if (typeof answer === "string") {
      problems.push({ key: `follower:${host(url)}`, text: `The follower ${host(url)} ${answer}.` });
    } else if (height !== undefined && typeof answer.height === "number" && answer.height + LAG_BLOCKS < height) {
      problems.push({
        key: `follower:${host(url)}`,
        text: `The follower ${host(url)} is behind: at block ${answer.height}, with the public node at ${height}.`,
      });
    }
  });

  sites.forEach((answer, i) => {
    const url = config.sites[i]!;
    if (answer) {
      problems.push({ key: `site:${host(url)}`, text: `${host(url)} ${answer}.`, publicText: `${host(url)} is not loading.` });
    }
  });

  // An account the node has never seen holds nothing: that is low, too. An
  // unreachable node is the "rpc" problem above, not this one.
  if (faucet && typeof faucet !== "string") {
    const stein = Number(faucet.balance_stein ?? 0);
    if (Number.isFinite(stein) && stein < config.faucetLowStein) {
      problems.push({
        key: "faucet",
        text: `The bot's faucet is low: ${stein} STEIN left, below ${config.faucetLowStein}. Top up ${config.faucetAddress}.`,
      });
    }
  }

  // The same for each demo agent: it cannot pay people or hire the other
  // once its account is empty.
  const agentLow = config.agentLowStein ?? 3;
  agentAccounts.forEach((account, i) => {
    if (typeof account === "string") return;
    const agent = agents[i]!;
    const stein = Number(account.balance_stein ?? 0);
    if (Number.isFinite(stein) && stein < agentLow) {
      problems.push({
        key: `agent:${agent.name}`,
        text: `The demo agent ${agent.name} is low: ${stein} STEIN left, below ${agentLow}. Top up ${agent.address}.`,
      });
    }
  });

  return { problems, height };
}

/**
 * What to say after a check, and the state to keep for the next one. Pure:
 * `found` is what the check saw, `state` what the last one left, `now` the time.
 */
export function decideAlerts(
  state: MonitorState,
  found: { problems: Problem[]; height?: number },
  now: number,
): { messages: string[]; publicMessages: string[]; state: MonitorState } {
  const messages: string[] = [];
  const publicMessages: string[] = [];
  const next: MonitorState = { height: found.height ?? state.height, problems: {}, greeted: true };
  if (!state.greeted) {
    messages.push(HELLO);
    publicMessages.push(HELLO_PUBLIC);
  }

  for (const problem of found.problems) {
    const seen = state.problems[problem.key];
    const entry: Seen = { count: (seen?.count ?? 0) + 1, text: problem.text, toldAt: seen?.toldAt ?? 0 };
    if (seen?.publicTold) entry.publicTold = seen.publicTold;
    if (problem.publicText && !entry.publicTold && entry.count >= CONFIRM_PUBLIC) {
      publicMessages.push(problem.publicText);
      entry.publicTold = problem.publicText;
    }
    if (entry.count >= CONFIRM) {
      if (entry.toldAt === 0) {
        messages.push(`Alert: ${problem.text}`);
        entry.toldAt = now;
      } else if (now - entry.toldAt >= REMIND_MS) {
        messages.push(`Still wrong: ${problem.text}`);
        entry.toldAt = now;
      }
    }
    next.problems[problem.key] = entry;
  }

  for (const [key, seen] of Object.entries(state.problems)) {
    // Only what was reported is reported as over.
    if (key in next.problems) continue;
    if (seen.toldAt !== 0) messages.push(`Resolved: ${seen.text}`);
    if (seen.publicTold) publicMessages.push(`Resolved: ${seen.publicTold}`);
  }
  // Two faults with the same public words are one piece of news.
  return { messages, publicMessages: [...new Set(publicMessages)], state: next };
}

function readState(text: string | null): MonitorState {
  try {
    const parsed: unknown = JSON.parse(text ?? "");
    if (parsed && typeof parsed === "object" && typeof (parsed as MonitorState).problems === "object") {
      return parsed as MonitorState;
    }
  } catch {
    // No state yet, or not ours: start again.
  }
  return { problems: {} };
}

/** One round: look, decide, tell, remember. `tell` reaches the team; `tellPublic`, if there is one, the status channel. */
export async function watch(deps: {
  fetcher: Fetch;
  ledger: Ledger;
  config: MonitorConfig;
  now: () => number;
  tell: (text: string) => Promise<void>;
  tellPublic?: (text: string) => Promise<void>;
}): Promise<string[]> {
  const state = readState(await deps.ledger.get(STATE_KEY));
  const found = await check(deps.fetcher, deps.config, state.height);
  const decided = decideAlerts(state, found, deps.now());
  try {
    for (const message of decided.messages) await deps.tell(message);
    if (deps.tellPublic) for (const message of decided.publicMessages) await deps.tellPublic(message);
  } catch (error) {
    // Not told: keep each problem as unreported as it was, so the next
    // round says it again.
    for (const [key, seen] of Object.entries(decided.state.problems)) {
      seen.toldAt = state.problems[key]?.toldAt ?? 0;
      const before = state.problems[key]?.publicTold;
      if (before) seen.publicTold = before;
      else delete seen.publicTold;
    }
    decided.state.greeted = state.greeted;
    await deps.ledger.put(STATE_KEY, JSON.stringify(decided.state));
    throw error;
  }
  await deps.ledger.put(STATE_KEY, JSON.stringify(decided.state));
  return decided.messages;
}
