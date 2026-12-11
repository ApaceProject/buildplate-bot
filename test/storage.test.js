// Tests for the S3 storage (src/storage.js) with the S3 client replaced by an
// in-memory fake injected as deps.s3 — no network. Also covers the public
// URL derivation (publicUrlFor).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createStorage,
  addToIndex,
  buildIndexEntry,
  indexKey,
  fileKey,
  thumbnailKey,
} from '../src/storage.js';
import { publicUrlFor } from '../src/s3.js';

const PLATE = Buffer.from('the plate bytes (with author injected)');
const PREVIEW = Buffer.from('png bytes');

const META = {
  name: 'The Ruined Shrine',
  type: 'adventure',
  description: 'A short atmospheric adventure in an overgrown shrine.',
  tags: ['adventure', 'exploration'],
  price: 120,
};

const META_NO_PRICE = { ...META, price: undefined };

const AUTHOR = { name: 'KotPasztet', discordId: '123', avatarUrl: 'https://cdn/x.png' };

const ENDPOINT = 'https://s3.filebase.io';
const BUCKET = 'apace-buildplates';

/** Mirrors the shape validateConfig() returns for the storage-related fields. */
function makeConfig(branch = 'dev') {
  return { branch, s3: { endpoint: ENDPOINT, bucket: BUCKET, accessKeyId: 'k', secretAccessKey: 's' } };
}

/**
 * In-memory fake of the S3 wrapper (src/s3.js): a Map of key -> Buffer plus
 * a call log. `objects` seeds existing objects; `index` is a shortcut for
 * seeding <branch>/index.json of the "dev" branch.
 */
function fakeS3({ objects = {}, index } = {}) {
  const store = new Map(Object.entries(objects).map(([key, body]) => [key, Buffer.from(body)]));
  if (index !== undefined) {
    store.set(indexKey('dev'), Buffer.from(JSON.stringify(index)));
  }
  const calls = { putObject: [], getObject: [], listKeys: [], deleteObject: [] };
  return {
    calls,
    store,
    async putObject({ key, body, contentType }) {
      calls.putObject.push({ key, body: Buffer.from(body), contentType });
      store.set(key, Buffer.from(body));
    },
    async getObject({ key }) {
      calls.getObject.push(key);
      const body = store.get(key);
      return body === undefined ? null : { body: Buffer.from(body), etag: '"fake-etag"' };
    },
    async listKeys({ prefix = '' } = {}) {
      calls.listKeys.push(prefix);
      return [...store.keys()].filter((key) => key.startsWith(prefix));
    },
    async deleteObject({ key }) {
      calls.deleteObject.push(key);
      store.delete(key);
    },
  };
}

function makeStorage(s3, branch = 'dev') {
  return createStorage(makeConfig(branch), { s3 });
}

/** The stored index.json of the dev branch, parsed. */
function storedIndex(s3) {
  return JSON.parse(s3.store.get(indexKey('dev')).toString('utf8'));
}

// ------------------------------------------------------------------ helpers

test('key layout: BRANCH is the prefix, plates and thumbnails live under files/', () => {
  assert.equal(indexKey('dev'), 'dev/index.json');
  assert.equal(fileKey('dev', '1BF-1H9'), 'dev/files/1BF-1H9.buildplate');
  assert.equal(thumbnailKey('dev', '1BF-1H9'), 'dev/files/1BF-1H9.png');
  assert.equal(fileKey('main', 'AAA-111'), 'main/files/AAA-111.buildplate');
});

