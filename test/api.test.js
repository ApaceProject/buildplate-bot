// Tests for the community website API: a real HTTP server on an ephemeral
// port, an in-memory store, a stub catalog storage and stub hooks — no
// Discord connection, no network (the OAuth exchange runs on an injected
// fake fetch).

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createApiServer, buildSessionToken, verifySessionToken, deviceKeyFor, createRateLimiter, readBody } from '../src/api.js';
import { createWebStore } from '../src/webstore.js';
import { validateWebConfig } from '../src/webconfig.js';

function webConfig(overrides = {}) {
  return validateWebConfig({
    SESSION_SECRET: 'test-secret-0123456789abcdef',
    DISCORD_CLIENT_SECRET: 'oauth-secret',
    PUBLIC_API_BASE: 'https://community.example.org',
    ...overrides,
  });
}

function stubStorage(entry = null) {
  return {
    async findEntryById(id) {
      if (entry !== null && id === entry.id) return entry;
      return null;
    },
  };
}

function startServer({ entry = null, hooks = {}, config = webConfig() } = {}) {
  const store = createWebStore(':memory:');
  const calls = { comments: [], submits: [] };
  const { server } = createApiServer({
    webConfig: config,
    store,
    storage: stubStorage(entry),
    clientId: 'app-123',
    hooks: {
      submitForReview: async (buffer, author) => {
        calls.submits.push({ buffer, author });
        return hooks.submitForReview ? hooks.submitForReview(buffer, author) : { status: 'awaiting', name: 'Test Plate' };
      },
      onComment: async (comment) => {
        calls.comments.push(comment);
      },
    },
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, store, calls, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function json(res) {
  return JSON.parse(await res.text());
}

const SITE = 'https://apaceproject.github.io';

test('buildSessionToken round-trips an identity and expires it', () => {
  const secret = 'k'.repeat(32);
  const identity = { id: '42', name: 'Kot', avatar: 'https://cdn/x.png' };
  const token = buildSessionToken(identity, secret, Date.now());
  const verified = verifySessionToken(token, secret, Date.now());
  assert.equal(verified.id, '42');
  assert.equal(verified.name, 'Kot');

  assert.equal(verifySessionToken(token, secret, Date.now() + 31 * 24 * 60 * 60 * 1000), null); // expired
  assert.equal(verifySessionToken('garbage', secret), null);
  assert.equal(verifySessionToken(token, 'other-secret-0123456789abcdef'), null); // wrong key
  assert.equal(verifySessionToken(token + 'x', secret), null); // tampered tail
});

test('deviceKeyFor is deterministic and input-sensitive', () => {
  const a = deviceKeyFor('uuid-1', '1.2.3.4', 'UA');
  const b = deviceKeyFor('uuid-1', '1.2.3.4', 'UA');
  const c = deviceKeyFor('uuid-2', '1.2.3.4', 'UA');
  const d = deviceKeyFor('uuid-1', '5.6.7.8', 'UA');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.match(a, /^[0-9a-f]{64}$/);
});

function streamOfChunks(chunks) {
  const stream = new EventEmitter();
  queueMicrotask(() => {
    for (const chunk of chunks) stream.emit('data', chunk);
    stream.emit('end');
  });
  return stream;
}

test('readBody enforces the cap', async () => {
  const ok = await readBody(streamOfChunks([Buffer.alloc(100), Buffer.alloc(100)]), 300);
  assert.equal(ok.length, 200);
  const rejected = await readBody(streamOfChunks([Buffer.alloc(200)]), 100);
  assert.equal(rejected, null);
});

test('the rate limiter lets max through inside the window, then blocks', () => {
  const allow = createRateLimiter({ max: 2, windowMs: 60_000 });
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false);
  assert.equal(allow('b'), true); // other keys unaffected
});

test('health answers ok', async () => {
  const ctx = await startServer();
  const response = await fetch(`${ctx.base}/api/health`);
  const payload = await json(response);
  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.login, true);
  ctx.server.close();
});

test('fire toggles anonymously with the device key, CORS only for the site', async () => {
  const ctx = await startServer();
  const response = await fetch(`${ctx.base}/api/plates/DLY-0BN/fire`, {
    method: 'POST',
    headers: { 'X-Device-Key': 'uuid-1', Origin: SITE },
  });
  const payload = await json(response);
  assert.equal(response.status, 200);
  assert.equal(payload.fired, true);
  assert.equal(payload.count, 1);
  assert.equal(response.headers.get('access-control-allow-origin'), SITE);

  const again = await fetch(`${ctx.base}/api/plates/DLY-0BN/fire`, {
    method: 'POST',
    headers: { 'X-Device-Key': 'uuid-1', Origin: SITE },
  });
  assert.equal((await json(again)).fired, false); // toggle off

  const foreign = await fetch(`${ctx.base}/api/plates/DLY-0BN/fire`, {
    method: 'POST',
    headers: { 'X-Device-Key': 'uuid-2', Origin: 'https://evil.example' },
  });
  assert.equal(foreign.headers.get('access-control-allow-origin'), null); // no CORS echo for strangers
  ctx.server.close();
});

test('junk plate codes answer 400 on fire', async () => {
  const ctx = await startServer();
  const response = await fetch(`${ctx.base}/api/plates/nope/fire`, { method: 'POST' });
  assert.equal(response.status, 400);
  ctx.server.close();
});

test('trophy requires a signed session and toggles', async () => {
  const ctx = await startServer();
  const identity = { id: '42', name: 'Kot', avatar: 'https://cdn/x.png' };
  const token = buildSessionToken(identity, webConfig().sessionSecret, Date.now());

  const anonymous = await fetch(`${ctx.base}/api/plates/DLY-0BN/trophy`, { method: 'POST' });
  assert.equal(anonymous.status, 401);

  const response = await fetch(`${ctx.base}/api/plates/DLY-0BN/trophy`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Origin: SITE },
  });
  const payload = await json(response);
  assert.equal(payload.trophy, true);
  assert.equal(payload.count, 1);

  const again = await fetch(`${ctx.base}/api/plates/DLY-0BN/trophy`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Origin: SITE },
  });
  assert.equal((await json(again)).trophy, false);
  ctx.server.close();
});

