// Tests for the catalog storage adapter (src/storage.js) with the GitHub
// client replaced by an in-memory fake injected as deps.github — no network.
// The fake mirrors the real client's semantics (newest-first index entries,
// unknown fields preserved, pretty-printed index.json).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createStorage,
  buildIndexEntry,
  filePath,
  thumbnailPath,
  INDEX_PATH,
  FILES_DIR,
} from '../src/storage.js';
import { addToIndex, removeFromIndex } from '../src/github.js';
import { sha256Hex } from '../src/hash.js';

const REPO = 'ApaceProject/buildplates';

const PLATE = Buffer.from('the plate bytes (with author injected)');
const SOURCE = Buffer.from('the submitted bytes (before the author injection)');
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

/** Mirrors the shape validateConfig() returns for the storage-related fields. */
function makeConfig(branch = 'dev') {
  return { githubToken: 'gh-token', githubRepo: REPO, branch };
}

/**
 * In-memory fake of the GitHub client (src/github.js): a Map of path ->
 * Buffer plus a call log. `files` seeds existing repo files; `index` is a
 * shortcut for seeding index.json on the "dev" branch.
 */
function fakeGitHub({ files = {}, index } = {}) {
  const store = new Map(Object.entries(files).map(([path, body]) => [path, Buffer.from(body)]));
  if (index !== undefined) {
    store.set(INDEX_PATH, Buffer.from(JSON.stringify(index)));
  }
  const calls = { putFile: [], updateIndex: [], updateIndexRemoval: [], deleteFile: [], listFiles: 0, getIndex: 0 };
  return {
    calls,
    store,
    async getIndex() {
      calls.getIndex++;
      const stored = store.get(INDEX_PATH);
      if (stored === undefined) return { schemaVersion: 1, plates: [] };
      return JSON.parse(stored.toString('utf8'));
    },
    async putFile(path, body, message) {
      calls.putFile.push({ path, body: Buffer.from(body), message });
      store.set(path, Buffer.from(body));
    },
    async deleteFile(path, message) {
      calls.deleteFile.push({ path, message });
      return store.delete(path); // Map.delete: true when something was removed
    },
    async updateIndexRemoval(id) {
      calls.updateIndexRemoval.push(id);
      const stored = store.get(INDEX_PATH);
      const index = stored === undefined ? { schemaVersion: 1, plates: [] } : JSON.parse(stored.toString('utf8'));
      store.set(INDEX_PATH, Buffer.from(`${JSON.stringify(removeFromIndex(index, id), null, 2)}\n`, 'utf8'));
    },
    async updateIndex(entry) {
      calls.updateIndex.push(entry);
      const stored = store.get(INDEX_PATH);
      const index = stored === undefined ? { schemaVersion: 1, plates: [] } : JSON.parse(stored.toString('utf8'));
      store.set(INDEX_PATH, Buffer.from(`${JSON.stringify(addToIndex(index, entry), null, 2)}\n`, 'utf8'));
    },
    async listFiles() {
      calls.listFiles++;
      return [...store.keys()]
        .filter((path) => path.startsWith(`${FILES_DIR}/`))
        .map((path) => path.slice(FILES_DIR.length + 1));
    },
  };
}

function makeStorage(github, branch = 'dev') {
  return createStorage(makeConfig(branch), { github });
}

/** The stored index.json of the dev branch, parsed. */
function storedIndex(github) {
  return JSON.parse(github.store.get(INDEX_PATH).toString('utf8'));
}

// ------------------------------------------------------------------ helpers

test('path layout: no branch prefix inside the repo — the branch is the commit target', () => {
  assert.equal(INDEX_PATH, 'index.json');
  assert.equal(FILES_DIR, 'files');
  assert.equal(filePath('1BF-1H9'), 'files/1BF-1H9.buildplate');
  assert.equal(thumbnailPath('1BF-1H9'), 'files/1BF-1H9.png');
  assert.equal(filePath('AAA-111'), 'files/AAA-111.buildplate');
});

