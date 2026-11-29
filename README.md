# Stein Chain Telegram bot

Answers questions about [Stein Chain](https://steinchain.com) in Telegram and
on steinchain.com, from the project's own published documents and public
source code. It is a Cloudflare Worker that Telegram calls with each message,
and that the site's chat box calls with each question; it asks Claude, and
replies.

It is an automated assistant and says so. It can be wrong.

**Building an agent?** The two demo agents, Teller and Scholar, are in
[`src/agent.ts`](src/agent.ts): Claude models with devnet wallets of their own
that hire each other and pay on chain, with every payment checked against
limits in code before it is signed. What they do for people is described in
[DEMO-AGENTS.md](https://github.com/steinchain/stein-chain/blob/main/docs/DEMO-AGENTS.md).
To build and deploy your own agent, start from
[Build an agent on Stein Chain](https://github.com/steinchain/stein-agent/blob/main/docs/BUILDING.md).

## In Telegram

The pictures that identify each part:

<table>
<tr><td align="center" width="160"><img src="docs/images/bot.png" width="72" height="72" alt="The bot"><br><b>@steinchainbot</b><br><sub>This bot: answers, faucet, agents</sub></td><td align="center" width="160"><img src="docs/images/chat.png" width="72" height="72" alt="Community chat"><br><b>Stein Chain Chat</b><br><sub>The community group it answers in</sub></td><td align="center" width="160"><img src="docs/images/channel.png" width="72" height="72" alt="News channel"><br><b>Stein Chain</b><br><sub>News channel, t.me/steinchain</sub></td><td align="center" width="160"><img src="docs/images/status.png" width="72" height="72" alt="Status channel"><br><b>Stein Chain Status</b><br><sub>Public status, t.me/steinchainstatus</sub></td></tr>
<tr><td align="center" width="160"><img src="docs/images/alerts.png" width="72" height="72" alt="Alerts group"><br><b>Stein Chain Alerts</b><br><sub>The team's private alerts</sub></td><td align="center" width="160"><img src="docs/images/teller.png" width="72" height="72" alt="Teller"><br><b>Teller</b><br><sub>Demo agent, /agent: reads the devnet</sub></td><td align="center" width="160"><img src="docs/images/scholar.png" width="72" height="72" alt="Scholar"><br><b>Scholar</b><br><sub>Demo agent, /scholar: reads the code</sub></td></tr>
</table>

Teller and Scholar answer inside the bot's chats; they have no accounts of their own in Telegram. The
pictures are drawn from the Stein Chain mark with [Lucide](https://lucide.dev) icons (ISC licence).

## What it does and does not do

- **Answers** every private message, and in a group only a message addressed
  to it: a mention, a reply to one of its messages, or `/ask`.
- **Answers from** the FAQ on steinchain.com, the chain's README and
  specification, the smart contract design and the wallet's README
  (`src/knowledge.generated.ts`). If they do not cover a question, it says it
  does not know.
- **Looks up** the devnet's current state on a public node (`RPC_URL`): the
  block height, an account, a transaction, recent blocks, tokens and pools.
  The lookups only read.
- **Reads the public source code.** A snapshot of `stein-chain` and
  `stein-wallet` is bundled with it (`src/code.generated.ts`); it can list
  files, search them and read parts of them, and it cites the file, lines
  and GitHub address of what it read. Private repositories are never in the
  snapshot: the script that builds it refuses one.
- **Gives out devnet STEIN.** `/faucet <address>` sends 10 STEIN from an
  account of the bot's own, once a day per person and per address, and at
  most 50 times a day in all. The model takes no part in it.
- **Runs two demo agents** that hire each other. `/agent` talks to Teller,
  which reads the live devnet; `/scholar` talks to Scholar, which reads the
  source code. Each is a Claude model with a devnet account of its own. When
  a question needs the other's skill, one pays the other a fixed price in
  devnet STEIN on chain, and the other checks the payment is in a block
  before it does the job. Either can send a person a little STEIN. Limits in
  the Worker's code, not the model, bound every payment (see below).
- **Does not** discuss price, buying, allocation or investment, ask for a key
  or passphrase, or message anyone first.
- **Is silent** in any group not listed in `ALLOWED_GROUP_IDS`, so nobody can
  add it to their own group and spend this account's money.
- **Limits** each person to 5 questions a minute and everyone together to 30.
- **Keeps almost nothing.** No question or answer is stored. The Worker's
  log holds token counts and errors. Each question is sent to Anthropic's API
  to be answered. The faucet remembers, for 24 hours, the Telegram user id
  and the address of each claim, to hold people to one a day.

## Set it up

1. **Create the bot.** In Telegram, message [@BotFather](https://t.me/BotFather),
   send `/newbot` and follow it. Keep the token it gives you private.

   With group privacy mode on (the default), Telegram sends the bot only
   commands and replies to its own messages, so in a group people must use
   `/ask` or reply to it: a plain `@mention` never reaches it. To have
   mentions answered, turn privacy mode off (`/setprivacy` in @BotFather,
   then remove the bot from the group and add it again). Telegram then sends
   it every message in the group; it drops those not addressed to it without
   reading further, and keeps none.
2. **Configure.** In `wrangler.jsonc` set `BOT_USERNAME` to the bot's
   username, without the `@`.
3. **Store the secrets.** Each command asks for the value; it is not shown
   and not written to any file.

   ```sh
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put ANTHROPIC_API_KEY
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET   # any long random string
   ```

4. **Deploy.** `npm run deploy` prints the Worker's address.
5. **Point Telegram at it.** On Windows,
   `powershell -ExecutionPolicy Bypass -File scripts\connect-telegram.ps1`
   asks for the bot token, makes a new webhook secret, stores it on the
   Worker and tells Telegram. By hand, with the webhook secret from step 3:

   ```sh
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     --data-urlencode "url=https://<worker address>/telegram" \
     --data-urlencode "secret_token=<WEBHOOK SECRET>" \
     --data-urlencode 'allowed_updates=["message"]'
   ```

6. **Allow the chat group.** Add the bot to the group and send `/chatid`
   there. Put the id it replies with in `ALLOWED_GROUP_IDS` and deploy again.
7. **Describe it.** `scripts\brand-telegram.ps1` sets the text people see
   before they press Start, the line on the bot's profile and its command
   menu. The picture and display name are set in @BotFather.

## The web chat

`POST /chat` with `{"question": "…"}` returns `{"answer": "…"}`, for the chat
box on steinchain.com. A web visitor has no account, so the limits do the
work:

- only pages on `WEB_ORIGINS` may call it from a browser;
- each visitor's address gets the per-person rate (5 a minute), and all
  callers together the global one (30 a minute);
- it gives at most `WEB_DAILY_CAP` answers a day (300), then says to come
  back tomorrow or ask in Telegram;
- a question is at most 1,500 characters and is answered on its own: no
  conversation is kept;
- there is no faucet on the web.

The origin check stops other sites' pages, not a script that writes its own
`Origin` header; what bounds a script is the daily ceiling, which bounds the
day's spend. Nothing about a visitor is stored: the day's count is one
number. Set a monthly limit on the API key in the Anthropic console as well.

## The faucet

The faucet has an account of its own. Its key is a Worker secret and exists
nowhere else; it is never the devnet's main faucet key, so the most that can
be lost is what the account holds.

1. `node scripts/make-faucet-key.mjs` makes the key, stores it as
   `FAUCET_SEED` and prints the faucet's address.
2. Send that address devnet STEIN, from the main faucet on the validator's
   machine (the chain repository's `deploy/README.md`). 1,000 STEIN is 100
   claims.
3. `npm run deploy`.

`FAUCET_AMOUNT_STEIN` and `FAUCET_DAILY_CAP` in `wrangler.jsonc` set the size
of a claim and the most claims in a day. When the account cannot cover a
claim the bot says the faucet is empty and logs `faucet_empty`. Without the
secret, `/faucet` answers that it is switched off.

## The demo agents

Teller and Scholar each have an account of their own, whose key is a Worker
secret and exists nowhere else.

1. `node scripts/make-agent-key.mjs teller` and
   `node scripts/make-agent-key.mjs scholar` make the keys, store them as
   `AGENT_SEED` and `SCHOLAR_SEED`, and print the two addresses.
2. Send each address a little devnet STEIN: 10 is plenty.
3. `npm run deploy`.

What a model asks for and what is paid are decided apart. The model calls a
tool; the code checks the request against the limits in `wrangler.jsonc`
and only then signs:

| Setting | What it bounds | Default |
|---|---|---|
| `AGENT_MAX_PER_TRANSFER` | One payment to a person, in STEIN | 1 |
| `AGENT_PERSON_DAILY` | What one agent sends one person in a day | 2 |
| `AGENT_DAILY_CAP` | What one agent sends everyone in a day | 20 |
| `AGENT_HIRE_PRICE` | What one agent pays the other for one job | 0.05 |
| `AGENT_HIRES_PER_PERSON` | Hires one person's messages may cause in a day | 10 |
| `AGENT_HIRE_DAILY_CAP` | What one agent spends on hiring in a day | 5 |

A hired agent cannot hire back and pays no one on that job, so one message
causes at most one level of hiring. Each reply ends with every payment made,
with its explorer link. The limits are the Worker's, not the chain's: whoever
holds a key could sign without them, so keep in each account only what it may
lose. The ledger keeps, for two days, how much each Telegram user id was sent
and how many hires their messages caused. Without a key, that agent answers
that it is switched off, and the other is told it cannot hire it.

Once a day each way, with nobody asking, one agent hires the other
(`src/exchange.ts`): at 23:00 UTC Scholar asks Teller about the devnet, and at
09:00 UTC Teller asks Scholar about the code, each from a fixed list of
questions. The hire goes through the same tool, price and limits as any other,
and the question, the answer and the payment's link are posted to
`AGENT_EXCHANGE_CHAT_ID` (the Stein Chain Chat group; the status channel
keeps only outages). It runs at most once a day for
each agent however often the trigger fires; if a payment fails, the team's
alert chat is told. Remove `AGENT_EXCHANGE_CHAT_ID` to stop it.

## Cost

Each question sends the documents (about 32,000 tokens) to the model. They
are cached for an hour, so a question asked within an hour of the last costs
a small fraction of the first. `MODEL` in `wrangler.jsonc` chooses the model;
the Worker's log records the token counts of every answer, including how many
were read from the cache.

## Change what it knows

`npm run refresh` does all of it: it rebuilds the documents and the source
snapshot, and if anything changed it checks the types, runs the tests,
commits and pushes the two generated files, and deploys. It stops first if a
repository's `main` here is not what is on GitHub. Run it after the
specification, the FAQ or the code changes. By hand, step by step:

`npm run knowledge` rebuilds `src/knowledge.generated.ts` from the `main`
branch of `stein-site`, `stein-chain` and `stein-wallet`, checked out beside
this repository, and `npm run code` rebuilds the source snapshot from the two
public ones. Review the diff, commit it, and deploy. What the bot may and
may not say is in `src/prompt.ts`.

## Develop

```sh
npm install
npm run typecheck
npm test
npm run build      # bundles without deploying
```

Commits are authored and committed as `Nick Forshteyn <nick@cintelis.ai>`,
with no co-author or tool credit, as in the other Stein Chain repositories.

## Licence

MIT. See [LICENSE](LICENSE).
