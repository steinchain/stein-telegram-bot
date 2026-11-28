// Brings what the bot knows up to date, in one command:
//
//   npm run refresh
//
// It rebuilds the documents and the source snapshot from the main branch of
// the repositories beside this one, and if anything changed: checks the
// types, runs the tests, commits and pushes the two generated files, and
// deploys the Worker. If nothing changed it says so and does nothing.
//
// It stops before changing anything if a repository's main branch here is
// not what is on GitHub: the bot must not learn what was never published, or
// miss what was.

import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCES = ["stein-site", "stein-chain", "stein-wallet"];
const GENERATED = ["src/knowledge.generated.ts", "src/code.generated.ts"];

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/** Runs a command, showing its output. Stops the script if it fails. */
function run(what, command, args) {
  console.log(`\n> ${what}`);
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", shell: true });
  if (result.status !== 0) {
    console.error(`\nStopped: ${what} failed. Nothing was committed or deployed.`);
    process.exit(1);
  }
}

// 1. The sources must be what is published.
const commits = {};
for (const repo of SOURCES) {
  const dir = path.resolve(root, "..", repo);
  git(dir, "fetch", "--quiet", "origin", "main");
  const [local, remote] = [git(dir, "rev-parse", "main"), git(dir, "rev-parse", "origin/main")];
  if (local !== remote) {
    console.error(
      `${repo}: main here (${local.slice(0, 7)}) is not main on GitHub (${remote.slice(0, 7)}).\n` +
        "Pull or push it first, then run this again. Nothing was changed.",
    );
    process.exit(1);
  }
  commits[repo] = local.slice(0, 7);
}
if (git(root, "status", "--porcelain", "--", ...GENERATED) !== "") {
  console.error("The generated files already have uncommitted changes. Commit or discard them first.");
  process.exit(1);
}

// 2. Rebuild.
run("Rebuilding the documents", "npm", ["run", "--silent", "knowledge"]);
run("Rebuilding the source snapshot", "npm", ["run", "--silent", "code"]);
if (git(root, "status", "--porcelain", "--", ...GENERATED) === "") {
  console.log("\nThe bot already knows everything that is published. Nothing to do.");
  process.exit(0);
}
console.log(`\n${git(root, "diff", "--stat", "--", ...GENERATED)}`);

// 3. Check, record, deploy.
run("Checking types", "npm", ["run", "--silent", "typecheck"]);
run("Running the tests", "npm", ["test", "--silent"]);
const from = SOURCES.map((repo) => `${repo} ${commits[repo]}`).join(", ");
git(root, "add", "--", ...GENERATED);
git(root, "commit", "--quiet", "-m", `What the bot knows, from ${from}`);
run("Pushing", "git", ["push", "--quiet", "origin", "main"]);
run("Deploying", "npx", ["wrangler", "deploy"]);
console.log(`\nDone. The bot now answers from ${from}.`);