test('buildIndexEntry fills every catalog field', () => {
  const entry = buildIndexEntry({
    id: '1BF-1H9',
    meta: META,
    author: AUTHOR,
    file: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/1BF-1H9.buildplate',
    thumbnail: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/1BF-1H9.png',
    sizeBytes: 874123,
    sha256: sha256Hex(PLATE),
    sourceSha256: sha256Hex(SOURCE),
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
    'sha256',
    'sourceSha256',
    'approvedAt',
  ]);
  assert.equal(entry.price, 120);
  assert.equal(entry.sizeBytes, 874123);
  assert.equal(entry.sha256, sha256Hex(PLATE));
  assert.equal(entry.sourceSha256, sha256Hex(SOURCE));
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
      sha256: 'a',
      sourceSha256: 'b',
    }).price,
    null
  );
});

// ------------------------------------------------------------------- publish

test('publish commits plate + thumbnail + index with exact paths and messages', async () => {
  const github = fakeGitHub();
  const storage = makeStorage(github);

  assert.equal(storage.repo, REPO);
  assert.equal(storage.branch, 'dev');
  const result = await storage.publish({
    id: '1BF-1H9',
    plateBuffer: PLATE,
    previewBuffer: PREVIEW,
    meta: META,
    author: AUTHOR,
    sourceSha256: sha256Hex(SOURCE),
  });

  // File and thumbnail go first, with the exact commit messages.
  assert.deepEqual(
    github.calls.putFile.map((call) => [call.path, call.message]),
    [
      ['files/1BF-1H9.buildplate', 'community: add buildplate file 1BF-1H9'],
      ['files/1BF-1H9.png', 'community: add buildplate thumbnail 1BF-1H9'],
    ]
  );
  assert.deepEqual(github.calls.putFile[0].body, PLATE);
  assert.deepEqual(github.calls.putFile[1].body, PREVIEW);
  assert.equal(github.calls.updateIndex.length, 1); // then the catalog entry

  // The index is pretty-printed JSON with a trailing newline.
  const rawIndex = github.store.get(INDEX_PATH).toString('utf8');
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
        file: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/1BF-1H9.buildplate',
        thumbnail: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/1BF-1H9.png',
        sizeBytes: PLATE.length,
        sha256: sha256Hex(PLATE),
        sourceSha256: sha256Hex(SOURCE),
        approvedAt: index.plates[0].approvedAt,
      },
    ],
  });
  assert.match(index.plates[0].approvedAt, /^\d{4}-\d{2}-\d{2}T/);

  // The returned URLs are the ABSOLUTE raw URLs of the committed files.
  assert.deepEqual(result, {
    fileUrl: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/1BF-1H9.buildplate',
    thumbnailUrl: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/1BF-1H9.png',
  });
  // Everything lives on the branch's paths (no branch prefix inside them).
  assert.deepEqual([...github.store.keys()].sort(), [
    'files/1BF-1H9.buildplate',
    'files/1BF-1H9.png',
    'index.json',
  ]);
});

test('a missing index is created as { schemaVersion: 1, plates: [entry] }', async () => {
  const github = fakeGitHub();
  await makeStorage(github).publish({
    id: 'AAA-111',
    plateBuffer: PLATE,
    previewBuffer: null,
    meta: META,
    author: AUTHOR,
    sourceSha256: sha256Hex(SOURCE),
  });

  assert.equal(github.calls.updateIndex.length, 1); // the catalog entry (client reads the index itself)
  const index = storedIndex(github);
  assert.equal(index.schemaVersion, 1);
  assert.deepEqual(
    index.plates.map((plate) => plate.id),
    ['AAA-111']
  );
});

