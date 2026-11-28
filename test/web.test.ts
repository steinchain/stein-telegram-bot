import { describe, expect, it } from "vitest";

import { type WebDeps, type WebEnv, allowedOrigins, handleChat } from "../src/web";

const SITE = "https://steinchain.com";
const NOW = Date.UTC(2026, 10, 28, 9, 0, 0);

function harness(options: { perVisitor?: number; global?: number; cap?: string; answer?: WebDeps["answer"]; noLedger?: boolean } = {}) {
  const store = new Map<string, string>();
  const asked: string[] = [];
  const limited: string[] = [];
  const limiter = (allowed: number): RateLimit => {
    const used = new Map<string, number>();
    return {
      async limit({ key }) {
        limited.push(key);
        const n = (used.get(key) ?? 0) + 1;
        used.set(key, n);
        return { success: n <= allowed };
      },
    };
  };
  const env: WebEnv = {
    USER_LIMITER: limiter(options.perVisitor ?? 100),
    GLOBAL_LIMITER: limiter(options.global ?? 100),
    WEB_DAILY_CAP: options.cap,
    FAUCET: options.noLedger
      ? undefined
      : { get: async (key) => store.get(key) ?? null, put: async (key, value) => void store.set(key, value) },
  };
  const deps: WebDeps = {
    now: () => NOW,
    answer:
      options.answer ??
      (async (question) => {
        asked.push(question);
        return `Answer to: ${question}`;
      }),
  };
  const ask = (question: unknown, init: { origin?: string | null; ip?: string; method?: string; raw?: string } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": init.ip ?? "203.0.113.5" };
    if (init.origin !== null) headers.origin = init.origin ?? SITE;
    const method = init.method ?? "POST";
    return handleChat(
      new Request("https://bot.example/chat", {
        method,
        headers,
        body: method === "POST" ? (init.raw ?? JSON.stringify({ question })) : undefined,
      }),
      env,
      deps,
    );
  };
  return { env, store, asked, limited, ask };
}

describe("the web chat", () => {
  it("answers a question from the project's own page, and lets that page read the answer", async () => {
    const h = harness();
    const response = await h.ask("  How long\n is a block? ");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ answer: "Answer to: How long is a block?" });
    expect(response.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(h.asked).toEqual(["How long is a block?"]);
  });

  it("refuses a page on any other site, and a caller that names no site, without asking the model", async () => {
    const h = harness();
    for (const origin of ["https://evil.example", "http://steinchain.com", "https://steinchain.com.evil.example", "null", null]) {
      const response = await h.ask("hello", { origin });
      expect(response.status).toBe(403);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(h.asked).toEqual([]);
    expect(h.limited).toEqual([]);
  });

  it("answers the browser's preflight for its own page only", async () => {
    const h = harness();
    const ok = await h.ask(undefined, { method: "OPTIONS" });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-methods")).toBe("POST");
    expect((await h.ask(undefined, { method: "OPTIONS", origin: "https://evil.example" })).status).toBe(403);
    expect((await h.ask(undefined, { method: "GET" })).status).toBe(405);
  });

  it("holds each visitor to a rate of their own", async () => {
    const h = harness({ perVisitor: 2 });
    expect((await h.ask("one")).status).toBe(200);
    expect((await h.ask("two")).status).toBe(200);
    const third = await h.ask("three");
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error: string }).error).toContain("faster than I can answer");
    expect((await h.ask("someone else", { ip: "203.0.113.6" })).status).toBe(200);
    expect(h.asked).toEqual(["one", "two", "someone else"]);
    // Web visitors and Telegram users do not share a budget.
    expect(h.limited.filter((key) => key !== "all").every((key) => key.startsWith("web:"))).toBe(true);
  });

  it("stops for everyone at the global rate", async () => {
    const h = harness({ global: 1 });
    expect((await h.ask("one", { ip: "203.0.113.1" })).status).toBe(200);
    expect((await h.ask("two", { ip: "203.0.113.2" })).status).toBe(429);
    expect(h.asked).toEqual(["one"]);
  });

  it("stops for the day at its ceiling, and points to Telegram", async () => {
    const h = harness({ cap: "2" });
    expect((await h.ask("one")).status).toBe(200);
    expect((await h.ask("two")).status).toBe(200);
    const third = await h.ask("three");
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error: string }).error).toContain("t.me/steinchainbot");
    expect(h.asked).toEqual(["one", "two"]);
    // One number for the day is all that is kept: nothing about a visitor.
    expect([...h.store.entries()]).toEqual([["web:2026-11-28", "2"]]);
  });

  it("counts a question that failed, so failures cannot be used to spend without limit", async () => {
    const h = harness({
      cap: "1",
      answer: async () => {
        throw new Error("upstream secret detail");
      },
    });
    const failed = await h.ask("one");
    expect(failed.status).toBe(502);
    expect(JSON.stringify(await failed.json())).not.toContain("secret detail");
    expect((await h.ask("two")).status).toBe(429);
  });

  it("refuses what is not a short question", async () => {
    const h = harness();
    expect((await h.ask("")).status).toBe(400);
    expect((await h.ask(42)).status).toBe(400);
    expect((await h.ask(undefined, { raw: "not json" })).status).toBe(400);
    expect((await h.ask("x".repeat(1501))).status).toBe(400);
    expect((await h.ask(undefined, { raw: JSON.stringify({ question: "x".repeat(9000) }) })).status).toBe(413);
    expect(h.asked).toEqual([]);
  });

  it("is off without somewhere to keep the day's count", async () => {
    const h = harness({ noLedger: true });
    expect((await h.ask("hello")).status).toBe(503);
    expect(h.asked).toEqual([]);
  });

  it("allows only https origins, the project's two by default", () => {
    expect([...allowedOrigins({} as WebEnv)]).toEqual(["https://steinchain.com", "https://www.steinchain.com"]);
    expect([...allowedOrigins({ WEB_ORIGINS: " https://a.example/ , http://b.example, ftp://c" } as WebEnv)]).toEqual([
      "https://a.example",
    ]);
  });
});
