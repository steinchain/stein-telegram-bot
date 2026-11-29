// Telegram: the parts of an update this bot reads, the decision whether a
// message is addressed to it, and sending a reply.

export interface TgUser {
  id: number;
  is_bot?: boolean;
  username?: string;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
}

export interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  from?: TgUser;
  /** Set when the message is sent on behalf of a chat: an anonymous admin, or a channel. */
  sender_chat?: TgChat;
  chat: TgChat;
  text?: string;
  /** A channel post forwarded automatically into its discussion group. */
  is_automatic_forward?: boolean;
  reply_to_message?: TgMessage;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

/** Longest question the bot reads. A longer one is refused, never cut short. */
export const MAX_QUESTION_CHARS = 1500;
/** Telegram's limit for one message. */
export const MAX_MESSAGE_CHARS = 4096;

export type Decision =
  | { kind: "ignore" }
  | { kind: "say"; text: string }
  | { kind: "faucet"; address: string; limitKey: string }
  | { kind: "agent"; who: "teller" | "scholar"; message: string; context?: string; limitKey: string }
  | { kind: "answer"; question: string; context?: string; limitKey: string };

export const HELP =
  "I am an automated assistant for Stein Chain. Ask me how the chain, the " +
  "wallet or the explorer work and I answer from the project's published " +
  "documents. I can be wrong, so check anything that matters against " +
  "steinchain.com.\n\n" +
  "In a group, start your message with /ask, mention me, or reply to one " +
  "of my messages. I can also look things up on the devnet: the current " +
  "block, a transaction, an address. To get some devnet STEIN, send " +
  "/faucet followed by your address. There are also two demo agents, " +
  "AIs with devnet wallets of their own that pay each other for work: " +
  "start a message with /agent to talk to Teller, which reads the live " +
  "devnet and can send you a little STEIN, or /scholar to talk to " +
  "Scholar, which reads the source code. I never message " +
  "anyone first, and nobody from Stein Chain will ask for your key or " +
  "passphrase.";

export const AGENT_HELP =
  "Two demo agents, each an AI with a devnet wallet of its own, answer here. " +
  "Teller (/agent) reads the live devnet; Scholar (/scholar) reads Stein " +
  "Chain's source code. When a question needs the other's skill, one hires " +
  "the other and pays it in devnet STEIN, on chain. Either can send you a " +
  "little devnet STEIN, within limits their software enforces. For example: " +
  "/agent send 0.5 STEIN to st…, or /scholar how does the node check a " +
  "signature, and what is the chain's height now? Devnet STEIN has no value.";

const TOO_LONG = `That is longer than I read (${MAX_QUESTION_CHARS} characters). Please ask a shorter question.`;

export interface Rules {
  /** The bot's username, without the @. */
  botUsername: string;
  /** Groups the bot answers in. In any other group it only answers /chatid. */
  allowedGroups: ReadonlySet<number>;
}

/**
 * What to do with an update. The bot answers every private message, and in
 * a group only a message addressed to it: a mention, a reply to one of its
 * own messages, or /ask.
 */
export function decide(update: TgUpdate, rules: Rules): Decision {
  const message = update.message;
  if (!message || typeof message.text !== "string") return { kind: "ignore" };
  if (message.chat.type === "channel" || message.is_automatic_forward) return { kind: "ignore" };
  // Other bots are not answered: two bots replying to each other never stop.
  // An anonymous group admin arrives as a bot with the group as sender_chat.
  const anonymousAdmin = message.sender_chat?.id === message.chat.id;
  if (message.from?.is_bot && !anonymousAdmin) return { kind: "ignore" };
  const sender = anonymousAdmin ? message.chat.id : message.from?.id;
  if (sender === undefined) return { kind: "ignore" };

  const me = rules.botUsername.toLowerCase();
  const isPrivate = message.chat.type === "private";
  const command = parseCommand(message.text, me);
  if (command && command.to !== undefined && command.to !== me) return { kind: "ignore" };

  if (!isPrivate && !rules.allowedGroups.has(message.chat.id)) {
    // So an operator can find the id of a group to allow.
    return command?.name === "chatid"
      ? { kind: "say", text: `This chat's id is ${message.chat.id}.` }
      : { kind: "ignore" };
  }

  let text: string;
  if (command) {
    if (command.name === "start" || command.name === "help") return { kind: "say", text: HELP };
    if (command.name === "chatid") return { kind: "say", text: `This chat's id is ${message.chat.id}.` };
    if (command.name === "faucet") {
      return { kind: "faucet", address: command.rest.trim().split(/\s+/)[0] ?? "", limitKey: String(sender) };
    }
    if (command.name === "agent" || command.name === "scholar") {
      const said = command.rest.replace(/\s+/g, " ").trim();
      if (said === "") return { kind: "say", text: AGENT_HELP };
      if (said.length > MAX_QUESTION_CHARS) return { kind: "say", text: TOO_LONG };
      const replied = message.reply_to_message?.text;
      return {
        kind: "agent",
        who: command.name === "agent" ? "teller" : "scholar",
        message: said,
        context: replied ? replied.slice(0, MAX_QUESTION_CHARS) : undefined,
        limitKey: String(sender),
      };
    }
    if (command.name !== "ask") return { kind: "ignore" };
    text = command.rest;
  } else {
    const mention = new RegExp(`@${escapeRegExp(me)}\\b`, "gi");
    const mentioned = mention.test(message.text);
    const replyToMe = message.reply_to_message?.from?.username?.toLowerCase() === me;
    if (!isPrivate && !mentioned && !replyToMe) return { kind: "ignore" };
    text = message.text.replace(mention, " ");
  }

  const question = text.replace(/\s+/g, " ").trim();
  if (question === "") return { kind: "say", text: HELP };
  if (question.length > MAX_QUESTION_CHARS) return { kind: "say", text: TOO_LONG };

  // What the question was asked about, when it is a reply to something.
  const replied = message.reply_to_message?.text;
  const context = replied ? replied.slice(0, MAX_QUESTION_CHARS) : undefined;
  return { kind: "answer", question, context, limitKey: String(sender) };
}

function parseCommand(text: string, _me: string): { name: string; to?: string; rest: string } | null {
  const match = /^\/([a-z0-9_]+)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  return { name: match[1]!.toLowerCase(), to: match[2]?.toLowerCase(), rest: match[3] ?? "" };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Splits `text` into messages Telegram accepts, at line or word ends where it can. */
export function chunks(text: string, max = MAX_MESSAGE_CHARS): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf("\n");
    if (cut < max / 2) cut = window.lastIndexOf(" ");
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) out.push(rest);
  return out;
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Calls a Telegram Bot API method. Throws on any failure. */
export async function telegram(fetcher: Fetch, token: string, method: string, body: unknown): Promise<void> {
  const response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    // The URL holds the token: report the status and Telegram's own text only.
    throw new Error(`Telegram ${method} failed: ${response.status} ${await response.text()}`);
  }
}

/** Replies to `to` with `text`, as plain text, in as many messages as it needs. */
export async function reply(fetcher: Fetch, token: string, to: TgMessage, text: string): Promise<void> {
  for (const part of chunks(text)) {
    await telegram(fetcher, token, "sendMessage", {
      chat_id: to.chat.id,
      message_thread_id: to.message_thread_id,
      text: part,
      reply_parameters: { message_id: to.message_id, allow_sending_without_reply: true },
      link_preview_options: { is_disabled: true },
    });
  }
}
