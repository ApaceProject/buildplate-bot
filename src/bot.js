// Discord bot — the community buildplate approval flow (shared spec, section 6).
//
// Flow:
//   1. ANYONE posts a message with a `.buildplate` attachment in the public
//      intake channel — submissions need NO role.
//        - Attachment > 1 MiB (fixed)  -> reply exactly: "File too big (max 1 MB)."
//        - Invalid zip / bad metadata  -> say what is wrong.
//   2. Valid, but its CONTENT byte-identical to something already in the
//      catalog (or to a submission already awaiting review) -> reply that
//      it already exists, with a link to the existing entry, and review
//      NOTHING — identity is the content, the .buildplate file NAME never
//      counts.
//   3. Valid and new -> reply "Awaiting approval…" (with the plate name) and post a
//      review message in the private approval channel: an embed with name,
//      type, description, tags, author mention + Discord ID, file size and
//      the preview.png INSIDE the embed — the png rides along as the
//      message upload and the embed references it as
//      attachment://preview.png, so it renders exactly once, inside the
//      embed, never as a separate picture above it — plus Approve / Reject
//      buttons (curator role only — the single role gate in the whole
//      flow).
//   4. Reject -> a modal with one optional "Rejection reason" text input.
//      Edit the embed to Rejected; DM the author the reason when given.
//   5. Approve -> instant feedback first (an ephemeral "Publishing to the
//      catalog…" for the curator, buttons gray out, embed footer flips to
//      "Publishing…"), then unique community ID -> inject `author` into
//      the plate metadata (other zip entries byte-identical) -> commit the
//      file and the thumbnail to the GitHub catalog repository
//      (files/<ID>.buildplate and files/<ID>.png on BRANCH) -> prepend the
//      entry to index.json on the same branch -> edit the embed to Approved
//      (every review-message edit swaps the embed image to the CDN URL of
//      the uploaded file and drops the body upload, so the picture stays
//      inside the embed and never shows twice) -> DM the author the
//      approval link. On failure the embed goes dark
//      red with the error and the buttons come back live for a retry (the
//      submission stays pending).
//   6. `!plate <ID>` — the SAME curator role can command the bot to serve
//      any PUBLISHED plate straight from the catalog: the bot downloads
//      files/<ID>.buildplate and posts it back into the channel as an
//      attachment, with an embed (name, type, price, tags, author, the
//      preview rendered INSIDE the embed via attachment://preview.png, the
//      community code and the site link). Works in both the public intake
//      and the private review channel.
//   7. `/buildplate code:<XXX-XXX>` — the slash command EVERYONE can use,
//      anywhere in the guild. The bot answers with the plate's embed
//      (name, description, type, price, tags, author, the preview INSIDE
//      the embed, the community code and the site link) and a button row
//      under it: "Open on the site" (a link), "Get file" (the .buildplate
//      ONLY — served ephemerally so the channel never spams; the embed
//      stays on the /buildplate message, it is never re-sent as a
//      duplicate), and "Remove buildplate" — curator role only, guarded
//      by a confirm/cancel pair; confirming first flips the confirmation
//      to "Removing…" with the buttons grayed out (the three catalog
//      commits take seconds), then deletes the plate file, the thumbnail
//      and the catalog entry, and marks the embed Removed. Commands are
//      registered guild-scoped through the intake channel's guild
//      (instant) on startup, globally as a fallback.
//   8. `/version` — which build of this very bot runs: the main-branch
//      commit the container was built from (sha, first message line,
//      author) with Discord's own `<t:…>` timestamp tags, so every reader
//      sees the commit time in their own timezone, plus the process
//      uptime. The lookup hits the GitHub API once at startup and is
//      cached — a commit cannot change without a redeploy.
//
// Storage: the public GitHub catalog repository (GITHUB_REPO, branch BRANCH)
// via the REST Contents API — the repository is used exactly like a bucket
// (src/storage.js). The website and the Apace panel read it anonymously;
// the bot is the only writer.
//
// Invariant: the bot NEVER renames channels, edits permissions or topics, or
// deletes user messages — it only sends its own messages and interactions.
// No API for channel/permission management is used anywhere below.

import { pathToFileURL } from 'node:url';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  AttachmentBuilder,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';

import { loadConfig } from './config.js';
import { sha256Hex } from './hash.js';
import { generateUniqueId, normalizeId } from './id.js';
import { validatePlate, injectAuthor, PlateRejectReason } from './plate.js';
import { createStorage } from './storage.js';
import { createWebStore } from './webstore.js';
import { createApiServer, OWNER_DISCORD_ID } from './api.js';
import { loadWebConfig } from './webconfig.js';

/** Exact reply for oversized submissions (fixed by the spec; limit: 1 MiB). */
export const REPLY_TOO_BIG = 'File too big (max 1 MB).';
/** Ephemeral refusal for non-curators clicking the review buttons. */
export const REPLY_BUTTON_NO_ROLE = 'Only curators can review buildplates.';

/** Prefix of the catalog serve command (case-insensitive): `!plate DLY-0BN`. */
export const PLATE_COMMAND = '!plate';

/** Reply for `!plate` with a missing or malformed ID. */
export const REPLY_PLATE_USAGE =
  'Usage: !plate <ID> — e.g. `!plate DLY-0BN` (curators only).';

/** Reply when a non-curator types the serve command. */
export const REPLY_SERVE_NO_ROLE = 'Only curators can serve catalog buildplates.';

/**
 * Reply when the requested ID is not in the catalog.
 *
 * @param {string} id the normalized community ID that was requested
 */
export function buildNotFoundReply(id) {
  return `No buildplate ${id} in the catalog — the code may be mistyped, or the plate was never approved.`;
}

// --------------------------------------------------------- slash commands

/** Name of the one plate slash command: `/buildplate`. */
export const SLASH_BUILDPLATE_NAME = 'buildplate';

/** Name of the /version slash command: which build of the bot itself runs. */
export const SLASH_VERSION_NAME = 'version';

/** Name of the /restrict slash command: moderation from Discord. */
export const SLASH_RESTRICT_NAME = 'restrict';

/** Name of the /stats slash command: community-site accounts and a player's stats. */
export const SLASH_STATS_NAME = 'stats';

/** The restriction flavors /restrict and the report buttons can set. */
export const RESTRICTION_KINDS = ['upload', 'comment', 'suspended'];

/**
 * The bot's own repository — where /version reads the running commit from
 * (the container is built from this repository's main branch). An env var
 * override is unnecessary until the repository moves again.
 */
export const BOT_REPO = 'ApaceProject/buildplate-bot';

/** CustomId prefixes/pieces of the /buildplate button row and its confirmations. */
export const SERVE_CUSTOM_ID_PREFIX = 'serve:';
export const REMOVE_CUSTOM_ID_PREFIX = 'remove:';
export const REMOVE_CONFIRM_PREFIX = 'remove-confirm:';
export const REMOVE_CANCEL_ID = 'remove-cancel';

/** Prefix of the Delete-comment button on the website comments' moderation posts. */
export const COMMENT_DELETE_PREFIX = 'comment-del:';

/** Prefixes of the report-resolution buttons on the review channel posts. */
export const REPORT_DISMISS_PREFIX = 'report-dismiss:';
export const REPORT_REMOVE_PREFIX = 'report-remove:';
export const REPORT_RESTRICT_PREFIX = 'report-restrict:';

/** Prefix of the Delete button under a PROFILE comment's moderation post. */
export const PROFILE_COMMENT_DELETE_PREFIX = 'pcomment-del:';

/**
 * The bot's slash commands, registered guild-scoped on startup (through the
 * intake channel's guild — the bot lives in exactly that one) with a global
 * fallback. `/buildplate code:<XXX-XXX>` is open to EVERYONE: the catalog is
 * public data. Only the Remove button below the reply is curator-gated.
 * `/version` answers with the commit the deployed container was built from.
 * `/stats [user:<@…>]` is public too — account counts and the same stats the
 * site's author pages show.
 */