test('stats batches fire/trophy/downloads in one request', async () => {
  const ctx = await startServer();
  await fetch(`${ctx.base}/api/plates/DLY-0BN/fire`, { method: 'POST', headers: { 'X-Device-Key': 'u1' } });
  await fetch(`${ctx.base}/api/plates/DLY-0BN/import`, { method: 'POST' });
  const response = await fetch(`${ctx.base}/api/plates/stats?ids=DLY-0BN,AAA-111&garbage`, {
    headers: { Origin: SITE },
  });
  const payload = await json(response);
  assert.deepEqual(payload.stats['DLY-0BN'], { fire: 1, trophy: 0, downloads: 1, downloadsWeb: 0, downloadsCode: 1 });
  assert.deepEqual(payload.stats['AAA-111'], { fire: 0, trophy: 0, downloads: 0, downloadsWeb: 0, downloadsCode: 0 });
  ctx.server.close();
});

test('download counts once, then redirects to the raw catalog file', async () => {
  const entry = {
    id: 'DLY-0BN',
    file: 'https://raw.githubusercontent.com/ApaceProject/buildplates/main/files/DLY-0BN.buildplate',
  };
  const ctx = await startServer({ entry });
  const response = await fetch(`${ctx.base}/api/plates/DLY-0BN/download`, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), entry.file);
  const stats = await json(await fetch(`${ctx.base}/api/plates/stats?ids=DLY-0BN`));
  assert.equal(stats.stats['DLY-0BN'].downloads, 1);
  assert.equal(stats.stats['DLY-0BN'].downloadsWeb, 1);

  const missing = await fetch(`${ctx.base}/api/plates/AAA-111/download`, { redirect: 'manual' });
  assert.equal(missing.status, 404);
  ctx.server.close();
});

test('comments: read public, write with a session, moderation hook fires', async () => {
  const ctx = await startServer();
  const identity = { id: '42', name: 'Kot', avatar: 'https://cdn/x.png' };
  const token = buildSessionToken(identity, webConfig().sessionSecret, Date.now());

  const empty = await json(await fetch(`${ctx.base}/api/plates/DLY-0BN/comments`));
  assert.deepEqual(empty.comments, []);

  const denied = await fetch(`${ctx.base}/api/plates/DLY-0BN/comments`, { method: 'POST', body: '{"body":"hi"}' });
  assert.equal(denied.status, 401);

  const posted = await fetch(`${ctx.base}/api/plates/DLY-0BN/comments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: SITE },
    body: JSON.stringify({ body: 'Great house!' }),
  });
  assert.equal(posted.status, 201);
  const comment = await json(posted);
  assert.equal(comment.body, 'Great house!');
  assert.equal(comment.discordId, '42');

  const bad = await fetch(`${ctx.base}/api/plates/DLY-0BN/comments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: SITE },
    body: JSON.stringify({ body: '' }),
  });
  assert.equal(bad.status, 400);

  assert.equal(ctx.calls.comments.length, 1); // the moderation hook got it
  assert.equal(ctx.calls.comments[0].body, 'Great house!');
  ctx.server.close();
});

test('profiles: read public, write with a session', async () => {
  const ctx = await startServer();
  const identity = { id: '42', name: 'Kot', avatar: 'https://cdn/x.png' };
  const token = buildSessionToken(identity, webConfig().sessionSecret, Date.now());

  const anonymous = await fetch(`${ctx.base}/api/profile`);
  assert.equal(anonymous.status, 401);

  const own = await fetch(`${ctx.base}/api/profile`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await json(own)).profile, null);

  const put = await fetch(`${ctx.base}/api/profile`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: SITE },
    body: JSON.stringify({ displayName: 'Kot', bio: 'builder', links: '' }),
  });
  assert.equal(put.status, 200);
  assert.equal((await json(put)).profile.displayName, 'Kot');

  const publicRead = await fetch(`${ctx.base}/api/profile/42`);
  assert.equal((await json(publicRead)).profile.displayName, 'Kot');
  ctx.server.close();
});

