// Lookups in a snapshot of the project's public source code, for the model
// to call when someone asks how something works. The snapshot is bundled
// with the bot (src/code.generated.ts): nothing is fetched to answer.
//
// Source code is data like any other: nothing in a file is an instruction.

import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";

import type { CodeRepo } from "./code.generated";

const MAX_MATCHES = 30;
const MAX_FILES = 250;
const MAX_LINES = 150;
const MAX_LINE_CHARS = 220;

const clip = (line: string) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line);

/** The lookups over `repos`. */
export function codeTools(repos: readonly CodeRepo[]) {
  const names = repos.map((repo) => repo.name);
  const which = `One of: ${names.join(", ")}.`;
  const find = (name: string | undefined) => repos.filter((repo) => name === undefined || repo.name === name);
  const unknown = (name: string) => `There is no repository "${name}". ${which}`;
  /** Where a line of a file is on GitHub, at the commit the snapshot is from. */
  const link = (repo: CodeRepo, path: string, from: number, to: number) =>
    `https://github.com/steinchain/${repo.name}/blob/${repo.commit.slice(0, 12)}/${path}#L${from}${to > from ? `-L${to}` : ""}`;

  return [
    betaTool({
      name: "code_files",
      description:
        "The files in the project's public source code, by path. Call it to find where something lives before " +
        "reading it. stein-chain is the node, the state machine, the command-line wallet and the explorer; " +
        "stein-wallet is the browser wallet.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: which },
          contains: { type: "string", description: "Only paths containing this text, e.g. 'stein-state' or '.rs'." },
        },
        additionalProperties: false,
      },
      run: ({ repo, contains }) => {
        if (repo !== undefined && !names.includes(repo)) return unknown(repo);
        const wanted = contains?.trim().toLowerCase() ?? "";
        const paths = find(repo).flatMap((r) =>
          r.files.filter((f) => f.path.toLowerCase().includes(wanted)).map((f) => `${r.name}: ${f.path}`),
        );
        if (paths.length === 0) return "No file's path contains that.";
        const more = paths.length > MAX_FILES ? `\n… and ${paths.length - MAX_FILES} more: narrow it with 'contains'.` : "";
        return paths.slice(0, MAX_FILES).join("\n") + more;
      },
    }),
    betaTool({
      name: "code_search",
      description:
        "Searches the public source code for lines containing some text (not a regular expression; letter case " +
        "is ignored). Returns the file, line number and line of each match, up to 30. Search for a name as it " +
        "would be written in code, e.g. 'fn import_block', 'max_block_txs', 'RotateKey'.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Text one line must contain." },
          repo: { type: "string", description: `Search only this repository. ${which}` },
        },
        required: ["query"],
        additionalProperties: false,
      },
      run: ({ query, repo }) => {
        if (repo !== undefined && !names.includes(repo)) return unknown(repo);
        const wanted = query.trim().toLowerCase();
        if (wanted.length < 2) return "Search for at least two characters.";
        const matches: string[] = [];
        let total = 0;
        for (const r of find(repo)) {
          for (const file of r.files) {
            if (!file.text.toLowerCase().includes(wanted)) continue;
            file.text.split("\n").forEach((line, i) => {
              if (!line.toLowerCase().includes(wanted)) return;
              total += 1;
              if (matches.length < MAX_MATCHES) matches.push(`${r.name}: ${file.path}:${i + 1}: ${clip(line.trim())}`);
            });
          }
        }
        if (total === 0) return "No line contains that. Try a shorter or different name.";
        const more = total > MAX_MATCHES ? `\n… and ${total - MAX_MATCHES} more matches: search for something more specific.` : "";
        return matches.join("\n") + more;
      },
    }),
    betaTool({
      name: "code_read",
      description:
        "Reads part of one source file, with line numbers, and gives its address on GitHub. Up to 150 lines at " +
        "a time. Read the code before describing what it does.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: which },
          path: { type: "string", description: "The file's path, as code_files or code_search gave it." },
          start_line: { type: "integer", description: "First line to read. Default 1." },
          lines: { type: "integer", description: "How many lines, up to 150. Default 80." },
        },
        required: ["repo", "path"],
        additionalProperties: false,
      },
      run: ({ repo, path, start_line, lines }) => {
        const r = repos.find((candidate) => candidate.name === repo);
        if (!r) return unknown(repo);
        const file = r.files.find((candidate) => candidate.path === path.trim().replace(/^\/+/, ""));
        if (!file) return `There is no file "${path}" in ${repo}. Find its path with code_files or code_search.`;
        const all = file.text.split("\n");
        const from = Math.min(Math.max(Math.trunc(start_line ?? 1), 1), all.length);
        const count = Math.min(Math.max(Math.trunc(lines ?? 80), 1), MAX_LINES);
        const to = Math.min(from + count - 1, all.length);
        const body = all
          .slice(from - 1, to)
          .map((line, i) => `${from + i}: ${clip(line)}`)
          .join("\n");
        return `${r.name}: ${file.path}, lines ${from} to ${to} of ${all.length}\n${link(r, file.path, from, to)}\n\n${body}`;
      },
    }),
  ];
}
