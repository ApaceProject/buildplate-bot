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

1. **Submit** — ANYONE posts a message with a `.buildplate` attachment in
   the public intake channel (`PUBLIC_CHANNEL_ID`) — no role needed.
   - Files over 1 MB get the exact reply: `File too big (max 1 MB).`
   - Invalid zips, a missing metadata entry, or missing
     description/tags/type are reported as a reply.
   - Byte-identical duplicates are refused: identity is the plate's CONTENT
     (the `.buildplate` file name never counts), so a submission whose
     bytes already sit in the catalog — or already await review — gets a
     reply linking the existing entry, and nothing is reviewed twice.
2. **Review** — the bot replies `Awaiting approval… "<name>"` on the intake
   channel and posts an embed to the private approval channel
   (`PRIVATE_CHANNEL_ID`): the `preview.png` rendered INSIDE the embed (it
   rides along as the message upload, referenced as
   `attachment://preview.png`, so it shows exactly once), name, type,
   description, tags, author mention + Discord ID, file size, and
   **Approve** / **Reject** buttons. The buttons are gated to the curator
   role — the only role gate in the whole flow.
3. **Reject** — opens a modal with one optional text input, "Rejection
   reason". The embed is edited to Rejected and, when a reason was given, the
   author gets a DM with that reason.
4. **Approve** — the curator gets instant feedback: an ephemeral
   `Publishing to the catalog…` note, grayed-out buttons and a
   `Publishing…` embed footer while the GitHub round trip runs (on failure
   the buttons come back live for a retry). The bot:
   1. generates a unique 6-character community ID (`XXX-XXX`),
   2. injects the `author` object (`name`, `discordId`, `avatarUrl`) into the
      file's metadata — every other zip entry stays byte-identical,
   3. commits the plate file and the thumbnail to the GitHub catalog
      repository (`files/<ID>.buildplate` and `files/<ID>.png` on `BRANCH`,
      the thumbnail omitted when the plate has no preview),
   4. prepends the entry to the community catalog `index.json` on the same
      branch (newest first) — entry URLs are absolute raw URLs
      (e.g.
      `https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/1BF-1H9.buildplate`),
      and the entry records the plate's two content fingerprints
      (`sha256` of the published file, `sourceSha256` of the submitted
      bytes) so a byte-identical resubmission is recognized later. The
      entry's `author` carries the submitter's Discord ID — the
      author's unforgeable identity (a display name can be faked, an
      ID cannot), which the website's author profiles key on,
   5. edits the embed to Approved and DMs the author:
      `Your buildplate "<name>" was approved! <base>community.html#<ID>`
      where `<base>` is the deployed website folder of `BRANCH`
      (`main` → `https://apaceproject.github.io/`, otherwise
      `https://apaceproject.github.io/<BRANCH>/`).

## Serving a published plate: `!plate <ID>`

The one text command the bot has — for the same **curator** role that gates
the review buttons. A curator types it in the public intake channel or the
private review channel:

```
!plate DLY-0BN
```

The bot looks the ID up in the catalog (any display form works — `dly0bn`,
`DLY 0BN`… all normalize to `DLY-0BN`), downloads the plate and answers with
the `.buildplate` file **as an attachment**, plus an embed carrying the
plate's name, type, price, tags, author, file size, approval date, the
`XXX-XXX` community code, the site link — and the preview.png rendered
INSIDE the embed (the same single-picture binding the review embeds use).

Replies: a missing/malformed ID gets the usage text; a non-curator gets
`Only curators can serve catalog buildplates.`; an unknown ID gets a "no
buildplate … in the catalog" note; a failed catalog read or download is
reported instead of silently half-serving.

## `/buildplate` — the slash command

The slash command is open to **everyone** — the catalog is public data.
Anywhere in the guild:

```
/buildplate code: 1BF-1H9
```

The bot answers with the plate's **embed** — name (linked to its site page),
description, type, price, tags, author, file size, approval date, the
`XXX-XXX` community code, and the preview.png rendered inside the embed —
and a row of **buttons at the bottom**:

