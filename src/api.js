// The community website API — a small http server INSIDE the bot process
// (one Coolify container, one domain, zero new services). GitHub Pages
// stays static and dumb: the site's JS calls this API and simply does less
// when it is unreachable.
//
// Routes:
//   GET  /api/health                       liveness + whether login works
//   GET  /auth/start                      302 to Discord's OAuth (identify)
//   GET  /auth/callback?code&state        code exchange -> #login=<token>
//   GET  /auth/me                         Bearer -> the logged-in identity
//   POST /api/plates/<ID>/fire            anonymous 🔥, one per device key
//   POST /api/plates/<ID>/trophy          logged-in 🏆, one per account
//   GET  /api/plates/<ID>/download        count 'web' + 302 to the raw file
//   POST /api/plates/<ID>/import          count 'code' (panel, anonymous)
//   GET  /api/plates/stats?ids=A,B,C      fire/trophy/downloads in one go
//   GET  /api/profile/<discordId>          public profile record
//   GET  /api/profile                      Bearer -> own record
//   PUT  /api/profile                      Bearer -> upsert own record
//   GET  /api/plates/<ID>/comments        public, oldest first
//   POST /api/plates/<ID>/comments        Bearer -> add + moderation hook
//   POST /api/submit                      Bearer -> raw .buildplate bytes to
//                                         the SAME review pipeline as Discord
//
// Auth model: the site (apaceproject.github.io) and the API (the bot's
// Coolify domain) are different origins, so cookies cannot carry login
// across. The callback therefore hands the token to the site through the
// URL fragment (#login=…), the site keeps it in localStorage and sends it
// as `Authorization: Bearer …`. The token is HMAC-signed with a payload of
// {id, name, avatar, iat, exp} — stateless, no sessions table.
//
// Anonymous fire reactions are keyed by a device key: sha256 of the
// browser's localStorage UUID (X-Device-Key), the caller IP and the user
// agent. Clearing localStorage or botting defeats it — accepted by design.
//
// Everything is dependency-free (node:http, node:crypto, node:sqlite via
// the store). Pure helpers are exported for tests.

import http from 'node:http';
import crypto from 'node:crypto';
import { SITE_ORIGIN, SESSION_TTL_SECONDS } from './webconfig.js';
import { MAX_FILE_BYTES } from './config.js';
import { normalizeId } from './id.js';

/**
 * The API surface version, reported by /api/health so a stale deployment
 * is visible at a glance (the site can refuse to half-work against an
 * older bot). Bump on every breaking route/behavior change:
 *
 *   1 — the original API (login, fire/trophy, downloads, stats, profiles,
 *       comments, web uploads through the curator review)
 *   2 — the community platform: uploads publish DIRECTLY (reports are the
 *       moderation), plate edits, admin surface; forum added then removed,
 *       profile comments added
 */
export const API_VERSION = 2;

/**
 * The project owner's Discord ID — the first and unremovable admin. Every
 * admin right on the site grows from this root (admins appoint admins).
 */
export const OWNER_DISCORD_ID = '779242486186246155';

/** How many buildplates one account may publish per window (durable, in SQLite). */
export const UPLOAD_LIMIT = 6;
/** The upload window. */
export const UPLOAD_WINDOW_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------- helpers

/**
 * JSON body with a hard size cap. Rejects anything over `maxBytes` with
 * null — callers turn that into a 413.
 */
export function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        resolve(null);
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on('error', () => {
      if (!done) resolve(null);
    });
  });
}

/** Sends a JSON response with CORS headers when the origin is allowed. */
export function sendJson(res, status, payload, corsOrigin = null) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(corsOrigin !== null ? { 'Access-Control-Allow-Origin': corsOrigin } : {}),
  });
  res.end(body);
}

/** base64url without padding. */
function b64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

/** The HMAC-SHA256 signature of `data` under `secret`. */
function hmac(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest();
}

/**
 * Mints a signed session token for a Discord identity. Pure, exported for
 * tests. Payload: {id, name, avatar, iat, exp} — everything the site needs,
 * nothing more.
 */
export function buildSessionToken(identity, secret, nowMs = Date.now()) {
  const payload = {
    id: identity.id,
    name: identity.name,
    avatar: identity.avatar,
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS,
  };
  const encoded = b64url(JSON.stringify(payload));
  return `${encoded}.${b64url(hmac(secret, encoded))}`;
}

/**
 * Verifies a session token: signature first, then expiry. Returns the
 * identity or null — never throws (a malformed token is just a logged-out
 * caller).
 */
export function verifySessionToken(token, secret, nowMs = Date.now()) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return null;
  const expected = b64url(hmac(secret, parts[0]));
  const given = Buffer.from(parts[1]);
  const want = Buffer.from(expected);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof payload.id !== 'string' || typeof payload.exp !== 'number') return null;
  if (payload.exp < Math.floor(nowMs / 1000)) return null;
  return { id: payload.id, name: payload.name, avatar: payload.avatar };
}

