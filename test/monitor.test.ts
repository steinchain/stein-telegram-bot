import { describe, expect, it } from "vitest";

import { HELLO, HELLO_PUBLIC, type MonitorConfig, type MonitorState, check, decideAlerts, watch } from "../src/monitor";
import type { Fetch } from "../src/telegram";

const config: MonitorConfig = {
  rpc: "https://rpc.example",
  followers: ["https://follower.example"],
  sites: ["https://site.example"],
  faucetAddress: "st" + "ab".repeat(36),
  faucetLowStein: 100,
  agents: [{ name: "Teller", address: "st" + "cd".repeat(36) }],
  agentLowStein: 3,
};

/** A network in which everything is well, except what `over` says. */
function network(over: Record<string, unknown> = {}): Fetch {
  const answers: Record<string, unknown> = {
    "https://rpc.example/status": { height: 50, mempool: 0, sync_error: null },
    "https://follower.example/status": { height: 50 },
    "https://site.example": "<html>",
    [`https://rpc.example/account/${config.faucetAddress}`]: { balance_stein: "900.5" },
    [`https://rpc.example/account/${config.agents![0]!.address}`]: { balance_stein: "9.85" },
    ...over,
  };
  return async (input) => {
    const answer = answers[input];
    if (answer === undefined) throw new Error("unreachable");
    if (typeof answer === "number") return new Response("no", { status: answer });
    return new Response(typeof answer === "string" ? answer : JSON.stringify(answer));
  };
}

const keys = async (fetcher: Fetch, before?: number) =>
  (await check(fetcher, config, before)).problems.map((p) => p.key);

describe("a check", () => {
  it("finds nothing wrong with a healthy network, and reports the height", async () => {
    const found = await check(network(), config, 49);
    expect(found).toEqual({ problems: [], height: 50 });
  });

  it("sees a public node that is down or answers with an error", async () => {
    expect(await keys(network({ "https://rpc.example/status": undefined }))).toEqual(["rpc"]);
    expect(await keys(network({ "https://rpc.example/status": 502 }))).toEqual(["rpc"]);
  });

  it("sees that the public node cannot follow the validator", async () => {
    const found = await check(
      network({ "https://rpc.example/status": { height: 50, mempool: 0, sync_error: "connection\nrefused" } }),
      config,
      50,
    );
    expect(found.problems.map((p) => p.key)).toEqual(["sync"]);
    expect(found.problems[0]!.text).toContain("connection refused");
  });

  it("calls the chain stalled only when transactions wait and the height has not moved", async () => {
    const waiting = { "https://rpc.example/status": { height: 50, mempool: 3, sync_error: null } };
    expect(await keys(network(waiting), 50)).toEqual(["stalled"]);
    // Moved since last time, or no last time to compare with.
    expect(await keys(network(waiting), 49)).toEqual([]);
    expect(await keys(network(waiting))).toEqual([]);
    // Nothing waiting: a quiet chain makes no blocks, and that is not a fault.
    expect(await keys(network(), 50)).toEqual([]);
  });

  it("sees a follower that is down or behind, and allows it a few blocks", async () => {
    expect(await keys(network({ "https://follower.example/status": undefined }))).toEqual(["follower:follower.example"]);
    expect(await keys(network({ "https://follower.example/status": { height: 44 } }))).toEqual(["follower:follower.example"]);
    expect(await keys(network({ "https://follower.example/status": { height: 45 } }))).toEqual([]);
  });

  it("sees a page that does not load", async () => {
    expect(await keys(network({ "https://site.example": 503 }))).toEqual(["site:site.example"]);
    expect(await keys(network({ "https://site.example": undefined }))).toEqual(["site:site.example"]);
  });

  it("sees a faucet that is low or empty, and names the account to top up", async () => {
    const account = `https://rpc.example/account/${config.faucetAddress}`;
    const found = await check(network({ [account]: { balance_stein: "42" } }), config, 50);
    expect(found.problems.map((p) => p.key)).toEqual(["faucet"]);
    expect(found.problems[0]!.text).toContain(config.faucetAddress);
    expect(await keys(network({ [account]: {} }))).toEqual(["faucet"]);
    // The node being down is one problem, not two.
    expect(await keys(network({ "https://rpc.example/status": undefined, [account]: undefined }))).toEqual(["rpc"]);
  });

  it("sees a demo agent whose account is low, tells only the team, and names the account", async () => {
    const agent = config.agents![0]!;
    const account = `https://rpc.example/account/${agent.address}`;
    const found = await check(network({ [account]: { balance_stein: "2.5" } }), config, 50);
    expect(found.problems).toEqual([
      { key: "agent:Teller", text: `The demo agent Teller is low: 2.5 STEIN left, below 3. Top up ${agent.address}.` },
    ]);
    expect(await keys(network({ [account]: {} }))).toEqual(["agent:Teller"]);
    expect(await keys(network({ [account]: { balance_stein: "3" } }))).toEqual([]);
    // Without agents, nothing is asked about them.
    expect((await check(network({ [account]: undefined }), { ...config, agents: undefined }, 50)).problems).toEqual([]);
  });
});

