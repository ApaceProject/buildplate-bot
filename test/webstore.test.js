// Tests for the SQLite web store (fire/trophy reactions, download counters,
// profiles, comments). Everything runs on ':memory:' — no files, no network.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebStore, COMMENT_MAX_CHARS } from '../src/webstore.js';

function freshStore() {
  return createWebStore(':memory:');
}

test('fire toggles once per device and counts live', () => {
  const store = freshStore();
  const first = store.toggleFire('DLY-0BN', 'device-1');
  assert.deepEqual([first.plateId, first.fired, first.count], ['DLY-0BN', true, 1]);
  const second = store.toggleFire('DLY-0BN', 'device-2');
  assert.equal(second.count, 2);
  const again = store.toggleFire('DLY-0BN', 'device-1'); // same device -> unfire
  assert.equal(again.fired, false);
  assert.equal(again.count, 1);
});

test('fire rejects junk plate ids and empty device keys', () => {
  const store = freshStore();
  assert.equal(store.toggleFire('not-a-code', 'device-1'), null);
  assert.equal(store.toggleFire('DLY-0BN', ''), null);
});

test('trophy toggles once per Discord account and counts live', () => {
  const store = freshStore();
  const first = store.toggleTrophy('DLY-0BN', '123');
  assert.deepEqual([first.trophy, first.count], [true, 1]);
  assert.equal(store.toggleTrophy('DLY-0BN', '456').count, 2);
  const removed = store.toggleTrophy('DLY-0BN', '123');
  assert.equal(removed.trophy, false);
  assert.equal(removed.count, 1);
});

test('downloads record both sources and the stats batch adds them up', () => {
  const store = freshStore();
  store.recordDownload('DLY-0BN', 'web');
  store.recordDownload('DLY-0BN', 'web');
  store.recordDownload('DLY-0BN', 'code');

  const stats = store.statsFor(['DLY-0BN', 'AAA-111', 'junk', 'DLY-0BN']);
  assert.deepEqual(stats['DLY-0BN'], { fire: 0, trophy: 0, downloads: 3, downloadsWeb: 2, downloadsCode: 1 });
  assert.deepEqual(stats['AAA-111'], { fire: 0, trophy: 0, downloads: 0, downloadsWeb: 0, downloadsCode: 0 });
  assert.equal(Object.keys(stats).length, 2); // junk dropped, duplicate dropped
});

test('stats accepts only arrays and caps the batch', () => {
  const store = freshStore();
  assert.deepEqual(store.statsFor(undefined), {});
  assert.deepEqual(store.statsFor(null), {});
  const many = Array.from({ length: 150 }, (_, i) => `AAA-${String(i % 1000).padStart(3, '0')}`);
  assert.equal(Object.keys(store.statsFor(many)).length, 100);
});

test('profiles upsert and overwrite, never creating a record from junk', () => {
  const store = freshStore();
  assert.equal(store.getProfile('123'), null);

  const saved = store.setProfile('123', { displayName: 'Kot', bio: 'builder', links: 'github.com/kot' });
  assert.equal(saved.displayName, 'Kot');
  assert.equal(saved.bio, 'builder');
  assert.equal(saved.links, 'github.com/kot');

  const updated = store.setProfile('123', { displayName: 'Kot2', bio: '', links: '' });
  assert.equal(updated.displayName, 'Kot2');
  assert.equal(updated.bio, null);
  assert.equal(updated.links, null);

  assert.equal(store.getProfile('456'), null);
});

test('profile fields are hard-capped by the store', () => {
  const store = freshStore();
  const saved = store.setProfile('123', { displayName: 'a'.repeat(500), bio: 'b'.repeat(5000) });
  assert.equal(saved.displayName.length, 64);
  assert.equal(saved.bio.length, 500);
});

test('comments store, list oldest-first, and soft-delete', () => {
  const store = freshStore();
  const first = store.addComment('DLY-0BN', { discordId: '123', authorName: 'Kot', body: 'Nice house!' });
  const second = store.addComment('DLY-0BN', { discordId: '456', authorName: 'Ala', body: 'Cool.' });
  assert.notEqual(first.id, second.id);

  const list = store.listComments('DLY-0BN');
  assert.equal(list.length, 2);
  assert.equal(list[0].body, 'Nice house!'); // oldest first
  assert.equal(list[0].discordId, '123');
  assert.equal(list[1].id, second.id);

  assert.equal(store.deleteComment(first.id), true);
  assert.equal(store.listComments('DLY-0BN').length, 1);
  assert.equal(store.deleteComment(first.id), false); // already gone
  assert.deepEqual(store.listComments('junk'), []);
});

test('comments enforce the body length limits', () => {
  const store = freshStore();
  assert.equal(store.addComment('DLY-0BN', { discordId: '123', authorName: 'K', body: '' }), null);
  assert.equal(store.addComment('DLY-0BN', { discordId: '123', authorName: 'K', body: '   ' }), null);
  assert.equal(store.addComment('DLY-0BN', { discordId: '123', authorName: 'K', body: 'x'.repeat(COMMENT_MAX_CHARS + 1) }), null);
  const ok = store.addComment('DLY-0BN', { discordId: '123', authorName: 'K', body: 'x'.repeat(COMMENT_MAX_CHARS) });
  assert.notEqual(ok, null);
});

test('plate ids normalize: lowercase and undashed forms hit the same record', () => {
  const store = freshStore();
  store.toggleFire('dly0bn', 'device-1');
  assert.equal(store.statsFor(['DLY-0BN'])['DLY-0BN'].fire, 1);
});