export const SLASH_COMMANDS = [
  new SlashCommandBuilder()
    .setName(SLASH_BUILDPLATE_NAME)
    .setDescription('Show a community buildplate from the catalog')
    .addStringOption((option) =>
      option
        .setName('code')
        .setDescription('The community code, e.g. 1BF-1H9')
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName(SLASH_VERSION_NAME)
    .setDescription('Show which build of the bot is running'),
  new SlashCommandBuilder()
    .setName(SLASH_STATS_NAME)
    .setDescription('Community-site accounts, and a player\u2019s site stats')
    .addUserOption((option) =>
      option
        .setName('user')
        .setDescription('Whose stats — yourself when left out')
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName(SLASH_RESTRICT_NAME)
    .setDescription('Restrict an account from uploading, commenting, or entirely')
    .addUserOption((option) =>
      option.setName('user').setDescription('The account to restrict').setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('type')
        .setDescription('What to restrict')
        .setRequired(true)
        .addChoices(
          { name: 'uploads', value: 'upload' },
          { name: 'comments', value: 'comment' },
          { name: 'account (suspended)', value: 'suspended' },
          { name: 'nothing (lift all)', value: 'none' }
        )
    ),
];

/**
 * Parses one commit out of the GitHub API (`GET /repos/<repo>/commits/<ref>`):
 * the sha, the first line of the message, the author name and the commit
 * time in epoch milliseconds. Defensive on every field — an unusable
 * payload degrades to null, /version then falls back to uptime-only.
 *
 * @param {object | null} json the decoded API response body
 * @returns {{sha: string, message: string | null, authorName: string | null, committedAtMs: number} | null}
 */
export function parseCommitPayload(json) {
  if (json === null || typeof json !== 'object') return null;
  const sha = typeof json.sha === 'string' && json.sha !== '' ? json.sha : null;
  const commit = typeof json.commit === 'object' && json.commit !== null ? json.commit : {};
  const message =
    typeof commit.message === 'string' && commit.message !== '' ? commit.message.split('\n')[0] : null;
  const authorName =
    typeof commit.author === 'object' && commit.author !== null && typeof commit.author.name === 'string' &&
      commit.author.name !== ''
      ? commit.author.name
      : null;
  const committedAtMs =
    typeof commit.committer === 'object' && commit.committer !== null && typeof commit.committer.date === 'string'
      ? Date.parse(commit.committer.date)
      : NaN;
  if (sha === null || !Number.isFinite(committedAtMs)) return null;
  return { sha, message, authorName, committedAtMs };
}

/**
 * The /version reply: which commit the running code came from and when it
 * was committed, plus how long the process has been up. Discord renders
 * `<t:…:f>` in every reader's own timezone and `<t:…:R>` as "3 hours ago" —
 * no timezone math happens server-side.
 *
 * @param {{sha: string, message: string | null, authorName: string | null, committedAtMs: number} | null} build
 *   the cached commit the deployment was built from, or null when GitHub
 *   could not be reached (the reply then says so instead of guessing)
 * @param {number} startedAtMs epoch ms the bot process started at
 */
export function buildVersionText(build, startedAtMs) {
  const lines = [];
  if (build === null) {
    lines.push('Unknown build — GitHub could not be reached, so I cannot say which commit I run.');
  } else {
    const committed = Math.floor(build.committedAtMs / 1000);
    const head = [`Running commit \`${build.sha.slice(0, 8)}\``];
    if (build.message !== null) head.push(`— "${build.message}"`);
    if (build.authorName !== null) head.push(`by ${build.authorName}`);
    lines.push(`${head.join(' ')}, committed <t:${committed}:f> (<t:${committed}:R>).`);
  }
  if (Number.isFinite(startedAtMs)) {
    const started = Math.floor(startedAtMs / 1000);
    lines.push(`Up since <t:${started}:f> (<t:${started}:R>).`);
  }
  return lines.join('\n');
}

/** /buildplate with an argument that is not a community code at all. */
export const REPLY_SLASH_BAD_CODE =
  'That is not a community code — codes look like `1BF-1H9` (three letters or digits, a dash, three more). Try the code shown on the plate\'s catalog entry.';

/** Ephemeral refusal for non-curators clicking Remove buildplate. */
export const REPLY_REMOVE_NO_ROLE = 'Only curators can remove buildplates.';

/** The cancel button of the removal confirmation. */
export const REPLY_REMOVE_CANCELLED = 'Cancelled — nothing was removed.';

/**
 * The Get-file reply body: names the file so a bare ephemeral attachment is
 * not the whole message. The plate's embed (name, preview, link) already
 * lives on the /buildplate message the button sits under — repeating it
 * here just duplicates the picture one scroll up.
 *
 * @param {string} id normalized community ID
 */
export function buildServeFileText(id) {
  return `Here's \`${id}.buildplate\` — import it in the Apace panel.`;
}

/**
 * The instant working note after Confirm removal is clicked — shown before
 * the first GitHub call leaves, so the button answers the click instead of
 * going silent for the seconds the three catalog commits take.
 *
 * @param {string} id normalized community ID
 */
export function buildRemovingText(id) {
  return `Removing \`${id}\` from the catalog…`;
}

/**
 * The removal confirmation the curator gets after clicking Remove
 * buildplate — one explicit look at what is about to be deleted.
 *
 * @param {string} name the plate's display name
 * @param {string} id the normalized community ID
 */
export function buildRemoveConfirmText(name, id) {
  return `Remove "${name}" (\`${id}\`) from the catalog? This deletes the plate file, the thumbnail and the catalog entry.`;
}

/**
 * Splits a prefixed button customId into its payload parts.
 * `serve:DLY-0BN` + `serve:` -> `['DLY-0BN']`;
 * `remove-confirm:<messageId>:<ID>` + `remove-confirm:` -> `['<messageId>', '<ID>']`.
 * Null when the customId does not carry the prefix or the payload is empty.
 *
 * @param {string} customId
 * @param {string} prefix
 * @returns {string[] | null}
 */
export function parsePrefixedId(customId, prefix) {
  if (typeof customId !== 'string' || !customId.startsWith(prefix)) return null;
  const rest = customId.slice(prefix.length);
  if (rest === '') return null;
  return rest.split(':');
}

/**
 * The button row under a /buildplate reply. Three doors, ordered by how
 * harmless they are: the site link (green-ish safe), the plate file
 * (ephemeral), and the one destructive action — Remove buildplate, Danger
 * red, gated to the curator role and confirmed before anything is deleted.
 * Pure builder, exported for tests.
 *
 * @param {string} id normalized community ID
 * @param {string} siteBase deployed website folder of the branch (config.siteBase)
 */
export function plateButtons(id, siteBase) {
  const base = siteBase.endsWith('/') ? siteBase : `${siteBase}/`;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setLabel('Open on the site').setStyle(ButtonStyle.Link).setURL(`${base}community.html#${id}`),
    new ButtonBuilder().setCustomId(`${SERVE_CUSTOM_ID_PREFIX}${id}`).setLabel('Get file').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`${REMOVE_CUSTOM_ID_PREFIX}${id}`).setLabel('Remove buildplate').setStyle(ButtonStyle.Danger)
  );
}

/**
 * The confirm/cancel pair under the removal confirmation. The confirm
 * customId carries BOTH the plate ID and the id of the /buildplate message
 * the button sat under — after deleting, the bot needs the original message
 * id to mark that message Removed (the confirmation itself is ephemeral and
 * knows nothing about it).
 *
 * `disabled` renders the pair grayed out — the working state right after
 * Confirm removal is clicked, while the catalog commits run.
 *
 * @param {string} id normalized community ID
 * @param {string} messageId id of the /buildplate reply message
 * @param {boolean} [disabled] gray both buttons out (removal in progress)
 */