test('publicUrlFor derives the virtual-hosted style URL from the endpoint host', () => {
  assert.equal(
    publicUrlFor('https://s3.filebase.io', 'apace-buildplates', 'dev/files/1BF-1H9.buildplate'),
    'https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.buildplate'
  );
  // Trailing slashes on the endpoint do not change the result.
  assert.equal(
    publicUrlFor('https://s3.filebase.io/', 'apace-buildplates', 'dev/index.json'),
    'https://apace-buildplates.s3.filebase.io/dev/index.json'
  );
  // Protocol and port are kept.
  assert.equal(
    publicUrlFor('http://127.0.0.1:9000', 'plates', 'main/files/A.png'),
    'http://plates.127.0.0.1:9000/main/files/A.png'
  );
  // Keys are URL-safe (IDs and branches are, so nothing changes for real keys).
  assert.equal(publicUrlFor('https://s3.filebase.io', 'b', 'a b/c+d.png'), 'https://b.s3.filebase.io/a%20b/c%2Bd.png');
});

test('buildIndexEntry fills every catalog field', () => {
  const entry = buildIndexEntry({
    id: '1BF-1H9',
    meta: META,
    author: AUTHOR,
    file: 'https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.buildplate',
    thumbnail: 'https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.png',
    sizeBytes: 874123,
  });
  assert.deepEqual(Object.keys(entry), [
    'id',
    'name',
    'type',
    'description',
    'tags',
    'price',
    'author',
    'file',
    'thumbnail',
    'sizeBytes',
    'approvedAt',
  ]);
  assert.equal(entry.price, 120);
  assert.equal(entry.sizeBytes, 874123);
  assert.match(entry.approvedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/); // ISO 8601 UTC
  // A missing price becomes null ("Free"/unset).
  assert.equal(
    buildIndexEntry({
      id: '1BF-1H9',
      meta: META_NO_PRICE,
      author: AUTHOR,
      file: 'f',
      thumbnail: null,
      sizeBytes: 1,
    }).price,
    null
  );
});

// ----------------------------------------------------------------- addToIndex

test('addToIndex prepends the new entry to an empty index', () => {
  const next = addToIndex({ schemaVersion: 1, plates: [] }, { id: '1BF-1H9' });
  assert.equal(next.schemaVersion, 1);
  assert.equal(next.plates.length, 1);
  assert.equal(next.plates[0].id, '1BF-1H9');
});

test('addToIndex keeps newest first', () => {
  let index = { schemaVersion: 1, plates: [] };
  index = addToIndex(index, { id: 'AAA-111' });
  index = addToIndex(index, { id: 'BBB-222' });
  index = addToIndex(index, { id: 'CCC-333' });
  assert.deepEqual(
    index.plates.map((plate) => plate.id),
    ['CCC-333', 'BBB-222', 'AAA-111']
  );
});

test('addToIndex preserves unknown top-level fields and old entries', () => {
  const previous = {
    schemaVersion: 2, // a future schema must survive this v1 bot
    generatedBy: 'something-else',
    plates: [{ id: 'AAA-111' }, { id: 'ZZZ-999', someFutureField: true }],
  };
  const next = addToIndex(previous, { id: 'BBB-222' });
  assert.equal(next.schemaVersion, 2);
  assert.equal(next.generatedBy, 'something-else');
  assert.equal(next.plates.length, 3);
  assert.deepEqual(next.plates[0], { id: 'BBB-222' });
  assert.deepEqual(next.plates[2], { id: 'ZZZ-999', someFutureField: true }); // untouched
  // The previous index object itself is left alone.
  assert.equal(previous.plates.length, 2);
});

test('addToIndex seeds schemaVersion and plates on malformed input', () => {
  const next = addToIndex({}, { id: 'AAA-111' });
  assert.equal(next.schemaVersion, 1);
  assert.equal(next.plates.length, 1);
  assert.deepEqual(addToIndex(null, { id: 'AAA-111' }), { schemaVersion: 1, plates: [{ id: 'AAA-111' }] });
});

// ------------------------------------------------------------------- publish

