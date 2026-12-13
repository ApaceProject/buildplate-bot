// GitHub REST Contents API client for the public catalog repository — the
// bot's "bucket". Approved buildplates are committed to one branch of the
// repository (GITHUB_REPO + BRANCH); the repo is public, so the website and
// the Apace panel read everything anonymously.
//
// Repo layout (no branch prefix inside the paths — the branch is the commit
// target, exactly like the old key prefix was):
//
//   index.json              the community catalog (repo root, newest first)
//   files/<ID>.buildplate   plate file (author injected)
//   files/<ID>.png          thumbnail (extracted preview.png)
//
// The Contents API round trip is: GET the file (for its sha), then PUT the
// new base64 content with that sha. Files are <= 1 MB by bot policy, which
// the Contents API handles fine. Every PUT body carries "branch" — without
// it the commit would land on the repository's DEFAULT branch, not ours.
//
// fetch is injectable (fetchImpl) so tests run without network.

import { normalizeId } from './id.js';

const GITHUB_API_BASE = 'https://api.github.com';
const RAW_BASE = 'https://raw.githubusercontent.com';

/** Repo-relative path of the community catalog (repository root). */
export const INDEX_PATH = 'index.json';

/** Directory holding the plate files and thumbnails. */
export const FILES_DIR = 'files';

/** schemaVersion written by this bot (unknown top-level fields are preserved). */
export const INDEX_SCHEMA_VERSION = 1;

/**
 * Absolute public raw URL of one file on one branch — what the website and
 * the Apace panel download anonymously. Pure function; no network.
 *
 *   rawUrlFor('ApaceProject/buildplates', 'dev', 'files/1BF-1H9.buildplate')
 *   // -> https://raw.githubusercontent.com/ApaceProject/buildplates/dev/files/1BF-1H9.buildplate
 *
 * @param {string} repo "owner/name"
 * @param {string} branch
 * @param {string} path repo-relative path
 * @returns {string}
 */
export function rawUrlFor(repo, branch, path) {
  const encodedRepo = String(repo).split('/').map(encodeURIComponent).join('/');
  const encodedPath = String(path).split('/').map(encodeURIComponent).join('/');
  return `${RAW_BASE}/${encodedRepo}/${encodeURIComponent(branch)}/${encodedPath}`;
}

/**
 * Prepend helper — pure, exported for tests.
 *
 * Builds the next index state: `entry` goes FIRST (newest approved first),
 * every other plate entry and every unknown top-level field of the previous
 * index is preserved untouched (forward compatibility: a future
 * schemaVersion 2 file must survive a bot that only knows v1).
 *
 * @param {object} index the current index (may be missing plates/schemaVersion)
 * @param {object} entry the new plate entry
 * @returns {object} the new index
 */
export function addToIndex(index, entry) {
  const previous = index === null || typeof index !== 'object' ? {} : index;
  const plates = Array.isArray(previous.plates) ? previous.plates : [];
  const next = { ...previous };
  if (next.schemaVersion === undefined) next.schemaVersion = INDEX_SCHEMA_VERSION;
  next.plates = [entry, ...plates];
  return next;
}

/**
 * Removal helper — pure, exported for tests. The mirror of addToIndex: drops
 * every plate entry whose ID normalizes to `id` (src/id.js — so any display
 * form stored in the index matches), preserves every other entry and every
 * unknown top-level field of the previous index untouched. A missing
 * `plates` array (or a non-object index) simply yields an empty one — the
 * removal commit then just rewrites what is effectively an empty catalog.
 *
 * @param {object} index the current index (may be missing plates/schemaVersion)
 * @param {string} id the community ID to remove (any display form)
 * @returns {object} the new index
 */
export function removeFromIndex(index, id) {
  const previous = index === null || typeof index !== 'object' ? {} : index;
  const plates = Array.isArray(previous.plates) ? previous.plates : [];
  const target = normalizeId(id);
  const next = { ...previous };
  if (next.schemaVersion === undefined) next.schemaVersion = INDEX_SCHEMA_VERSION;
  next.plates = target === null ? plates : plates.filter((plate) => normalizeId(plate?.id) !== target);
  return next;
}

/**
 * Patch helper — pure, exported for tests. Updates ONE plate's entry in
 * place (matched by normalized id, any display form) by merging `patch`
 * into it; every other entry, their order (newest first), and every unknown
 * top-level field stay untouched. The editing half of addToIndex/removeFromIndex.
 *
 * @param {object} index the current index
 * @param {string} id the community ID to patch (any display form)
 * @param {object} patch the fields to merge into the entry
 * @returns {object} the new index
 */