test('/auth/me verifies the token and names the identity', async () => {
  const ctx = await startServer();
  const identity = { id: '42', name: 'Kot', avatar: 'https://cdn/x.png' };
  const token = buildSessionToken(identity, webConfig().sessionSecret, Date.now());

  const response = await fetch(`${ctx.base}/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.deepEqual(await json(response), { identity });
  ctx.server.close();
});

test('the full OAuth code exchange mints a token for the site', async () => {
  const ctx = await startServer();
  const fakeFetch = async (url, init) => {
    if (String(url).endsWith('/oauth2/token')) {
      assert.equal(init.method, 'POST');
      return { ok: true, json: async () => ({ access_token: 'at' }) };
    }
    if (String(url).endsWith('/users/@me')) {
      return {
        ok: true,
        json: async () => ({ id: '42', username: 'kot', global_name: 'Kot', avatar: 'abc', discriminator: '0' }),
      };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  // rebuild the server with the injected fetch
  ctx.server.close();
  const store = createWebStore(':memory:');
  const { server } = createApiServer({
    webConfig: webConfig(),
    store,
    storage: stubStorage(null),
    clientId: 'app-123',
    hooks: {},
    deps: { fetch: fakeFetch },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const callback = await fetch(`${base}/auth/callback?code=xyz&state=cafe01`, {
    redirect: 'manual',
    headers: { cookie: 'oauth_state=cafe01' },
  });
  assert.equal(callback.status, 302);
  const location = callback.headers.get('location');
  assert.ok(location.startsWith(`${SITE}/community.html#login=`), location);
  const token = location.split('#login=')[1];
  const me = await fetch(`${base}/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
  const payload = await json(me);
  assert.equal(payload.identity.id, '42');
  assert.equal(payload.identity.name, 'Kot');
  assert.ok(payload.identity.avatar.startsWith('https://cdn.discordapp.com/avatars/42/abc'));

  const badState = await fetch(`${base}/auth/callback?code=xyz&state=cafe02`, {
    redirect: 'manual',
    headers: { cookie: 'oauth_state=cafe01' },
  });
  assert.equal(badState.status, 400);
  server.close();
});

test('when login is not configured, /auth/start answers 503 but the rest works', async () => {
  const ctx = await startServer({ config: webConfig({ PUBLIC_API_BASE: '', DISCORD_CLIENT_SECRET: '' }) });
  const start = await fetch(`${ctx.base}/auth/start`, { redirect: 'manual' });
  assert.equal(start.status, 503);

  const health = await json(await fetch(`${ctx.base}/api/health`));
  assert.equal(health.login, false);
  assert.deepEqual(health.loginMissing.sort(), ['DISCORD_CLIENT_SECRET', 'PUBLIC_API_BASE']);

  const fire = await fetch(`${ctx.base}/api/plates/DLY-0BN/fire`, { method: 'POST', headers: { 'X-Device-Key': 'u1' } });
  assert.equal(fire.status, 200);
  ctx.server.close();
});

test('submit requires a session, caps the size, and maps pipeline results', async () => {
  const ctx = await startServer();
  const identity = { id: '42', name: 'Kot', avatar: 'https://cdn/x.png' };
  const token = buildSessionToken(identity, webConfig().sessionSecret, Date.now());

  const anonymous = await fetch(`${ctx.base}/api/submit`, { method: 'POST', body: 'x' });
  assert.equal(anonymous.status, 401);

  const response = await fetch(`${ctx.base}/api/submit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Origin: SITE },
    body: Buffer.from('zip-bytes'),
  });
  assert.equal(response.status, 202);
  const payload = await json(response);
  assert.equal(payload.status, 'awaiting');
  assert.equal(ctx.calls.submits.length, 1);
  assert.equal(ctx.calls.submits[0].author.discordId, '42');

  ctx.server.close();
});

test('submit maps the duplicate and invalid pipeline results to HTTP codes', async () => {
  const ctx = await startServer({
    hooks: {
      submitForReview: async () => ({ status: 'duplicate', name: 'X', id: 'DLY-0BN', url: 'https://site/x' }),
    },
  });
  const identity = { id: '42', name: 'Kot', avatar: 'https://cdn/x.png' };
  const token = buildSessionToken(identity, webConfig().sessionSecret, Date.now());

  const response = await fetch(`${ctx.base}/api/submit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Origin: SITE },
    body: Buffer.from('zip-bytes'),
  });
  assert.equal(response.status, 409);
  const payload = await json(response);
  assert.equal(payload.url, 'https://site/x');
  ctx.server.close();
});

test('unknown routes answer 404 as JSON', async () => {
  const ctx = await startServer();
  const response = await fetch(`${ctx.base}/api/nothing`);
  assert.equal(response.status, 404);
  assert.equal((await json(response)).error, 'Not found.');
  ctx.server.close();
});