test('publish uploads plate + thumbnail + index with exact keys, content types and bodies', async () => {
  const s3 = fakeS3();
  const storage = makeStorage(s3);

  assert.equal(storage.branch, 'dev');
  assert.equal(storage.bucket, BUCKET);
  const result = await storage.publish({
    id: '1BF-1H9',
    plateBuffer: PLATE,
    previewBuffer: PREVIEW,
    meta: META,
    author: AUTHOR,
  });

  assert.deepEqual(
    s3.calls.putObject.map((call) => [call.key, call.contentType]),
    [
      ['dev/files/1BF-1H9.buildplate', 'application/zip'],
      ['dev/files/1BF-1H9.png', 'image/png'],
      ['dev/index.json', 'application/json'],
    ]
  );
  assert.deepEqual(s3.calls.putObject[0].body, PLATE);
  assert.deepEqual(s3.calls.putObject[1].body, PREVIEW);

  // The index is pretty-printed JSON with a trailing newline.
  const rawIndex = s3.calls.putObject[2].body.toString('utf8');
  assert.ok(rawIndex.endsWith('\n'));
  assert.equal(rawIndex, `${JSON.stringify(JSON.parse(rawIndex), null, 2)}\n`);

  const index = JSON.parse(rawIndex);
  assert.deepEqual(index, {
    schemaVersion: 1,
    plates: [
      {
        id: '1BF-1H9',
        name: 'The Ruined Shrine',
        type: 'adventure',
        description: META.description,
        tags: META.tags,
        price: 120,
        author: AUTHOR,
        file: 'https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.buildplate',
        thumbnail: 'https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.png',
        sizeBytes: PLATE.length,
        approvedAt: index.plates[0].approvedAt,
      },
    ],
  });
  assert.match(index.plates[0].approvedAt, /^\d{4}-\d{2}-\d{2}T/);

  assert.deepEqual(result, {
    fileUrl: 'https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.buildplate',
    thumbnailUrl: 'https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.png',
  });
  // Everything is stored under the branch prefix.
  assert.deepEqual([...s3.store.keys()].sort(), [
    'dev/files/1BF-1H9.buildplate',
    'dev/files/1BF-1H9.png',
    'dev/index.json',
  ]);
});

test('a missing index (404) is created as { schemaVersion: 1, plates: [entry] }', async () => {
  const s3 = fakeS3();
  await makeStorage(s3).publish({
    id: 'AAA-111',
    plateBuffer: PLATE,
    previewBuffer: null,
    meta: META,
    author: AUTHOR,
  });

  assert.deepEqual(s3.calls.getObject, ['dev/index.json']);
  const index = storedIndex(s3);
  assert.equal(index.schemaVersion, 1);
  assert.deepEqual(
    index.plates.map((plate) => plate.id),
    ['AAA-111']
  );
});

test('publish without a preview uploads only the plate and sets thumbnail null', async () => {
  const s3 = fakeS3();
  const result = await makeStorage(s3).publish({
    id: 'AAA-111',
    plateBuffer: PLATE,
    previewBuffer: null,
    meta: META,
    author: AUTHOR,
  });

  assert.deepEqual(
    s3.calls.putObject.map((call) => call.key),
    ['dev/files/AAA-111.buildplate', 'dev/index.json']
  );
  assert.equal(storedIndex(s3).plates[0].thumbnail, null);
  assert.deepEqual(result, {
    fileUrl: 'https://apace-buildplates.s3.filebase.io/dev/files/AAA-111.buildplate',
    thumbnailUrl: null,
  });
});

test('publish prepends to an existing index and preserves unknown top-level fields', async () => {
  const existing = {
    schemaVersion: 2,
    generatedBy: 'something-else',
    plates: [{ id: 'OLD-001', name: 'Old plate', futureField: { deep: true } }],
  };
  const s3 = fakeS3({ index: existing });
  await makeStorage(s3).publish({
    id: 'NEW-002',
    plateBuffer: PLATE,
    previewBuffer: PREVIEW,
    meta: META,
    author: AUTHOR,
  });

  const index = storedIndex(s3);
  assert.equal(index.schemaVersion, 2); // a future schema survives this v1 bot
  assert.equal(index.generatedBy, 'something-else');
  assert.deepEqual(
    index.plates.map((plate) => plate.id),
    ['NEW-002', 'OLD-001'] // newest first, old entries kept
  );
  assert.deepEqual(index.plates[1], existing.plates[0]); // untouched
});