export function patchInIndex(index, id, patch) {
  const previous = index === null || typeof index !== 'object' ? {} : index;
  const plates = Array.isArray(previous.plates) ? previous.plates : [];
  const target = normalizeId(id);
  const next = { ...previous };
  if (next.schemaVersion === undefined) next.schemaVersion = INDEX_SCHEMA_VERSION;
  next.plates =
    target === null
      ? plates
      : plates.map((plate) => (normalizeId(plate?.id) === target ? { ...plate, ...patch } : plate));
  return next;
}

/** Short excerpt of an error body, so thrown messages stay readable. */
function excerpt(text, max = 200) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/** Decodes a Contents API file object to a Buffer (base64 with newlines). */
function decodeContentFile(data, path) {
  if (data === null || typeof data !== 'object' || Array.isArray(data) || data.encoding !== 'base64' || typeof data.content !== 'string') {
    throw new Error(`${path} is not a regular file (unexpected Contents API answer).`);
  }
  return Buffer.from(data.content.replace(/\n/g, ''), 'base64');
}

/** JSON.parse + "is a JSON object" check for the catalog. */
function parseIndexBuffer(buffer) {
  const index = JSON.parse(buffer.toString('utf8'));
  if (index === null || typeof index !== 'object' || Array.isArray(index)) {
    throw new Error(`${INDEX_PATH} does not contain a JSON object.`);
  }
  return index;
}

/**
 * Creates a GitHub Contents API client bound to one repository and branch.
 *
 * @param {object} options
 * @param {string} options.token token with Contents write access to the repo
 * @param {string} options.repo the catalog repository ("owner/name")
 * @param {string} options.branch the branch every commit goes to
 * @param {typeof fetch} [options.fetchImpl] injectable for tests
 */