- **Open on the site** — a link button to the plate's page on the community
  site (`community.html#<ID>`);
- **Get file** — the `.buildplate` served ephemerally: only the clicker sees
  it, the channel never spams;
- **Remove buildplate** — curator role only. A non-curator gets an ephemeral
  refusal; a curator first gets an explicit confirm/cancel pair, and
  confirming deletes the plate file, the thumbnail and the catalog entry
  from the catalog repository, then marks the embed Removed (red, no
  buttons).

The commands are registered on startup, guild-scoped through the intake
channel's guild (they appear instantly); if that fails, globally (which can
take up to an hour). This needs the `applications.commands` scope on the
bot's invite (see Setup below). A failed registration is logged and the
rest of the bot keeps working.

Replies: a code that is not a community code at all gets an ephemeral usage
note; an unknown ID gets the same "no buildplate … in the catalog" note as
`!plate`.

## `/stats` — the community site in numbers

Open to **everyone** — the same public numbers the site's author pages show:

```
/stats              → account count + your own account and stats
/stats user: @who   → account count + that player's account and stats
```

The reply embed answers three things at once: how many **accounts** the
community site has, whether the looked-up player **has one** (a row exists
from their first sign-in on the site — "no account yet" means they never
signed in, and is not an error), and if so **their stats**:

- **Plates published** — their entries in the catalog, by community code;
- **On their plates** — fires (likes), trophies and downloads, summed over
  everything they published;
- **Site activity** — trophies given and comments written (plate comments
  and profile comments separately).

Fires are keyed by anonymous device key, so "fires given" cannot exist —
fires only count on the receiving side. Accounts made on the site are the
only population of the count; a Discord account without a site login is
not counted.

## Setup

### Discord application

1. Create an application at the Discord Developer Portal and add a bot to it.
2. Copy the bot token into `DISCORD_TOKEN` in `.env`.
3. Invite the bot with the `bot` and `applications.commands` scopes and
   these permissions: *View Channels*, *Send Messages*, *Embed Links*,
   *Attach Files*, *Read Message History*. (`applications.commands`
   registers `/buildplate`; without it the rest of the bot still works,
   only the slash command never appears.)
4. **Enable "MESSAGE CONTENT INTENT"** in the portal (Bot page → Privileged
   Gateway Intents). Without it Discord strips attachments from every
   message event and the intake silently does nothing. The bot only reads
   attachment metadata, never message text.

### Channels and role

Two channels and one role:

- a **public intake channel** (its ID goes into `PUBLIC_CHANNEL_ID`) — where
  members post `.buildplate` files;
- a **private approval channel** (its ID goes into `PRIVATE_CHANNEL_ID`) —
  where the bot posts review embeds with the Approve/Reject buttons; curators
  only;
- the **curator role** (its ID goes into `ALLOWED_ROLE_ID`) — members holding
  it may approve/reject submissions. Submitting is open to everyone; this
  role gates ONLY the review buttons.

Enable *Developer Mode* in Discord, then right-click a channel or role to copy
its ID.

### Storage token

`GITHUB_TOKEN` needs Contents write access to the catalog repository — a
fine-grained token with repository access to `ApaceProject/buildplates` and
"Contents: Read and write" permissions works well.

## Environment variables

Seven are required. Copy `.env.example` to `.env` and fill it in. Never
commit the real `.env`.

| Variable | Meaning |
| --- | --- |
| `DISCORD_TOKEN` | Bot token. Required to start; not needed for `npm test` or `npm run check:gh`. |
| `ALLOWED_ROLE_ID` | Curator role: gates ONLY the review buttons (approve/reject). Submitting needs no role. |
| `PUBLIC_CHANNEL_ID` | Public intake channel. |
| `PRIVATE_CHANNEL_ID` | Private approval channel. |
| `GITHUB_TOKEN` | Token with Contents write access to the catalog repository. |
| `GITHUB_REPO` | The public catalog repository the bot commits to, e.g. `https://github.com/ApaceProject/buildplates` (or `ApaceProject/buildplates`). |
| `BRANCH` | The catalog repository branch the bot commits to (`dev` or `main`); also the website folder for the approval DM. |

