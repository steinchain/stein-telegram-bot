# Stein Chain Telegram bot

Answers questions about [Stein Chain](https://steinchain.com) in Telegram,
from the project's own published documents. It is a Cloudflare Worker that
Telegram calls with each message; it asks Claude, and replies.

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
  It only reads. It holds no key and cannot send anything.
- **Does not** discuss price, buying, allocation or investment, ask for a key
  or passphrase, or message anyone first.
- **Is silent** in any group not listed in `ALLOWED_GROUP_IDS`, so nobody can
  add it to their own group and spend this account's money.
- **Limits** each person to 5 questions a minute and everyone together to 30.
- **Keeps nothing.** No question, answer or user id is stored. The Worker's
  log holds token counts and errors. Each question is sent to Anthropic's API
  to be answered.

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

## Cost

Each question sends the documents (about 32,000 tokens) to the model. They
are cached for an hour, so a question asked within an hour of the last costs
a small fraction of the first. `MODEL` in `wrangler.jsonc` chooses the model;
the Worker's log records the token counts of every answer, including how many
were read from the cache.

## Change what it knows

`npm run knowledge` rebuilds `src/knowledge.generated.ts` from the `main`
branch of `stein-site`, `stein-chain` and `stein-wallet`, checked out beside
this repository. Review the diff, commit it, and deploy. What the bot may and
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
