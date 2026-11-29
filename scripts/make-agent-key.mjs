// Makes a demo agent's key, stores it on the Worker as a secret, and prints
// the agent's address: the account to send devnet STEIN to.
//
//   node scripts/make-agent-key.mjs teller     # the secret AGENT_SEED
//   node scripts/make-agent-key.mjs scholar    # the secret SCHOLAR_SEED
//
// The key is made here, handed straight to wrangler, and wiped. It is not
// printed and not written to a file: after this it exists only as the
// Worker's secret. Running the script again makes a NEW key with a new
// address; what the old address holds stays there.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadCore } from "../vendor/core.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const secret = { teller: "AGENT_SEED", scholar: "SCHOLAR_SEED" }[process.argv[2] ?? ""];
if (!secret) {
  console.error("Say which agent: node scripts/make-agent-key.mjs teller|scholar");
  process.exit(1);
}
const core = await loadCore(readFileSync(path.join(root, "vendor", "stein_wallet_core.wasm")));

const seed = randomBytes(32);
const address = core.addressFromSeed(seed);
const stored = spawnSync("npx", ["wrangler", "secret", "put", secret], {
  cwd: root,
  input: seed.toString("hex"),
  encoding: "utf8",
  shell: true,
});
seed.fill(0);
if (stored.status !== 0) {
  console.error("wrangler could not store the key. Nothing was changed.");
  console.error((stored.stderr || stored.stdout || "").trim().split("\n").slice(-3).join("\n"));
  process.exit(1);
}
console.log(`The agent's key is stored on the Worker as ${secret}.`);
console.log(`Agent address: ${address}`);
console.log("Send it a little devnet STEIN to give away, and top it up when it runs low.");