export function removeConfirmButtons(id, messageId, disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${REMOVE_CONFIRM_PREFIX}${messageId}:${id}`)
      .setLabel('Confirm removal')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),
    new ButtonBuilder().setCustomId(REMOVE_CANCEL_ID).setLabel('Cancel').setStyle(ButtonStyle.Secondary).setDisabled(disabled)
  );
}

/**
 * Registers the slash commands. Guild-scoped through the intake channel's
 * guild when possible — the bot is a single-guild bot and guild commands
 * appear INSTANTLY (global ones can take up to an hour) — global as the
 * fallback. Requires the `applications.commands` scope on the bot's invite;
 * on failure this logs and the bot keeps running (everything but the slash
 * commands works without them).
 *
 * @param {import('discord.js').Client} client a READY client
 * @param {object} config validated config (config.publicChannelId)
 */
export async function registerSlashCommands(client, config) {
  const body = SLASH_COMMANDS.map((command) => command.toJSON());
  try {
    const channel = await client.channels.fetch(config.publicChannelId).catch(() => null);
    const guildId = channel?.guild?.id;
    if (guildId !== undefined && guildId !== null) {
      const guild = await client.guilds.fetch(guildId);
      await guild.commands.set(body);
      console.log(`[bot] Slash commands registered on guild ${guildId}.`);
      return;
    }
    console.warn('[bot] PUBLIC_CHANNEL_ID did not resolve to a guild — registering slash commands globally.');
  } catch (error) {
    console.warn(`[bot] Guild-scoped slash command registration failed (${error.message}) — trying global.`);
  }
  await client.application.commands.set(body);
  console.log('[bot] Slash commands registered globally (they can take up to an hour to appear).');
}

/**
 * Parses a `!plate <ID>` command out of a message's text.
 *
 * Returns null when the message is NOT the command at all (the intake flow
 * then carries on as before). Returns `{ id }` for the command — `id` is the
 * normalized community ID (`XXX-XXX`, src/id.js normalizeId) or null when
 * the argument is missing or malformed, which gets the usage reply.
 *
 * `!plate DLY-0BN`, `!PLATE dly0bn` and `!plate 1bf1h9` all normalize to
 * `DLY-0BN`; extra or missing words are usage errors, not silent no-ops —
 * a curator typing the command should always see it answered.
 *
 * @param {string} content message text
 * @returns {{id: string | null} | null}
 */
export function parsePlateCommand(content) {
  if (typeof content !== 'string') return null;
  const parts = content.trim().split(/\s+/);
  if (parts.length === 0 || parts[0] === '') return null;
  if (parts[0].toLowerCase() !== PLATE_COMMAND) return null;
  if (parts.length !== 2) return { id: null };
  return { id: normalizeId(parts[1]) };
}

/**
 * The embed the `!plate <ID>` command replies with: everything known about
 * the published plate, plus the site link. Pure function — the preview rides
 * along as the message upload; `hasPreview` switches the
 * `attachment://preview.png` image on (the same binding reviewEmbed uses, so
 * the picture renders exactly once, INSIDE the embed).
 *
 * Every entry field is checked before use — an unknown or missing field
 * degrades to a placeholder, never a throw.
 *
 * @param {object} entry the catalog index entry
 * @param {string} siteBase deployed website folder of the branch (config.siteBase)
 * @param {boolean} [hasPreview] whether a preview.png upload rides along
 * @returns {import('discord.js').EmbedBuilder}
 */
export function plateServeEmbed(entry, siteBase, hasPreview = false) {
  const base = siteBase.endsWith('/') ? siteBase : `${siteBase}/`;
  const id = typeof entry?.id === 'string' ? entry.id : '';
  const name = (typeof entry?.name === 'string' && entry.name) || 'Unnamed buildplate';

  const embed = new EmbedBuilder().setColor(COLORS.approved).setTitle(name);
  if (id !== '') embed.setURL(`${base}community.html#${id}`);
  if (typeof entry?.description === 'string' && entry.description) {
    embed.setDescription(entry.description.slice(0, 4096));
  }

  embed.addFields(
    { name: 'Type', value: (typeof entry?.type === 'string' && entry.type) || '—', inline: true },
    {
      name: 'Price',
      value: typeof entry?.price === 'number' && entry.price > 0 ? `${entry.price} rubies` : 'Free',
      inline: true,
    },
    { name: 'Community code', value: `\`${id || '—'}\` — import it in the Apace panel` }
  );

  const tags = (Array.isArray(entry?.tags) ? entry.tags : [])
    .filter((tag) => typeof tag === 'string' && tag)
    .join(', ')
    .slice(0, 1024);
  if (tags !== '') embed.addFields({ name: 'Tags', value: tags });

  const author = entry?.author && typeof entry.author === 'object' ? entry.author : {};
  const authorName = (typeof author.name === 'string' && author.name) || 'Unknown author';
  const mention = /^\d+$/.test(String(author.discordId)) ? `<@${author.discordId}>\n` : '';
  embed.addFields({ name: 'Author', value: `${mention}${authorName}`.slice(0, 1024) });

  const facts = [];
  if (typeof entry?.sizeBytes === 'number') facts.push(formatBytes(entry.sizeBytes));
  if (typeof entry?.approvedAt === 'string' && entry.approvedAt) {
    facts.push(`approved ${entry.approvedAt.slice(0, 10)}`);
  }
  embed.setFooter({ text: ['From the community catalog', ...facts].join(' · ') });

  if (hasPreview) embed.setImage('attachment://preview.png');
  return embed;
}

/**
 * The embed (+ preview upload) a /buildplate reply and the Get-file button
 * carry: the serve embed, plus the entry's raw thumbnail URL as the image
 * fallback when no upload rides along — the preview then renders straight
 * from the CDN instead of disappearing. Pure builder, exported for tests.
 *
 * @param {object} entry the catalog index entry
 * @param {string} siteBase deployed website folder of the branch (config.siteBase)
 * @param {Buffer | null} previewBuffer the downloaded preview.png, or null
 * @returns {{embeds: EmbedBuilder[], files: AttachmentBuilder[]}}
 */
export function plateReplyPayload(entry, siteBase, previewBuffer) {
  const embed = plateServeEmbed(entry, siteBase, previewBuffer !== null);
  if (previewBuffer === null && typeof entry?.thumbnail === 'string' && entry.thumbnail !== '') {
    embed.setImage(entry.thumbnail);
  }
  const files = previewBuffer === null ? [] : [new AttachmentBuilder(previewBuffer).setName('preview.png')];
  return { embeds: [embed], files };
}

/**
 * The duplicate reply: the submitted plate's CONTENT is byte-identical to a
 * catalog entry, so the bot links the existing plate instead of reviewing
 * the same thing again (the .buildplate file NAME never counts — only the
 * bytes). <base> is the deployed website folder of the branch, exactly
 * like the approval DM.
 */
export function buildDuplicateReply(name, id, siteBase) {
  const base = siteBase.endsWith('/') ? siteBase : `${siteBase}/`;
  return `That buildplate already exists in the catalog — "${name}": ${base}community.html#${id}`;
}

/**
 * Reply for a submission byte-identical to one ALREADY awaiting review in
 * this session: no second review is posted for identical content.
 */
export const REPLY_DUPLICATE_PENDING =
  'An identical buildplate is already awaiting review — no new review was posted.';

/**
 * Ephemeral note shown the instant Approve is clicked, before the GitHub
 * round trip runs (it takes seconds — a silent wait looks like a dead
 * button).
 */
export const REPLY_PUBLISHING = 'Publishing to the catalog…';
/** Footer the review embed carries while the publish pipeline runs. */
export const FOOTER_PUBLISHING = 'Publishing…';

/**
 * The approval DM, exactly as specified:
 * `Your buildplate "<name>" was approved! <base>community.html#<ID>`
 * where <base> is the website folder of the deployed branch
 * (config.siteBase, see siteBaseForBranch in src/config.js).
 */
export function buildApprovalDm(name, id, siteBase) {
  const base = siteBase.endsWith('/') ? siteBase : `${siteBase}/`;
  return `Your buildplate "${name}" was approved! ${base}community.html#${id}`;
}

/** Human-readable byte size for the review embed, e.g. `812.4 KB`. */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Whether the member has the curator role. Handles every member shape
 * discord.js hands the bot:
 *
 *  - a real GuildMember (button interactions): roles is a
 *    GuildMemberRoleManager — it has NO has(); the id Collection is
 *    roles.cache;
 *  - a Collection-like (roles.has);
 *  - a raw API member (roles is an id array).
 *
 * @param {{roles: {has?: Function, cache?: {has: Function}} | string[]}} member
 * @param {string} roleId
 */
export function hasCuratorRole(member, roleId) {
  if (!member || !member.roles) return false;
  const roles = member.roles;
  if (typeof roles.has === 'function') return roles.has(roleId); // Collection-like
  if (roles.cache && typeof roles.cache.has === 'function') return roles.cache.has(roleId); // GuildMemberRoleManager
  if (Array.isArray(roles)) return roles.includes(roleId); // raw API payload
  return false;
}

/**
 * Comma-separated role ids of a member, for the diagnostic log line when a
 * curator check fails ("why was I refused" in the container logs).
 *
 * @param {{roles: {cache?: {keys: Function}} | string[]}} member
 * @returns {string}
 */
export function memberRoleIds(member) {
  if (!member || !member.roles) return '';
  if (member.roles.cache && typeof member.roles.cache.keys === 'function') {
    return [...member.roles.cache.keys()].join(', ');
  }
  if (Array.isArray(member.roles)) return member.roles.join(', ');
  return '';
}

/** Reads the first `.buildplate` attachment of a message, or null. */
function findBuildplateAttachment(message) {
  for (const attachment of message.attachments.values()) {
    if (attachment.name?.toLowerCase().endsWith('.buildplate')) return attachment;
  }
  return null;
}

const COLORS = {
  pending: 0xf1c40f, // yellow
  approved: 0x57f287, // green
  rejected: 0xed4245, // red
  failed: 0x992d22, // dark red
};

/**
 * Starts the bot. Split from the module side effects so tests can import the
 * pure helpers above without a token or a client.
 *
 * @param {object} [config] pre-loaded config (defaults to loadConfig(), which
 *        requires DISCORD_TOKEN — tests and the GitHub check script never call this)
 */
