// Tests for the bot's exact user-facing texts and pure helpers (shared spec,
// section 6). No Discord connection is made: importing the module does not
// start the client (it is guarded to `node src/bot.js`).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REPLY_TOO_BIG,
  REPLY_BUTTON_NO_ROLE,
  REPLY_DUPLICATE_PENDING,
  PLATE_COMMAND,
  REPLY_PLATE_USAGE,
  REPLY_SERVE_NO_ROLE,
  REPLY_REMOVE_NO_ROLE,
  REPLY_REMOVE_CANCELLED,
  REPLY_SLASH_BAD_CODE,
  SERVE_CUSTOM_ID_PREFIX,
  REMOVE_CUSTOM_ID_PREFIX,
  REMOVE_CONFIRM_PREFIX,
  REMOVE_CANCEL_ID,
  SLASH_COMMANDS,
  buildApprovalDm,
  buildDuplicateReply,
  buildNotFoundReply,
  buildRemoveConfirmText,
  buildServeFileText,
  buildRemovingText,
  parseCommitPayload,
  buildVersionText,
  parsePlateCommand,
  parsePrefixedId,
  plateButtons,
  plateReplyPayload,
  plateServeEmbed,
  removeConfirmButtons,
  formatBytes,
  hasCuratorRole,
  memberRoleIds,
} from '../src/bot.js';
import { Collection, GuildMemberRoleManager } from 'discord.js';
import { siteBaseForBranch } from '../src/config.js';

test('the size-limit reply is exactly the spec text', () => {
  assert.equal(REPLY_TOO_BIG, 'File too big (max 1 MB).');
});

test('the review-button refusal is the only role gate left (submissions are open)', () => {
  assert.match(REPLY_BUTTON_NO_ROLE, /only curators/i);
});

test('buildApprovalDm matches the spec DM exactly (dev branch)', () => {
  assert.equal(
    buildApprovalDm('The Ruined Shrine', '1BF-1H9', siteBaseForBranch('dev')),
    'Your buildplate "The Ruined Shrine" was approved! https://apaceproject.github.io/dev/community.html#1BF-1H9'
  );
});

test('buildApprovalDm links the site root for the main branch', () => {
  assert.equal(
    buildApprovalDm('The Ruined Shrine', '1BF-1H9', siteBaseForBranch('main')),
    'Your buildplate "The Ruined Shrine" was approved! https://apaceproject.github.io/community.html#1BF-1H9'
  );
});

test('buildApprovalDm adds the missing trailing slash of the site base', () => {
  assert.equal(
    buildApprovalDm('X', 'AAA-111', 'https://example.org/dev'),
    'Your buildplate "X" was approved! https://example.org/dev/community.html#AAA-111'
  );
});

test('buildDuplicateReply links the existing catalog entry (dev branch)', () => {
  assert.equal(
    buildDuplicateReply('Desert Dirt House', 'DLY-0BN', siteBaseForBranch('dev')),
    'That buildplate already exists in the catalog — "Desert Dirt House": https://apaceproject.github.io/dev/community.html#DLY-0BN'
  );
});

test('buildDuplicateReply links the site root for the main branch', () => {
  assert.equal(
    buildDuplicateReply('X', 'AAA-111', siteBaseForBranch('main')),
    'That buildplate already exists in the catalog — "X": https://apaceproject.github.io/community.html#AAA-111'
  );
});

test('buildDuplicateReply adds the missing trailing slash of the site base', () => {
  assert.equal(
    buildDuplicateReply('X', 'AAA-111', 'https://example.org/dev'),
    'That buildplate already exists in the catalog — "X": https://example.org/dev/community.html#AAA-111'
  );
});

test('the pending-twin reply says no new review was posted', () => {
  assert.match(REPLY_DUPLICATE_PENDING, /already awaiting review/i);
  assert.match(REPLY_DUPLICATE_PENDING, /no new review/i);
});

