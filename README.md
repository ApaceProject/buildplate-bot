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
   3. uploads the plate file and the thumbnail to the S3 bucket
      (`<BRANCH>/files/<ID>.buildplate` and `<BRANCH>/files/<ID>.png`, omitted
      when the plate has no preview),
   4. prepends the entry to the community catalog `<BRANCH>/index.json` in
      the same bucket (newest first) — entry URLs are absolute public URLs
      (virtual-hosted style, e.g.
      `https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.buildplate`),
   5. edits the embed to Approved and DMs the author:
      `Your buildplate "<name>" was approved! <base>community.html#<ID>`
      where `<base>` is the deployed website folder of `BRANCH`
      (`main` → `https://apaceproject.github.io/`, otherwise
      `https://apaceproject.github.io/<BRANCH>/`).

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

The bot reads EXACTLY these nine variables and nothing else — no GitHub
token, no storage switch. Copy `.env.example` to `.env` and fill it in.
Never commit the real `.env`.

| Variable | Meaning |
| --- | --- |
| `DISCORD_TOKEN` | Bot token. Required to start; not needed for `npm test` or `npm run check:s3`. |
| `ALLOWED_ROLE_ID` | Curator role: submission right AND approve/reject right. |
| `PUBLIC_CHANNEL_ID` | Public intake channel. |
| `PRIVATE_CHANNEL_ID` | Private approval channel. |
| `S3_ACCESS_KEY_ID` | S3 access key (Filebase: Access Token). |
| `S3_SECRET_ACCESS_KEY` | S3 secret key (Filebase: Secret key). |
| `S3_ENDPOINT` | S3 endpoint, e.g. `https://s3.filebase.io`. |
| `S3_BUCKET` | The bucket holding plates, thumbnails and the catalog, e.g. `apace-buildplates`. |
| `BRANCH` | Deployment branch: S3 key prefix and website folder for the approval DM (`dev` or `main`). |

## Storage

Exactly one storage: an S3-compatible bucket (Filebase) via the AWS SDK
(`@aws-sdk/client-s3`, path-style requests). The bot never talks to GitHub;
everything it publishes lives in the bucket:

```
<BRANCH>/index.json              the community catalog (newest plate first)
<BRANCH>/files/<ID>.buildplate   plate file (author injected)
<BRANCH>/files/<ID>.png          thumbnail (extracted preview.png)
```

The website's Community page and the Apace panel download the catalog and
the files anonymously from the bucket's public URLs:
`https://<bucket>.<endpoint-host>/<BRANCH>/...` — so the bucket must be
**publicly readable**.

> **Filebase note:** on the free plan, public buckets are refused with
> "Public buckets require a paid subscription". `npm run check:s3` reports
> the current public-read status; once the plan allows it,
> `npm run s3:public` flips the bucket to public-read (ACL) and re-checks.

The 1 MB submission limit is a fixed policy (`src/config.js`,
`MAX_FILE_BYTES`), not an environment variable.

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
check:s3` re-checks the S3 credentials, the bucket and public readability.

## Tests

```bash
npm test
```

Unit tests (node:test) run without network access and without a Discord
token. They cover ID generation/normalization/collisions, the 1 MB limit,
plate validation (valid fixture, missing metadata fields, corrupt zip),
byte-identical author injection, the index update logic against a mocked S3
client (newest first, unknown fields preserved), the S3 storage adapter and
the public-URL derivation, and the bot's exact reply texts.

## Project layout

```
src/config.js    .env loading + fail-fast validation (the nine variables)
src/id.js        community IDs (XXX-XXX): generate, normalize, collision-check
src/plate.js     .buildplate zip parsing, validation, preview, author injection
src/s3.js        S3-compatible client wrapper (AWS SDK) + public URLs
src/storage.js   S3 storage: publish plates, thumbnails and <BRANCH>/index.json
src/bot.js       the Discord client and the approval flow
scripts/check-s3.js  S3 credentials, bucket and public-read check
scripts/s3-public.js makes the bucket publicly readable (PutBucketAcl)
```