export async function startBot(config = loadConfig()) {
  const storage = createStorage(config);
  const webConfig = loadWebConfig(process.env);
  // For /version — when this very process started (also the earliest the
  // cached build below could have been read).
  const startedAtMs = Date.now();
  // Pending submissions, keyed by the review message id in the private
  // channel: plate bytes + everything needed to publish and DM later.
  const pending = new Map();

  const client = new Client({
    // MessageContent is REQUIRED to receive attachment metadata on
    // MessageCreate — without it Discord strips attachments from every
    // event and the intake silently does nothing. Enable "MESSAGE
    // CONTENT INTENT" in the Discord Developer Portal (Bot → Privileged
    // Gateway Intents) or the bot still sees no attachments.
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  });

  function reviewEmbed({ name, meta, authorId, authorName, sizeBytes, preview, via = null }) {
    // The preview rides along as the message upload and the embed
    // references it as attachment://preview.png — Discord binds the upload
    // to the embed media, so the picture renders exactly once, INSIDE the
    // embed, never as a separate attachment above it.
    const embed = new EmbedBuilder()
      .setColor(COLORS.pending)
      .setTitle(name)
      .addFields(
        { name: 'Type', value: meta.type, inline: true },
        { name: 'File size', value: formatBytes(sizeBytes), inline: true },
        { name: 'Description', value: meta.description.slice(0, 1024) },
        { name: 'Tags', value: meta.tags.join(', ').slice(0, 1024) }
      )
      .setFooter({ text: `Submitted by ${authorName} — pending review${via === null ? '' : ` · via ${via}`}` });
    if (preview !== null) embed.setImage('attachment://preview.png');
    // Author mention + Discord ID.
    embed.addFields({ name: 'Author', value: `<@${authorId}>\n${authorId}` });
    return embed;
  }

  function reviewButtons(disabled = false) {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('approve').setLabel('Approve').setStyle(ButtonStyle.Success).setDisabled(disabled),
      new ButtonBuilder().setCustomId('reject').setLabel('Reject').setStyle(ButtonStyle.Danger).setDisabled(disabled)
    );
  }

  /**
   * Edits the review message to a decision state (embed color + footer).
   *
   * The attachment://preview.png reference only binds while an upload
   * rides along with the request — a bare embed edit would leave it
   * dangling. So every edit swaps the embed image to the CDN URL of the
   * file already uploaded with the review message and drops the body
   * upload (attachments: []) — the picture stays inside the embed and can
   * never show up a second time above it.
   */
  async function editReview(message, color, footer, extra = {}) {
    const embed = EmbedBuilder.from(message.embeds[0]).setColor(color).setFooter({ text: footer });
    const uploaded = [...(message.attachments?.values() ?? [])].find((file) => file.name === 'preview.png');
    if (uploaded !== undefined) embed.setImage(uploaded.url);
    await message.edit({ embeds: [embed], components: [reviewButtons(true)], attachments: [], ...extra });
  }

  /** Sends a DM to the submitter; logs a warning when DMs are closed. */
  async function dmAuthor(userId, content) {
    try {
      const user = await client.users.fetch(userId);
      await user.send(content);
    } catch (error) {
      console.warn(`[bot] Could not DM ${userId} (${error.message}).`);
    }
  }

  // --- the community website API (src/api.js) ------------------------------
  // The SQLite store behind fire/trophy reactions, download counters,
  // profiles and comments — one file on the container volume. Every write
  // goes through the API layer; the catalog repository stays untouched.
  const webStore = createWebStore(process.env.WEBSTORE_PATH ?? '/data/community.db');
  let apiStarted = false;

  /**
   * Posts every new website comment into the private review channel with a
   * Delete button — curators moderate without any admin UI. A failing post
   * is fine: the comment is already stored.
   */
  async function postCommentForModeration(comment) {
    const channel = await privateChannel();
    if (channel === null) return;
    await channel.send({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.pending)
          .setTitle(`Comment on ${comment.plateId}`)
          .setDescription(comment.body.slice(0, 4096))
          .addFields({ name: 'Author', value: `<@${comment.discordId}>\n${comment.discordId}` })
          .setFooter({ text: `Comment #${comment.id} · from the website · by ${comment.authorName}` }),
      ],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`${COMMENT_DELETE_PREFIX}${comment.id}`)
            .setLabel('Delete comment')
            .setStyle(ButtonStyle.Danger)
        ),
      ],
    });
  }

  /**
   * Posts every new PROFILE comment (the guestbook under an author page)
   * into the private review channel with a Delete button — same moderation
   * as buildplate comments, separate content.
   */
  async function postProfileCommentForModeration(comment) {
    const channel = await privateChannel();
    if (channel === null) return;
    await channel.send({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.pending)
          .setTitle(`Profile comment on <@${comment.targetId}>`)
          .setDescription(comment.body.slice(0, 4096))
          .addFields({ name: 'Author', value: `<@${comment.discordId}>\n${comment.discordId}` })
          .setFooter({ text: `Profile comment #${comment.id} · from the website · by ${comment.authorName}` }),
      ],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`${PROFILE_COMMENT_DELETE_PREFIX}${comment.id}`)
            .setLabel('Delete comment')
            .setStyle(ButtonStyle.Danger)
        ),
      ],
    });
  }

  /** The Delete button under a profile-comment moderation post. */
  async function handleProfileCommentDelete(interaction, commentId) {
    if (!hasCuratorRole(interaction.member, config.allowedRoleId)) {
      await interaction.reply({ content: 'Only curators can moderate comments.', ephemeral: true });
      return;
    }
    await interaction.deferUpdate();
    const deleted = webStore.deleteProfileComment(commentId);
    await interaction.editReply({
      content: deleted ? `Profile comment #${commentId} deleted.` : `Profile comment #${commentId} was already deleted.`,
      components: [],
    });
  }

  /** The Delete button under a moderation post: curator-gated, instant. */
  async function handleCommentDelete(interaction, commentId) {
    if (!hasCuratorRole(interaction.member, config.allowedRoleId)) {
      await interaction.reply({ content: 'Only curators can moderate comments.', ephemeral: true });
      return;
    }
    await interaction.deferUpdate();
    const deleted = webStore.deleteComment(commentId);
    await interaction.editReply({
      content: deleted ? `Comment #${commentId} deleted.` : `Comment #${commentId} was already deleted.`,
      components: [],
    });
  }

  client.once(Events.ClientReady, async (ready) => {
    console.log(`[bot] Logged in as ${ready.user.tag} (catalog repo ${storage.repo}, branch ${storage.branch}).`);
    console.log(`[bot] Watching intake channel ${config.publicChannelId}; review channel ${config.privateChannelId} (curator role ${config.allowedRoleId}).`);
    // Fire and forget: /version only needs the answer by the first time
    // someone types it, not at login (refreshBotBuild never throws).
    void refreshBotBuild();
    try {
      await registerSlashCommands(ready, config);
    } catch (error) {
      // Registration is additive — the intake flow and !plate work without it.
      console.error('[bot] Slash command registration failed:', error);
    }

    // The website API starts once the application id is known (OAuth links
    // need it). A missing web config value only disables the routes that
    // need it — the Discord side never depends on this server.
    if (apiStarted) return;
    apiStarted = true;
    try {
      const applicationId = ready.application?.id ?? (await client.application?.fetch())?.id ?? null;
      const { server, loginEnabled } = createApiServer({
        webConfig,
        store: webStore,
        storage,
        clientId: applicationId,
        hooks: {
          // The website publishes directly (post-moderation through reports);
          // the Discord intake keeps its curator review unchanged.
          publishDirect,
          editPlate: (id, patch, actor) => storage.editMetadata(id, patch),
          replacePlateFile: async (id, buffer, actor) => {
            const validation = await validatePlate(buffer, {
              fileName: `${actor.name}.buildplate`,
              maxBytes: config.maxFileBytes,
            });
            if (!validation.ok) {
              return validation.code === PlateRejectReason.TOO_LARGE
                ? { status: 'too-big' }
                : { status: 'invalid', message: validation.message };
            }
            const contentSha = sha256Hex(buffer);
            let entry = null;
            try {
              entry = await storage.findDuplicate(contentSha, buffer.length);
            } catch {
              entry = null;
            }
            if (entry !== null && entry.id !== normalizeId(id)) {
              return { status: 'duplicate' };
            }
            let current = null;
            try {
              current = await storage.findEntryById(id);
            } catch {
              current = null;
            }
            const author = current?.author ?? { name: actor.name, discordId: actor.id, avatarUrl: actor.avatar };
            const plateBuffer = await injectAuthor(buffer, author);
            await storage.replaceFile(id, plateBuffer, validation.preview, contentSha);
            return { status: 'replaced' };
          },
          replaceThumbnail: (id, pngBuffer, actor) => storage.replaceThumbnail(id, pngBuffer),
          removePlate: (plateId) => storage.remove(plateId),
          onReport: postReportForReview,
          onComment: postCommentForModeration,
          onProfileComment: postProfileCommentForModeration,
        },
      });
      server.listen(webConfig.port, '0.0.0.0', () => {
        console.log(`[api] Community API on port ${webConfig.port} (login ${loginEnabled ? 'enabled' : 'DISABLED'}).`);
        if (webConfig.sessionSecretEphemeral) {
          console.warn('[api] SESSION_SECRET is not set — logins die on every restart.');
        }
        if (webConfig.publicApiBase === null) {
          console.warn('[api] PUBLIC_API_BASE is not set — OAuth login is disabled.');
        }
      });
    } catch (error) {
      console.error(`[api] The website API could not start: ${error.message}`);
    }
  });

  // --- /version: which commit this very bot runs -------------------------
  // The container is built from the repository's main branch (the Dockerfile
  // copies src/ with no git metadata), so the deployed commit is main's HEAD
  // at build time. One lookup when the client is ready, then cached — a
  // commit cannot change without a redeploy, so /version stays free even if
  // GitHub hiccups afterwards.
  let botBuild = null;

  async function refreshBotBuild() {
    const headers = { 'User-Agent': 'buildplate-bot', Accept: 'application/vnd.github+json' };
    if (typeof config.githubToken === 'string' && config.githubToken !== '') {
      headers.Authorization = `Bearer ${config.githubToken}`;
    }
    try {
      const response = await fetch(`https://api.github.com/repos/${BOT_REPO}/commits/main`, { headers });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      botBuild = parseCommitPayload(await response.json());
    } catch (error) {
      console.warn(`[bot] The commit lookup for /version failed (${error.message}).`);
    }
  }

  /** /version — the cached build above, answered instantly. */
  async function handleVersionCommand(interaction) {
    // One lazy retry: the startup lookup may simply have raced a hiccup.
    if (botBuild === null) await refreshBotBuild();
    await interaction.reply(buildVersionText(botBuild, startedAtMs));
  }

  /**
   * /stats [user] — how many accounts the community site has, whether one
   * player already has one, and if so that player's stats: plates
   * published, the fires/trophies/downloads on them, trophies given and
   * comments written. Public data — the same numbers the site's author
   * pages show — so no gating. "No account yet" is an answer, not an error:
   * it means the player never signed in on the site.
   *
   * Fires are counted on the receiving side only — they are keyed by
   * anonymous device key, so "fires given" cannot exist.
   */
  async function handleStatsCommand(interaction) {
    await interaction.deferReply(); // the catalog read can exceed the ack window
    const target = interaction.options.getUser('user') ?? interaction.user;
    const totalAccounts = webStore.usersCount();
    const account = webStore.getUser(target.id);

    let authored = [];
    try {
      authored = (await storage.listEntries()).filter(
        (entry) => entry?.author?.discordId === target.id
      );
    } catch (error) {
      console.error('[bot] The catalog read for /stats failed:', error);
      await interaction.editReply('Could not read the catalog (GitHub error). Try again in a moment.');
      return;
    }

    // statsFor answers at most 100 ids per call — one author's catalog
    // fits that with room to spare, but chunking keeps the sums honest.
    const totals = { fire: 0, trophy: 0, downloads: 0 };
    for (let i = 0; i < authored.length; i += 100) {
      const stats = webStore.statsFor(authored.slice(i, i + 100).map((entry) => entry.id));
      for (const entry of authored.slice(i, i + 100)) {
        const plate = stats[entry.id];
        if (plate === undefined) continue;
        totals.fire += plate.fire;
        totals.trophy += plate.trophy;
        totals.downloads += plate.downloads;
      }
    }
    const activity = webStore.accountActivity(target.id);

    const sinceMs = account === null ? null : new Date(account.createdAt).getTime();
    const sinceText =
      account !== null && !Number.isNaN(sinceMs) ? `<t:${Math.floor(sinceMs / 1000)}:D>` : 'an unknown date';

    const codeList = authored.slice(0, 10).map((entry) => `\`${entry.id}\``).join(', ');
    const platesValue =
      authored.length === 0
        ? 'None yet'
        : `${authored.length} — ${codeList}${authored.length > 10 ? ` … and ${authored.length - 10} more` : ''}`;

    const embed = new EmbedBuilder()
      .setColor(account === null ? COLORS.pending : COLORS.approved)
      .setTitle(`${target.username} — community site`)
      .setDescription(
        totalAccounts === 1 ? 'The site has **1** account.' : `The site has **${totalAccounts}** accounts.`
      )
      .addFields(
        account === null
          ? {
              name: 'Account',
              value: 'None yet — sign in with Discord on the Community page to make one.',
            }
          : {
              name: 'Account',
              value: `Since ${sinceText}${account.role === 'admin' ? ' · **admin**' : ''}`,
            },
        { name: 'Plates published', value: platesValue },
        {
          name: 'On their plates',
          value: `Fires: ${totals.fire} · Trophies: ${totals.trophy} · Downloads: ${totals.downloads}`,
        },
        {
          name: 'Site activity',
          value:
            `Trophies given: ${activity.trophiesGiven} · Comments: ` +
            `${activity.plateComments + activity.profileComments}` +
            ` (${activity.plateComments} on plates, ${activity.profileComments} on profiles)`,
        }
      );

    await interaction.editReply({ embeds: [embed] });
  }

  /**
   * Downloads one entry's thumbnail (its raw URL), or null when the entry
   * carries none or the download fails — a missing preview must never eat
   * the reply that carries the plate itself.
   *
   * @param {object} entry catalog index entry
   * @returns {Promise<Buffer | null>}
   */
  async function downloadEntryPreview(entry) {
    if (typeof entry?.thumbnail !== 'string' || entry.thumbnail === '') return null;
    try {
      const response = await fetch(entry.thumbnail);
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      console.warn(`[bot] Could not download ${entry.thumbnail} (HTTP ${response.status}).`);
    } catch (error) {
      console.warn(`[bot] Could not download ${entry.thumbnail} (${error.message}).`);
    }
    return null;
  }

  /** Resolves a message's member even when the payload is partial/missing. */
  async function resolveMember(message) {
    let member = message.member;
    if (member === null || member.partial) {
      member = await message.guild?.members.fetch(message.author.id).catch(() => null);
    }
    return member;
  }

  /**
   * `!plate <ID>` — a curator asks the bot for a PUBLISHED plate; the bot
   * downloads it from the catalog and serves it back: the .buildplate file
   * as an attachment, everything known about the plate in an embed, the
   * preview rendered INSIDE the embed (attachment://preview.png — same
   * single-picture binding the review embeds use).
   *
   * @param {import('discord.js').Message} message the command message
   * @param {string | null} id normalized community ID, or null (usage reply)
   */
  async function servePlateCommand(message, id) {
    if (id === null) {
      await message.reply(REPLY_PLATE_USAGE);
      return;
    }

    // The same single role gate as the review buttons.
    const member = await resolveMember(message);
    if (!hasCuratorRole(member, config.allowedRoleId)) {
      console.warn(
        `[bot] Serve command refused for user ${message.author.id}: expected role ` +
          `${config.allowedRoleId}, member roles [${memberRoleIds(member) || 'none'}].`
      );
      await message.reply(REPLY_SERVE_NO_ROLE);
      return;
    }

    let entry;
    try {
      entry = await storage.findEntryById(id);
    } catch (error) {
      console.error('[bot] The catalog read for `!plate` failed:', error);
      await message.reply(`Could not read the catalog (GitHub error). Try again in a moment.`);
      return;
    }
    if (entry === null) {
      await message.reply(buildNotFoundReply(id));
      return;
    }

    // The plate file itself — the whole point of the command. A failed
    // download is reported instead of silently serving half a reply.
    let plateBuffer = null;
    let plateStatus = 0;
    try {
      const response = await fetch(entry.file);
      plateStatus = response.status;
      if (response.ok) plateBuffer = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      console.warn(`[bot] Could not download ${entry.file} (${error.message}).`);
    }
    if (plateBuffer === null) {
      await message.reply(`Could not download ${id} from the catalog (HTTP ${plateStatus}). Try again in a moment.`);
      return;
    }

    const previewBuffer = await downloadEntryPreview(entry);
    const payload = plateReplyPayload(entry, config.siteBase, previewBuffer);
    await message.reply({
      embeds: payload.embeds,
      files: [new AttachmentBuilder(plateBuffer).setName(`${id}.buildplate`), ...payload.files],
    });
  }

  // ------------------------------------------------------- /buildplate

  /**
   * `/buildplate code:<XXX-XXX>` — open to EVERYONE (the catalog is public
   * data). The reply is the plate's embed plus the button row; the only
   * curator gate in this flow is the Remove button below it.
   *
   * @param {import('discord.js').ChatInputCommandInteraction} interaction
   */
  async function handleBuildplateCommand(interaction) {
    const id = normalizeId(interaction.options.getString('code', true));
    if (id === null) {
      await interaction.reply({ content: REPLY_SLASH_BAD_CODE, ephemeral: true });
      return;
    }
    await interaction.deferReply(); // the catalog read + preview download can exceed the ack window

    let entry = null;
    try {
      entry = await storage.findEntryById(id);
    } catch (error) {
      console.error('[bot] The catalog read for /buildplate failed:', error);
      await interaction.editReply('Could not read the catalog (GitHub error). Try again in a moment.');
      return;
    }
    if (entry === null) {
      await interaction.editReply(buildNotFoundReply(id));
      return;
    }

    const previewBuffer = await downloadEntryPreview(entry);
    const payload = plateReplyPayload(entry, config.siteBase, previewBuffer);
    await interaction.editReply({ ...payload, components: [plateButtons(id, config.siteBase)] });
  }

  /**
   * The Get-file button under a /buildplate reply: the .buildplate served
   * ephemerally (only the clicker sees it — the file never spams the
   * channel). The embed and its preview stay on the /buildplate message
   * itself — re-sending them here just duplicated the picture that is
   * already one scroll up, so the reply is the file and nothing else.
   *
   * @param {import('discord.js').ButtonInteraction} interaction
   * @param {string} id normalized community ID
   */
  async function handleServeButton(interaction, id) {
    await interaction.deferReply({ ephemeral: true });

    let entry = null;
    try {
      entry = await storage.findEntryById(id);
    } catch (error) {
      console.error('[bot] The catalog read for the file button failed:', error);
      await interaction.editReply('Could not read the catalog (GitHub error). Try again in a moment.');
      return;
    }
    if (entry === null) {
      await interaction.editReply(buildNotFoundReply(id));
      return;
    }

    let plateBuffer = null;
    let plateStatus = 0;
    try {
      const response = await fetch(entry.file);
      plateStatus = response.status;
      if (response.ok) plateBuffer = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      console.warn(`[bot] Could not download ${entry.file} (${error.message}).`);
    }
    if (plateBuffer === null) {
      await interaction.editReply(`Could not download ${id} from the catalog (HTTP ${plateStatus}). Try again in a moment.`);
      return;
    }

    await interaction.editReply({
      content: buildServeFileText(id),
      files: [new AttachmentBuilder(plateBuffer).setName(`${id}.buildplate`)],
    });
  }

  /**
   * The Remove buildplate button — the same curator role as the review
   * buttons. Curators get an explicit confirm/cancel pair first; a removal
   * is never one stray tap away.
   *
   * @param {import('discord.js').ButtonInteraction} interaction
   * @param {string} id normalized community ID
   */
  async function handleRemoveButton(interaction, id) {
    if (!hasCuratorRole(interaction.member, config.allowedRoleId)) {
      console.warn(
        `[bot] Remove refused for user ${interaction.user.id}: expected role ` +
          `${config.allowedRoleId}, member roles [${memberRoleIds(interaction.member) || 'none'}].`
      );
      await interaction.reply({ content: REPLY_REMOVE_NO_ROLE, ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: true });

    let entry = null;
    try {
      entry = await storage.findEntryById(id);
    } catch (error) {
      console.error('[bot] The catalog read before removing failed:', error);
      await interaction.editReply('Could not read the catalog (GitHub error). Try again in a moment.');
      return;
    }
    if (entry === null) {
      await interaction.editReply(buildNotFoundReply(id));
      return;
    }

    const name = typeof entry.name === 'string' && entry.name ? entry.name : id;
    await interaction.editReply({
      content: buildRemoveConfirmText(name, id),
      components: [removeConfirmButtons(id, interaction.message.id)],
    });
  }

  /**
   * Confirm removal — three GitHub commits (file, thumbnail, index entry)
   * take seconds, so the confirmation flips to a working note FIRST —
   * "Removing…" with the buttons grayed out — before the first GitHub
   * call leaves (a silent deferUpdate looks like a dead button and people
   * click twice). On success the plate's /buildplate message in the channel
   * is marked Removed (red embed, no buttons); on failure the buttons on
   * the confirmation's source message stay live for a retry.
   *
   * @param {import('discord.js').ButtonInteraction} interaction
   * @param {string} messageId id of the /buildplate reply being removed
   * @param {string} id normalized community ID
   */
  async function handleRemoveConfirm(interaction, messageId, id) {
    // The confirmation is ephemeral (only its curator sees it), but the
    // customId is still just a click — the same role gate as everywhere.
    if (!hasCuratorRole(interaction.member, config.allowedRoleId)) {
      await interaction.reply({ content: REPLY_REMOVE_NO_ROLE, ephemeral: true });
      return;
    }
    await interaction.update({
      content: buildRemovingText(id),
      components: [removeConfirmButtons(id, messageId, true)],
    });

    try {
      await storage.remove(id);
    } catch (error) {
      console.error('[bot] The catalog removal failed:', error);
      await interaction.editReply({
        content: `Removing ${id} failed — ${error instanceof Error ? error.message : String(error)}. Nothing else was touched; try again.`,
        components: [],
      });
      return;
    }

    // Mark the plate's public message Removed: red embed, a Removed footer,
    // no buttons. The attachment://preview.png binding only holds while an
    // upload rides along, so the image swaps to the upload's CDN URL and
    // the body upload drops — the picture stays inside the embed, once.
    try {
      const original = await interaction.channel?.messages.fetch(messageId).catch(() => null);
      if (original !== null && original.embeds.length > 0) {
        const embed = EmbedBuilder.from(original.embeds[0])
          .setColor(COLORS.rejected)
          .setFooter({ text: `Removed from the catalog — ${id}` });
        const uploaded = [...(original.attachments?.values() ?? [])].find((file) => file.name === 'preview.png');
        if (uploaded !== undefined) embed.setImage(uploaded.url);
        await original.edit({ embeds: [embed], components: [], attachments: [] });
      }
    } catch (error) {
      console.warn(`[bot] Could not mark the ${id} message as removed (${error.message}).`);
    }

    await interaction.editReply({ content: `Removed ${id} from the catalog.`, components: [] });
  }

  /** Cancel button of the removal confirmation — nothing was touched. */
  async function handleRemoveCancel(interaction) {
    await interaction.update({ content: REPLY_REMOVE_CANCELLED, components: [] });
  }

  /** The one text channel both the review posts and the comment log go to. */
  async function privateChannel() {
    const channel = await client.channels.fetch(config.privateChannelId);
    if (channel === null || !channel.isTextBased()) {
      console.error('[bot] PRIVATE_CHANNEL_ID is not a text channel — cannot post the review.');
      return null;
    }
    return channel;
  }

  /**
   * The shared submission pipeline — ONE flow behind BOTH intakes: the
   * Discord channel and the website's upload button (src/api.js). Validation,
   * duplicate prevention and the review post are byte-for-byte the same
   * everywhere; only the feedback differs (a message reply vs. an HTTP
   * response). `author` is {name, discordId, avatarUrl}; `source` adds a
   * "via website" marker to the review embed footer.
   *
   * Returns a structured result the caller renders:
   *   {status: 'awaiting', name}
   *   {status: 'too-big'}
   *   {status: 'invalid', message}
   *   {status: 'duplicate-pending'}
   *   {status: 'duplicate', name, id, url}
   *   {status: 'channel-error'}
   */
  async function submitForReview(buffer, author, source = 'discord') {
    // The fileName is validatePlate's NAME fallback for plates whose
    // metadata carries none — the author's display name reads infinitely
    // better than the old raw Discord id (which then overflowed cards).
    const validation = await validatePlate(buffer, {
      fileName: `${author.name}.buildplate`,
      maxBytes: config.maxFileBytes,
    });
    if (!validation.ok) {
      return validation.code === PlateRejectReason.TOO_LARGE
        ? { status: 'too-big' }
        : { status: 'invalid', message: validation.message };
    }

    // Duplicate prevention (shared spec: identity is the CONTENT, never
    // the file name): one fingerprint of the submitted bytes, checked
    // against the submissions awaiting review and the published catalog.
    // A byte-identical plate never reaches review twice.
    const contentSha = sha256Hex(buffer);
    for (const awaiting of pending.values()) {
      if (awaiting.contentSha === contentSha) {
        return { status: 'duplicate-pending' };
      }
    }
    // A failing catalog read must never eat a valid submission: the
    // duplicate check degrades to a warning and the plate still goes to
    // review (approving talks to the same GitHub anyway).
    let duplicate = null;
    try {
      duplicate = await storage.findDuplicate(contentSha, buffer.length);
    } catch (error) {
      console.warn(`[bot] Duplicate check failed, continuing without it (${error.message}).`);
    }
    if (duplicate !== null) {
      return { status: 'duplicate', name: duplicate.name, id: duplicate.id, url: `${config.siteBase}community.html#${duplicate.id}` };
    }

    const channel = await privateChannel();
    if (channel === null) {
      return { status: 'channel-error' };
    }

    const meta = {
      name: validation.name,
      type: validation.metadata.type,
      description: validation.metadata.description,
      tags: validation.metadata.tags,
      price: validation.metadata.price,
    };

    // The preview upload the embed references (attachment://preview.png
    // in reviewEmbed) — one upload, one picture, inside the embed.
    const files =
      validation.preview === null ? [] : [new AttachmentBuilder(validation.preview).setName('preview.png')];
    const review = await channel.send({
      embeds: [
        reviewEmbed({
          name: validation.name,
          meta,
          authorId: author.discordId,
          authorName: author.name,
          sizeBytes: validation.sizeBytes,
          preview: validation.preview,
          via: source === 'web' ? 'website' : null,
        }),
      ],
      components: [reviewButtons()],
      files,
    });

    pending.set(review.id, {
      plateBuffer: buffer,
      preview: validation.preview,
      contentSha,
      meta,
      authorId: author.discordId,
      author,
    });
    return { status: 'awaiting', name: validation.name };
  }

  /**
   * The WEBSITE publish pipeline — post-moderation by design: a logged-in
   * user's plate goes live IMMEDIATELY (reports can pull it later, from the
   * review channel or the admin panel). Same validation and duplicate
   * prevention as the Discord flow; no review post, no pending entry.
   */
  async function publishDirect(buffer, author) {
    // Same name fallback as the Discord intake — the display name, never
    // the raw Discord id (a metadata-less plate would otherwise publish
    // titled "779242486186246155").
    const validation = await validatePlate(buffer, {
      fileName: `${author.name}.buildplate`,
      maxBytes: config.maxFileBytes,
    });
    if (!validation.ok) {
      return validation.code === PlateRejectReason.TOO_LARGE
        ? { status: 'too-big' }
        : { status: 'invalid', message: validation.message };
    }
    const contentSha = sha256Hex(buffer);
    let duplicate = null;
    try {
      duplicate = await storage.findDuplicate(contentSha, buffer.length);
    } catch (error) {
      console.warn(`[bot] Duplicate check failed, continuing without it (${error.message}).`);
    }
    if (duplicate !== null) {
      return { status: 'duplicate', name: duplicate.name, id: duplicate.id, url: `${config.siteBase}community.html#${duplicate.id}` };
    }

    const id = generateUniqueId(await storage.listUsedIds());
    const plateBuffer = await injectAuthor(buffer, author);
    await storage.publish({
      id,
      plateBuffer,
      previewBuffer: validation.preview,
      meta: {
        name: validation.name,
        type: validation.metadata.type,
        description: validation.metadata.description,
        tags: validation.metadata.tags,
        price: validation.metadata.price,
      },
      author,
      sourceSha256: contentSha,
    });
    const url = `${config.siteBase}community.html#${id}`;
    dmAuthor(author.discordId, `Your buildplate "${validation.name}" is live in the community catalog: ${url}`).catch(() => {});
    return { status: 'published', id, url, name: validation.name };
  }

  /**
   * Posts one website report into the private review channel — the
   * post-moderation queue. Curators decide from the buttons (Dismiss /
   * Remove plate / Restrict the uploader).
   */
  async function postReportForReview(report) {
    const channel = await privateChannel();
    if (channel === null) return;
    let entry = null;
    try {
      entry = await storage.findEntryById(report.plateId);
    } catch {
      entry = null;
    }
    const embed = new EmbedBuilder()
      .setColor(COLORS.pending)
      .setTitle(`Report: ${report.plateId}`)
      .setDescription(report.reason ?? 'No reason given.')
      .setFooter({ text: `Report #${report.id} · from the website · reported by <@${report.reporterId}>` });
    if (entry !== null) {
      embed.addFields(
        { name: 'Plate', value: `${entry.name ?? report.plateId} · by <@${entry.author?.discordId ?? '?'}>` }
      );
    }
    await channel.send({
      embeds: [embed],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`${REPORT_DISMISS_PREFIX}${report.id}`).setLabel('Dismiss').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`${REPORT_REMOVE_PREFIX}${report.id}`).setLabel('Remove plate').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`${REPORT_RESTRICT_PREFIX}${report.id}`).setLabel('Remove + restrict uploader').setStyle(ButtonStyle.Danger)
        ),
      ],
    });
  }

  /** Resolves a report the curators' way and acts on it. */
  async function handleReportButton(interaction, reportId, action) {
    if (!hasCuratorRole(interaction.member, config.allowedRoleId) && interaction.user.id !== OWNER_DISCORD_ID) {
      await interaction.reply({ content: 'Only curators resolve reports.', ephemeral: true });
      return;
    }
    const report = webStore.getReport(reportId);
    if (report === null || report.status !== 'open') {
      await interaction.reply({ content: `Report #${reportId} is already resolved.`, ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    let note = `Report #${reportId} dismissed.`;
    if (action !== 'dismiss') {
      try {
        await storage.remove(report.plateId);
        note = `Removed ${report.plateId} from the catalog.`;
      } catch (error) {
        console.error('[bot] The report removal failed:', error);
        await interaction.editReply(`Removing ${report.plateId} failed — ${error.message}.`);
        return;
      }
      if (action === 'restrict') {
        let entry = null;
        try {
          entry = await storage.findEntryById(report.plateId);
        } catch {
          entry = null;
        }
        const uploaderId = entry?.author?.discordId ?? null;
        if (uploaderId !== null) {
          webStore.setRestrictions(uploaderId, { upload: true });
          note += ` Uploader <@${uploaderId}> can no longer publish.`;
        }
      }
    }
    webStore.resolveReport(reportId, action === 'dismiss' ? 'dismissed' : 'removed', interaction.user.id);
    await interaction.editReply(note);
  }

  /** /restrict — moderation from Discord, curator-gated (owner passes too). */
  async function handleRestrictCommand(interaction) {
    if (!hasCuratorRole(interaction.member, config.allowedRoleId) && interaction.user.id !== OWNER_DISCORD_ID) {
      await interaction.reply({ content: 'Only curators restrict accounts.', ephemeral: true });
      return;
    }
    const targetUser = interaction.options.getUser('user', true);
    const type = interaction.options.getString('type', true);
    if (targetUser.bot) {
      await interaction.reply({ content: 'That is a bot, not an account.', ephemeral: true });
      return;
    }
    webStore.ensureUser(targetUser.id, OWNER_DISCORD_ID);
    const user =
      type === 'none'
        ? webStore.setRestrictions(targetUser.id, {})
        : webStore.setRestrictions(targetUser.id, { [type]: true });
    const flags = Object.keys(user.restricted).join(', ');
    await interaction.reply(
      `<@${targetUser.id}> is now restricted: ${flags === '' ? 'nothing' : flags}.`
    );
  }

  client.on(Events.MessageCreate, async (message) => {
    try {
      if (message.author.bot) return;
      if (message.channelId !== config.publicChannelId && message.channelId !== config.privateChannelId) return;

      // `!plate <ID>` serves a published plate from the catalog — the one
      // text command the bot has, gated to the curator role, usable in both
      // channels it watches.
      const command = parsePlateCommand(message.content);
      if (command !== null) {
        await servePlateCommand(message, command.id);
        return;
      }

      // Everything else is intake — which lives only in the public channel.
      if (message.channelId !== config.publicChannelId) return;

      const attachment = findBuildplateAttachment(message);
      if (attachment === null) return; // Only .buildplate attachments trigger intake.

      // Submissions are open to EVERYONE — no role gate. Only the review
      // buttons (approve/reject) are gated to the curator role.
      const member = await resolveMember(message);

      if (attachment.size > config.maxFileBytes) {
        await message.reply(REPLY_TOO_BIG);
        return;
      }

      const response = await fetch(attachment.url);
      if (!response.ok) {
        await message.reply(`Could not download the attachment (HTTP ${response.status}). Please try again.`);
        return;
      }
      const buffer = Buffer.from(await response.arrayBuffer());

      const author = {
        name: member?.displayName ?? message.author.username,
        discordId: message.author.id,
        avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
      };

      // The shared pipeline (validation, duplicates, review post) — the very
      // same flow the website's upload button goes through, only the reply
      // texts differ.
      const result = await submitForReview(buffer, author, 'discord');
      if (result.status === 'awaiting') {
        await message.reply(`Awaiting approval… "${result.name}"`);
      } else if (result.status === 'too-big') {
        await message.reply(REPLY_TOO_BIG);
      } else if (result.status === 'invalid') {
        await message.reply(result.message);
      } else if (result.status === 'duplicate-pending') {
        await message.reply(REPLY_DUPLICATE_PENDING);
      } else if (result.status === 'duplicate') {
        await message.reply(buildDuplicateReply(result.name, result.id, config.siteBase));
      } // channel-error: already logged by the pipeline itself.
    } catch (error) {
      console.error('[bot] Failed to process a submission:', error);
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.inGuild() !== true) return;

      // --- /buildplate, /version and their buttons ----------------------
      if (interaction.isChatInputCommand() && interaction.commandName === SLASH_VERSION_NAME) {
        await handleVersionCommand(interaction);
        return;
      }
      if (interaction.isChatInputCommand() && interaction.commandName === SLASH_RESTRICT_NAME) {
        await handleRestrictCommand(interaction);
        return;
      }
      if (interaction.isChatInputCommand() && interaction.commandName === SLASH_BUILDPLATE_NAME) {
        await handleBuildplateCommand(interaction);
        return;
      }
      if (interaction.isChatInputCommand() && interaction.commandName === SLASH_STATS_NAME) {
        await handleStatsCommand(interaction);
        return;
      }
      if (interaction.isButton()) {
        // The report-resolution row under a website report post. Curator
        // gate inside the handler, like every destructive action.
        for (const [prefix, action] of [
          [REPORT_DISMISS_PREFIX, 'dismiss'],
          [REPORT_REMOVE_PREFIX, 'remove'],
          [REPORT_RESTRICT_PREFIX, 'restrict'],
        ]) {
          const reportParts = parsePrefixedId(interaction.customId, prefix);
          if (reportParts !== null && reportParts.length === 1 && /^\d+$/.test(reportParts[0])) {
            await handleReportButton(interaction, Number(reportParts[0]), action);
            return;
          }
        }
        // The Delete button of a PROFILE comment's moderation post.
        const pcommentParts = parsePrefixedId(interaction.customId, PROFILE_COMMENT_DELETE_PREFIX);
        if (pcommentParts !== null && pcommentParts.length === 1 && /^\d+$/.test(pcommentParts[0])) {
          await handleProfileCommentDelete(interaction, Number(pcommentParts[0]));
          return;
        }
        // The Delete button of a website-comment moderation post. Curator
        // gate inside the handler, like every destructive action.
        const commentParts = parsePrefixedId(interaction.customId, COMMENT_DELETE_PREFIX);
        if (commentParts !== null && commentParts.length === 1 && /^\d+$/.test(commentParts[0])) {
          await handleCommentDelete(interaction, Number(commentParts[0]));
          return;
        }
        // The confirm/cancel pair of a pending removal first — their
        // customIds never share a prefix with the plain row buttons
        // ("remove-confirm:" / "remove-cancel" vs "remove:"), but explicit
        // order keeps the routing readable.
        const confirmParts = parsePrefixedId(interaction.customId, REMOVE_CONFIRM_PREFIX);
        if (confirmParts !== null && confirmParts.length === 2) {
          await handleRemoveConfirm(interaction, confirmParts[0], confirmParts[1]);
          return;
        }
        if (interaction.customId === REMOVE_CANCEL_ID) {
          await handleRemoveCancel(interaction);
          return;
        }
        const removeParts = parsePrefixedId(interaction.customId, REMOVE_CUSTOM_ID_PREFIX);
        if (removeParts !== null && removeParts.length === 1) {
          await handleRemoveButton(interaction, removeParts[0]);
          return;
        }
        const serveParts = parsePrefixedId(interaction.customId, SERVE_CUSTOM_ID_PREFIX);
        if (serveParts !== null && serveParts.length === 1) {
          await handleServeButton(interaction, serveParts[0]);
          return;
        }
      }

      // --- Reject modal submit -------------------------------------------
      if (interaction.isModalSubmit() && interaction.customId.startsWith('reject:')) {
        const reviewMessageId = interaction.customId.slice('reject:'.length);
        const submission = pending.get(reviewMessageId);
        if (submission === undefined) {
          await interaction.reply({ content: 'This submission was already handled.', ephemeral: true });
          return;
        }
        pending.delete(reviewMessageId);

        const reason = interaction.fields.getTextInputValue('reason').trim();
        await editReview(interaction.message, COLORS.rejected, reason === '' ? 'Rejected' : `Rejected — ${reason}`);
        await interaction.reply({ content: 'Rejected.', ephemeral: true });
        if (reason !== '') {
          await dmAuthor(
            submission.authorId,
            `Your buildplate "${submission.meta.name}" was rejected.\nReason: ${reason}`
          );
        }
        return;
      }

      // --- Approve / Reject buttons --------------------------------------
      if (!interaction.isButton() || (interaction.customId !== 'approve' && interaction.customId !== 'reject')) {
        return;
      }

      // Buttons are gated to the curator role (the only role gate left —
      // submissions themselves are open to everyone).
      if (!hasCuratorRole(interaction.member, config.allowedRoleId)) {
        console.warn(
          `[bot] Curator check failed for user ${interaction.user.id}: expected role ` +
            `${config.allowedRoleId}, member roles [${memberRoleIds(interaction.member) || 'none'}] ` +
            '— check the ALLOWED_ROLE_ID environment variable.'
        );
        await interaction.reply({ content: REPLY_BUTTON_NO_ROLE, ephemeral: true });
        return;
      }

      const submission = pending.get(interaction.message.id);
      if (submission === undefined) {
        await interaction.reply({ content: 'This submission was already handled.', ephemeral: true });
        return;
      }

      if (interaction.customId === 'reject') {
        const modal = new ModalBuilder()
          .setCustomId(`reject:${interaction.message.id}`)
          .setTitle('Reject buildplate');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('reason')
              .setLabel('Rejection reason')
              .setStyle(TextInputStyle.Paragraph)
              .setRequired(false)
          )
        );
        await interaction.showModal(modal);
        return;
      }

      // --- Approve: the publish pipeline ----------------------------------
      // Instant visible feedback BEFORE the GitHub round trip: the curator
      // gets an ephemeral note, the buttons gray out, and the embed footer
      // flips to "Publishing…". Publishing (id minting plus up to three
      // commits through the Contents API) takes several seconds — without
      // this the button looks dead and people click it again.
      await interaction.reply({ content: REPLY_PUBLISHING, ephemeral: true });
      await editReview(interaction.message, COLORS.pending, FOOTER_PUBLISHING);
      try {
        const id = generateUniqueId(await storage.listUsedIds());
        const plateBuffer = await injectAuthor(submission.plateBuffer, submission.author);

        await storage.publish({
          id,
          plateBuffer,
          previewBuffer: submission.preview,
          meta: submission.meta,
          author: submission.author,
          // Recorded so the exact same upload is recognized as a duplicate
          // later (storage hashes the injected bytes itself).
          sourceSha256: submission.contentSha,
        });

        pending.delete(interaction.message.id);
        await editReview(interaction.message, COLORS.approved, `Approved — ${id}`);
        await interaction.editReply({ content: `Approved — ${id}` });
        await dmAuthor(submission.authorId, buildApprovalDm(submission.meta.name, id, config.siteBase));
      } catch (error) {
        console.error('[bot] The publish pipeline failed:', error);
        // The submission stays pending and the buttons go back live, so the
        // curator can retry Approve once the cause is fixed (a failed run
        // may have left stray files behind — listUsedIds scans those too,
        // so the retry mints a fresh id and never reuses one).
        await editReview(
          interaction.message,
          COLORS.failed,
          `Publish failed — ${error instanceof Error ? error.message : String(error)}`,
          { components: [reviewButtons()] }
        );
        await interaction.editReply({ content: 'Publish failed — the buttons were re-enabled for a retry.' });
      }
    } catch (error) {
      console.error('[bot] Failed to handle an interaction:', error);
    }
  });

  await client.login(config.discordToken);
  return client;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  startBot().catch((error) => {
    console.error(`[bot] ${error.message}`);
    process.exit(1);
  });
}
