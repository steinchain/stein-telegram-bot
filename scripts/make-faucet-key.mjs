// Makes the faucet's key, stores it on the Worker as the secret FAUCET_SEED,
// and prints the faucet's address: the account to send devnet STEIN to.
//
//   node scripts/make-faucet-key.mjs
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
const core = await loadCore(readFileSync(path.join(root, "vendor", "stein_wallet_core.wasm")));

const seed = randomBytes(32);
const address = core.addressFromSeed(seed);
const stored = spawnSync("npx", ["wrangler", "secret", "put", "FAUCET_SEED"], {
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
console.log("The faucet's key is stored on the Worker.");
console.log(`Faucet address: ${address}`);
console.log("Send it devnet STEIN to give away, and top it up when it runs low.");