test('publish without a preview commits only the plate and sets thumbnail null', async () => {
  const github = fakeGitHub();
  const result = await makeStorage(github).publish({
    id: 'AAA-111',
    plateBuffer: PLATE,
    previewBuffer: null,
    meta: META,
    author: AUTHOR,
    sourceSha256: sha256Hex(SOURCE),
  });

  assert.deepEqual(
    github.calls.putFile.map((call) => call.path),
    ['files/AAA-111.buildplate']
  );
  assert.equal(storedIndex(github).plates[0].thumbnail, null);
  assert.deepEqual(result, {
    fileUrl: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/AAA-111.buildplate',
    thumbnailUrl: null,
  });
});

test('publish prepends to an existing index and preserves unknown top-level fields', async () => {
  const existing = {
    schemaVersion: 2,
    generatedBy: 'something-else',
    plates: [{ id: 'OLD-001', name: 'Old plate', futureField: { deep: true } }],
  };
  const github = fakeGitHub({ index: existing });
  await makeStorage(github).publish({
    id: 'NEW-002',
    plateBuffer: PLATE,
    previewBuffer: PREVIEW,
    meta: META,
    author: AUTHOR,
    sourceSha256: sha256Hex(SOURCE),
  });

  const index = storedIndex(github);
  assert.equal(index.schemaVersion, 2); // a future schema survives this v1 bot
  assert.equal(index.generatedBy, 'something-else');
  assert.deepEqual(
    index.plates.map((plate) => plate.id),
    ['NEW-002', 'OLD-001'] // newest first, old entries kept
  );
  assert.deepEqual(index.plates[1], existing.plates[0]); // untouched
});

test('publish on the main branch uses the same repo paths and /main/ raw URLs', async () => {
  const github = fakeGitHub();
  const storage = createStorage(makeConfig('main'), { github });
  const result = await storage.publish({
    id: '1BF-1H9',
    plateBuffer: PLATE,
    previewBuffer: PREVIEW,
    meta: META,
    author: AUTHOR,
    sourceSha256: sha256Hex(SOURCE),
  });

  assert.deepEqual(
    github.calls.putFile.map((call) => call.path),
    ['files/1BF-1H9.buildplate', 'files/1BF-1H9.png']
  );
  assert.equal(result.fileUrl, 'https://raw.githubusercontent.com/ApaceProject/buildplates/main/files/1BF-1H9.buildplate');
  assert.equal(result.thumbnailUrl, 'https://raw.githubusercontent.com/ApaceProject/buildplates/main/files/1BF-1H9.png');
});

// --------------------------------------------------------------- listUsedIds

test('listUsedIds reads the IDs from the index', async () => {
  const github = fakeGitHub({ index: { schemaVersion: 1, plates: [{ id: '1BF-1H9' }, { id: 'zzz-999' }] } });
  assert.deepEqual(await makeStorage(github).listUsedIds(), ['1BF-1H9', 'zzz-999']);
});

test('listUsedIds also reads stray files under files/ (deduplicated)', async () => {
  const github = fakeGitHub({
    index: { schemaVersion: 1, plates: [{ id: '1BF-1H9' }] },
    files: {
      'files/1bf-1h9.buildplate': 'same ID in another display form -> deduplicated',
      'files/2CD-2GH.png': 'a stray file not in the index',
      'files/not-an-id.png': 'ignored: not a community ID',
    },
  });
  const ids = await makeStorage(github).listUsedIds();

  // Only the file names under files/ are listed from the repository.
  assert.equal(github.calls.listFiles, 1);
  assert.deepEqual(ids, ['1BF-1H9', '2CD-2GH']);
});

test('listUsedIds on an empty catalog (no index, no files) returns nothing', async () => {
  assert.deepEqual(await makeStorage(fakeGitHub()).listUsedIds(), []);
});

// -------------------------------------------------------------- findEntryById