test('publish uses the branch as prefix: main/ for the production branch', async () => {
  const s3 = fakeS3();
  const storage = createStorage(makeConfig('main'), { s3 });
  const result = await storage.publish({
    id: '1BF-1H9',
    plateBuffer: PLATE,
    previewBuffer: PREVIEW,
    meta: META,
    author: AUTHOR,
  });

  assert.deepEqual(
    s3.calls.putObject.map((call) => call.key),
    ['main/files/1BF-1H9.buildplate', 'main/files/1BF-1H9.png', 'main/index.json']
  );
  assert.equal(result.fileUrl, 'https://apace-buildplates.s3.filebase.io/main/files/1BF-1H9.buildplate');
  assert.equal(result.thumbnailUrl, 'https://apace-buildplates.s3.filebase.io/main/files/1BF-1H9.png');
});

test('a corrupt index.json (not a JSON object) fails the publish instead of overwriting it', async () => {
  const s3 = fakeS3({ objects: { 'dev/index.json': '[1, 2, 3]' } });
  await assert.rejects(
    makeStorage(s3).publish({
      id: 'AAA-111',
      plateBuffer: PLATE,
      previewBuffer: null,
      meta: META,
      author: AUTHOR,
    }),
    /dev\/index\.json does not contain a JSON object/
  );
  assert.equal(s3.store.get('dev/index.json').toString('utf8'), '[1, 2, 3]'); // untouched
});

// --------------------------------------------------------------- listUsedIds

test('listUsedIds reads the IDs from the index', async () => {
  const s3 = fakeS3({ index: { schemaVersion: 1, plates: [{ id: '1BF-1H9' }, { id: 'zzz-999' }] } });
  assert.deepEqual(await makeStorage(s3).listUsedIds(), ['1BF-1H9', 'zzz-999']);
});

test('listUsedIds also reads stray files under <BRANCH>/files/ (deduplicated, prefix-filtered)', async () => {
  const s3 = fakeS3({
    index: { schemaVersion: 1, plates: [{ id: '1BF-1H9' }] },
    objects: {
      'dev/files/1bf-1h9.buildplate': Buffer.from('same ID in another display form -> deduplicated'),
      'dev/files/2CD-2GH.png': Buffer.from('a stray file not in the index'),
      'dev/files/not-an-id.png': Buffer.from('ignored: not a community ID'),
      'main/files/3EF-3IJ.buildplate': Buffer.from('another branch -> ignored'),
      'dev/other/4GH-4KL.buildplate': Buffer.from('not under files/ -> ignored'),
    },
  });
  const ids = await makeStorage(s3).listUsedIds();

  // Only the objects under dev/files/ are listed from the bucket.
  assert.deepEqual(s3.calls.listKeys, ['dev/files/']);
  assert.deepEqual(ids, ['1BF-1H9', '2CD-2GH']);
});

test('listUsedIds on an empty bucket (no index, no files) returns nothing', async () => {
  assert.deepEqual(await makeStorage(fakeS3()).listUsedIds(), []);
});

test('createStorage without deps.s3 builds a real S3 wrapper from config.s3 (no network yet)', () => {
  const storage = createStorage(makeConfig('dev'));
  assert.equal(storage.branch, 'dev');
  assert.equal(storage.bucket, BUCKET);
  assert.equal(typeof storage.publish, 'function');
});

test('createStorage rejects configs without a branch or an S3 endpoint/bucket', () => {
  assert.throws(() => createStorage({ s3: makeConfig().s3 }), /config\.branch/);
  assert.throws(() => createStorage({ branch: 'dev', s3: { endpoint: ENDPOINT } }), /config\.s3/);
});