/** The caller's IP behind the Coolify proxy (x-forwarded-for first hop). */
function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded !== '') return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress ?? '?';
}

/**
 * The anonymous device key for fire reactions: the browser's localStorage
 * UUID (X-Device-Key) salted with IP and user agent. Deterministic per
 * device+browser, useless as personal data (it is only ever stored hashed
 * together — the raw IP is not kept).
 */
export function deviceKeyFor(xDeviceKey, ip, userAgent) {
  const uuid = typeof xDeviceKey === 'string' && xDeviceKey !== '' ? xDeviceKey.slice(0, 128) : 'none';
  return crypto
    .createHash('sha256')
    .update(`${uuid}|${ip}|${typeof userAgent === 'string' ? userAgent : ''}`)
    .digest('hex');
}

/**
 * A tiny per-IP, per-bucket limiter. In-memory on purpose — restarting the
 * bot resets it, which is the cheapest acceptable failure mode for a
 * community site. Pure bookkeeping, created per server instance.
 */
export function createRateLimiter({ max, windowMs }) {
  const hits = new Map();
  return function allow(key) {
    const now = Date.now();
    const list = hits.get(key) ?? [];
    const live = list.filter((t) => now - t < windowMs);
    if (live.length >= max) {
      hits.set(key, live);
      return false;
    }
    live.push(now);
    hits.set(key, live);
    if (hits.size > 10000) hits.clear(); // paranoia cap, never hit in practice
    return true;
  };
}

/** Reads a JSON object body, or null when unparsable/oversized. */
async function readJsonBody(req) {
  const raw = await readBody(req, 64 * 1024);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** The Bearer identity behind a request, or null. */
function bearerIdentity(req, secret) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return verifySessionToken(header.slice('Bearer '.length), secret);
}

// ----------------------------------------------------------------- server

/**
 * Builds the HTTP server. Everything the routes need arrives as explicit
 * parameters — no hidden singletons — so tests can drive the whole surface
 * with an in-memory store and stub hooks.
 *
 * @param {object} args
 * @param {import('./webconfig.js').validatedWebConfig} args.webConfig
 * @param {ReturnType<import('./webstore.js').createWebStore>} args.store
 * @param {object} args.storage catalog storage (findEntryById, repo, branch)
 * @param {string | null} args.clientId the bot's application id (OAuth), or null
 * @param {{submitForReview: Function, onComment?: Function}} args.hooks
 * @param {{fetch?: Function}} [args.deps] injectable fetch (tests)
 */