## The community website API

The same process also runs a small HTTP server (src/api.js, `node:http`, no
extra dependencies) that backs the community website's dynamic features:
fire and trophy reactions, the download counter, Discord login, editable
profiles, comments and web uploads. It is entirely OPTIONAL — without the
variables below the Discord side works exactly as before and only the
routes that need a missing value answer 503.

| Variable | Meaning |
| --- | --- |
| `API_PORT` | Port the API listens on inside the container. Default `3000`; Coolify proxies the public https domain onto it. |
| `PUBLIC_API_BASE` | The public https origin of the API, e.g. `https://community.choroszcz.org`. Builds the OAuth redirect URIs; without it login is disabled. |
| `SESSION_SECRET` | HMAC key for login tokens (`openssl rand -hex 32`). Without it logins die on every restart. |
| `DISCORD_CLIENT_SECRET` | OAuth2 client secret of the bot's own application (Developer Portal → OAuth2). Without it login is disabled. |
| `WEBSTORE_PATH` | SQLite file path. Default `/data/community.db` — mount a volume (docker-compose.yml does). |

Routes (CORS allow-list: the GitHub Pages site; login via Discord OAuth2
"identify", token handed to the site through the URL fragment, then sent as
`Authorization: Bearer …`):

```
GET  /api/health                  liveness + whether login is configured
GET  /auth/start                 302 to Discord's OAuth consent
GET  /auth/callback               code exchange -> back to the site, logged in
GET  /auth/me                     the logged-in identity
POST /api/plates/<ID>/fire       anonymous fire reaction, one per device key
POST /api/plates/<ID>/trophy     logged-in trophy, one per Discord account
GET  /api/plates/<ID>/download   count 'web' + 302 to the raw catalog file
POST /api/plates/<ID>/import      count 'code' (the Apace panel pings on import)
GET  /api/plates/stats?ids=…     fire/trophy/downloads for a card grid, one call
GET  /api/profile/<discordId>     public profile record
GET  /api/profile                 own record (login)
PUT  /api/profile                 upsert own record (login)
GET  /api/plates/<ID>/comments   public, oldest first
POST /api/plates/<ID>/comments   write (login) — every comment is posted to
                                  the private channel with a Delete button
POST /api/plates/<ID>/report    post-moderation: the report lands in the
                                  curators' channel and the admin panel
PUT  /api/plates/<ID>            edit name/description/tags/price (author
                                  or admin) — file AND index entry
POST /api/plates/<ID>/file      replace the plate file (author or admin)
POST /api/plates/<ID>/thumbnail replace the thumbnail PNG (author or admin)
POST /api/submit                 raw .buildplate bytes (login) -> PUBLISHED
                                  DIRECTLY (reports can pull it later)
GET/POST /api/admin/reports      the open report queue (admin)
POST /api/admin/users/...       restrictions and roles (admin)
```

Web uploads reuse the exact intake pipeline (`submitForReview` in src/bot.js):
same validation, same duplicate prevention, same curator Approve/Reject,
same publish path — the review embed footer just reads "via website".
The SQLite store (src/webstore.js, `node:sqlite`) is a separate database
for reactions, counters, profiles and comments; the catalog repository
and its `index.json` stay untouched.

## Storage

Exactly one storage: the **public GitHub catalog repository**
(`ApaceProject/buildplates`) accessed through the REST Contents API — used
exactly like a bucket. The bot is the only writer; the website's Community
page and the Apace panel read the repository anonymously.

Everything the bot publishes lives on the branch named by `BRANCH` (the
commit target — there is no branch prefix inside the repository paths):

```
index.json              the community catalog (repo root, newest plate first)
files/<ID>.buildplate   plate file (author injected)
files/<ID>.png          thumbnail (extracted preview.png)
```

