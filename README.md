# buildplate-bot

Discord bot for the Apace community buildplate pipeline. Players export a
`.buildplate` file from the Apace Creator Mod and post it on a public Discord
channel; curators review it; approved buildplates are published to the
website's Community page with a short copyable code like `1BF-1H9`, which the
Apace panel can import directly.

The bot is intentionally narrow: it never renames channels, edits
permissions or topics, and never deletes user messages — it only sends its own
messages and interactions.

## What a .buildplate file is

A regular ZIP written by the Creator Mod's exporter. It contains the plate
metadata JSON (`buildplate_metadata.json` — size/offset/night, plus the
community fields `name`, `description`, `tags`, `type`, `price`), the clean
playable region data (`region/`, `entities/`), an authoring copy
(`authoring/…`), and optionally a 512×512 `preview.png` render, which the
community page uses as the thumbnail. See the shared spec for the full format.

## The approval flow

1. **Submit** — a member posts a message with a `.buildplate` attachment in
   the public intake channel (`PUBLIC_CHANNEL_ID`).
   - Members without the curator role get a polite refusal (no file
     processing).
   - Files over 1 MB get the exact reply: `File too big (max 1 MB).`
   - Invalid zips, a missing metadata entry, or missing
     description/tags/type are reported as a reply.
2. **Review** — the bot replies `Awaiting approval… "<name>"` on the intake
   channel and posts an embed to the private approval channel
   (`PRIVATE_CHANNEL_ID`): thumbnail (the embedded `preview.png`), name, type,
   description, tags, author mention + Discord ID, file size, and
   **Approve** / **Reject** buttons. The buttons are also gated to the
   curator role.
3. **Reject** — opens a modal with one optional text input, "Rejection
   reason". The embed is edited to Rejected and, when a reason was given, the
   author gets a DM with that reason.
4. **Approve** — the bot:
   1. generates a unique 6-character community ID (`XXX-XXX`),
   2. injects the `author` object (`name`, `discordId`, `avatarUrl`) into the
      file's metadata — every other zip entry stays byte-identical,
   3. publishes the plate file and the thumbnail (see storage modes),
   4. prepends the entry to `community/index.json` in the website repo
      (newest first),
   5. edits the embed to Approved and DMs the author:
      `Your buildplate "<name>" was approved! <SITE_BASE>community.html#<ID>`

## Setup

### Discord application

1. Create an application at the Discord Developer Portal and add a bot to it.
2. Copy the bot token into `DISCORD_TOKEN` in `.env`.
3. Invite the bot with the `bot` scope and these permissions:
   *View Channels*, *Send Messages*, *Embed Links*, *Attach Files*,
   *Read Message History*. No privileged intents are needed — the bot reads
   only attachments, not message content.

### Channels and role

Two channels and one role:

- a **public intake channel** (its ID goes into `PUBLIC_CHANNEL_ID`) — where
  members post `.buildplate` files;
- a **private approval channel** (its ID goes into `PRIVATE_CHANNEL_ID`) —
  where the bot posts review embeds with the Approve/Reject buttons; curators
  only;
- the **curator role** (its ID goes into `ALLOWED_ROLE_ID`) — members holding
  it may submit AND approve/reject. This is the single gate for both rights.

Enable *Developer Mode* in Discord, then right-click a channel or role to copy
its ID.

## Environment variables

Copy `.env.example` to `.env` and fill it in. Never commit the real `.env`.

| Variable | Meaning |
| --- | --- |
| `DISCORD_TOKEN` | Bot token. Required to start; not needed for `npm test` or `npm run check:b2`. |
| `ALLOWED_ROLE_ID` | Curator role: submission right AND approve/reject right. |
| `PUBLIC_CHANNEL_ID` | Public intake channel. |
| `PRIVATE_CHANNEL_ID` | Private approval channel. |
| `STORAGE` | `repo` (default) or `b2`. |
| `GITHUB_TOKEN` | Token with write access to the website repo (Contents API). Needed in both storage modes — the index always lives in the repo. |
| `WEBSITE_REPO` | Website repository, default `ApaceProject/ApaceProject.github.io`. |
| `WEBSITE_BRANCH` | Branch the bot commits to, default `dev`. |
| `SITE_BASE` | Public base URL of the site, default `https://apaceproject.github.io/dev/`. |
| `MAX_FILE_BYTES` | Max accepted size in bytes, default `1048576` (1 MB). |
| `B2_KEY_ID` | BackBlaze B2 key ID (only for `STORAGE=b2`). |
| `B2_APPLICATION_KEY` | BackBlaze B2 application key (only for `STORAGE=b2`). |
| `B2_BUCKET` | BackBlaze B2 bucket, default `apace-buildplates`. |

## Storage modes

- **`repo` (default)** — the bot commits directly into the website repository
  via the GitHub REST Contents API: `community/files/<ID>.buildplate`,
  `community/files/<ID>.png` (omitted when the plate has no preview), and the
  updated `community/index.json`. Index entry URLs are site-relative paths.
  Files are ≤ 1 MB by bot policy, which the Contents API handles fine, and the
  `dev` push triggers the site's `sync-dev` workflow.
- **`b2`** — the bot uploads to a BackBlaze B2 bucket (`apace-buildplates`)
  at `plates/<ID>.buildplate` and `plates/<ID>.png` through the native B2 REST
  API (no SDK), and still updates `community/index.json` in the repo — with
  absolute B2 URLs in the entries. The bucket must be **public**
  (`allPublic`). Note: creating a public bucket requires a BackBlaze account
  with a payment method on file (`no_payment_history` accounts cannot create
  public buckets), so this mode is off by default. Run
  `npm run check:b2` to verify the credentials and report whether the
  configured bucket exists and is public.

## Running

```bash
npm install
npm start
```

The bot logs in, watches the intake channel, and processes submissions until
stopped.

## Deploy

Three options — all read the same configuration, and the container
environment always wins over a `.env` file (`src/config.js` merges both):

- **Coolify, Docker Compose (recommended):** New Resource → Docker Compose →
  this repo. Paste the filled-in `.env.example` values into the resource's
  Environment tab (it accepts dotenv format); Coolify writes them to `.env`
  next to `docker-compose.yml` and `env_file` feeds them to the container.
- **Coolify, Application:** this repo with the Dockerfile or Nixpacks build
  pack; set the same variables in the Environment tab.
- **Anywhere with Docker:** `docker compose up -d --build` with a real `.env`
  next to `docker-compose.yml`.

The bot is a long-running outbound-only process — no ports, no ingress. A
crash exits the container and `restart: unless-stopped` brings it back.
Inside a running container, `docker compose exec buildplate-bot npm run
check:b2` re-checks the BackBlaze credentials and bucket visibility.

## Tests

```bash
npm test
```

Unit tests (node:test) run without network access and without a Discord
token. They cover ID generation/normalization/collisions, the 1 MB limit,
plate validation (valid fixture, missing metadata fields, corrupt zip),
byte-identical author injection, the index update logic against a mocked
GitHub Contents API (newest first, unknown fields preserved, 409 retry), the
storage adapters, and the bot's exact reply texts.

## Project layout

```
src/config.js    .env loading + fail-fast validation
src/id.js        community IDs (XXX-XXX): generate, normalize, collision-check
src/plate.js     .buildplate zip parsing, validation, preview, author injection
src/github.js    GitHub Contents API client + community/index.json helpers
src/b2.js        BackBlaze B2 native REST client
src/storage.js   storage adapter switch (repo | b2)
src/bot.js       the Discord client and the approval flow
scripts/check-b2.js  B2 credential + bucket visibility check
```
