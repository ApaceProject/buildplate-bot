// Storage: how an approved buildplate's file, thumbnail and index entry reach
// the website. There is exactly ONE storage: the public GitHub catalog
// repository (GITHUB_REPO) accessed through the REST Contents API — it is
// used exactly like a bucket. The bot is the only writer; the website's
// Community page and the Apace panel read the repository anonymously.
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

import {
  addToIndex,
  createGitHubClient,
  FILES_DIR,
  INDEX_PATH,
  INDEX_SCHEMA_VERSION,
  rawUrlFor,
} from './github.js';
import { normalizeId } from './id.js';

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
 */
export function buildIndexEntry({ id, meta, author, file, thumbnail, sizeBytes }) {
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
    approvedAt: new Date().toISOString(),
  };
}

/**
 * Creates the catalog storage adapter.
 *
 * @param {object} config validated config (src/config.js): uses
 *        config.githubToken, config.githubRepo ("owner/name") and config.branch
 * @param {{github?: object}} [deps] injectable GitHub client (src/github.js);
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
   * Publishes one approved buildplate (file + thumbnail + index entry) to
   * the catalog repository, as commits on the configured branch.
   *
   * @param {object} args
   * @param {string} args.id formatted community ID
   * @param {Buffer} args.plateBuffer plate bytes WITH the author injected
   * @param {Buffer | null} args.previewBuffer extracted preview.png, or null
   * @param {{name: string, type: string, description: string, tags: string[], price?: number | null}} args.meta
   * @param {{name: string, discordId: string, avatarUrl: string}} args.author
   * @returns {Promise<{fileUrl: string, thumbnailUrl: string | null}>}
   */
  async function publish({ id, plateBuffer, previewBuffer, meta, author }) {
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
    });

    // Read-modify-write the catalog (serialized in-process, see withIndexLock).
    await withIndexLock(() => github.updateIndex(entry));

    return { fileUrl: file, thumbnailUrl: thumbnail };
  }

  return { repo, branch, listUsedIds, publish };
}
