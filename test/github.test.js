// Tests for the GitHub Contents API client and the community index logic
// (src/github.js), with the network layer (fetch) replaced by an in-memory
// fake of the Contents API — no real requests, no token.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addToIndex,
  removeFromIndex,
  createGitHubClient,
  INDEX_PATH,
  FILES_DIR,
  rawUrlFor,
} from '../src/github.js';

const REPO = 'ApaceProject/buildplates';
const BRANCH = 'dev';

function entry(id) {
  return { id, name: `Plate ${id}`, type: 'buildplate', file: `https://raw.githubusercontent.com/${REPO}/${BRANCH}/files/${id}.buildplate` };
}

/**
 * In-memory fake of the GitHub Contents API (GET, PUT and directory
 * listings). `initialFiles` seeds existing files (path -> Buffer-ish);
 * `putFailures` forces the next PUT(s) to fail with the given status/body
 * (and moves the stored sha, like a concurrent commit would).
 */
function createFakeGitHubApi({ initialFiles = {}, putFailures = [] } = {}) {
  const state = {
    files: new Map(Object.entries(initialFiles).map(([path, body]) => [path, Buffer.from(body)])),
    shas: new Map(Object.keys(initialFiles).map((path) => [path, `sha-0-${path}`])),
    puts: [], // recorded PUT bodies (parsed)
    deletes: [], // recorded DELETE bodies (parsed)
    calls: [], // recorded { method, path, ref }
  };
  let shaCounter = 0;
  const nextSha = () => `sha-${++shaCounter}`;

  async function fetchImpl(url, init = {}) {
    const request = new URL(url);
    // The repo itself is "owner/name" (contains a slash).
    const match = request.pathname.match(/^\/repos\/(.+)\/contents\/(.*)$/);
    assert.ok(match, `unexpected URL ${url}`);
    const [, repo, rawPath] = match;
    assert.equal(repo, REPO);
    const path = decodeURIComponent(rawPath);
    const method = init.method ?? 'GET';
    const ref = request.searchParams.get('ref') ?? undefined;
    state.calls.push({ method, path, ref });

    if (method === 'GET') {
      const direct = state.files.get(path);
      if (direct !== undefined) {
        return Response.json({
          content: direct.toString('base64'),
          encoding: 'base64',
          sha: state.shas.get(path),
          path,
        });
      }
      // Directory listing: entries derived from the stored file paths.
      const prefix = path === '' ? '' : `${path}/`;
      const names = new Set();
      for (const storedPath of state.files.keys()) {
        if (storedPath.startsWith(prefix)) {
          const rest = storedPath.slice(prefix.length);
          if (rest !== '') names.add(rest.split('/')[0]);
        }
      }
      if (path === '' || names.size > 0) {
        return Response.json([...names].sort().map((name) => ({ name, path: `${prefix}${name}`, type: 'file' })));
      }
      return new Response('{"message": "Not Found"}', { status: 404 });
    }

    if (method === 'PUT') {
      const failure = putFailures.shift();
      if (failure !== undefined) {
        // The stored sha moves — the sha the client cached is now stale.
        state.shas.set(path, `conflicting-${nextSha()}`);
        return new Response(failure.body, { status: failure.status });
      }
      const body = JSON.parse(init.body);
      assert.equal(body.branch, BRANCH, 'every PUT must commit to the bound branch');
      if (state.files.has(path) && body.sha !== state.shas.get(path)) {
        return new Response('{"message": "conflict"}', { status: 409 });
      }
      state.files.set(path, Buffer.from(body.content, 'base64'));
      state.shas.set(path, nextSha());
      state.puts.push(body);
      return Response.json({ content: { sha: state.shas.get(path) }, commit: { sha: 'commit-sha' } });
    }
    if (method === 'DELETE') {
      const body = JSON.parse(init.body);
      assert.equal(body.branch, BRANCH, 'every DELETE must commit to the bound branch');
      if (!state.files.has(path) || body.sha !== state.shas.get(path)) {
        return new Response('{"message": "conflict"}', { status: 409 });
      }
      state.deletes.push(body);
      state.files.delete(path);
      state.shas.delete(path);
      return Response.json({ content: null, commit: { sha: `delete-${nextSha()}` } });
    }
    throw new Error(`unexpected method ${method}`);
  }

  return { state, fetchImpl };
}

