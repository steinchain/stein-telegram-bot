import { describe, expect, it } from "vitest";

import { HELP, MAX_QUESTION_CHARS, type Rules, type TgMessage, type TgUpdate, chunks, decide } from "../src/telegram";

const GROUP = -1005749128383;
const rules: Rules = { botUsername: "SteinChainBot", allowedGroups: new Set([GROUP]) };

function update(message: Partial<TgMessage> & { text?: string }): TgUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      from: { id: 42, username: "alice" },
      chat: { id: 42, type: "private" },
      ...message,
    },
  };
}

const inGroup = (message: Partial<TgMessage>) => update({ chat: { id: GROUP, type: "supergroup" }, ...message });

describe("who the bot answers", () => {
  it("answers any question sent to it privately", () => {
    expect(decide(update({ text: "What is FN-DSA?" }), rules)).toEqual({
      kind: "answer",
      question: "What is FN-DSA?",
      context: undefined,
      limitKey: "42",
    });
  });

  it("stays silent in a group unless it is addressed", () => {
    expect(decide(inGroup({ text: "What is FN-DSA?" }), rules)).toEqual({ kind: "ignore" });
  });

  it("answers a mention in a group, with the mention taken out of the question", () => {
    const decision = decide(inGroup({ text: "@steinchainbot how fast are blocks?" }), rules);
    expect(decision).toMatchObject({ kind: "answer", question: "how fast are blocks?" });
  });

  it("does not take a longer username for its own", () => {
    expect(decide(inGroup({ text: "@SteinChainBot2 hello" }), rules)).toEqual({ kind: "ignore" });
  });

  it("answers a reply to one of its own messages, and is told what was replied to", () => {
    const decision = decide(
      inGroup({
        text: "and how long is a signature?",
        reply_to_message: {
          message_id: 9,
          from: { id: 7, is_bot: true, username: "SteinChainBot" },
          chat: { id: GROUP, type: "supergroup" },
          text: "Accounts sign with FN-DSA-512.",
        },
      }),
      rules,
    );
    expect(decision).toMatchObject({
      kind: "answer",
      question: "and how long is a signature?",
      context: "Accounts sign with FN-DSA-512.",
    });
  });

  it("answers /ask in a group, and ignores a command meant for another bot", () => {
    expect(decide(inGroup({ text: "/ask What is steinscan?" }), rules)).toMatchObject({
      kind: "answer",
      question: "What is steinscan?",
    });
    expect(decide(inGroup({ text: "/ask@OtherBot What is steinscan?" }), rules)).toEqual({ kind: "ignore" });
  });

  it("explains itself on /start, /help and an empty mention", () => {
    for (const text of ["/start", "/help", "@SteinChainBot"]) {
      const chat = text.startsWith("@") ? inGroup({ text }) : update({ text });
      expect(decide(chat, rules)).toEqual({ kind: "say", text: HELP });
    }
  });

  it("is silent in a group it was not set up for, except to give the group's id", () => {
    const other = { chat: { id: -100999, type: "supergroup" as const } };
    expect(decide(update({ ...other, text: "@SteinChainBot what is STEIN?" }), rules)).toEqual({ kind: "ignore" });
    expect(decide(update({ ...other, text: "/ask what is STEIN?" }), rules)).toEqual({ kind: "ignore" });
    expect(decide(update({ ...other, text: "/chatid" }), rules)).toEqual({
      kind: "say",
      text: "This chat's id is -100999.",
    });
  });

  it("ignores other bots, channel posts and posts forwarded from the channel", () => {
    expect(decide(inGroup({ text: "@SteinChainBot hi", from: { id: 5, is_bot: true } }), rules)).toEqual({
      kind: "ignore",
    });
    expect(decide(update({ text: "@SteinChainBot hi", chat: { id: -1001, type: "channel" } }), rules)).toEqual({
      kind: "ignore",
    });
    expect(decide(inGroup({ text: "@SteinChainBot news", is_automatic_forward: true }), rules)).toEqual({
      kind: "ignore",
    });
  });

  it("answers an anonymous group admin, who shares the group's budget", () => {
    const decision = decide(
      inGroup({
        text: "@SteinChainBot what is the block time?",
        from: { id: 1087968824, is_bot: true, username: "GroupAnonymousBot" },
        sender_chat: { id: GROUP, type: "supergroup" },
      }),
      rules,
    );
    expect(decision).toMatchObject({ kind: "answer", limitKey: String(GROUP) });
  });

  it("refuses a question that is too long instead of cutting it short", () => {
    const decision = decide(update({ text: "x".repeat(MAX_QUESTION_CHARS + 1) }), rules);
    expect(decision.kind).toBe("say");
    expect(decide(update({ text: "x".repeat(MAX_QUESTION_CHARS) }), rules).kind).toBe("answer");
  });

  it("ignores updates without text", () => {
    expect(decide({ update_id: 1 }, rules)).toEqual({ kind: "ignore" });
    expect(decide(update({}), rules)).toEqual({ kind: "ignore" });
  });
});

describe("long replies", () => {
  it("are split at line ends, each part within Telegram's limit, nothing lost", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i} ${"word ".repeat(10)}`.trim());
    const text = lines.join("\n");
    const parts = chunks(text, 500);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= 500)).toBe(true);
    expect(parts.join("\n")).toBe(text);
  });

  it("splits text with no spaces at the limit", () => {
    const parts = chunks("a".repeat(1050), 500);
    expect(parts.map((part) => part.length)).toEqual([500, 500, 50]);
  });

  it("sends a short reply as one message", () => {
    expect(chunks("hello")).toEqual(["hello"]);
  });
});
