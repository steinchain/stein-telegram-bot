# Stein Chain Telegram bot

Answers questions about [Stein Chain](https://steinchain.com) in Telegram and
on steinchain.com, from the project's own published documents and public
source code. It is a Cloudflare Worker that Telegram calls with each message,
and that the site's chat box calls with each question; it asks Claude, and
replies.

It is an automated assistant and says so. It can be wrong.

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