test('formatBytes renders human-readable sizes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(874123), '853.6 KB');
  assert.equal(formatBytes(1048576), '1.00 MB');
});

test('hasCuratorRole handles cached members, API members and nulls', () => {
  // Cached GuildMember: roles is a Collection-like with has().
  const member = { roles: { has: (id) => id === '42' } };
  assert.equal(hasCuratorRole(member, '42'), true);
  assert.equal(hasCuratorRole(member, '99'), false);
  // Raw API member: roles is an array of ids.
  assert.equal(hasCuratorRole({ roles: ['42', '7'] }, '42'), true);
  assert.equal(hasCuratorRole({ roles: ['7'] }, '42'), false);
  // Degenerate inputs never throw.
  assert.equal(hasCuratorRole(null, '42'), false);
  assert.equal(hasCuratorRole({}, '42'), false);
  assert.equal(hasCuratorRole({ roles: null }, '42'), false);
});

test('hasCuratorRole accepts a real GuildMember (GuildMemberRoleManager, roles.cache)', () => {
  // Regression guard: GuildMemberRoleManager has NO has() — the id
  // Collection lives on .cache. Checking roles.has() first used to make
  // EVERY curator click fail with REPLY_BUTTON_NO_ROLE.
  assert.equal(typeof GuildMemberRoleManager.prototype.has, 'undefined');

  const manager = { cache: new Collection([['42', { id: '42' }]]) };
  assert.equal(hasCuratorRole({ roles: manager }, '42'), true);
  assert.equal(hasCuratorRole({ roles: manager }, '99'), false);
  // The exact manager shape with an empty cache (member with no roles).
  assert.equal(hasCuratorRole({ roles: { cache: new Collection() } }, '42'), false);
});

test('memberRoleIds lists ids for the diagnostic log line', () => {
  const manager = { cache: new Collection([
    ['42', { id: '42' }],
    ['7', { id: '7' }],
  ]) };
  assert.equal(memberRoleIds({ roles: manager }), '42, 7');
  assert.equal(memberRoleIds({ roles: ['42', '7'] }), '42, 7');
  assert.equal(memberRoleIds(null), '');
  assert.equal(memberRoleIds({ roles: { cache: new Collection() } }), '');
});

// ------------------------------------------------- the !plate <ID> command

test('parsePlateCommand recognizes every ID display form', () => {
  assert.deepEqual(parsePlateCommand('!plate DLY-0BN'), { id: 'DLY-0BN' });
  assert.deepEqual(parsePlateCommand('!PLATE dly0bn'), { id: 'DLY-0BN' });
  assert.deepEqual(parsePlateCommand('  !plate 1bf1h9  '), { id: '1BF-1H9' });
  assert.deepEqual(parsePlateCommand('!plate dly 0bn'), { id: null }); // three words — usage error
});

test('parsePlateCommand answers malformed commands with a usage error, not silence', () => {
  // The command, but the argument is missing/malformed: { id: null } — the
  // curator must see the usage reply, not a silent no-op.
  assert.deepEqual(parsePlateCommand('!plate'), { id: null });
  assert.deepEqual(parsePlateCommand('!plate xyz'), { id: null });
  assert.deepEqual(parsePlateCommand('!plate DLY-0BN extra'), { id: null });
});

test('parsePlateCommand ignores everything that is not the command', () => {
  assert.equal(parsePlateCommand('Check out my plate DLY-0BN'), null);
  assert.equal(parsePlateCommand('plate DLY-0BN'), null); // no ! prefix
  assert.equal(parsePlateCommand('!plates DLY-0BN'), null); // different command
  assert.equal(parsePlateCommand(''), null);
  assert.equal(parsePlateCommand(undefined), null);
  assert.equal(parsePlateCommand(null), null);
});

