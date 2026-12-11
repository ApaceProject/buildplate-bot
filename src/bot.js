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
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';

import { loadConfig } from './config.js';
import { sha256Hex } from './hash.js';
import { generateUniqueId } from './id.js';
import { validatePlate, injectAuthor } from './plate.js';
import { createStorage } from './storage.js';

/** Exact reply for oversized submissions (fixed by the spec; limit: 1 MiB). */
export const REPLY_TOO_BIG = 'File too big (max 1 MB).';
/** Ephemeral refusal for non-curators clicking the review buttons. */
export const REPLY_BUTTON_NO_ROLE = 'Only curators can review buildplates.';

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

  function reviewEmbed({ name, meta, authorId, authorName, sizeBytes, preview }) {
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
      .setFooter({ text: `Submitted by ${authorName} — pending review` });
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

  client.once(Events.ClientReady, (ready) => {
    console.log(`[bot] Logged in as ${ready.user.tag} (catalog repo ${storage.repo}, branch ${storage.branch}).`);
    console.log(`[bot] Watching intake channel ${config.publicChannelId}; review channel ${config.privateChannelId} (curator role ${config.allowedRoleId}).`);
  });

  client.on(Events.MessageCreate, async (message) => {
    try {
      if (message.author.bot) return;
      if (message.channelId !== config.publicChannelId) return;

      const attachment = findBuildplateAttachment(message);
      if (attachment === null) return; // Only .buildplate attachments trigger intake.

      // Submissions are open to EVERYONE — no role gate. Only the review
      // buttons (approve/reject) are gated to the curator role.
      let member = message.member;
      if (member === null || member.partial) {
        member = await message.guild?.members.fetch(message.author.id).catch(() => null);
      }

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

      const validation = await validatePlate(buffer, {
        fileName: attachment.name,
        maxBytes: config.maxFileBytes,
      });
      if (!validation.ok) {
        await message.reply(validation.message);
        return;
      }

      // Duplicate prevention (shared spec: identity is the CONTENT, never
      // the file name): one fingerprint of the submitted bytes, checked
      // against the submissions awaiting review and the published catalog.
      // A byte-identical plate never reaches review twice.
      const contentSha = sha256Hex(buffer);
      for (const awaiting of pending.values()) {
        if (awaiting.contentSha === contentSha) {
          await message.reply(REPLY_DUPLICATE_PENDING);
          return;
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
        await message.reply(buildDuplicateReply(duplicate.name, duplicate.id, config.siteBase));
        return;
      }

      await message.reply(`Awaiting approval… "${validation.name}"`);

      const authorName = member?.displayName ?? message.author.username;
      const author = {
        name: authorName,
        discordId: message.author.id,
        avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
      };
      const meta = {
        name: validation.name,
        type: validation.metadata.type,
        description: validation.metadata.description,
        tags: validation.metadata.tags,
        price: validation.metadata.price,
      };

      const privateChannel = await client.channels.fetch(config.privateChannelId);
      if (privateChannel === null || !privateChannel.isTextBased()) {
        console.error('[bot] PRIVATE_CHANNEL_ID is not a text channel — cannot post the review.');
        return;
      }

      // The preview upload the embed references (attachment://preview.png
      // in reviewEmbed) — one upload, one picture, inside the embed.
      const files =
        validation.preview === null ? [] : [new AttachmentBuilder(validation.preview).setName('preview.png')];
      const review = await privateChannel.send({
        embeds: [
          reviewEmbed({
            name: validation.name,
            meta,
            authorId: message.author.id,
            authorName,
            sizeBytes: validation.sizeBytes,
            preview: validation.preview,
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
        authorId: message.author.id,
        author,
      });
    } catch (error) {
      console.error('[bot] Failed to process a submission:', error);
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.inGuild() !== true) return;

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
