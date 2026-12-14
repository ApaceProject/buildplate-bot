// Storage: how an approved buildplate's file, thumbnail and index entry reach
// the website. There is exactly ONE storage: the public GitHub catalog
// repository (GITHUB_REPO) accessed through the REST Contents API — it is
// used exactly like a bucket. The bot is the only writer; the website's
// Community page and the Apace panel read the repository anonymously.
//
// Duplicate prevention: every published entry carries two content
// fingerprints (sha256Hex, src/hash.js) — `sha256` of the PUBLISHED file
// bytes and `sourceSha256` of the SUBMITTED bytes (approving rewrites the
// metadata to inject the author, so the two differ). findDuplicate() scans
// the catalog for either fingerprint; entries published before
// fingerprints existed are covered by hashing their published file once per
// process (a lazy download, size-prefiltered).
//
// Path layout — BRANCH is the commit target, so one repository can serve
// several deployments (dev, main, ...) and there is NO branch prefix inside
// the repo paths (exactly like the old key prefix, which also never appeared
// inside the bucket names):
//
//   index.json              the community catalog (repo root, newest plate first)
//   files/<ID>.buildplate   plate file (author injected)
//   files/<ID>.png          thumbnail (extracted preview.png)
//
// Index entry URL fields are ABSOLUTE raw URLs in rawUrlFor style:
//   https://raw.githubusercontent.com/<owner>/<repo>/<BRANCH>/files/<ID>.buildplate
//
// The GitHub client is injectable (deps.github) so tests run without network.

import { addToIndex, createGitHubClient, FILES_DIR, INDEX_PATH, INDEX_SCHEMA_VERSION, rawUrlFor } from './github.js';
import { sha256Hex } from './hash.js';
import { normalizeId } from './id.js';
import { patchMetadata } from './plate.js';

// Re-exported so the storage module keeps its public surface in one place.
export { addToIndex, FILES_DIR, INDEX_PATH, INDEX_SCHEMA_VERSION };

/** Repo-relative path of a plate file. */
export function filePath(id) {
  return `${FILES_DIR}/${id}.buildplate`;
}

/** Repo-relative path of a plate thumbnail. */
export function thumbnailPath(id) {
  return `${FILES_DIR}/${id}.png`;
}

/**
 * Builds one index.json plate entry.
 * Pure function, exported for tests.
 *
 * @param {object} args
 * @param {string} args.id formatted community ID (`XXX-XXX`)
 * @param {{name: string, type: string, description: string, tags: string[], price?: number | null}} args.meta
 * @param {{name: string, discordId: string, avatarUrl: string}} args.author
 * @param {string} args.file absolute public raw URL of the plate file
 * @param {string | null} args.thumbnail absolute public raw URL of the thumbnail, or null
 * @param {number} args.sizeBytes size of the published file in bytes
 * @param {string} args.sha256 content fingerprint of the PUBLISHED file bytes
 * @param {string} args.sourceSha256 content fingerprint of the SUBMITTED bytes
 *        (before the author injection) — see src/hash.js
 */
export function buildIndexEntry({ id, meta, author, file, thumbnail, sizeBytes, sha256, sourceSha256 }) {
  return {
    id,
    name: meta.name,
    type: meta.type,
    description: meta.description,
    tags: meta.tags,
    price: typeof meta.price === 'number' ? meta.price : null,
    author,
    file,
    thumbnail,
    sizeBytes,
    sha256,
    sourceSha256,
    approvedAt: new Date().toISOString(),
  };
}

/**
 * Creates the catalog storage adapter.
 *
 * @param {object} config validated config (src/config.js): uses
 *        config.githubToken, config.githubRepo ("owner/name") and config.branch
 * @param {{github?: object, fetchImpl?: typeof fetch}} [deps] injectable GitHub
 *        client (src/github.js) and fetch for the legacy duplicate lookups;
 *        built from config when omitted
 */
