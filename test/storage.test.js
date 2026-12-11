// Tests for the storage adapters (shared spec, section 4) with the GitHub and
// B2 clients replaced by in-memory fakes — no network.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createStorage, buildIndexEntry, REPO_FILES_DIR } from '../src/storage.js';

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

function makeConfig(storage) {
  return {
    storage,
    githubToken: 'gh',
    websiteRepo: 'ApaceProject/ApaceProject.github.io',
    websiteBranch: 'dev',
    b2: { keyId: 'k', applicationKey: 'a', bucket: 'apace-buildplates' },
  };
}

function fakeGitHub({ index } = {}) {
  const calls = { putFile: [], updateIndex: [] };
  return {
    calls,
    async getIndex() {
      return { index: index ?? { schemaVersion: 1, plates: [] }, sha: index ? 'sha' : null };
    },
    async putFile(path, content, message) {
      calls.putFile.push({ path, content, message });
    },
    async updateIndex(entry) {
      calls.updateIndex.push(entry);
    },
  };
}

function fakeB2({ fileNames = [] } = {}) {
  const calls = { uploadFile: [] };
  return {
    calls,
    async uploadFile(options) {
      calls.uploadFile.push(options);
    },
    async listFileNames() {
      return fileNames;
    },
    async publicUrl(fileName) {
      return `https://f000.backblazeb2.com/file/apace-buildplates/${fileName}`;
    },
  };
}

test('buildIndexEntry fills every catalog field', () => {
  const entry = buildIndexEntry({
    id: '1BF-1H9',
    meta: META,
    author: AUTHOR,
    file: 'community/files/1BF-1H9.buildplate',
    thumbnail: 'community/files/1BF-1H9.png',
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

test('repo mode (default) commits files with site-relative paths and updates the index', async () => {
  const github = fakeGitHub();
  const b2 = fakeB2();
  const storage = createStorage(makeConfig('repo'), { github, b2 });

  assert.equal(storage.mode, 'repo');
  const result = await storage.publish({
    id: '1BF-1H9',
    plateBuffer: PLATE,
    previewBuffer: PREVIEW,
    meta: META,
    author: AUTHOR,
  });

  assert.deepEqual(
    github.calls.putFile.map((c) => c.path),
    [`${REPO_FILES_DIR}/1BF-1H9.buildplate`, `${REPO_FILES_DIR}/1BF-1H9.png`]
  );
  assert.deepEqual(github.calls.putFile[0].content, PLATE);
  assert.deepEqual(github.calls.putFile[1].content, PREVIEW);

  const entry = github.calls.updateIndex[0];
  assert.equal(entry.file, 'community/files/1BF-1H9.buildplate');
  assert.equal(entry.thumbnail, 'community/files/1BF-1H9.png');
  assert.equal(entry.id, '1BF-1H9');
  assert.deepEqual(entry.author, AUTHOR);
  assert.deepEqual(b2.calls.uploadFile, []); // b2 is never touched in repo mode
  assert.deepEqual(result, {
    fileUrl: 'community/files/1BF-1H9.buildplate',
    thumbnailUrl: 'community/files/1BF-1H9.png',
  });
});

test('repo mode without a preview commits only the plate and sets thumbnail null', async () => {
  const github = fakeGitHub();
  const storage = createStorage(makeConfig('repo'), { github });
  await storage.publish({ id: 'AAA-111', plateBuffer: PLATE, previewBuffer: null, meta: META, author: AUTHOR });

  assert.deepEqual(github.calls.putFile.map((c) => c.path), ['community/files/AAA-111.buildplate']);
  assert.equal(github.calls.updateIndex[0].thumbnail, null);
});

test('b2 mode uploads to the bucket and writes absolute B2 URLs into the repo index', async () => {
  const github = fakeGitHub();
  const b2 = fakeB2();
  const storage = createStorage(makeConfig('b2'), { github, b2 });

  const result = await storage.publish({
    id: '1BF-1H9',
    plateBuffer: PLATE,
    previewBuffer: PREVIEW,
    meta: META,
    author: AUTHOR,
  });

  assert.equal(storage.mode, 'b2');
  assert.deepEqual(
    b2.calls.uploadFile.map((u) => [u.fileName, u.contentType]),
    [
      ['plates/1BF-1H9.buildplate', 'application/zip'],
      ['plates/1BF-1H9.png', 'image/png'],
    ]
  );
  assert.deepEqual(b2.calls.uploadFile[0].data, PLATE);

  // The index STILL lives in the repo, with absolute URLs.
  assert.equal(github.calls.updateIndex.length, 1);
  const entry = github.calls.updateIndex[0];
  assert.equal(entry.file, 'https://f000.backblazeb2.com/file/apace-buildplates/plates/1BF-1H9.buildplate');
  assert.equal(entry.thumbnail, 'https://f000.backblazeb2.com/file/apace-buildplates/plates/1BF-1H9.png');
  assert.deepEqual(result, {
    fileUrl: 'https://f000.backblazeb2.com/file/apace-buildplates/plates/1BF-1H9.buildplate',
    thumbnailUrl: 'https://f000.backblazeb2.com/file/apace-buildplates/plates/1BF-1H9.png',
  });
});

test('listUsedIds reads the index in repo mode', async () => {
  const github = fakeGitHub({
    index: { schemaVersion: 1, plates: [{ id: '1BF-1H9' }, { id: 'zzz-999' }] },
  });
  const storage = createStorage(makeConfig('repo'), { github });
  assert.deepEqual(await storage.listUsedIds(), ['1BF-1H9', 'zzz-999']);
});

test('listUsedIds also reads the bucket listing in b2 mode (deduplicated, prefix-filtered)', async () => {
  const github = fakeGitHub({
    index: { schemaVersion: 1, plates: [{ id: '1BF-1H9' }] },
  });
  const b2 = fakeB2({
    fileNames: [
      'plates/1bf-1h9.buildplate', // same ID in another display form -> deduplicated
      'plates/2CD-2GH.png', // a stray file not in the index
      'other/dir/file.txt', // not under plates/ -> ignored
    ],
  });
  const storage = createStorage(makeConfig('b2'), { github, b2 });

  const ids = await storage.listUsedIds();
  assert.deepEqual(ids, ['1BF-1H9', '2CD-2GH']);
});

test('unknown storage mode is rejected', () => {
  assert.throws(() => createStorage({ storage: 'ftp' }), /Unknown storage mode/);
});
