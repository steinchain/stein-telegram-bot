import { describe, expect, it } from "vitest";

import { codeTools } from "../src/code";
import { CODE, type CodeRepo } from "../src/code.generated";

const repos: CodeRepo[] = [
  {
    name: "stein-chain",
    commit: "abcdef0123456789abcdef0123456789abcdef01",
    files: [
      { path: "crates/state/src/lib.rs", text: "pub fn import_block() {\n    // verify\n    let MAX = 4;\n}\n" },
      { path: "README.md", text: "# Stein\nimport_block is described here.\n" },
    ],
  },
  { name: "stein-wallet", commit: "1111111111111111111111111111111111111111", files: [{ path: "lib/core.mjs", text: "export const X = 1;\n" }] },
];

const run = async (source: readonly CodeRepo[], name: string, input: Record<string, unknown> = {}) =>
  String(await codeTools(source).find((tool) => tool.name === name)!.run(input as never));

describe("the code lookups", () => {
  it("list files, by repository and by part of the path", async () => {
    expect(await run(repos, "code_files")).toBe(
      "stein-chain: crates/state/src/lib.rs\nstein-chain: README.md\nstein-wallet: lib/core.mjs",
    );
    expect(await run(repos, "code_files", { repo: "stein-wallet" })).toBe("stein-wallet: lib/core.mjs");
    expect(await run(repos, "code_files", { contains: ".RS" })).toBe("stein-chain: crates/state/src/lib.rs");
    expect(await run(repos, "code_files", { contains: "nothing-like-this" })).toContain("No file");
  });

  it("find the lines that contain some text, whatever its case", async () => {
    expect(await run(repos, "code_search", { query: "IMPORT_BLOCK" })).toBe(
      "stein-chain: crates/state/src/lib.rs:1: pub fn import_block() {\n" +
        "stein-chain: README.md:2: import_block is described here.",
    );
    expect(await run(repos, "code_search", { query: "import_block", repo: "stein-wallet" })).toContain("No line");
    expect(await run(repos, "code_search", { query: "x" })).toContain("at least two");
  });

  it("read lines of a file with their numbers and the address on GitHub at that commit", async () => {
    const text = await run(repos, "code_read", { repo: "stein-chain", path: "crates/state/src/lib.rs", start_line: 2, lines: 2 });
    expect(text).toBe(
      "stein-chain: crates/state/src/lib.rs, lines 2 to 3 of 5\n" +
        "https://github.com/steinchain/stein-chain/blob/abcdef012345/crates/state/src/lib.rs#L2-L3\n\n" +
        "2:     // verify\n3:     let MAX = 4;",
    );
  });

  it("read no more than 150 lines, and never outside the file", async () => {
    const long: CodeRepo[] = [{ name: "r", commit: "c".repeat(40), files: [{ path: "a.rs", text: Array.from({ length: 500 }, (_, i) => `l${i + 1}`).join("\n") }] }];
    const text = await run(long, "code_read", { repo: "r", path: "a.rs", start_line: 400, lines: 9999 });
    expect(text).toContain("lines 400 to 500 of 500");
    expect(await run(long, "code_read", { repo: "r", path: "a.rs", start_line: -5, lines: 9999 })).toContain("lines 1 to 150 of 500");
    expect(await run(long, "code_read", { repo: "r", path: "a.rs", start_line: 99999 })).toContain("lines 500 to 500");
  });

  it("say so when a repository or a file is not in the snapshot", async () => {
    expect(await run(repos, "code_read", { repo: "stein-site", path: "src/worker.js" })).toContain('no repository "stein-site"');
    expect(await run(repos, "code_read", { repo: "stein-chain", path: "../../etc/passwd" })).toContain("no file");
    expect(await run(repos, "code_files", { repo: "stein-site" })).toContain('no repository "stein-site"');
    expect(await run(repos, "code_search", { query: "secret", repo: "stein-site" })).toContain("no repository");
  });

  it("cap a flood of matches and say how many were left out", async () => {
    const many: CodeRepo[] = [{ name: "r", commit: "c".repeat(40), files: [{ path: "a.rs", text: "let x = 1;\n".repeat(100) }] }];
    const text = await run(many, "code_search", { query: "let x" });
    expect(text.split("\n").filter((line) => line.startsWith("r: a.rs:"))).toHaveLength(30);
    expect(text).toContain("and 70 more matches");
  });
});

describe("the bundled snapshot", () => {
  it("holds the two public repositories and nothing else", () => {
    expect(CODE.map((repo) => repo.name)).toEqual(["stein-chain", "stein-wallet"]);
    for (const repo of CODE) {
      expect(repo.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(repo.files.length).toBeGreaterThan(10);
    }
  });

  it("has source, and no lockfiles, vendored or binary files, or key files", () => {
    const paths = CODE.flatMap((repo) => repo.files.map((file) => file.path));
    expect(paths).toContain("crates/stein-state/src/lib.rs");
    expect(paths).toContain("docs/SPEC.md");
    for (const path of paths) {
      expect(path).not.toMatch(/node_modules|\/vendor\/|package-lock|Cargo\.lock|\.wasm$|\.seed$|\.env|\.min\./);
    }
  });

  it("answers a real question about the chain's code", async () => {
    const found = await run(CODE, "code_search", { query: "pub fn import_block" });
    expect(found).toContain("stein-chain: crates/stein-state/src/lib.rs:");
    const line = Number(/lib\.rs:(\d+):/.exec(found)![1]);
    const text = await run(CODE, "code_read", { repo: "stein-chain", path: "crates/stein-state/src/lib.rs", start_line: line, lines: 5 });
    expect(text).toContain("pub fn import_block(&mut self, block: &Block)");
    expect(text).toMatch(/https:\/\/github\.com\/steinchain\/stein-chain\/blob\/[0-9a-f]{12}\/crates\/stein-state\/src\/lib\.rs#L\d+-L\d+/);
  });
});