test('findEntryById matches any display form of the ID', async () => {
  const github = fakeGitHub({
    index: {
      schemaVersion: 1,
      plates: [
        { id: '1BF-1H9', name: 'The Ruined Shrine' },
        { id: 'DLY-0BN', name: 'Desert Dirt House' },
      ],
    },
  });
  const storage = makeStorage(github);

  // Every typed form normalizes to XXX-XXX before the lookup — spaces and
  // dashes are stripped ('dly 0bn' -> 'DLY0BN' -> 'DLY-0BN').
  assert.equal((await storage.findEntryById('DLY-0BN')).name, 'Desert Dirt House');
  assert.equal((await storage.findEntryById('dly0bn')).name, 'Desert Dirt House');
  assert.equal((await storage.findEntryById('dly 0bn')).name, 'Desert Dirt House');
  assert.equal(await storage.findEntryById('dly 0bn7'), null); // 7 alnum chars — not an ID
  assert.deepEqual(await storage.findEntryById('1bf1h9'), await storage.findEntryById('1BF-1H9'));
});

test('findEntryById returns null for unknown IDs, bad input and an empty catalog', async () => {
  const github = fakeGitHub({ index: { schemaVersion: 1, plates: [{ id: '1BF-1H9' }] } });
  const storage = makeStorage(github);

  assert.equal(await storage.findEntryById('ZZZ-999'), null);
  assert.equal(await storage.findEntryById(''), null);
  assert.equal(await storage.findEntryById(null), null);
  assert.equal(await storage.findEntryById(undefined), null);
  // Entries with a non-ID id never match (normalizeId returns null for them
  // — null !== normalized, so no accidental hit).
  assert.equal(await makeStorage(fakeGitHub({ index: { plates: [{ id: null }] } })).findEntryById('1BF-1H9'), null);
  // An empty catalog is null, not a throw.
  assert.equal(await makeStorage(fakeGitHub()).findEntryById('1BF-1H9'), null);
});

// -------------------------------------------------------------- findDuplicate

test('findDuplicate matches either fingerprint of a fingerprinted entry', async () => {
  const plate = {
    id: '1BF-1H9',
    name: 'The Ruined Shrine',
    sha256: sha256Hex(PLATE), // the published (author-injected) bytes
    sourceSha256: sha256Hex(SOURCE), // the submitted bytes
  };
  const storage = makeStorage(fakeGitHub({ index: { schemaVersion: 1, plates: [plate] } }));

  // Re-submitting the file downloaded from the catalog matches sha256.
  const byPublished = await storage.findDuplicate(sha256Hex(PLATE), PLATE.length);
  assert.deepEqual(byPublished, plate);
  // Re-uploading the original export (any file name) matches sourceSha256.
  const bySource = await storage.findDuplicate(sha256Hex(SOURCE), SOURCE.length);
  assert.deepEqual(bySource, plate);
  // Different content, same size, no fingerprint match -> not a duplicate.
  assert.equal(await storage.findDuplicate(sha256Hex(Buffer.alloc(PLATE.length)), PLATE.length), null);
});

test('findDuplicate returns null on an empty or unmatched catalog', async () => {
  assert.equal(await makeStorage(fakeGitHub()).findDuplicate(sha256Hex(SOURCE), SOURCE.length), null);
  const other = { id: 'ZZZ-999', name: 'Other', sha256: sha256Hex(Buffer.from('other')) };
  assert.equal(
    await makeStorage(fakeGitHub({ index: { schemaVersion: 1, plates: [other] } })).findDuplicate(
      sha256Hex(SOURCE),
      SOURCE.length
    ),
    null
  );
});

test('findDuplicate fingerprints legacy files (no index fingerprints) once per process', async () => {
  const published = Buffer.from('the legacy published bytes');
  const plate = {
    id: 'OLD-001',
    name: 'Old plate',
    file: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/OLD-001.buildplate',
    sizeBytes: published.length,
  };
  let downloads = 0;
  const fetchImpl = async (url) => {
    downloads++;
    assert.equal(url, plate.file);
    return { ok: true, arrayBuffer: async () => published };
  };
  const storage = createStorage(
    makeConfig('dev'),
    { github: fakeGitHub({ index: { schemaVersion: 1, plates: [plate] } }), fetchImpl }
  );

  // The legacy entry has no fingerprints, so its published file is hashed
  // once and cached.
  assert.deepEqual(await storage.findDuplicate(sha256Hex(published), published.length), plate);
  assert.equal(downloads, 1);
  assert.deepEqual(await storage.findDuplicate(sha256Hex(published), published.length), plate); // cached
  assert.equal(downloads, 1);
  assert.equal(await storage.findDuplicate(sha256Hex(SOURCE), SOURCE.length), null);
  assert.equal(downloads, 1);
});