test('an unwritable database path falls back to :memory: instead of dying', () => {
  const store = createWebStore('/proc/definitely-not-writable/community.db');
  const result = store.toggleFire('DLY-0BN', 'device-1');
  assert.equal(result.fired, true);
  assert.equal(result.count, 1);
});

// ------------------------- accounts & moderation -------------------------

const OWNER = '779242486186246155';

test('users are born on first sight; the owner is born an admin', () => {
  const store = freshStore();
  const owner = store.ensureUser(OWNER, OWNER);
  assert.equal(owner.role, 'admin');
  const plain = store.ensureUser('123', OWNER);
  assert.equal(plain.role, 'user');
  assert.deepEqual(plain.restricted, {});
  assert.equal(store.getUser('123').discordId, '123');
  assert.equal(store.getUser('nobody'), null);
});

test('roles and restrictions round-trip', () => {
  const store = freshStore();
  store.ensureUser('123', OWNER);
  assert.equal(store.setRole('123', 'admin').role, 'admin');
  assert.equal(store.isAdmin('123', OWNER), true);
  assert.equal(store.setRole('123', 'user').role, 'user');

  const restricted = store.setRestrictions('123', { upload: true, bogus: true });
  assert.deepEqual(restricted.restricted, { upload: true });
  const cleared = store.setRestrictions('123', {});
  assert.deepEqual(cleared.restricted, {});
});

test('reports: one open per reporter per plate, resolvable once', () => {
  const store = freshStore();
  const first = store.addReport('DLY-0BN', '123', 'It is a dirt cube.');
  assert.equal(first.plateId, 'DLY-0BN');
  assert.equal(first.reason, 'It is a dirt cube.');
  assert.equal(store.addReport('DLY-0BN', '123', 'again').duplicate, true);

  const other = store.addReport('DLY-0BN', '456', 'Also bad');
  assert.equal(other.duplicate, undefined);

  assert.equal(store.openReports().length, 2);
  assert.equal(store.resolveReport(first.id, 'removed', OWNER), true);
  assert.equal(store.resolveReport(first.id, 'dismissed', OWNER), false); // already closed
  assert.equal(store.openReports().length, 1);
});

test('the durable upload log counts the window', () => {
  const store = freshStore();
  store.recordUpload('123');
  store.recordUpload('123');
  assert.equal(store.countRecentUploads('123', 30 * 60 * 1000), 2);
  assert.equal(store.countRecentUploads('456', 30 * 60 * 1000), 0);
});

test('profile comments (the guestbook) are separate from plate comments', () => {
  const store = freshStore();
  const comment = store.addProfileComment('123456789012345678', {
    discordId: '456',
    authorName: 'Ala',
    body: 'Great builder!',
  });
  assert.equal(comment.targetId, '123456789012345678');
  assert.equal(store.listProfileComments('123456789012345678').length, 1);
  assert.equal(store.listProfileComments('999').length, 0);
  assert.equal(store.listComments('123456789012345678').length, 0); // NOT the plate guestbook

  assert.equal(store.addProfileComment('junk', { discordId: '456', authorName: 'A', body: 'x' }), null);
  assert.equal(store.addProfileComment('123', { discordId: '456', authorName: 'A', body: '' }), null);

  assert.equal(store.deleteProfileComment(comment.id), true);
  assert.equal(store.listProfileComments('123456789012345678').length, 0);
});

test('usersCount counts accounts from their first sight, not logins', () => {
  const store = freshStore();
  assert.equal(store.usersCount(), 0);

  store.ensureUser('123', '999');
  assert.equal(store.usersCount(), 1);
  store.ensureUser('456');
  store.ensureUser('123', '999'); // ensureUser is idempotent — no double row
  assert.equal(store.usersCount(), 2);
  assert.equal(store.getUser('123').role, 'user'); // 999 is the owner, 123 is not
  assert.equal(store.getUser('999') === null, true); // getUser never creates
});

test('accountActivity sums trophies given and comments written', () => {
  const store = freshStore();
  const empty = store.accountActivity('123');
  assert.deepEqual(empty, { trophiesGiven: 0, plateComments: 0, profileComments: 0 });
  assert.deepEqual(store.accountActivity(''), { trophiesGiven: 0, plateComments: 0, profileComments: 0 });

  store.toggleTrophy('DLY-0BN', '123');
  store.toggleTrophy('DLY-0BN', '123'); // toggle off again
  store.toggleTrophy('DLY-0BN', '456'); // someone else's trophy, not 123's
  store.toggleTrophy('1BF-1H9', '123'); // 123's second given trophy
  const plateComment = store.addComment('DLY-0BN', { discordId: '123', authorName: 'Kot', body: 'Nice house!' });
  const profileComment = store.addProfileComment('123456789012345678', {
    discordId: '123',
    authorName: 'Kot',
    body: 'Great build!',
  });

  // Deleted comments stop counting as activity.
  store.deleteComment(plateComment.id);
  store.deleteProfileComment(profileComment.id);

  assert.deepEqual(store.accountActivity('123'), { trophiesGiven: 1, plateComments: 0, profileComments: 0 });

  store.addComment('DLY-0BN', { discordId: '123', authorName: 'Kot', body: 'Still nice!' });
  store.addProfileComment('123456789012345678', { discordId: '123', authorName: 'Kot', body: 'Welcome!' });
  assert.deepEqual(store.accountActivity('123'), { trophiesGiven: 1, plateComments: 1, profileComments: 1 });
});
