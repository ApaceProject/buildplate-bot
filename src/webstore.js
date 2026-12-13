// WebStore: the SQLite layer behind the community website API (the catalog
// repository stays untouched — it remains exactly what it was, published
// plates only, written by the bot alone).
//
// What lives here instead: fire reactions (anonymous, one per device),
// trophy reactions (one per logged-in Discord account), the download
// counter (web button + panel imports, one row per event), editable
// profiles and comments. All keyed by the community plate ID (`XXX-XXX`)
// or the Discord user ID — the same identity the catalog already keys
// author profiles on.
//
// Storage: node:sqlite (DatabaseSync) — built into Node 22.13+, zero npm
// dependencies, one file on a Coolify volume. The API layer is the only
// writer; every statement is prepared once per store instance.
//
// Scale note: this is a community site, not a CDN — counters are computed
// with COUNT() per request. At thousands of rows that is instant; if it
// ever stops being instant, materialize the counts into a summary table.

import { DatabaseSync } from 'node:sqlite';
import { normalizeId } from './id.js';

/** Comment body limits (kept honest with the site's textarea attributes). */
export const COMMENT_MIN_CHARS = 1;
export const COMMENT_MAX_CHARS = 1000;

/** Profile field limits. */
export const PROFILE_NAME_MAX_CHARS = 64;
export const PROFILE_BIO_MAX_CHARS = 500;
export const PROFILE_LINKS_MAX_CHARS = 300;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS reactions_fire (
    plate_id  TEXT NOT NULL,
    device_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (plate_id, device_key)
  );

  CREATE TABLE IF NOT EXISTS reactions_trophy (
    plate_id  TEXT NOT NULL,
    discord_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (plate_id, discord_id)
  );

  CREATE TABLE IF NOT EXISTS downloads (
    plate_id  TEXT NOT NULL,
    source    TEXT NOT NULL, -- 'web' | 'code'
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_downloads_plate ON downloads(plate_id);

  CREATE TABLE IF NOT EXISTS profiles (
    discord_id   TEXT PRIMARY KEY,
    display_name TEXT,
    bio          TEXT,
    links        TEXT,
    updated_at   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS comments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    plate_id    TEXT NOT NULL,
    discord_id  TEXT NOT NULL,
    author_name TEXT NOT NULL,
    body        TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    deleted_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_comments_plate ON comments(plate_id, id);
`;

/**
 * Creates the web store. `dbPath` is a file path or ':memory:' (tests).
 *
 * A database file the container user cannot write (a root-owned volume
 * mount is the classic one) must never kill the whole bot: the open falls
 * back to :memory: with a loud error, so the Discord side and the API stay
 * alive and only the persistence is lost until the volume is fixed.
 *
 * @param {string} dbPath
 */
export function createWebStore(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath);
  } catch (error) {
    console.error(
      `[webstore] Cannot open the SQLite database at '${dbPath}' (${error.message}) — ` +
        'falling back to :memory:. Fire/trophy reactions, download counters, profiles and ' +
        'comments will NOT survive a restart. Give the container user write access to the volume ' +
        'directory (chown on the host path, or recreate the volume so it inherits the image ownership).'
    );
    db = new DatabaseSync(':memory:');
  }
  db.exec(SCHEMA);

  const stmts = {
    fireGet: db.prepare('SELECT 1 FROM reactions_fire WHERE plate_id = ? AND device_key = ?'),
    fireAdd: db.prepare('INSERT INTO reactions_fire (plate_id, device_key, created_at) VALUES (?, ?, ?)'),
    fireDel: db.prepare('DELETE FROM reactions_fire WHERE plate_id = ? AND device_key = ?'),
    fireCount: db.prepare('SELECT COUNT(*) AS n FROM reactions_fire WHERE plate_id = ?'),

    trophyGet: db.prepare('SELECT 1 FROM reactions_trophy WHERE plate_id = ? AND discord_id = ?'),
    trophyAdd: db.prepare('INSERT INTO reactions_trophy (plate_id, discord_id, created_at) VALUES (?, ?, ?)'),
    trophyDel: db.prepare('DELETE FROM reactions_trophy WHERE plate_id = ? AND discord_id = ?'),
    trophyCount: db.prepare('SELECT COUNT(*) AS n FROM reactions_trophy WHERE plate_id = ?'),

    downloadAdd: db.prepare('INSERT INTO downloads (plate_id, source, created_at) VALUES (?, ?, ?)'),
    downloadCount: db.prepare("SELECT COUNT(*) AS n FROM downloads WHERE plate_id = ?"),
    downloadCountSource: db.prepare("SELECT COUNT(*) AS n FROM downloads WHERE plate_id = ? AND source = ?"),

    profileGet: db.prepare('SELECT discord_id, display_name, bio, links, updated_at FROM profiles WHERE discord_id = ?'),
    profileSet: db.prepare(
      'INSERT INTO profiles (discord_id, display_name, bio, links, updated_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT(discord_id) DO UPDATE SET display_name = excluded.display_name, bio = excluded.bio, ' +
        'links = excluded.links, updated_at = excluded.updated_at'
    ),

    commentAdd: db.prepare(
      'INSERT INTO comments (plate_id, discord_id, author_name, body, created_at) VALUES (?, ?, ?, ?, ?)'
    ),
    commentsList: db.prepare(
      'SELECT id, plate_id, discord_id, author_name, body, created_at FROM comments ' +
        'WHERE plate_id = ? AND deleted_at IS NULL ORDER BY id ASC'
    ),
    commentGet: db.prepare('SELECT id, plate_id, discord_id, author_name, body, created_at FROM comments WHERE id = ?'),
    commentSoftDelete: db.prepare('UPDATE comments SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL'),
  };

  /**
   * Normalizes a community plate ID for storage. Returns null for junk —
   * callers decide whether junk is a 400 or a silent zero.
   *
   * @param {string} raw
   */
  function validPlateId(raw) {
    return typeof raw === 'string' ? normalizeId(raw) : null;
  }

  /**
   * Toggles an anonymous fire reaction for one device on one plate.
   *
   * @param {string} rawPlateId
   * @param {string} deviceKey opaque device fingerprint (api.js builds it)
   * @returns {{plateId: string, fired: boolean, count: number} | null} null = bad plate id
   */
  function toggleFire(rawPlateId, deviceKey) {
    const plateId = validPlateId(rawPlateId);
    if (plateId === null || typeof deviceKey !== 'string' || deviceKey === '') return null;
    const existing = stmts.fireGet.get(plateId, deviceKey);
    if (existing === undefined) {
      stmts.fireAdd.run(plateId, deviceKey, Date.now());
    } else {
      stmts.fireDel.run(plateId, deviceKey);
    }
    return { plateId, fired: existing === undefined, count: stmts.fireCount.get(plateId).n };
  }

  /**
   * Toggles the logged-in trophy reaction for one Discord account.
   *
   * @param {string} rawPlateId
   * @param {string} discordId
   * @returns {{plateId: string, trophy: boolean, count: number} | null} null = bad plate id
   */
  function toggleTrophy(rawPlateId, discordId) {
    const plateId = validPlateId(rawPlateId);
    if (plateId === null || typeof discordId !== 'string' || discordId === '') return null;
    const existing = stmts.trophyGet.get(plateId, discordId);
    if (existing === undefined) {
      stmts.trophyAdd.run(plateId, discordId, Date.now());
    } else {
      stmts.trophyDel.run(plateId, discordId);
    }
    return { plateId, trophy: existing === undefined, count: stmts.trophyCount.get(plateId).n };
  }

  /** Records one download event ('web' button or 'code' import). */
  function recordDownload(rawPlateId, source) {
    const plateId = validPlateId(rawPlateId);
    if (plateId === null) return null;
    const kind = source === 'code' ? 'code' : 'web';
    stmts.downloadAdd.run(plateId, kind, Date.now());
    return { plateId, source: kind };
  }

  /**
   * Batch stats for the site's card grid: one query set per plate id.
   *
   * @param {string[]} rawIds
   * @returns {Record<string, {fire: number, trophy: number, downloads: number, downloadsWeb: number, downloadsCode: number}>}
   */
  function statsFor(rawIds) {
    const out = {};
    if (Array.isArray(rawIds)) {
      for (const raw of rawIds.slice(0, 100)) {
        const plateId = validPlateId(raw);
        if (plateId === null || out[plateId] !== undefined) continue;
        out[plateId] = {
          fire: stmts.fireCount.get(plateId).n,
          trophy: stmts.trophyCount.get(plateId).n,
          downloads: stmts.downloadCount.get(plateId).n,
          downloadsWeb: stmts.downloadCountSource.get(plateId, 'web').n,
          downloadsCode: stmts.downloadCountSource.get(plateId, 'code').n,
        };
      }
    }
    return out;
  }

  /** The public profile record for a Discord ID (or null when never edited). */
  function getProfile(discordId) {
    if (typeof discordId !== 'string' || discordId === '') return null;
    const row = stmts.profileGet.get(discordId);
    if (row === undefined) return null;
    return {
      discordId: row.discord_id,
      displayName: row.display_name,
      bio: row.bio,
      links: row.links,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Upserts the editable profile. Field limits are enforced here — the API
   * layer never has to trust the client.
   *
   * @returns {object} the stored profile
   */
  function setProfile(discordId, { displayName = '', bio = '', links = '' } = {}) {
    const name = String(displayName).trim().slice(0, PROFILE_NAME_MAX_CHARS);
    const bioText = String(bio).trim().slice(0, PROFILE_BIO_MAX_CHARS);
    const linksText = String(links).trim().slice(0, PROFILE_LINKS_MAX_CHARS);
    stmts.profileSet.run(discordId, name === '' ? null : name, bioText === '' ? null : bioText,
      linksText === '' ? null : linksText, Date.now());
    return getProfile(discordId);
  }

  /**
   * Adds a comment (login required — the API layer proves the Discord ID).
   * Body length is enforced; the author name is stored denormalized so the
   * site can render without a second lookup.
   */
  function addComment(rawPlateId, { discordId, authorName, body }) {
    const plateId = validPlateId(rawPlateId);
    const text = typeof body === 'string' ? body.trim() : '';
    if (plateId === null || typeof discordId !== 'string' || discordId === '') return null;
    if (text.length < COMMENT_MIN_CHARS || text.length > COMMENT_MAX_CHARS) return null;
    const name = (typeof authorName === 'string' && authorName.trim() !== '' ? authorName : 'unknown').slice(0, 64);
    const result = stmts.commentAdd.run(plateId, discordId, name, text, Date.now());
    return getComment(Number(result.lastInsertRowid));
  }

  function getComment(id) {
    const row = stmts.commentGet.get(id);
    if (row === undefined) return null;
    return {
      id: row.id,
      plateId: row.plate_id,
      discordId: row.discord_id,
      authorName: row.author_name,
      body: row.body,
      createdAt: row.created_at,
    };
  }

  /** All live comments of a plate, oldest first (the natural reading order). */
  function listComments(rawPlateId) {
    const plateId = validPlateId(rawPlateId);
    if (plateId === null) return [];
    return stmts.commentsList.all(plateId).map((row) => ({
      id: row.id,
      plateId: row.plate_id,
      discordId: row.discord_id,
      authorName: row.author_name,
      body: row.body,
      createdAt: row.created_at,
    }));
  }

  /** Soft-deletes a comment (moderation). Returns true when a row was hidden. */
  function deleteComment(id) {
    return stmts.commentSoftDelete.run(Date.now(), id).changes > 0;
  }

  return {
    toggleFire,
    toggleTrophy,
    recordDownload,
    statsFor,
    getProfile,
    setProfile,
    addComment,
    getComment,
    listComments,
    deleteComment,
    close: () => db.close(),
  };
}