test('findDuplicate skips the legacy download when the size cannot match', async () => {
  const plate = {
    id: 'OLD-001',
    name: 'Old plate',
    file: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/OLD-001.buildplate',
    sizeBytes: 9999,
  };
  let downloads = 0;
  const fetchImpl = async () => {
    downloads++;
    return { ok: true, arrayBuffer: async () => Buffer.alloc(0) };
  };
  const storage = createStorage(
    makeConfig('dev'),
    { github: fakeGitHub({ index: { schemaVersion: 1, plates: [plate] } }), fetchImpl }
  );

  assert.equal(await storage.findDuplicate(sha256Hex(SOURCE), SOURCE.length), null);
  assert.equal(downloads, 0); // never downloaded
});

test('findDuplicate survives a failed legacy download', async () => {
  const plate = {
    id: 'OLD-001',
    name: 'Old plate',
    file: 'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/OLD-001.buildplate',
    sizeBytes: SOURCE.length,
  };
  const fetchImpl = async () => ({ ok: false, status: 404 });
  const storage = createStorage(
    makeConfig('dev'),
    { github: fakeGitHub({ index: { schemaVersion: 1, plates: [plate] } }), fetchImpl }
  );

  assert.equal(await storage.findDuplicate(sha256Hex(SOURCE), SOURCE.length), null);
});

test('publish without sourceSha256 refuses to run (the fingerprint is required)', async () => {
  const storage = makeStorage(fakeGitHub());
  await assert.rejects(
    () => storage.publish({ id: 'AAA-111', plateBuffer: PLATE, previewBuffer: null, meta: META, author: AUTHOR }),
    /sourceSha256/
  );
});

test('publish records both content fingerprints in the entry it commits', async () => {
  const github = fakeGitHub();
  await makeStorage(github).publish({
    id: 'AAA-111',
    plateBuffer: PLATE,
    previewBuffer: null,
    meta: META,
    author: AUTHOR,
    sourceSha256: sha256Hex(SOURCE),
  });

  const entry = storedIndex(github).plates[0];
  assert.equal(entry.sha256, sha256Hex(PLATE)); // injected bytes = catalog file bytes
  assert.equal(entry.sourceSha256, sha256Hex(SOURCE)); // submitted bytes
  // And the committed file itself still hashes to the entry's sha256.
  assert.equal(sha256Hex(github.store.get('files/AAA-111.buildplate')), entry.sha256);
});

// ------------------------------------------------------------------- remove

test('remove deletes the plate file, the thumbnail and the index entry', async () => {
  const github = fakeGitHub({
    files: {
      'files/DLY-0BN.buildplate': PLATE,
      'files/DLY-0BN.png': PREVIEW,
      'files/AAA-111.buildplate': Buffer.from('another plate'),
    },
    index: {
      schemaVersion: 1,
      plates: [
        { id: 'DLY-0BN', name: 'Desert Dirt House', file: 'https://raw.example/DLY-0BN.buildplate' },
        { id: 'AAA-111', name: 'Other', file: 'https://raw.example/AAA-111.buildplate' },
      ],
    },
  });
  const storage = makeStorage(github);

  await storage.remove('dly0bn'); // any display form normalizes

  // Both files gone, the other plate's file untouched.
  assert.equal(github.store.has('files/DLY-0BN.buildplate'), false);
  assert.equal(github.store.has('files/DLY-0BN.png'), false);
  assert.equal(github.store.has('files/AAA-111.buildplate'), true);
  // Exact repo paths and commit messages.
  assert.deepEqual(
    github.calls.deleteFile.map(({ path, message }) => ({ path, message })),
    [
      { path: 'files/DLY-0BN.buildplate', message: 'community: remove buildplate file DLY-0BN' },
      { path: 'files/DLY-0BN.png', message: 'community: remove buildplate thumbnail DLY-0BN' },
    ]
  );
  // The index commit drops exactly the removed entry.
  assert.deepEqual(github.calls.updateIndexRemoval, ['DLY-0BN']);
  assert.deepEqual(
    storedIndex(github).plates.map((plate) => plate.id),
    ['AAA-111']
  );
});