function createClient(api) {
  return createGitHubClient({
    token: 'test-token',
    repo: REPO,
    branch: BRANCH,
    fetchImpl: api.fetchImpl,
  });
}

// ----------------------------------------------------------------- rawUrlFor

test('rawUrlFor builds absolute raw URLs for one repo, branch and path', () => {
  assert.equal(
    rawUrlFor('ApaceProject/buildplates', 'dev', 'files/1BF-1H9.buildplate'),
    'https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/1BF-1H9.buildplate'
  );
  assert.equal(
    rawUrlFor('ApaceProject/buildplates', 'main', 'index.json'),
    'https://raw.githubusercontent.com/ApaceProject/buildplates/main/index.json'
  );
});

test('rawUrlFor URL-encodes the path segments', () => {
  assert.equal(
    rawUrlFor('owner/repo', 'dev', 'files/a b+c.png'),
    'https://raw.githubusercontent.com/owner/repo/dev/files/a%20b%2Bc.png'
  );
});

// ---------------------------------------------------------------- addToIndex

test('addToIndex prepends the new entry to an empty index', () => {
  const next = addToIndex({ schemaVersion: 1, plates: [] }, entry('1BF-1H9'));
  assert.equal(next.schemaVersion, 1);
  assert.equal(next.plates.length, 1);
  assert.equal(next.plates[0].id, '1BF-1H9');
});

test('addToIndex keeps newest first', () => {
  let index = { schemaVersion: 1, plates: [] };
  index = addToIndex(index, entry('AAA-111'));
  index = addToIndex(index, entry('BBB-222'));
  index = addToIndex(index, entry('CCC-333'));
  assert.deepEqual(
    index.plates.map((plate) => plate.id),
    ['CCC-333', 'BBB-222', 'AAA-111']
  );
});

test('addToIndex preserves unknown top-level fields and old entries', () => {
  const previous = {
    schemaVersion: 2, // a future schema must survive this v1 bot
    generatedBy: 'something-else',
    plates: [entry('AAA-111'), { id: 'ZZZ-999', someFutureField: true }],
  };
  const next = addToIndex(previous, entry('BBB-222'));
  assert.equal(next.schemaVersion, 2);
  assert.equal(next.generatedBy, 'something-else');
  assert.equal(next.plates.length, 3);
  assert.deepEqual(next.plates[0], entry('BBB-222'));
  assert.deepEqual(next.plates[2], { id: 'ZZZ-999', someFutureField: true }); // untouched
  // The previous index object itself is left alone.
  assert.equal(previous.plates.length, 2);
});

test('addToIndex seeds schemaVersion and plates on malformed input', () => {
  const next = addToIndex({}, entry('AAA-111'));
  assert.equal(next.schemaVersion, 1);
  assert.equal(next.plates.length, 1);
  assert.deepEqual(addToIndex(null, entry('AAA-111')), { schemaVersion: 1, plates: [entry('AAA-111')] });
});

// ------------------------------------------------------------------- putFile

test('putFile creates a missing file (no sha) and commits to the bound branch', async () => {
  const api = createFakeGitHubApi();
  const client = createClient(api);

  const newSha = await client.putFile('files/1BF-1H9.buildplate', Buffer.from('plate bytes'), 'add plate');

  assert.equal(api.state.files.get('files/1BF-1H9.buildplate').toString('utf8'), 'plate bytes');
  const [put] = api.state.puts;
  // The GET before the PUT asked for the bound branch (and got a 404 -> null).
  assert.deepEqual(api.state.calls, [
    { method: 'GET', path: 'files/1BF-1H9.buildplate', ref: BRANCH },
    { method: 'PUT', path: 'files/1BF-1H9.buildplate', ref: undefined },
  ]);
  // The PUT body: message + base64 content + branch, and NO sha (new file).
  assert.equal(put.message, 'add plate');
  assert.equal(put.branch, BRANCH);
  assert.equal(put.sha, undefined);
  assert.equal(Buffer.from(put.content, 'base64').toString('utf8'), 'plate bytes');
  assert.equal(typeof newSha, 'string'); // the new blob sha
});

