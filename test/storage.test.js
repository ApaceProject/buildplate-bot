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
import { addToIndex } from '../src/github.js';

const REPO = 'ApaceProject/buildplates';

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
  const calls = { putFile: [], updateIndex: [], listFiles: 0, getIndex: 0 };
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