export function createStorage(config, deps = {}) {
  const branch = config.branch;
  const repo = config.githubRepo;
  if (typeof branch !== 'string' || branch === '') {
    throw new Error('createStorage needs config.branch (the catalog repo branch the bot commits to).');
  }
  if (typeof repo !== 'string' || repo === '') {
    throw new Error('createStorage needs config.githubRepo ("owner/name").');
  }
  const github = deps.github ?? createGitHubClient({ token: config.githubToken, repo, branch });
  const fetchImpl = deps.fetchImpl ?? fetch;

  // Content fingerprints of LEGACY catalog entries (published before
  // fingerprints were recorded in the index) — hashed from the published
  // file on first need, then cached for this process: entry id -> hex sha
  // (null after a failed download, so one warning per entry, no hammering).
  const legacyShas = new Map();

  /** Serializes index read-modify-write cycles inside this process, so two
   *  approvals racing each other cannot overwrite one another's entry. */
  let indexWriteTail = Promise.resolve();
  function withIndexLock(task) {
    const run = indexWriteTail.then(task);
    indexWriteTail = run.catch(() => {});
    return run;
  }

  /**
   * IDs already in use, for uniqueness checks before approving: the catalog
   * entries plus stray files under files/ (files that never made it into
   * the index), deduplicated by normalized ID.
   *
   * @returns {Promise<string[]>} raw ID strings in any display form
   */
  async function listUsedIds() {
    const index = await github.getIndex();
    const ids = (index.plates ?? []).map((plate) => plate.id).filter((id) => id !== undefined);
    const seen = new Set(ids.map((id) => normalizeId(id)));
    for (const name of await github.listFiles()) {
      // "<ID>.buildplate" or "<ID>.png" -> "<ID>"; anything else is ignored
      // by normalizeId below.
      const id = name.replace(/\.(buildplate|png)$/, '');
      const normalized = normalizeId(id);
      if (normalized !== null && !seen.has(normalized)) {
        seen.add(normalized);
        ids.push(id);
      }
    }
    return ids;
  }

  /**
   * Every catalog entry, in index order. The raw plate objects, already
   * filtered to plain objects — per-author stats and the whole-catalog
   * listings read this and never need a second index download.
   *
   * @returns {Promise<object[]>} the catalog's plate entries
   */
  async function listEntries() {
    return ((await github.getIndex()).plates ?? []).filter(
      (plate) => plate !== null && typeof plate === 'object'
    );
  }

  /**
   * Looks up ONE catalog entry by community ID — the command the site and
   * Discord links use (`!plate <ID>`, community.html#<ID>). The ID may be in
   * any display form; lookup normalizes (src/id.js), so `dly0bn`, `dly-0bn`
   * and `DLY 0BN` all find `DLY-0BN`.
   *
   * @param {string} id community ID in any form
   * @returns {Promise<object | null>} the catalog entry, or null
   */
  async function findEntryById(id) {
    const normalized = normalizeId(id);
    if (normalized === null) return null;
    for (const plate of (await github.getIndex()).plates ?? []) {
      if (plate !== null && typeof plate === 'object' && normalizeId(plate.id) === normalized) {
        return plate;
      }
    }
    return null;
  }

  /**
   * Looks for an EXISTING catalog entry whose CONTENT is identical to a
   * fresh submission (shared spec: identity is the plate's bytes — the
   * .buildplate file NAME never matters).
   *
   * Two fingerprints per entry, because approving rewrites the metadata
   * when the author is injected:
   *  - entry.sha256       hash of the PUBLISHED file bytes — catches
   *                       re-submitting a plate downloaded from the catalog;
   *  - entry.sourceSha256 hash of the SUBMITTED bytes — catches re-uploading
   *                       the original export (even under a different name).
   * Matching either means the exact content is already in the catalog.
   *
   * Legacy entries (published before fingerprints were recorded) are
   * covered by hashing their published file once per process — a lazy,
   * size-prefiltered download, skipped entirely when the byte size cannot
   * match. Newest entries are checked first; the first match wins.
   *
   * @param {string} sha sha256Hex of the new submission
   * @param {number} sizeBytes its byte length (the legacy size pre-filter)
   * @returns {Promise<object | null>} the matching index entry, or null
   */
  async function findDuplicate(sha, sizeBytes) {
    const plates = (await github.getIndex()).plates ?? [];

    for (const plate of plates) {
      if (plate?.sha256 === sha || plate?.sourceSha256 === sha) return plate;
    }

    for (const plate of plates) {
      if (plate === null || typeof plate !== 'object') continue;
      if (typeof plate.sha256 === 'string') continue; // fingerprinted already
      if (typeof plate.file !== 'string') continue; // nothing to download
      if (typeof plate.sizeBytes === 'number' && plate.sizeBytes !== sizeBytes) continue;
      const known = await legacySha(plate);
      if (known === sha) return plate;
    }
    return null;
  }

  /**
   * Content fingerprint of one legacy entry's published file — downloaded
   * at most once per process and cached (null on failure).
   *
   * @param {object} plate a catalog entry without fingerprints
   * @returns {Promise<string | null>}
   */
  async function legacySha(plate) {
    const key = String(plate.id ?? plate.file);
    if (legacyShas.has(key)) return legacyShas.get(key);

    let sha = null;
    try {
      const response = await fetchImpl(plate.file);
      if (response.ok) {
        sha = sha256Hex(Buffer.from(await response.arrayBuffer()));
      } else {
        console.warn(`[storage] Duplicate check skipped ${plate.file} (HTTP ${response.status}).`);
      }
    } catch (error) {
      console.warn(`[storage] Duplicate check skipped ${plate.file} (${error.message}).`);
    }
    legacyShas.set(key, sha);
    return sha;
  }

  /**
   * Publishes one approved buildplate (file + thumbnail + index entry) to
   * the catalog repository, as commits on the configured branch.
   *
   * @param {object} args
   * @param {string} args.id formatted community ID
   * @param {Buffer} args.plateBuffer plate bytes WITH the author injected
   * @param {Buffer | null} args.previewBuffer extracted preview.png, or null
   * @param {{name: string, type: string, description: string, tags: string[], price?: number | null}} args.meta
   * @param {{name: string, discordId: string, avatarUrl: string}} args.author
   * @param {string} args.sourceSha256 sha256Hex of the SUBMITTED bytes (before
   *        the author injection) — recorded so the exact same upload is
   *        recognized as a duplicate later
   * @returns {Promise<{fileUrl: string, thumbnailUrl: string | null}>}
   */
  async function publish({ id, plateBuffer, previewBuffer, meta, author, sourceSha256 }) {
    if (typeof sourceSha256 !== 'string' || sourceSha256 === '') {
      throw new Error('publish needs sourceSha256 (sha256Hex of the submitted bytes, src/hash.js).');
    }
    const platePath = filePath(id);
    await github.putFile(platePath, plateBuffer, `community: add buildplate file ${id}`);
    const file = rawUrlFor(repo, branch, platePath);

    let thumbnail = null;
    if (previewBuffer !== null) {
      const previewPath = thumbnailPath(id);
      await github.putFile(previewPath, previewBuffer, `community: add buildplate thumbnail ${id}`);
      thumbnail = rawUrlFor(repo, branch, previewPath);
    }

    const entry = buildIndexEntry({
      id,
      meta,
      author,
      file,
      thumbnail,
      sizeBytes: plateBuffer.length,
      sha256: sha256Hex(plateBuffer),
      sourceSha256,
    });

    // Read-modify-write the catalog (serialized in-process, see withIndexLock).
    await withIndexLock(() => github.updateIndex(entry));

    return { fileUrl: file, thumbnailUrl: thumbnail };
  }

  /**
   * Removes one published buildplate from the catalog: deletes the plate
   * file, the thumbnail and the index entry (three commits on the bound
   * branch), serialized inside the same in-process index lock publish uses.
   *
   * Idempotent by design: a file that is already gone (404) is not an
   * error, and the index commit filters by ID whatever it finds — a retry
   * after a half-finished removal (or a stray file the index lost) comes
   * back clean. Partial failures still throw, with the GitHub status.
   *
   * @param {string} id community ID in any display form (normalized here)
   */
  async function remove(id) {
    const normalized = normalizeId(id);
    if (normalized === null) {
      throw new Error('remove needs a valid community ID (XXX-XXX, src/id.js).');
    }
    await withIndexLock(async () => {
      await github.deleteFile(filePath(normalized), `community: remove buildplate file ${normalized}`);
      await github.deleteFile(thumbnailPath(normalized), `community: remove buildplate thumbnail ${normalized}`);
      await github.updateIndexRemoval(normalized);
    });
  }

  /**
   * Edits a published buildplate in place — the site's author edit. The
   * metadata fields (name/description/tags/price) live BOTH inside the
   * plate file and in the catalog entry, so both are rewritten: the file's
   * `buildplate_metadata.json` is patched (every other zip entry
   * byte-identical, plate.js patchMetadata), the file is committed, and the
   * index entry is patched with the new fields plus the new fingerprints
   * and size. The author object never changes here.
   *
   * @param {string} id community ID in any display form
   * @param {{name?: string, description?: string, tags?: string[], price?: number | null}} meta
   * @returns {Promise<{entry: object} | {error: 'not-found'}>}
   */
  async function editMetadata(id, meta) {
    const normalized = normalizeId(id);
    if (normalized === null) return { error: 'not-found' };
    const entry = await findEntryById(normalized);
    if (entry === null) return { error: 'not-found' };

    const patch = {};
    if (typeof meta.name === 'string' && meta.name.trim() !== '') patch.name = meta.name.trim().slice(0, 100);
    if (typeof meta.description === 'string') patch.description = meta.description.trim().slice(0, 2000);
    if (Array.isArray(meta.tags)) {
      patch.tags = meta.tags
        .filter((tag) => typeof tag === 'string' && tag.trim() !== '')
        .map((tag) => tag.trim().slice(0, 40))
        .slice(0, 10);
    }
    if (meta.price === null || (typeof meta.price === 'number' && meta.price >= 0)) patch.price = meta.price;

    let currentBytes;
    try {
      currentBytes = await github.getFile(filePath(normalized));
    } catch {
      currentBytes = null;
    }

    await withIndexLock(async () => {
      let sizeBytes = entry.sizeBytes;
      let sha256 = entry.sha256;
      if (currentBytes !== null) {
        const patchedFile = await patchMetadata(currentBytes, patch);
        await github.putFile(filePath(normalized), patchedFile, `community: edit buildplate ${normalized}`);
        sizeBytes = patchedFile.length;
        sha256 = sha256Hex(patchedFile);
      }
      await github.patchIndex(normalized, { ...patch, sizeBytes, sha256 }, `community: edit buildplate ${normalized}`);
    });

    return { entry: { ...entry, ...patch } };
  }

  /**
   * Replaces a published buildplate's FILE — the author's "upload a new
   * version". The new bytes must already be valid (validated by the caller)
   * and carry the author (injected by the caller); the thumbnail from the
   * new file's preview.png is replaced too, and the index entry gets the
   * new fingerprints and size.
   *
   * @param {string} id community ID in any display form
   * @param {Buffer} plateBuffer new plate bytes (author already injected)
   * @param {Buffer | null} previewBuffer the new file's preview.png, or null
   * @param {string} sourceSha256 sha256Hex of the SUBMITTED (pre-injection) bytes
   * @returns {Promise<{error: 'not-found'} | {error: undefined}>}
   */
  async function replaceFile(id, plateBuffer, previewBuffer, sourceSha256) {
    const normalized = normalizeId(id);
    if (normalized === null) return { error: 'not-found' };
    const entry = await findEntryById(normalized);
    if (entry === null) return { error: 'not-found' };

    await withIndexLock(async () => {
      await github.putFile(filePath(normalized), plateBuffer, `community: replace buildplate file ${normalized}`);
      if (previewBuffer !== null) {
        await github.putFile(thumbnailPath(normalized), previewBuffer, `community: replace buildplate thumbnail ${normalized}`);
      }
      await github.patchIndex(
        normalized,
        {
          sizeBytes: plateBuffer.length,
          sha256: sha256Hex(plateBuffer),
          sourceSha256,
        },
        `community: replace buildplate ${normalized}`
      );
    });
    return {};
  }

  /** Replaces just the thumbnail file (same URL, new bytes). */
  async function replaceThumbnail(id, pngBuffer) {
    const normalized = normalizeId(id);
    if (normalized === null) return { error: 'not-found' };
    const entry = await findEntryById(normalized);
    if (entry === null) return { error: 'not-found' };
    await withIndexLock(async () => {
      await github.putFile(thumbnailPath(normalized), pngBuffer, `community: replace buildplate thumbnail ${normalized}`);
    });
    return {};
  }

  return {
    repo,
    branch,
    listUsedIds,
    publish,
    remove,
    findDuplicate,
    findEntryById,
    listEntries,
    editMetadata,
    replaceFile,
    replaceThumbnail,
  };
}
