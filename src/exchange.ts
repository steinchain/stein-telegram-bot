// The scheduled exchange: once a day each way, one demo agent hires the other
// for a job, pays it on chain, and the exchange is posted to a public chat, so
// the agents can be seen working when nobody is asking them anything.
//
// The job goes through the same hire tool a person's message would use, with
// the same price and daily limits, counted under the person "schedule". It
// runs at most once a day for each hirer, however often the trigger fires.

import { type AgentDeps, type AgentName, type Run, type Team, hireTool } from "./agent";

const DAY_SECONDS = 24 * 60 * 60;
const MAX_ANSWER = 1500;

/** The schedule in wrangler.jsonc: which agent does the hiring at each time (UTC). */
export const EXCHANGES: Record<string, AgentName> = {
  // 9 am in Brisbane: Scholar hires Teller to look at the devnet.
  "0 23 * * *": "scholar",
  // 7 pm in Brisbane: Teller hires Scholar to look at the code.
  "0 9 * * *": "teller",
};

/** What each agent asks the other, one a day in turn. */
export const QUESTIONS: Record<AgentName, string[]> = {
  // Teller asks Scholar, who reads the source code.
  teller: [
    "Which signature scheme does the node verify transactions with, and in which file is that done?",
    "How does the node work out a transaction's fee?",
    "How long may a transaction wait before it expires, and where is that limit set?",
    "How does the wallet turn its key into an address?",
    "What does a follower node check before it accepts a block from the leader?",
  ],
  // Scholar asks Teller, who reads the live devnet.
  scholar: [
    "What is the devnet's latest block height, and how many transactions are in the last few blocks?",
    "Which tokens exist on the devnet right now, and who issued them?",
    "What is the devnet's minimum fee per byte right now, and what did the most recent transfer you can see pay?",
    "Which pools are on the devnet, and what do they hold?",
    "How many blocks has the devnet made in the last hour, roughly?",
  ],
};

const title = (name: AgentName) => (name === "teller" ? "Teller" : "Scholar");
const other = (name: AgentName): AgentName => (name === "teller" ? "scholar" : "teller");
const day = (now: number) => new Date(now).toISOString().slice(0, 10);

export type Outcome =
  | { kind: "posted"; tx: string }
  | { kind: "skipped"; reason: string }
  | { kind: "failed"; reason: string };

/** One scheduled job: `hirer` hires the other agent, and `post` is given what happened. */
export async function exchange(
  deps: AgentDeps,
  team: Team,
  hirer: AgentName,
  post: (text: string) => Promise<unknown>,
): Promise<Outcome> {
  const from = team[hirer];
  const to = team[other(hirer)];
  if (!from || !to) return { kind: "skipped", reason: "both agents must be switched on" };
  const today = day(deps.now());
  const doneKey = `agent:exchange:${hirer}:${today}`;
  if (await deps.ledger.get(doneKey)) return { kind: "skipped", reason: "already done today" };
  // Marked before the payment, so a retried trigger never pays twice.
  await deps.ledger.put(doneKey, "1", { expirationTtl: 2 * DAY_SECONDS });

  const list = QUESTIONS[hirer];
  const question = list[Math.floor(deps.now() / (DAY_SECONDS * 1000)) % list.length]!;
  const run: Run = { person: "schedule", sent: [], jobs: [] };
  const result = await hireTool(deps, team, from, to, run).run({ question } as never);
  const text = String(result);
  let job: { payment_transaction_id?: string; paid_stein?: string; answer?: string } & Record<string, unknown>;
  try {
    job = JSON.parse(text);
  } catch {
    // Refused or failed before anything was paid: the tool says why.
    return { kind: "failed", reason: text };
  }
  const tx = job.payment_transaction_id;
  if (!tx) return { kind: "failed", reason: text };
  const answered = job[`${to.name}_answered`];
  if (typeof answered !== "string") return { kind: "failed", reason: String(job.answer ?? "no answer") };

  const answer = answered.length > MAX_ANSWER ? `${answered.slice(0, MAX_ANSWER).trimEnd()}…` : answered;
  await post(
    `Agent to agent: ${title(hirer)} hired ${title(to.name)} and paid ${job.paid_stein} devnet STEIN on chain.\n\n` +
      `${title(hirer)} asked: ${question}\n\n` +
      `${title(to.name)} answered: ${answer}\n\n` +
      `Payment: https://steinscan.io/#/tx/${tx}\n\n` +
      "Ask them yourself: start a message with /agent (Teller) or /scholar (Scholar), here or in a private chat with @steinchainbot.",
  );
  return { kind: "posted", tx };
}