describe("what is said", () => {
  const problem = { key: "rpc", text: "The node did not answer." };
  const empty: MonitorState = { greeted: true, problems: {} };
  const HOUR = 3_600_000;

  it("is nothing the first time a problem is seen, and an alert the second", () => {
    const first = decideAlerts(empty, { problems: [problem] }, 1000);
    expect(first.messages).toEqual([]);
    const second = decideAlerts(first.state, { problems: [problem] }, 2000);
    expect(second.messages).toEqual(["Alert: The node did not answer."]);
  });

  it("is nothing when a problem seen once goes away", () => {
    const first = decideAlerts(empty, { problems: [problem] }, 1000);
    expect(decideAlerts(first.state, { problems: [] }, 2000)).toEqual({
      messages: [],
      publicMessages: [],
      state: { greeted: true, problems: {} },
    });
  });

  it("is not repeated while the problem lasts, until six hours have passed", () => {
    let state = decideAlerts(empty, { problems: [problem] }, 0).state;
    state = decideAlerts(state, { problems: [problem] }, 1).state;
    const soon = decideAlerts(state, { problems: [problem] }, 5 * HOUR);
    expect(soon.messages).toEqual([]);
    const later = decideAlerts(soon.state, { problems: [problem] }, 6 * HOUR + 1);
    expect(later.messages).toEqual(["Still wrong: The node did not answer."]);
    expect(decideAlerts(later.state, { problems: [problem] }, 7 * HOUR).messages).toEqual([]);
  });

  it("says when a reported problem is over, once", () => {
    let state = decideAlerts(empty, { problems: [problem] }, 0).state;
    state = decideAlerts(state, { problems: [problem] }, 1).state;
    const over = decideAlerts(state, { problems: [] }, 2);
    expect(over.messages).toEqual(["Resolved: The node did not answer."]);
    expect(decideAlerts(over.state, { problems: [] }, 3).messages).toEqual([]);
  });

  it("reaches the public later, in its own words, without reminders, and only for what users notice", () => {
    const outage = { key: "rpc", text: "rpc.example answered 502.", publicText: "The public node is not answering." };
    const internal = { key: "faucet", text: "The faucet is low." };
    const found = { problems: [outage, internal] };
    let step = decideAlerts(empty, found, 0);
    step = decideAlerts(step.state, found, 1);
    expect(step.messages).toHaveLength(2);
    expect(step.publicMessages).toEqual([]);
    step = decideAlerts(step.state, found, 2);
    expect(step.publicMessages).toEqual(["The public node is not answering."]);
    step = decideAlerts(step.state, found, 7 * HOUR);
    expect(step.messages).toHaveLength(2);
    expect(step.publicMessages).toEqual([]);
    step = decideAlerts(step.state, { problems: [] }, 8 * HOUR);
    expect(step.publicMessages).toEqual(["Resolved: The public node is not answering."]);
  });

  it("tells the public nothing about a problem that was over before it was told", () => {
    const outage = { key: "rpc", text: "rpc.example answered 502.", publicText: "The public node is not answering." };
    let step = decideAlerts(empty, { problems: [outage] }, 0);
    step = decideAlerts(step.state, { problems: [outage] }, 1);
    step = decideAlerts(step.state, { problems: [] }, 2);
    expect(step.messages).toEqual(["Resolved: rpc.example answered 502."]);
    expect(step.publicMessages).toEqual([]);
  });

  it("says one thing in public when two faults mean the same to a user", () => {
    const same = "The devnet is not producing new blocks.";
    const found = { problems: [{ key: "sync", text: "a", publicText: same }, { key: "stalled", text: "b", publicText: same }] };
    let step = decideAlerts(empty, found, 0);
    step = decideAlerts(step.state, found, 1);
    step = decideAlerts(step.state, found, 2);
    expect(step.publicMessages).toEqual([same]);
  });

  it("gives the public no address, hostname or error text", async () => {
    const found = await check(
      network({
        "https://rpc.example/status": { height: 50, mempool: 2, sync_error: "http://stein-a:8645 refused" },
        "https://site.example": 503,
        [`https://rpc.example/account/${config.faucetAddress}`]: { balance_stein: "1" },
      }),
      config,
      50,
    );
    const said = found.problems.map((p) => p.publicText ?? "").join(" ");
    expect(said).not.toContain("stein-a");
    expect(said).not.toContain("503");
    expect(said).not.toContain(config.faucetAddress!);
    expect(found.problems.find((p) => p.key === "faucet")!.publicText).toBeUndefined();
    expect(said).toContain("site.example is not loading.");
  });

  it("keeps the last height when a check could not read one", () => {
    expect(decideAlerts({ height: 50, problems: {} }, { problems: [problem] }, 0).state.height).toBe(50);
    expect(decideAlerts({ height: 50, problems: {} }, { problems: [], height: 51 }, 0).state.height).toBe(51);
  });

  it("greets each place once, the first time it runs", () => {
    const first = decideAlerts({ problems: {} }, { problems: [] }, 0);
    expect(first.messages).toEqual([HELLO]);
    expect(first.publicMessages).toEqual([HELLO_PUBLIC]);
    const second = decideAlerts(first.state, { problems: [] }, 1);
    expect(second.messages).toEqual([]);
    expect(second.publicMessages).toEqual([]);
  });
});