test('the serve replies say what they are', () => {
  assert.equal(PLATE_COMMAND, '!plate');
  assert.match(REPLY_PLATE_USAGE, /^Usage: !plate <ID>/);
  assert.match(REPLY_PLATE_USAGE, /curators only/i);
  assert.match(REPLY_SERVE_NO_ROLE, /only curators/i);
  assert.equal(
    buildNotFoundReply('DLY-0BN'),
    'No buildplate DLY-0BN in the catalog — the code may be mistyped, or the plate was never approved.'
  );
});

test('plateServeEmbed carries the plate, its code and the site link', () => {
  const entry = {
    id: 'DLY-0BN',
    name: 'Desert Dirt House',
    type: 'buildplate',
    description: 'A cozy dirt house in the desert.',
    tags: ['desert', 'starter'],
    price: 60,
    author: { name: 'KotPasztet', discordId: '123456789', avatarUrl: 'https://cdn/x.png' },
    sizeBytes: 874123,
    approvedAt: '2026-12-10T08:00:00.000Z',
  };
  const embed = plateServeEmbed(entry, siteBaseForBranch('dev'), true).toJSON();

  assert.equal(embed.title, 'Desert Dirt House');
  assert.equal(embed.url, 'https://apaceproject.github.io/dev/community.html#DLY-0BN');
  assert.equal(embed.description, 'A cozy dirt house in the desert.');
  assert.equal(embed.image.url, 'attachment://preview.png');
  const fields = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
  assert.equal(fields.Type, 'buildplate');
  assert.equal(fields.Price, '60 rubies');
  assert.equal(fields['Community code'], '`DLY-0BN` — import it in the Apace panel');
  assert.equal(fields.Tags, 'desert, starter');
  assert.equal(fields.Author, '<@123456789>\nKotPasztet');
  assert.equal(embed.footer.text, 'From the community catalog · 853.6 KB · approved 2026-12-10');
});

test('plateServeEmbed degrades gracefully on missing fields', () => {
  const embed = plateServeEmbed({}, siteBaseForBranch('main'), false).toJSON();
  const fields = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
  assert.equal(embed.title, 'Unnamed buildplate');
  assert.equal(fields.Type, '—');
  assert.equal(fields.Price, 'Free');
  assert.equal(fields['Community code'], '`—` — import it in the Apace panel');
  assert.equal(fields.Author, 'Unknown author');
  assert.equal(embed.footer.text, 'From the community catalog');
  assert.equal(embed.image, undefined); // no preview upload -> no image
  assert.equal(embed.url, undefined); // no id -> no site link
});

// ----------------------------------------------- the /buildplate slash command

test('the slash commands are /buildplate (code option), /version, /stats (user option) and /restrict', () => {
  assert.equal(SLASH_COMMANDS.length, 4);
  const [buildplate, version, stats, restrict] = SLASH_COMMANDS.map((command) => command.toJSON());

  assert.equal(buildplate.name, 'buildplate');
  assert.equal(buildplate.description, 'Show a community buildplate from the catalog');
  assert.equal(buildplate.options.length, 1);
  assert.equal(buildplate.options[0].name, 'code');
  assert.equal(buildplate.options[0].required, true);

  assert.equal(version.name, 'version');
  assert.equal(version.description, 'Show which build of the bot is running');
  assert.deepEqual(version.options, []); // nothing to configure

  assert.equal(stats.name, 'stats');
  assert.equal(stats.options.length, 1);
  assert.equal(stats.options[0].name, 'user');
  assert.equal(stats.options[0].required, false); // yourself when left out

  assert.equal(restrict.name, 'restrict');
  assert.equal(restrict.options.length, 2);
  assert.equal(restrict.options[0].name, 'user');
  assert.equal(restrict.options[1].name, 'type');
  const choices = restrict.options[1].choices.map((choice) => choice.value);
  assert.deepEqual(choices, ['upload', 'comment', 'suspended', 'none']);
});