The repository's own `README.md` is never written to.

Index entry URL fields are **absolute raw URLs**:
`https://raw.githubusercontent.com/ApaceProject/buildplates/<BRANCH>/files/<ID>.buildplate`
— the repository is public, so the website and the panel download the
catalog and the files without any token.

Every entry also carries two content fingerprints for duplicate prevention
(`sha256` of the published file bytes and `sourceSha256` of the submitted
bytes — approving rewrites the metadata to inject the author, so the two
differ). At intake the bot fingerprints the submission and refuses
duplicates of ANY entry matching either hash; entries published before the
fingerprints existed are hashed from their published file once per process
(a lazy, size-prefiltered download). Readers ignore the extra fields.

Check the whole setup any time with:

```bash
npm run check:gh
```

It verifies the token, the repository (and that it is public), the branch and
a full write round trip on a temporary branch, then probes an anonymous raw
read — informational only, since raw URLs may lag a minute behind a fresh
commit. It needs only `GITHUB_TOKEN`, `GITHUB_REPO` and `BRANCH` (no Discord
variables).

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
  this repo. Paste the seven variables from `.env.example` into the
  resource's Environment tab (it accepts dotenv format); Coolify writes them
  to `.env` next to `docker-compose.yml` and `env_file` feeds them to the
  container.
- **Coolify, Application:** this repo with the Dockerfile or Nixpacks build
  pack; set the same seven variables in the Environment tab.
- **Anywhere with Docker:** `docker compose up -d --build` with a real `.env`
  next to `docker-compose.yml`.

The bot is a long-running process with one optional ingress: the community
website API (default port 3000, src/api.js). Without it the bot stays
outbound-only, exactly as before. A crash exits the container and
`restart: unless-stopped` brings it back.
Inside a running container, `docker compose exec buildplate-bot npm run
check:gh` re-checks the GitHub token, the catalog repository and the write
round trip.

## Tests

```bash
npm test
```

Unit tests (node:test) run without network access and without a Discord
token. They cover ID generation/normalization/collisions, the 1 MB limit,
plate validation (valid fixture, missing metadata fields, corrupt zip),
byte-identical author injection, content fingerprints and duplicate
detection (either hash matches, legacy entries hashed once, size
prefilter, failed downloads), the GitHub Contents API client against a
mocked fetch (newest-first index updates with one conflict retry, index
removals, file deletion with sha handling, branch field in every PUT and
DELETE), the catalog storage adapter against an injected fake client
(exact paths and commit messages, absolute raw URLs, fingerprinted
entries, removal of file + thumbnail + index entry), the bot's exact
reply texts — including the `/buildplate` and `/version` command
definitions, the button rows and the removal confirmation — the SQLite web
store (toggles, counters, profiles, comments) and the whole website API
against a real HTTP server on an ephemeral port (reactions, stats,
downloads, login tokens, the OAuth code exchange with an injected fetch,
profiles, comments, web submits).

## Project layout

```
src/config.js    .env loading + fail-fast validation (the seven variables)
src/id.js        community IDs (XXX-XXX): generate, normalize, collision-check
src/hash.js      content fingerprints (sha256Hex) — duplicate prevention
src/plate.js     .buildplate zip parsing, validation, preview, author injection
src/github.js    GitHub Contents API client + raw public URLs
src/storage.js   catalog storage: publish and remove plates, thumbnails and
                 index.json (fingerprinted entries + duplicate lookup)
src/webconfig.js the OPTIONAL website-API variables (port, OAuth, secrets)
src/webstore.js  SQLite behind the website: reactions, download counters,
                 profiles, comments (node:sqlite, zero dependencies)
src/api.js       the website API: http server, Discord OAuth login, session
                 tokens, all /api routes
src/bot.js       the Discord client, the approval flow, the `!plate` command,
                 the `/buildplate` + `/version` slash commands with their
                 buttons, and the shared submission pipeline both intakes use
scripts/check-gh.js  GitHub token, repository, branch and write round-trip check
```