describe("the watch", () => {
  function store() {
    const data = new Map<string, string>();
    return {
      data,
      get: async (key: string) => data.get(key) ?? null,
      put: async (key: string, value: string) => void data.set(key, value),
    };
  }

  it("remembers between rounds, alerts on the second bad one and reports the recovery", async () => {
    const ledger = store();
    const told: string[] = [];
    const round = (fetcher: Fetch, now: number) =>
      watch({ fetcher, ledger, config, now: () => now, tell: async (text) => void told.push(text) });
    const down = network({ "https://site.example": 503 });

    expect(await round(network(), 1)).toEqual([HELLO]);
    expect(await round(down, 2)).toEqual([]);
    expect(await round(down, 3)).toEqual(["Alert: site.example answered 503."]);
    expect(await round(down, 4)).toEqual([]);
    expect(await round(network(), 5)).toEqual(["Resolved: site.example answered 503."]);
    expect(told).toEqual([HELLO, "Alert: site.example answered 503.", "Resolved: site.example answered 503."]);
  });

  it("says it again next round when the message could not be sent", async () => {
    const ledger = store();
    const down = network({ "https://site.example": 503 });
    const told: string[] = [];
    let telegramUp = false;
    const round = () =>
      watch({
        fetcher: down,
        ledger,
        config,
        now: () => 1,
        tell: async (text) => {
          if (!telegramUp) throw new Error("Telegram is down");
          told.push(text);
        },
      });
    await expect(round()).rejects.toThrow("Telegram is down");
    await expect(round()).rejects.toThrow("Telegram is down");
    telegramUp = true;
    await round();
    expect(told).toEqual([HELLO, "Alert: site.example answered 503."]);
  });

  it("starts again from nothing when what it kept cannot be read", async () => {
    const ledger = store();
    ledger.data.set("monitor:state", "not json");
    expect(await watch({ fetcher: network(), ledger, config, now: () => 1, tell: async () => {} })).toEqual([HELLO]);
  });
});