export function createApiServer({ webConfig, store, storage, clientId, hooks, deps = {} }) {
  const fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init));
  const fireLimiter = createRateLimiter({ max: 60, windowMs: 60_000 });
  const importLimiter = createRateLimiter({ max: 60, windowMs: 60_000 });
  const commentLimiter = createRateLimiter({ max: 10, windowMs: 60_000 });
  const submitLimiter = createRateLimiter({ max: 5, windowMs: 60_000 });
  const reportLimiter = createRateLimiter({ max: 10, windowMs: 60_000 });
  const editLimiter = createRateLimiter({ max: 10, windowMs: 60_000 });

  // What login needs and does not have — shown by /api/health so a
  // half-configured deployment names its missing pieces itself.
  const loginMissing = [
    webConfig.publicApiBase === null ? 'PUBLIC_API_BASE' : null,
    webConfig.discordClientSecret === null ? 'DISCORD_CLIENT_SECRET' : null,
    clientId === null ? 'client-id (the bot application id at login)' : null,
  ].filter((item) => item !== null);
  const loginEnabled = loginMissing.length === 0;

  /** CORS origin echo when the request comes from the site. */
  function corsOrigin(req) {
    const origin = req.headers.origin;
    return typeof origin === 'string' && webConfig.allowedOrigins.includes(origin) ? origin : null;
  }

  function preflight(req, res) {
    const origin = corsOrigin(req);
    if (origin === null) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(204, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Device-Key',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
  }

  /** 302 to Discord's OAuth consent screen, with an anti-CSRF state cookie. */
  function authStart(req, res) {
    if (!loginEnabled) {
      sendJson(res, 503, { error: 'Login is not configured on this deployment.' }, corsOrigin(req));
      return;
    }
    const state = crypto.randomBytes(16).toString('hex');
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: `${webConfig.publicApiBase}/auth/callback`,
      scope: 'identify',
      state,
    });
    res.writeHead(302, {
      Location: `https://discord.com/oauth2/authorize?${params.toString()}`,
      'Set-Cookie': `oauth_state=${state}; Max-Age=600; Path=/auth/callback; HttpOnly; SameSite=Lax`,
    });
    res.end();
  }

  /** The avatar URL of a Discord user object (their default when custom). */
  function avatarUrlFor(user) {
    if (typeof user.avatar === 'string' && user.avatar !== '') {
      return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`;
    }
    return `https://cdn.discordapp.com/embed/avatars/${Number(user.discriminator ?? 0) % 5}.png`;
  }

  /** OAuth code exchange -> identity -> #login=<token> back to the site. */
  async function authCallback(req, res, url) {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const cookieState = /oauth_state=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1] ?? null;
    if (code === null || state === null || state === '' || state !== cookieState) {
      sendJson(res, 400, { error: 'Bad or expired login state — start again.' });
      return;
    }
    try {
      const tokenResponse = await fetchImpl('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: webConfig.discordClientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: `${webConfig.publicApiBase}/auth/callback`,
        }),
      });
      if (!tokenResponse.ok) throw new Error(`token exchange HTTP ${tokenResponse.status}`);
      const tokens = await tokenResponse.json();
      const meResponse = await fetchImpl('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });
      if (!meResponse.ok) throw new Error(`user read HTTP ${meResponse.status}`);
      const me = await meResponse.json();
      if (typeof me.id !== 'string' || me.id === '') throw new Error('Discord sent no user id.');

      const identity = {
        id: me.id,
        name: typeof me.global_name === 'string' && me.global_name !== '' ? me.global_name : (me.username ?? me.id),
        avatar: avatarUrlFor(me),
      };
      const token = buildSessionToken(identity, webConfig.sessionSecret);
      res.writeHead(302, {
        Location: `${SITE_ORIGIN}/community.html#login=${token}`,
        'Set-Cookie': 'oauth_state=; Max-Age=0; Path=/auth/callback; HttpOnly; SameSite=Lax',
      });
      res.end();
    } catch (error) {
      console.error(`[api] Login failed: ${error.message}`);
      sendJson(res, 502, { error: 'The Discord login exchange failed — try again.' });
    }
  }

  /** Plates: /api/plates/<ID>/<action> */
  async function handlePlate(req, res, url, segments) {
    const origin = corsOrigin(req);
    const plateId = segments[2];
    const action = segments[3];

    if (action === 'fire' && req.method === 'POST') {
      if (!fireLimiter(clientIp(req))) {
        sendJson(res, 429, { error: 'Too many reactions — cool down a minute.' }, origin);
        return;
      }
      const result = store.toggleFire(plateId, deviceKeyFor(req.headers['x-device-key'], clientIp(req), req.headers['user-agent']));
      if (result === null) {
        sendJson(res, 400, { error: 'Not a community code.' }, origin);
        return;
      }
      sendJson(res, 200, result, origin);
      return;
    }

    if (action === 'trophy' && req.method === 'POST') {
      const account = accountOf(req);
      if (account === null) {
        sendJson(res, 401, { error: 'Sign in with Discord to give trophies.' }, origin);
        return;
      }
      const denial = writeDenial(account.user, null);
      if (denial !== null) {
        sendJson(res, 403, denial, origin);
        return;
      }
      if (!fireLimiter(account.identity.id)) {
        sendJson(res, 429, { error: 'Too many reactions — cool down a minute.' }, origin);
        return;
      }
      const result = store.toggleTrophy(plateId, account.identity.id);
      if (result === null) {
        sendJson(res, 400, { error: 'Not a community code.' }, origin);
        return;
      }
      sendJson(res, 200, result, origin);
      return;
    }

    if (action === 'download' && req.method === 'GET') {
      let entry = null;
      try {
        entry = await storage.findEntryById(plateId);
      } catch {
        entry = null;
      }
      if (entry === null) {
        sendJson(res, 404, { error: 'No such buildplate.' }, origin);
        return;
      }
      store.recordDownload(plateId, 'web');
      res.writeHead(302, { Location: entry.file, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (action === 'import' && req.method === 'POST') {
      if (!importLimiter(clientIp(req))) {
        sendJson(res, 429, { error: 'Too many pings.' }, origin);
        return;
      }
      const result = store.recordDownload(plateId, 'code');
      sendJson(res, result === null ? 400 : 200, result === null ? { error: 'Not a community code.' } : { ok: true }, origin);
      return;
    }

    if (action === 'delete' && req.method === 'POST') {
      await handlePlateDelete(req, res, plateId);
      return;
    }
    if (action === 'report' && req.method === 'POST') {
      await handleReport(req, res, plateId);
      return;
    }
    if (action === 'file' && req.method === 'POST') {
      await handlePlateFileReplace(req, res, plateId);
      return;
    }
    if (action === 'thumbnail' && req.method === 'POST') {
      await handleThumbnailReplace(req, res, plateId);
      return;
    }
    if (action === 'comments') {
      if (req.method === 'GET') {
        sendJson(res, 200, { comments: store.listComments(plateId) }, origin);
        return;
      }
      // DELETE /api/plates/<ID>/comments/<commentId> — admin or the
      // comment's author hides the comment.
      if (req.method === 'DELETE' && segments.length === 5 && /^\d+$/.test(segments[4])) {
        const account = accountOf(req);
        if (account === null) {
          sendJson(res, 401, { error: 'Sign in first.' }, origin);
          return;
        }
        const comment = store.getComment(Number(segments[4]));
        const isAdmin = account.user.role === 'admin' || account.identity.id === OWNER_DISCORD_ID;
        if (comment === null || (comment.plateId !== plateId && comment.plateId !== normalizeId(plateId))) {
          sendJson(res, 404, { error: 'No such comment.' }, origin);
          return;
        }
        if (!isAdmin && comment.discordId !== account.identity.id) {
          sendJson(res, 403, { error: 'Only the author or an admin may delete this comment.' }, origin);
          return;
        }
        store.deleteComment(comment.id);
        sendJson(res, 200, { status: 'deleted' }, origin);
        return;
      }
      if (req.method === 'POST') {
        const account = accountOf(req);
        if (account === null) {
          sendJson(res, 401, { error: 'Sign in with Discord to comment.' }, origin);
          return;
        }
        const denial = writeDenial(account.user, 'comment');
        if (denial !== null) {
          sendJson(res, 403, denial, origin);
          return;
        }
        if (!commentLimiter(account.identity.id)) {
          sendJson(res, 429, { error: 'Too many comments — cool down a minute.' }, origin);
          return;
        }
        const body = await readJsonBody(req);
        const comment = store.addComment(plateId, {
          discordId: account.identity.id,
          authorName: account.identity.name,
          body: typeof body?.body === 'string' ? body.body : '',
        });
        if (comment === null) {
          sendJson(res, 400, { error: 'Comment must be 1-1000 characters.' }, origin);
          return;
        }
        // Moderation: curators see every new comment in the private channel
        // (bot.js posts it with a Delete button). A failing hook must not
        // eat the comment — it is stored already.
        try {
          await hooks.onComment?.(comment);
        } catch (error) {
          console.warn(`[api] The comment moderation post failed (${error.message}).`);
        }
        sendJson(res, 201, comment, origin);
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found.' }, origin);
  }

  /** GET /api/plates/stats?ids=A,B,C */
  function handleStats(req, res, url) {
    const origin = corsOrigin(req);
    const ids = (url.searchParams.get('ids') ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '');
    sendJson(res, 200, { stats: store.statsFor(ids) }, origin);
  }

  /** /api/profile[/<discordId>] */
  async function handleProfile(req, res, url, segments) {
    const origin = corsOrigin(req);

    // The guestbook under someone's profile: public to read, login to
    // write — a DIFFERENT thing from buildplate comments.
    if (segments[3] === 'comments') {
      const targetId = segments[2];
      if (req.method === 'GET') {
        sendJson(res, 200, { comments: store.listProfileComments(targetId) }, origin);
        return;
      }
      // DELETE /api/profile/<id>/comments/<commentId> — admin or the
      // comment's author.
      if (req.method === 'DELETE' && segments.length === 5 && /^\d+$/.test(segments[4])) {
        const account = accountOf(req);
        if (account === null) {
          sendJson(res, 401, { error: 'Sign in first.' }, origin);
          return;
        }
        const comment = store.getProfileComment(Number(segments[4]));
        const isAdmin = account.user.role === 'admin' || account.identity.id === OWNER_DISCORD_ID;
        if (comment === null || comment.targetId !== targetId) {
          sendJson(res, 404, { error: 'No such comment.' }, origin);
          return;
        }
        if (!isAdmin && comment.discordId !== account.identity.id) {
          sendJson(res, 403, { error: 'Only the author or an admin may delete this comment.' }, origin);
          return;
        }
        store.deleteProfileComment(comment.id);
        sendJson(res, 200, { status: 'deleted' }, origin);
        return;
      }
      if (req.method === 'POST') {
        const account = accountOf(req);
        if (account === null) {
          sendJson(res, 401, { error: 'Sign in with Discord to comment.' }, origin);
          return;
        }
        const denial = writeDenial(account.user, 'comment');
        if (denial !== null) {
          sendJson(res, 403, denial, origin);
          return;
        }
        if (!commentLimiter(account.identity.id)) {
          sendJson(res, 429, { error: 'Too many comments — cool down a minute.' }, origin);
          return;
        }
        const body = await readJsonBody(req);
        const comment = store.addProfileComment(targetId, {
          discordId: account.identity.id,
          authorName: account.identity.name,
          body: typeof body?.body === 'string' ? body.body : '',
        });
        if (comment === null) {
          sendJson(res, 400, { error: 'Comment must be 1-1000 characters.' }, origin);
          return;
        }
        try {
          await hooks.onProfileComment?.(comment);
        } catch (error) {
          console.warn(`[api] The profile comment moderation post failed (${error.message}).`);
        }
        sendJson(res, 201, comment, origin);
        return;
      }
    }
    if (req.method === 'GET') {
      const identity = bearerIdentity(req, webConfig.sessionSecret);
      const requestedId = segments[2] ?? identity?.id;
      if (requestedId === undefined || requestedId === null) {
        sendJson(res, 401, { error: 'Sign in with Discord to see your profile.' }, origin);
        return;
      }
      const profile = store.getProfile(requestedId);
      sendJson(res, 200, { profile }, origin);
      return;
    }
    if (req.method === 'PUT') {
      const identity = bearerIdentity(req, webConfig.sessionSecret);
      if (identity === null) {
        sendJson(res, 401, { error: 'Sign in with Discord to edit your profile.' }, origin);
        return;
      }
      const body = await readJsonBody(req);
      if (body === null) {
        sendJson(res, 400, { error: 'Invalid JSON body.' }, origin);
        return;
      }
      const profile = store.setProfile(identity.id, {
        displayName: typeof body.displayName === 'string' ? body.displayName : '',
        bio: typeof body.bio === 'string' ? body.bio : '',
        links: typeof body.links === 'string' ? body.links : '',
      });
      sendJson(res, 200, { profile }, origin);
      return;
    }

    sendJson(res, 404, { error: 'Not found.' }, origin);
  }

  /**
   * The caller's account, created on demand — null when not signed in.
   */
  function accountOf(req) {
    const identity = bearerIdentity(req, webConfig.sessionSecret);
    if (identity === null) return null;
    return { identity, user: store.ensureUser(identity.id, OWNER_DISCORD_ID) };
  }

  /** 403 payload for a write the account's restrictions forbid, or null. */
  function writeDenial(user, action) {
    if (user.restricted.suspended) return { error: 'Your account is suspended.' };
    if (action === 'upload' && user.restricted.upload) {
      return { error: 'Your account may not publish buildplates.' };
    }
    if (action === 'comment' && user.restricted.comment) {
      return { error: 'Your account may not comment.' };
    }
    return null;
  }

  /**
   * POST /api/submit — raw .buildplate bytes from the site's uploader.
   * Publishing is DIRECT (post-moderation: reports land the plate in the
   * curators' channel); one account publishes at most UPLOAD_LIMIT plates
   * per UPLOAD_WINDOW_MS (durable, in SQLite — restarts do not reset it).
   */
  async function handleSubmit(req, res) {
    const origin = corsOrigin(req);
    const account = accountOf(req);
    if (account === null) {
      sendJson(res, 401, { error: 'Sign in with Discord to publish a buildplate.' }, origin);
      return;
    }
    const denial = writeDenial(account.user, 'upload');
    if (denial !== null) {
      sendJson(res, 403, denial, origin);
      return;
    }
    const recent = store.countRecentUploads(account.identity.id, UPLOAD_WINDOW_MS);
    if (recent >= UPLOAD_LIMIT) {
      sendJson(
        res,
        429,
        { error: `Upload limit reached (${UPLOAD_LIMIT} per 30 minutes) — try again later.` },
        origin
      );
      return;
    }
    const buffer = await readBody(req, MAX_FILE_BYTES);
    if (buffer === null || buffer.length === 0) {
      sendJson(res, 413, { error: `File too big or empty (max ${Math.floor(MAX_FILE_BYTES / 1024)} KB).` }, origin);
      return;
    }
    const author = {
      name: account.identity.name,
      discordId: account.identity.id,
      avatarUrl: account.identity.avatar,
    };
    let result;
    try {
      result = await hooks.publishDirect(buffer, author);
    } catch (error) {
      console.error(`[api] The publish pipeline failed: ${error.message}`);
      sendJson(res, 500, { error: 'The publish pipeline failed — try again.' }, origin);
      return;
    }
    if (result.status === 'published') {
      store.recordUpload(account.identity.id);
      sendJson(res, 201, { status: 'published', id: result.id, url: result.url, name: result.name }, origin);
      return;
    }
    const responses = {
      'too-big': [413, { error: `File too big (max ${Math.floor(MAX_FILE_BYTES / 1024)} KB).` }],
      invalid: [400, { error: result.message }],
      'duplicate-pending': [409, { error: 'An identical buildplate is already being published.' }],
      duplicate: [409, { error: 'That buildplate already exists in the catalog.', url: result.url }],
      'channel-error': [503, { error: 'The catalog is unreachable — try again later.' }],
    };
    const [status, payload] = responses[result.status] ?? [500, { error: 'Unexpected pipeline result.' }];
    sendJson(res, status, payload, origin);
  }

  /**
   * The plate-editing authorization: the author of the entry or an admin.
   */
  async function canEditPlate(entry, account) {
    if (account === null) return false;
    if (account.user.role === 'admin' || account.identity.id === OWNER_DISCORD_ID) return true;
    return typeof entry?.author?.discordId === 'string' && entry.author.discordId === account.identity.id;
  }

  /**
   * POST /api/plates/<ID>/report — post-moderation: the report lands in the
   * curators' review channel (bot posts it) and the admin panel.
   */
  async function handleReport(req, res, plateId) {
    const origin = corsOrigin(req);
    const account = accountOf(req);
    if (account === null) {
      sendJson(res, 401, { error: 'Sign in with Discord to report a buildplate.' }, origin);
      return;
    }
    const denial = writeDenial(account.user, 'comment');
    if (denial !== null) {
      sendJson(res, 403, denial, origin);
      return;
    }
    // A report on a plate that does not exist is junk at best and a
    // review-channel spam vector at worst — the catalog answers first.
    let reportedEntry = null;
    try {
      reportedEntry = await storage.findEntryById(plateId);
    } catch {
      reportedEntry = null;
    }
    if (reportedEntry === null) {
      sendJson(res, 404, { error: 'No such buildplate.' }, origin);
      return;
    }
    if (!reportLimiter(account.identity.id)) {
      sendJson(res, 429, { error: 'Too many reports — cool down a minute.' }, origin);
      return;
    }
    const body = await readJsonBody(req);
    const report = store.addReport(plateId, account.identity.id, typeof body?.reason === 'string' ? body.reason : null);
    if (report === null) {
      sendJson(res, 400, { error: 'Not a community code.' }, origin);
      return;
    }
    if (report.duplicate === true) {
      sendJson(res, 200, { status: 'already-reported' }, origin);
      return;
    }
    try {
      await hooks.onReport?.(report);
    } catch (error) {
      console.warn(`[api] The report post to the review channel failed (${error.message}).`);
    }
    sendJson(res, 201, { status: 'reported' }, origin);
  }

  /**
   * POST /api/plates/<ID>/delete — the author (or an admin) removes the
   * plate from the catalog outright: file, thumbnail and index entry.
   */
  async function handlePlateDelete(req, res, plateId) {
    const origin = corsOrigin(req);
    const account = accountOf(req);
    if (account === null) {
      sendJson(res, 401, { error: 'Sign in first.' }, origin);
      return;
    }
    let entry = null;
    try {
      entry = await storage.findEntryById(plateId);
    } catch {
      entry = null;
    }
    if (entry === null) {
      sendJson(res, 404, { error: 'No such buildplate.' }, origin);
      return;
    }
    if (!(await canEditPlate(entry, account))) {
      sendJson(res, 403, { error: 'Only the author or an admin may delete this buildplate.' }, origin);
      return;
    }
    try {
      await hooks.removePlate(plateId);
    } catch (error) {
      console.error(`[api] The buildplate deletion failed: ${error.message}`);
      sendJson(res, 500, { error: 'The deletion failed — try again.' }, origin);
      return;
    }
    sendJson(res, 200, { status: 'deleted' }, origin);
  }

  /**
   * PUT /api/plates/<ID> — the author (or an admin) edits name/description/
   * tags/price. The catalog file and the index entry both get the change.
   */
  async function handlePlateEdit(req, res, plateId) {
    const origin = corsOrigin(req);
    const account = accountOf(req);
    if (account === null) {
      sendJson(res, 401, { error: 'Sign in with Discord to edit a buildplate.' }, origin);
      return;
    }
    const denial = writeDenial(account.user, 'upload');
    if (denial !== null) {
      sendJson(res, 403, denial, origin);
      return;
    }
    let entry = null;
    try {
      entry = await storage.findEntryById(plateId);
    } catch {
      entry = null;
    }
    if (entry === null) {
      sendJson(res, 404, { error: 'No such buildplate.' }, origin);
      return;
    }
    if (!(await canEditPlate(entry, account))) {
      sendJson(res, 403, { error: 'Only the author or an admin may edit this buildplate.' }, origin);
      return;
    }
    if (!editLimiter(account.identity.id)) {
      sendJson(res, 429, { error: 'Too many edits — cool down a minute.' }, origin);
      return;
    }
    const body = await readJsonBody(req);
    if (body === null) {
      sendJson(res, 400, { error: 'Invalid JSON body.' }, origin);
      return;
    }
    const patch = {};
    if (typeof body.name === 'string') patch.name = body.name;
    if (typeof body.description === 'string') patch.description = body.description;
    if (Array.isArray(body.tags)) patch.tags = body.tags.filter((t) => typeof t === 'string');
    if (body.price === null || typeof body.price === 'number') patch.price = body.price;
    let result;
    try {
      result = await hooks.editPlate(plateId, patch, account.identity);
    } catch (error) {
      console.error(`[api] The buildplate edit failed: ${error.message}`);
      sendJson(res, 500, { error: 'The edit failed — try again.' }, origin);
      return;
    }
    if (result.error === 'not-found') {
      sendJson(res, 404, { error: 'No such buildplate.' }, origin);
      return;
    }
    sendJson(res, 200, { status: 'edited', entry: result.entry }, origin);
  }

  /**
   * POST /api/plates/<ID>/file — the author (or an admin) replaces the plate
   * file itself (validated exactly like a fresh publish; new fingerprint).
   */
  async function handlePlateFileReplace(req, res, plateId) {
    const origin = corsOrigin(req);
    const account = accountOf(req);
    if (account === null) {
      sendJson(res, 401, { error: 'Sign in with Discord to edit a buildplate.' }, origin);
      return;
    }
    const denial = writeDenial(account.user, 'upload');
    if (denial !== null) {
      sendJson(res, 403, denial, origin);
      return;
    }
    let entry = null;
    try {
      entry = await storage.findEntryById(plateId);
    } catch {
      entry = null;
    }
    if (entry === null) {
      sendJson(res, 404, { error: 'No such buildplate.' }, origin);
      return;
    }
    if (!(await canEditPlate(entry, account))) {
      sendJson(res, 403, { error: 'Only the author or an admin may edit this buildplate.' }, origin);
      return;
    }
    const buffer = await readBody(req, MAX_FILE_BYTES);
    if (buffer === null || buffer.length === 0) {
      sendJson(res, 413, { error: `File too big or empty (max ${Math.floor(MAX_FILE_BYTES / 1024)} KB).` }, origin);
      return;
    }
    let result;
    try {
      result = await hooks.replacePlateFile(plateId, buffer, account.identity);
    } catch (error) {
      console.error(`[api] The buildplate file replace failed: ${error.message}`);
      sendJson(res, 500, { error: 'The replace failed — try again.' }, origin);
      return;
    }
    const responses = {
      'too-big': [413, { error: `File too big (max ${Math.floor(MAX_FILE_BYTES / 1024)} KB).` }],
      invalid: [400, { error: result.message }],
      'not-found': [404, { error: 'No such buildplate.' }],
      duplicate: [409, { error: 'That file already exists in the catalog as another plate.' }],
    };
    const [status, payload] = responses[result.status] ?? [
      200,
      { status: 'replaced' },
    ];
    sendJson(res, status, payload, origin);
  }

  /**
   * POST /api/plates/<ID>/thumbnail — the author (or an admin) replaces the
   * thumbnail PNG (magic bytes + size checked here).
   */
  async function handleThumbnailReplace(req, res, plateId) {
    const origin = corsOrigin(req);
    const account = accountOf(req);
    if (account === null) {
      sendJson(res, 401, { error: 'Sign in with Discord to edit a buildplate.' }, origin);
      return;
    }
    const denial = writeDenial(account.user, 'upload');
    if (denial !== null) {
      sendJson(res, 403, denial, origin);
      return;
    }
    let entry = null;
    try {
      entry = await storage.findEntryById(plateId);
    } catch {
      entry = null;
    }
    if (entry === null) {
      sendJson(res, 404, { error: 'No such buildplate.' }, origin);
      return;
    }
    if (!(await canEditPlate(entry, account))) {
      sendJson(res, 403, { error: 'Only the author or an admin may edit this buildplate.' }, origin);
      return;
    }
    const buffer = await readBody(req, MAX_FILE_BYTES);
    if (buffer === null || buffer.length < 8 || buffer.length > 512 * 1024) {
      sendJson(res, 413, { error: 'Thumbnail too big or empty (max 512 KB).' }, origin);
      return;
    }
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (!buffer.subarray(0, 8).equals(pngMagic)) {
      sendJson(res, 400, { error: 'That is not a PNG file.' }, origin);
      return;
    }
    let result;
    try {
      result = await hooks.replaceThumbnail(plateId, buffer, account.identity);
    } catch (error) {
      console.error(`[api] The thumbnail replace failed: ${error.message}`);
      sendJson(res, 500, { error: 'The replace failed — try again.' }, origin);
      return;
    }
    if (result.error === 'not-found') {
      sendJson(res, 404, { error: 'No such buildplate.' }, origin);
      return;
    }
    sendJson(res, 200, { status: 'replaced' }, origin);
  }

  /* ----------------------- the admin panel ----------------------- */

  /**
   * /api/admin/*: admins only (the owner always). Reports (open list +
   * resolve), users (list, restrictions, roles).
   */
  async function handleAdmin(req, res, url, segments) {
    const origin = corsOrigin(req);
    const account = accountOf(req);
    if (account === null) {
      sendJson(res, 401, { error: 'Sign in first.' }, origin);
      return;
    }
    const isAdmin = account.user.role === 'admin' || account.identity.id === OWNER_DISCORD_ID;
    if (!isAdmin) {
      sendJson(res, 403, { error: 'Admins only.' }, origin);
      return;
    }

    // GET /api/admin/reports — the open queue.
    if (segments[2] === 'reports' && segments.length === 3 && req.method === 'GET') {
      sendJson(res, 200, { reports: store.openReports() }, origin);
      return;
    }

    // POST /api/admin/reports/<id>/resolve {action, restrictUploader?}
    if (segments[2] === 'reports' && segments[4] === 'resolve' && req.method === 'POST') {
      const reportId = Number.parseInt(segments[3], 10);
      if (!Number.isInteger(reportId)) {
        sendJson(res, 404, { error: 'Not found.' }, origin);
        return;
      }
      const report = store.getReport(reportId);
      if (report === null || report.status !== 'open') {
        sendJson(res, 404, { error: 'No such open report.' }, origin);
        return;
      }
      const body = await readJsonBody(req);
      const action = body?.action === 'remove' ? 'remove' : 'dismiss';
      if (action === 'remove') {
        try {
          await hooks.removePlate(report.plateId);
        } catch (error) {
          console.error(`[api] The report removal failed: ${error.message}`);
          sendJson(res, 500, { error: 'The catalog removal failed — try again.' }, origin);
          return;
        }
      }
      let uploader = null;
      try {
        uploader = await storage.findEntryById(report.plateId);
      } catch {
        uploader = null;
      }
      const uploaderId = uploader?.author?.discordId ?? null;
      if (action === 'remove' && typeof body?.restrictUploader === 'string' && uploaderId !== null) {
        const flags = { [body.restrictUploader]: true };
        store.setRestrictions(uploaderId, flags);
      }
      store.resolveReport(reportId, action === 'remove' ? 'removed' : 'dismissed', account.identity.id);
      sendJson(res, 200, { status: action === 'remove' ? 'removed' : 'dismissed' }, origin);
      return;
    }

    // GET /api/admin/users
    if (segments[2] === 'users' && segments.length === 3 && req.method === 'GET') {
      sendJson(res, 200, { users: store.listUsers() }, origin);
      return;
    }

    // POST /api/admin/users/<id>/restrictions {upload?, comment?, suspended?}
    if (segments[2] === 'users' && segments[4] === 'restrictions' && req.method === 'POST') {
      const target = segments[3];
      const body = await readJsonBody(req);
      if (body === null) {
        sendJson(res, 400, { error: 'Invalid JSON body.' }, origin);
        return;
      }
      const flags = {};
      for (const flag of ['upload', 'comment', 'suspended']) {
        if (body[flag] === true) flags[flag] = true;
      }
      const user = store.setRestrictions(target, flags);
      sendJson(res, 200, { user }, origin);
      return;
    }

    // POST /api/admin/users/<id>/role {role: 'admin' | 'user'}
    if (segments[2] === 'users' && segments[4] === 'role' && req.method === 'POST') {
      const target = segments[3];
      if (target === OWNER_DISCORD_ID) {
        sendJson(res, 403, { error: 'The owner is always an admin.' }, origin);
        return;
      }
      const body = await readJsonBody(req);
      const user = store.setRole(target, body?.role === 'admin' ? 'admin' : 'user');
      sendJson(res, 200, { user }, origin);
      return;
    }

    sendJson(res, 404, { error: 'Not found.' }, origin);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const segments = url.pathname.split('/').filter((part) => part !== '');

      if (req.method === 'OPTIONS') {
        preflight(req, res);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          apiVersion: API_VERSION,
          login: loginEnabled,
          loginMissing,
          // True = the session secret was NOT set in the environment: every
          // restart of the bot invalidates ALL issued login tokens (the
          // "logged out after a redeploy" symptom). Set SESSION_SECRET.
          ephemeralSessions: webConfig.sessionSecretEphemeral,
        }, corsOrigin(req));
        return;
      }

      if (url.pathname === '/auth/start' && req.method === 'GET') {
        authStart(req, res);
        return;
      }
      if (url.pathname === '/auth/callback' && req.method === 'GET') {
        await authCallback(req, res, url);
        return;
      }
      if (url.pathname === '/auth/me' && req.method === 'GET') {
        const identity = bearerIdentity(req, webConfig.sessionSecret);
        if (identity === null) {
          sendJson(res, 401, { error: 'Not signed in.' }, corsOrigin(req));
          return;
        }
        // The account row is born here (first login included); the owner's
        // ID is born an admin and can never be demoted.
        const user = store.ensureUser(identity.id, OWNER_DISCORD_ID);
        sendJson(res, 200, { identity, user }, corsOrigin(req));
        return;
      }

      if (segments[0] === 'api' && segments[1] === 'plates' && segments.length >= 4) {
        await handlePlate(req, res, url, segments);
        return;
      }
      if (req.method === 'PUT' && segments[0] === 'api' && segments[1] === 'plates' && segments.length === 3) {
        await handlePlateEdit(req, res, segments[2]);
        return;
      }
      if (segments[0] === 'api' && segments[1] === 'admin') {
        await handleAdmin(req, res, url, segments);
        return;
      }
      if (req.method === 'GET' && segments[0] === 'api' && segments[1] === 'plates' && url.pathname === '/api/plates/stats') {
        handleStats(req, res, url);
        return;
      }
      if (segments[0] === 'api' && segments[1] === 'profile') {
        await handleProfile(req, res, url, segments);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/submit') {
        await handleSubmit(req, res);
        return;
      }

      sendJson(res, 404, { error: 'Not found.' }, corsOrigin(req));
    } catch (error) {
      console.error(`[api] Unhandled route error: ${error.message}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal error.' });
      } else {
        res.end();
      }
    }
  });

  return { server, loginEnabled };
}