test('parseCommitPayload reads sha, message line, author and commit time', () => {
  const build = parseCommitPayload({
    sha: 'a3796ae123456789012345678901234567890123',
    commit: {
      message: 'fix(bot): Get file answers with the file alone\n\nlonger body',
      author: { name: 'KotPasztet' },
      committer: { date: '2026-12-13T15:04:05Z' },
    },
  });

  assert.equal(build.sha, 'a3796ae123456789012345678901234567890123');
  assert.equal(build.message, 'fix(bot): Get file answers with the file alone'); // first line only
  assert.equal(build.authorName, 'KotPasztet');
  assert.equal(build.committedAtMs, Date.parse('2026-12-13T15:04:05Z'));
});

test('parseCommitPayload degrades to null on unusable payloads', () => {
  assert.equal(parseCommitPayload(null), null);
  assert.equal(parseCommitPayload('nope'), null);
  assert.equal(parseCommitPayload({}), null); // no sha
  assert.equal(parseCommitPayload({ sha: 'abc' }), null); // no commit time
  assert.equal(
    parseCommitPayload({ sha: 'abc', commit: { committer: { date: 'garbage' } } }),
    null
  );
});

test('buildVersionText carries the short sha, the message and Discord timestamp tags', () => {
  const committedMs = Date.parse('2026-12-13T15:04:05Z');
  const startedMs = Date.parse('2026-12-13T16:00:00Z');
  const text = buildVersionText(
    { sha: 'a3796ae123456789012345678901234567890123', message: 'fix(bot): Get file answers with the file alone', authorName: 'KotPasztet', committedAtMs: committedMs },
    startedMs
  );

  assert.match(text, /Running commit `a3796ae1`/);
  assert.match(text, /— "fix\(bot\): Get file answers with the file alone"/);
  assert.match(text, /by KotPasztet/);
  assert.match(text, new RegExp(`committed <t:${Math.floor(committedMs / 1000)}:f> \\(<t:${Math.floor(committedMs / 1000)}:R>\\)`));
  assert.match(text, new RegExp(`Up since <t:${Math.floor(startedMs / 1000)}:f> \\(<t:${Math.floor(startedMs / 1000)}:R>\\)`));
});

test('buildVersionText says the build is unknown instead of guessing', () => {
  const text = buildVersionText(null, Date.parse('2026-12-13T16:00:00Z'));
  assert.match(text, /Unknown build/);
  assert.doesNotMatch(text, /Running commit/);
  assert.match(text, /Up since <t:\d+:f>/);
});

test('parsePrefixedId splits prefixed customIds and refuses everything else', () => {
  assert.deepEqual(parsePrefixedId('serve:DLY-0BN', SERVE_CUSTOM_ID_PREFIX), ['DLY-0BN']);
  assert.deepEqual(
    parsePrefixedId(`remove-confirm:111222333444555666:DLY-0BN`, REMOVE_CONFIRM_PREFIX),
    ['111222333444555666', 'DLY-0BN']
  );
  assert.equal(parsePrefixedId(`remove:DLY-0BN`, SERVE_CUSTOM_ID_PREFIX), null); // wrong prefix
  assert.equal(parsePrefixedId(`serve:`, SERVE_CUSTOM_ID_PREFIX), null); // empty payload
  assert.equal(parsePrefixedId(undefined, SERVE_CUSTOM_ID_PREFIX), null);
  assert.equal(parsePrefixedId(null, SERVE_CUSTOM_ID_PREFIX), null);
});

test('the customId prefixes never collide (confirm/cancel vs the plain remove)', () => {
  assert.ok(!`${REMOVE_CONFIRM_PREFIX}1:2`.startsWith(REMOVE_CUSTOM_ID_PREFIX));
  assert.ok(!REMOVE_CANCEL_ID.startsWith(REMOVE_CUSTOM_ID_PREFIX));
});

