// Storage adapters (shared spec, section 4): how an approved buildplate's
// file, thumbnail and index entry reach the website.
//
//   repo (DEFAULT) — commit into the website repository via the GitHub REST
//     Contents API:
//       community/files/<ID>.buildplate   plate file (author injected)
//       community/files/<ID>.png          thumbnail (extracted preview.png)
//       community/index.json              the catalog
//     Index entry URL fields are site-relative paths
//     ("community/files/<ID>.buildplate").
//
//   b2 — upload to the BackBlaze B2 bucket `apace-buildplates` (allPublic) at
//     plates/<ID>.buildplate and plates/<ID>.png, then still update
//     community/index.json in the repo, with ABSOLUTE B2 URLs in the entry.

import { createGitHubClient } from './github.js';
import { createB2Client } from './b2.js';
import { normalizeId } from './id.js';

export const STORAGE_MODES = ['repo', 'b2'];

/** Directory inside the website repo holding community plate files. */
export const REPO_FILES_DIR = 'community/files';
/** Directory inside the B2 bucket holding community plate files. */
export const B2_FILES_DIR = 'plates';

/**
 * Builds one community/index.json plate entry (shared spec, section 5).
 * Pure function, exported for tests.
 *
 * @param {object} args
 * @param {string} args.id formatted community ID (`XXX-XXX`)
 * @param {{name: string, type: string, description: string, tags: string[], price?: number | null}} args.meta
 * @param {{name: string, discordId: string, avatarUrl: string}} args.author
 * @param {string} args.file file URL (site-relative or absolute)
 * @param {string | null} args.thumbnail thumbnail URL, or null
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
 * Creates the storage adapter selected by config.storage.
 * Both `github` and `b2` clients are injectable for tests.
 *
 * @param {object} config validated config (src/config.js)
 * @param {{github?: object, b2?: object}} [deps]
 */
export function createStorage(config, deps = {}) {
  const mode = config.storage;
  if (!STORAGE_MODES.includes(mode)) {
    throw new Error(`Unknown storage mode "${mode}" (expected ${STORAGE_MODES.join(' or ')}).`);
  }
  const github =
    deps.github ??
    createGitHubClient({
      token: config.githubToken,
      repo: config.websiteRepo,
      branch: config.websiteBranch,
    });
  const b2 = deps.b2 ?? (mode === 'b2' ? createB2Client(config.b2) : null);

  /**
   * IDs already in use, for uniqueness checks before approving:
   * the community index (both modes) plus, in b2 mode, the bucket listing
   * (stray files that never made it into the index).
   *
   * @returns {Promise<string[]>} raw ID strings in any display form
   */
  async function listUsedIds() {
    const { index } = await github.getIndex();
    const ids = (index.plates ?? []).map((plate) => plate.id).filter((id) => id !== undefined);
    if (mode === 'b2') {
      const names = await b2.listFileNames({ prefix: `${B2_FILES_DIR}/` });
      const seen = new Set(ids.map((id) => normalizeId(id)));
      for (const name of names) {
        const id = name.startsWith(`${B2_FILES_DIR}/`) ? name.slice(B2_FILES_DIR.length + 1).replace(/\.(buildplate|png)$/, '') : null;
        const normalized = normalizeId(id);
        if (normalized !== null && !seen.has(normalized)) {
          seen.add(normalized);
          ids.push(id);
        }
      }
    }
    return ids;
  }

  /**
   * Publishes one approved buildplate (file + thumbnail + index entry).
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
    let file;
    let thumbnail;

    if (mode === 'repo') {
      file = `${REPO_FILES_DIR}/${id}.buildplate`;
      thumbnail = previewBuffer === null ? null : `${REPO_FILES_DIR}/${id}.png`;
      await github.putFile(file, plateBuffer, `community: add buildplate file ${id}`);
      if (previewBuffer !== null) {
        await github.putFile(thumbnail, previewBuffer, `community: add buildplate thumbnail ${id}`);
      }
    } else {
      const plateName = `${B2_FILES_DIR}/${id}.buildplate`;
      await b2.uploadFile({ fileName: plateName, data: plateBuffer, contentType: 'application/zip' });
      file = await b2.publicUrl(plateName);
      if (previewBuffer === null) {
        thumbnail = null;
      } else {
        const thumbName = `${B2_FILES_DIR}/${id}.png`;
        await b2.uploadFile({ fileName: thumbName, data: previewBuffer, contentType: 'image/png' });
        thumbnail = await b2.publicUrl(thumbName);
      }
    }

    const entry = buildIndexEntry({
      id,
      meta,
      author,
      file,
      thumbnail,
      sizeBytes: plateBuffer.length,
    });
    await github.updateIndex(entry);

    return { fileUrl: file, thumbnailUrl: thumbnail };
  }

  return { mode, listUsedIds, publish };
}