test('putFile updates an existing file and carries the current sha', async () => {
  const api = createFakeGitHubApi({
    initialFiles: { 'files/1BF-1H9.buildplate': Buffer.from('plate bytes') },
  });
  const client = createClient(api);

  await client.putFile('files/1BF-1H9.buildplate', Buffer.from('plate bytes v2'), 'update plate');

  assert.equal(api.state.files.get('files/1BF-1H9.buildplate').toString('utf8'), 'plate bytes v2');
  assert.deepEqual(
    api.state.puts.map((put) => put.message),
    ['update plate']
  );
  // The PUT must carry the sha of the file it replaces.
  assert.equal(api.state.puts[0].sha, 'sha-0-files/1BF-1H9.buildplate');
  assert.equal(api.state.puts[0].branch, BRANCH);
});

test('putFile throws with the status and a body excerpt on other errors', async () => {
  const api = createFakeGitHubApi({ putFailures: [{ status: 500, body: '{"message":"Server Error"}' }] });
  const client = createClient(api);

  await assert.rejects(
    () => client.putFile('files/A.buildplate', Buffer.from('x'), 'add plate'),
    (error) => {
      assert.equal(error.status, 500);
      assert.match(error.message, /PUT files\/A\.buildplate failed: HTTP 500/);
      assert.match(error.message, /Server Error/);
      return true;
    }
  );
});

// ------------------------------------------------------------------ getIndex

test('getIndex seeds an empty catalog when index.json does not exist (404)', async () => {
  const api = createFakeGitHubApi();
  const client = createClient(api);

  assert.deepEqual(await client.getIndex(), { schemaVersion: 1, plates: [] });
  assert.deepEqual(api.state.calls, [{ method: 'GET', path: 'index.json', ref: BRANCH }]);
});

test('getIndex reads and parses the catalog from the bound branch', async () => {
  const seed = JSON.stringify({ schemaVersion: 1, plates: [entry('AAA-111')] });
  const api = createFakeGitHubApi({ initialFiles: { [INDEX_PATH]: Buffer.from(seed) } });
  const client = createClient(api);

  const index = await client.getIndex();
  assert.deepEqual(index, JSON.parse(seed));
});

test('getIndex rejects a catalog that is not a JSON object', async () => {
  const api = createFakeGitHubApi({ initialFiles: { [INDEX_PATH]: Buffer.from('[1, 2, 3]') } });
  const client = createClient(api);

  await assert.rejects(() => client.getIndex(), /index\.json does not contain a JSON object/);
});

// --------------------------------------------------------------- updateIndex

test('updateIndex commits the entry and keeps newest approved first', async () => {
  const seed = JSON.stringify({
    schemaVersion: 1,
    extraTopLevel: 'keep me',
    plates: [entry('AAA-111')],
  });
  const api = createFakeGitHubApi({ initialFiles: { [INDEX_PATH]: Buffer.from(seed) } });
  const client = createClient(api);

  await client.updateIndex(entry('BBB-222'));
  const stored = JSON.parse(api.state.files.get(INDEX_PATH).toString('utf8'));

  assert.equal(stored.extraTopLevel, 'keep me'); // unknown fields survive
  assert.deepEqual(
    stored.plates.map((plate) => plate.id),
    ['BBB-222', 'AAA-111']
  );
  // Pretty-printed JSON with a trailing newline.
  const raw = api.state.files.get(INDEX_PATH).toString('utf8');
  assert.ok(raw.endsWith('\n'));
  assert.equal(raw, `${JSON.stringify(stored, null, 2)}\n`);
  // Commit message and the branch field.
  assert.match(api.state.puts[0].message, /community: add buildplate BBB-222/);
  assert.equal(api.state.puts[0].branch, BRANCH);
  assert.equal(api.state.puts[0].sha, 'sha-0-index.json');
});

test('updateIndex creates a missing index.json as { schemaVersion: 1, plates: [entry] }', async () => {
  const api = createFakeGitHubApi();
  const client = createClient(api);

  await client.updateIndex(entry('AAA-111'));

  const stored = JSON.parse(api.state.files.get(INDEX_PATH).toString('utf8'));
  assert.deepEqual(stored, { schemaVersion: 1, plates: [entry('AAA-111')] });
  assert.equal(api.state.puts[0].sha, undefined); // nothing to replace yet
});

