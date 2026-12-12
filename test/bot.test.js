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
  buildApprovalDm,
  buildDuplicateReply,
  buildNotFoundReply,
  parsePlateCommand,
  plateServeEmbed,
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
