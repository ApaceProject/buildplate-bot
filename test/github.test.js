// Tests for the GitHub Contents API client and the community index logic,
// with the network layer (fetch) replaced by an in-memory fake of the
// Contents API — no real requests, no token (shared spec, sections 4, 5, 6).

import test from 'node:test';
import assert from 'node:assert/strict';

import { addToIndex, createGitHubClient, INDEX_PATH } from '../src/github.js';

function entry(id) {
  return { id, name: `Plate ${id}`, type: 'buildplate', file: `community/files/${id}.buildplate` };
}

/** In-memory fake of the GitHub Contents API (just GET and PUT). */
function createFakeGitHubApi({ initialFiles = {}, putFailures = [] } = {}) {
  const state = {
    files: new Map(Object.entries(initialFiles)), // path -> Buffer
    puts: [], // recorded PUT bodies
    calls: [], // recorded { method, path }
  };
  let shaCounter = 0;
  const nextSha = () => `sha-${++shaCounter}`;

  const api = {
    state,
    async fetchImpl(url, init = {}) {
      const request = new URL(url);
      // The repo itself is "owner/name" (contains a slash).
      const match = request.pathname.match(/^\/repos\/(.+)\/contents\/(.+)$/);
      assert.ok(match, `unexpected URL ${url}`);
      const [, repo, rawPath] = match;
      assert.equal(repo, 'ApaceProject/ApaceProject.github.io');
      const path = decodeURIComponent(rawPath);
      const method = init.method ?? 'GET';
      state.calls.push({ method, path });

      if (method === 'GET') {
        const content = state.files.get(path);
        if (content === undefined) {
          return new Response('{"message": "Not Found"}', { status: 404 });
        }
        const sha = state.shas.get(path);
        return Response.json({
          content: content.toString('base64'),
          encoding: 'base64',
          sha,
          path,
        });
      }

      if (method === 'PUT') {
        const failure = putFailures.shift();
        if (failure !== undefined) {
          state.shas.set(path, `conflicting-${nextSha()}`); // sha moves on
          return new Response(failure.body, { status: failure.status });
        }
        const body = JSON.parse(init.body);
        assert.equal(body.branch, 'dev');
        if (state.files.has(path) && body.sha !== state.shas.get(path)) {
          return new Response('{"message": "conflict"}', { status: 409 });
        }
        state.files.set(path, Buffer.from(body.content, 'base64'));
        state.shas.set(path, nextSha());
        state.puts.push(body);
        return Response.json({ content: { sha: state.shas.get(path) } });
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
  // Seed sha map alongside files.
  state.shas = new Map(Object.keys(initialFiles).map((path) => [path, `sha-0-${path}`]));
  return api;
}

function createClient(api) {
  return createGitHubClient({
    token: 'test-token',
    repo: 'ApaceProject/ApaceProject.github.io',
    branch: 'dev',
    fetch: api.fetchImpl,
  });
}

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
    index.plates.map((p) => p.id),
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
});

test('addToIndex seeds schemaVersion and plates on malformed input', () => {
  const next = addToIndex({}, entry('AAA-111'));
  assert.equal(next.schemaVersion, 1);
  assert.equal(next.plates.length, 1);
});

// ------------------------------------------------------- updateIndex / GET/PUT

test('getIndex seeds an empty catalog when index.json does not exist yet', async () => {
  const api = createFakeGitHubApi();
  const client = createClient(api);
  const { index, sha } = await client.getIndex();
  assert.deepEqual(index, { schemaVersion: 1, plates: [] });
  assert.equal(sha, null);
});

test('updateIndex commits the entry and keeps newest approved first', async () => {
  const seed = JSON.stringify({
    schemaVersion: 1,
    extraTopLevel: 'keep me',
    plates: [entry('AAA-111')],
  });
  const api = createFakeGitHubApi({
    initialFiles: { [INDEX_PATH]: Buffer.from(seed) },
  });
  const client = createClient(api);

  await client.updateIndex(entry('BBB-222'));
  const stored = JSON.parse(api.state.files.get(INDEX_PATH).toString('utf8'));

  assert.equal(stored.extraTopLevel, 'keep me');
  assert.deepEqual(
    stored.plates.map((p) => p.id),
    ['BBB-222', 'AAA-111']
  );
  assert.equal(stored.plates[0].file, 'community/files/BBB-222.buildplate');
  assert.match(api.state.puts[0].message, /community: add buildplate BBB-222/);
});

test('updateIndex retries once after a 409 conflict', async () => {
  const seed = JSON.stringify({ schemaVersion: 1, plates: [entry('AAA-111')] });
  // First PUT always 409s (someone else committed between our GET and PUT);
  // the fake also injects a concurrent entry as part of the conflict.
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
    stored.plates.map((p) => p.id),
    ['BBB-222', 'CON-CUR', 'AAA-111']
  );
});

test('putFile creates a missing file and updates an existing one', async () => {
  const api = createFakeGitHubApi();
  const client = createClient(api);

  await client.putFile('community/files/1BF-1H9.buildplate', Buffer.from('plate bytes'), 'add plate');
  await client.putFile('community/files/1BF-1H9.buildplate', Buffer.from('plate bytes v2'), 'update plate');

  assert.equal(api.state.files.get('community/files/1BF-1H9.buildplate').toString('utf8'), 'plate bytes v2');
  assert.deepEqual(
    api.state.puts.map((p) => p.message),
    ['add plate', 'update plate']
  );
  // The second PUT must carry the sha of the file it replaces.
  assert.ok(api.state.puts[1].sha);
  assert.equal(api.state.puts[0].sha, undefined);
});