test('updateIndex retries once after a 409 conflict', async () => {
  const seed = JSON.stringify({ schemaVersion: 1, plates: [entry('AAA-111')] });
  // The first PUT always 409s (someone else committed between our GET and
  // PUT); the fake also injects a concurrent entry as part of the conflict.
  const api = createFakeGitHubApi({
    initialFiles: { [INDEX_PATH]: Buffer.from(seed) },
    putFailures: [{ status: 409, body: '{"message":"conflict"}' }],
  });
  const originalFetch = api.fetchImpl;
  api.fetchImpl = async (url, init) => {
    const response = await originalFetch(url, init);
    if (init?.method === 'PUT' && response.status === 409) {
      const current = JSON.parse(api.state.files.get(INDEX_PATH).toString('utf8'));
      current.plates.unshift(entry('CON-CUR')); // a concurrent approval
      api.state.files.set(INDEX_PATH, Buffer.from(JSON.stringify(current)));
    }
    return response;
  };
  const client = createClient(api);

  await client.updateIndex(entry('BBB-222'));
  const stored = JSON.parse(api.state.files.get(INDEX_PATH).toString('utf8'));
  assert.deepEqual(
    stored.plates.map((plate) => plate.id),
    ['BBB-222', 'CON-CUR', 'AAA-111']
  );
  // The retry re-read the index: GET, PUT(409), GET, PUT.
  assert.deepEqual(
    api.state.calls.map(({ method, path }) => [method, path]),
    [
      ['GET', 'index.json'],
      ['PUT', 'index.json'],
      ['GET', 'index.json'],
      ['PUT', 'index.json'],
    ]
  );
});

test('updateIndex retries once after a 422 conflict too', async () => {
  const seed = JSON.stringify({ schemaVersion: 1, plates: [entry('AAA-111')] });
  const api = createFakeGitHubApi({
    initialFiles: { [INDEX_PATH]: Buffer.from(seed) },
    putFailures: [{ status: 422, body: '{"message":"sha mismatch"}' }],
  });
  const client = createClient(api);

  await client.updateIndex(entry('BBB-222'));
  const stored = JSON.parse(api.state.files.get(INDEX_PATH).toString('utf8'));
  assert.deepEqual(
    stored.plates.map((plate) => plate.id),
    ['BBB-222', 'AAA-111']
  );
});

test('updateIndex gives up after one retry (a second conflict throws)', async () => {
  const seed = JSON.stringify({ schemaVersion: 1, plates: [entry('AAA-111')] });
  const api = createFakeGitHubApi({
    initialFiles: { [INDEX_PATH]: Buffer.from(seed) },
    putFailures: [
      { status: 409, body: '{"message":"conflict"}' },
      { status: 409, body: '{"message":"conflict"}' },
    ],
  });
  const client = createClient(api);

  await assert.rejects(
    () => client.updateIndex(entry('BBB-222')),
    (error) => {
      assert.equal(error.status, 409);
      assert.match(error.message, /PUT index\.json failed: HTTP 409/);
      return true;
    }
  );
});

// ------------------------------------------------------------- removeFromIndex

test('removeFromIndex drops the entry by ID (any display form) and keeps the rest', () => {
  const previous = {
    schemaVersion: 1,
    generatedBy: 'something-else',
    plates: [entry('AAA-111'), { id: 'bbb222', name: 'Odd display form' }, entry('ZZZ-999')],
  };
  const next = removeFromIndex(previous, 'BBB-222');

  assert.equal(next.generatedBy, 'something-else'); // unknown fields survive
  assert.deepEqual(
    next.plates.map((plate) => plate.id),
    ['AAA-111', 'ZZZ-999']
  );
  // The previous index object itself is left alone.
  assert.equal(previous.plates.length, 3);
});

test('removeFromIndex seeds schemaVersion and an empty plates array on malformed input', () => {
  assert.deepEqual(removeFromIndex({}, 'AAA-111'), { schemaVersion: 1, plates: [] });
  assert.deepEqual(removeFromIndex(null, 'AAA-111'), { schemaVersion: 1, plates: [] });
});

test('removeFromIndex keeps everything when the ID is not a community ID', () => {
  const previous = { schemaVersion: 1, plates: [entry('AAA-111')] };
  assert.deepEqual(removeFromIndex(previous, 'nonsense').plates.map((plate) => plate.id), ['AAA-111']);
});