export function createGitHubClient({ token, repo, branch, fetchImpl = fetch }) {
  if (!token || !repo || !branch) {
    throw new Error('createGitHubClient needs a token, a repo ("owner/name") and a branch.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('createGitHubClient needs a fetch implementation.');
  }

  /** Encodes a repo-relative path for the Contents API (segments, not the slashes). */
  function encodePath(path) {
    return String(path).split('/').map(encodeURIComponent).join('/');
  }

  /**
   * Performs one Contents API request. 404 → null; every other failure
   * throws with the HTTP status and an excerpt of the body. This is the
   * only place API URLs are built.
   *
   * @param {string} method
   * @param {string} path repo-relative path
   * @param {{body?: object, ref?: string}} [options]
   */
  async function request(method, path, { body, ref } = {}) {
    const url = new URL(`${GITHUB_API_BASE}/repos/${repo}/contents/${encodePath(path)}`);
    if (ref !== undefined) url.searchParams.set('ref', ref);
    const response = await fetchImpl(url.href, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'buildplate-bot',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const error = new Error(
        `GitHub API ${method} ${path} failed: HTTP ${response.status} — ${excerpt(text)}`
      );
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }

  /**
   * Shared read-modify-write cycle for index.json: fresh GET, build the next
   * index with `buildNext`, PUT. ONE retry when a concurrent commit moved the
   * file between our GET and our PUT (GitHub answers 409 or 422 then) — the
   * retry re-reads both the file and its sha. Used by updateIndex (prepend)
   * and updateIndexRemoval (drop).
   *
   * @param {(index: object) => object} buildNext
   * @param {string} message commit message
   */
  async function commitIndex(buildNext, message) {
    for (let attempt = 0; attempt < 2; attempt++) {
      // Fresh GET on every attempt: the retry must re-read the sha.
      const data = await request('GET', INDEX_PATH, { ref: branch });
      const index =
        data === null ? { schemaVersion: INDEX_SCHEMA_VERSION, plates: [] } : parseIndexBuffer(decodeContentFile(data, INDEX_PATH));
      const body = {
        message,
        content: Buffer.from(`${JSON.stringify(buildNext(index), null, 2)}\n`, 'utf8').toString('base64'),
        branch,
        ...(data === null ? {} : { sha: data.sha }),
      };
      try {
        await request('PUT', INDEX_PATH, { body });
        return;
      } catch (error) {
        if ((error.status === 409 || error.status === 422) && attempt === 0) continue; // one retry
        throw error;
      }
    }
  }

  return {
    /** The bound repository ("owner/name") and branch. */
    repo,
    branch,

    /**
     * Commits one file (base64). Reads the current sha first, so a missing
     * file is created and an existing one is updated. The PUT body always
     * carries "branch" — otherwise the commit lands on the default branch.
     *
     * @param {string} path repo-relative path
     * @param {Buffer} buffer the new content
     * @param {string} message commit message
     * @returns {Promise<string | null>} the new blob sha (when the API answers one)
     */
    async putFile(path, buffer, message) {
      const current = await request('GET', path, { ref: branch });
      const body = {
        message,
        content: buffer.toString('base64'),
        branch, // REQUIRED: the commit target — never the repo's default branch
        ...(current === null ? {} : { sha: current.sha }),
      };
      const data = await request('PUT', path, { body });
      return data?.content?.sha ?? null;
    },

    /**
     * Reads the community catalog (index.json on the bound branch). A
     * missing file seeds an empty catalog. Unknown fields and a future
     * schemaVersion are preserved by updateIndex.
     *
     * @returns {Promise<object>} the parsed catalog
     */
    async getIndex() {
      const data = await request('GET', INDEX_PATH, { ref: branch });
      if (data === null) return { schemaVersion: INDEX_SCHEMA_VERSION, plates: [] };
      return parseIndexBuffer(decodeContentFile(data, INDEX_PATH));
    },

    /**
     * Deletes one file from the bound branch. Reads the current sha first,
     * exactly like putFile; a file that does not exist (404) is NOT an
     * error — removal is idempotent, so a stray entry the index lost, or a
     * retry after a half-finished removal, both come back clean.
     *
     * @param {string} path repo-relative path
     * @param {string} message commit message
     * @returns {Promise<boolean>} true when a commit was made, false when the
     *          file was already gone
     */
    async deleteFile(path, message) {
      const current = await request('GET', path, { ref: branch });
      if (current === null) return false;
      await request('DELETE', path, {
        body: { message, sha: current.sha, branch }, // branch: never the repo's default branch
      });
      return true;
    },

    /**
     * Prepends one plate entry to index.json (newest first) and commits it.
     * Read-modify-write with ONE retry when a concurrent commit moved the
     * file between our GET and our PUT (GitHub answers 409 or 422 then).
     *
     * @param {object} entry the new plate entry
     */
    async updateIndex(entry) {
      await commitIndex(
        (index) => addToIndex(index, entry),
        `community: add buildplate ${entry.id} ("${entry.name}")`
      );
    },

    /**
     * Drops one plate entry from index.json and commits the result — the
     * catalog half of a removal (the files under files/ are deleted by
     * deleteFile). Same read-modify-write-retry as updateIndex.
     *
     * @param {string} id the community ID to remove (any display form)
     */
    async updateIndexRemoval(id) {
      await commitIndex((index) => removeFromIndex(index, id), `community: remove buildplate ${id}`);
    },

    /**
     * Patches one plate's entry in index.json in place and commits it — the
     * editing half of updateIndex/updateIndexRemoval. Same
     * read-modify-write-retry as both.
     *
     * @param {string} id the community ID to patch (any display form)
     * @param {object} patch the fields to merge into the entry
     * @param {string} message commit message
     */
    async patchIndex(id, patch, message) {
      await commitIndex((index) => patchInIndex(index, id, patch), message);
    },

    /**
     * Reads one file's raw bytes from the bound branch (a plate file or a
     * thumbnail — the metadata edits need the current bytes). Null when the
     * file does not exist.
     *
     * @param {string} path repo-relative path
     * @returns {Promise<Buffer | null>}
     */
    async getFile(path) {
      const data = await request('GET', path, { ref: branch });
      if (data === null) return null;
      return decodeContentFile(data, path);
    },

    /**
     * Lists the file names under files/ on the bound branch. A missing
     * directory (404 — nothing published yet) is an empty list. The Contents
     * API lists a directory in one call; the catalog stays far below its
     * 1000-entry limit.
     *
     * @returns {Promise<string[]>} file names, e.g. ["1BF-1H9.buildplate"]
     */
    async listFiles() {
      const data = await request('GET', FILES_DIR, { ref: branch });
      if (data === null) return [];
      if (!Array.isArray(data)) {
        throw new Error(`${FILES_DIR} is not a directory (unexpected Contents API answer).`);
      }
      return data.map((item) => item?.name).filter((name) => name !== undefined);
    },
  };
}