test('remove is idempotent: a plate without a thumbnail still removes cleanly', async () => {
  const github = fakeGitHub({
    files: { 'files/DLY-0BN.buildplate': PLATE },
    index: { schemaVersion: 1, plates: [{ id: 'DLY-0BN', name: 'X' }] },
  });
  const storage = makeStorage(github);

  await storage.remove('DLY-0BN'); // no thumbnail in the store — its delete just finds nothing

  assert.equal(github.store.has('files/DLY-0BN.buildplate'), false);
  assert.deepEqual(storedIndex(github).plates, []);
  // The thumbnail deletion is still requested — idempotent on the real
  // client, where a 404 answers false without any commit.
  assert.deepEqual(
    github.calls.deleteFile.map((call) => call.path),
    ['files/DLY-0BN.buildplate', 'files/DLY-0BN.png']
  );
});

test('remove rejects a malformed ID before touching GitHub', async () => {
  const github = fakeGitHub();
  const storage = makeStorage(github);

  await assert.rejects(() => storage.remove('nonsense'), /valid community ID/);
  assert.equal(github.calls.deleteFile.length, 0);
  assert.equal(github.calls.updateIndexRemoval.length, 0);
});

// --------------------------------------------------------------- construction

test('createStorage without deps.github builds the real client from the config (no network yet)', () => {
  const storage = createStorage(makeConfig('dev'));
  assert.equal(storage.repo, REPO);
  assert.equal(storage.branch, 'dev');
  assert.equal(typeof storage.publish, 'function');
});

test('createStorage rejects configs without a branch or a repository', () => {
  assert.throws(() => createStorage({ githubRepo: REPO, githubToken: 't' }, {}), /config\.branch/);
  assert.throws(() => createStorage({ branch: 'dev', githubToken: 't' }, {}), /config\.githubRepo/);
});

test('createStorage without deps.github needs the token to build the real client', () => {
  assert.throws(() => createStorage({ branch: 'dev', githubRepo: REPO }), /token/);
});

test('listEntries returns every plate in index order, junk filtered out', async () => {
  const first = buildIndexEntry({
    id: '1BF-1H9',
    meta: META,
    author: AUTHOR,
    file: 'files/1BF-1H9.buildplate',
    thumbnail: 'files/1BF-1H9.png',
    sizeBytes: 12,
    sha256: 'a',
    sourceSha256: 'b',
  });
  const second = buildIndexEntry({
    id: 'DLY-0BN',
    meta: META,
    author: AUTHOR,
    file: 'files/DLY-0BN.buildplate',
    thumbnail: 'files/DLY-0BN.png',
    sizeBytes: 15,
    sha256: 'c',
    sourceSha256: 'd',
  });
  const github = fakeGitHub({ index: { schemaVersion: 1, plates: [null, first, 'junk', second] } });
  const storage = makeStorage(github);

  const entries = await storage.listEntries();
  assert.deepEqual(entries.map((entry) => entry.id), ['1BF-1H9', 'DLY-0BN']);
  assert.equal(entries[0].author.discordId, '123');
  assert.equal(github.calls.getIndex, 1);
});

test('listEntries on an empty or missing index is an empty array', async () => {
  const seeded = makeStorage(fakeGitHub({ index: { schemaVersion: 1, plates: [] } }));
  assert.deepEqual(await seeded.listEntries(), []);

  const bare = makeStorage(fakeGitHub({})); // no index.json at all
  assert.deepEqual(await bare.listEntries(), []);
});