// ------------------------------------------------------------------ deleteFile

test('deleteFile reads the sha first and commits the deletion to the bound branch', async () => {
  const api = createFakeGitHubApi({
    initialFiles: {
      'files/1BF-1H9.buildplate': Buffer.from('plate'),
      'index.json': Buffer.from('{}'),
    },
  });
  const client = createClient(api);

  assert.equal(await client.deleteFile('files/1BF-1H9.buildplate', 'remove plate'), true);

  assert.equal(api.state.files.has('files/1BF-1H9.buildplate'), false);
  assert.equal(api.state.deletes.length, 1);
  assert.equal(api.state.deletes[0].message, 'remove plate');
  assert.equal(api.state.deletes[0].branch, BRANCH);
  assert.equal(api.state.deletes[0].sha, 'sha-0-files/1BF-1H9.buildplate');
  assert.deepEqual(api.state.calls, [
    { method: 'GET', path: 'files/1BF-1H9.buildplate', ref: BRANCH },
    { method: 'DELETE', path: 'files/1BF-1H9.buildplate', ref: undefined },
  ]);
});

test('deleteFile answers false for a missing file (404) — removal is idempotent', async () => {
  const api = createFakeGitHubApi();
  const client = createClient(api);

  assert.equal(await client.deleteFile('files/NOPE-000.png', 'remove thumbnail'), false);
  assert.deepEqual(api.state.calls, [{ method: 'GET', path: 'files/NOPE-000.png', ref: BRANCH }]);
  assert.equal(api.state.deletes.length, 0); // nothing committed
});

// --------------------------------------------------------- updateIndexRemoval

test('updateIndexRemoval commits the index without the entry, retry and all', async () => {
  const seed = JSON.stringify({
    schemaVersion: 1,
    extraTopLevel: 'keep me',
    plates: [entry('BBB-222'), entry('AAA-111')],
  });
  const api = createFakeGitHubApi({ initialFiles: { [INDEX_PATH]: Buffer.from(seed) } });
  const client = createClient(api);

  await client.updateIndexRemoval('AAA-111');

  const stored = JSON.parse(api.state.files.get(INDEX_PATH).toString('utf8'));
  assert.equal(stored.extraTopLevel, 'keep me');
  assert.deepEqual(
    stored.plates.map((plate) => plate.id),
    ['BBB-222']
  );
  assert.match(api.state.puts[0].message, /community: remove buildplate AAA-111/);
  assert.equal(api.state.puts[0].branch, BRANCH);
  assert.equal(api.state.puts[0].sha, 'sha-0-index.json');
});

// ----------------------------------------------------------------- listFiles

test('listFiles returns the file names under files/ on the bound branch', async () => {
  const api = createFakeGitHubApi({
    initialFiles: {
      'files/1BF-1H9.buildplate': Buffer.from('plate'),
      'files/1BF-1H9.png': Buffer.from('png'),
      'index.json': Buffer.from('{}'),
    },
  });
  const client = createClient(api);

  assert.deepEqual(await client.listFiles(), ['1BF-1H9.buildplate', '1BF-1H9.png']);
  assert.deepEqual(api.state.calls, [{ method: 'GET', path: FILES_DIR, ref: BRANCH }]);
});

test('listFiles returns [] when the files/ directory does not exist (404)', async () => {
  const api = createFakeGitHubApi();
  const client = createClient(api);

  assert.deepEqual(await client.listFiles(), []);
});

// --------------------------------------------------------- client construction

test('createGitHubClient rejects a missing token, repo or branch', () => {
  assert.throws(() => createGitHubClient({ repo: REPO, branch: BRANCH }), /token/);
  assert.throws(() => createGitHubClient({ token: 't', branch: BRANCH }), /repo/);
  assert.throws(() => createGitHubClient({ token: 't', repo: REPO }), /branch/);
  assert.throws(() => createGitHubClient({ token: 't', repo: REPO, branch: BRANCH, fetchImpl: null }), /fetch/);
});

test('createGitHubClient exposes the bound repo and branch', () => {
  const client = createGitHubClient({ token: 't', repo: REPO, branch: BRANCH });
  assert.equal(client.repo, REPO);
  assert.equal(client.branch, BRANCH);
});