test('plateButtons builds the /buildplate row: site link, file, remove', () => {
  const row = plateButtons('DLY-0BN', siteBaseForBranch('dev')).toJSON();
  const [link, file, remove] = row.components;

  assert.equal(link.style, 5); // Link
  assert.equal(link.label, 'Open on the site');
  assert.equal(link.url, 'https://apaceproject.github.io/dev/community.html#DLY-0BN');
  assert.equal(file.style, 1); // Primary
  assert.equal(file.label, 'Get file');
  assert.equal(file.custom_id, 'serve:DLY-0BN');
  assert.equal(remove.style, 4); // Danger
  assert.equal(remove.label, 'Remove buildplate');
  assert.equal(remove.custom_id, 'remove:DLY-0BN');
});

test('plateButtons links the site root for the main branch', () => {
  const [link] = plateButtons('AAA-111', siteBaseForBranch('main')).toJSON().components;
  assert.equal(link.url, 'https://apaceproject.github.io/community.html#AAA-111');
});

test('removeConfirmButtons carries the plate ID and the source message id', () => {
  const row = removeConfirmButtons('DLY-0BN', '111222333444555666').toJSON();
  const [confirm, cancel] = row.components;

  assert.equal(confirm.style, 4); // Danger
  assert.equal(confirm.label, 'Confirm removal');
  assert.equal(confirm.custom_id, 'remove-confirm:111222333444555666:DLY-0BN');
  assert.equal(cancel.style, 2); // Secondary
  assert.equal(cancel.label, 'Cancel');
  assert.equal(cancel.custom_id, 'remove-cancel');
  assert.equal(confirm.disabled, false);
  assert.equal(cancel.disabled, false);
});

test('removeConfirmButtons grays the pair out while a removal runs', () => {
  const [confirm, cancel] = removeConfirmButtons('DLY-0BN', '111222333444555666', true).toJSON().components;
  assert.equal(confirm.disabled, true);
  assert.equal(cancel.disabled, true);
});

test('the removal and slash replies say what they do', () => {
  assert.match(REPLY_REMOVE_NO_ROLE, /only curators/i);
  assert.match(REPLY_REMOVE_CANCELLED, /nothing was removed/i);
  assert.match(
    buildRemoveConfirmText('Desert Dirt House', 'DLY-0BN'),
    /Remove "Desert Dirt House" \(`DLY-0BN`\).*plate file, the thumbnail and the catalog entry/
  );
  assert.match(REPLY_SLASH_BAD_CODE, /1BF-1H9/);
});

test('the Get-file reply is the file alone — no duplicate embed text', () => {
  const text = buildServeFileText('DLY-0BN');
  assert.match(text, /`DLY-0BN\.buildplate`/);
  assert.match(text, /import it in the Apace panel/);
});

test('the removal working note names the plate and says it is in progress', () => {
  assert.equal(buildRemovingText('DLY-0BN'), 'Removing `DLY-0BN` from the catalog…');
});

test('plateReplyPayload binds the preview upload when it has one', () => {
  const entry = {
    id: 'DLY-0BN',
    name: 'Desert Dirt House',
    thumbnail: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/DLY-0BN.png',
  };
  const payload = plateReplyPayload(entry, siteBaseForBranch('dev'), Buffer.from('png bytes'));

  assert.equal(payload.embeds[0].toJSON().image.url, 'attachment://preview.png');
  assert.equal(payload.files.length, 1);
  assert.equal(payload.files[0].name, 'preview.png');
});

test('plateReplyPayload falls back to the CDN thumbnail when the upload fails or is missing', () => {
  const entry = {
    id: 'DLY-0BN',
    name: 'Desert Dirt House',
    thumbnail: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/DLY-0BN.png',
  };
  const payload = plateReplyPayload(entry, siteBaseForBranch('dev'), null);

  assert.equal(payload.embeds[0].toJSON().image.url, entry.thumbnail);
  assert.deepEqual(payload.files, []); // nothing rides along
});

test('plateReplyPayload with no thumbnail at all shows no image', () => {
  const payload = plateReplyPayload({ id: 'AAA-111', name: 'X' }, siteBaseForBranch('dev'), null);
  assert.equal(payload.embeds[0].toJSON().image, undefined);
});
