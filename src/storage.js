// Storage: how an approved buildplate's file, thumbnail and index entry reach
// the website. There is exactly ONE storage: an S3-compatible bucket
// (Filebase). The bot does not use GitHub at all.
//
// Key layout — BRANCH is the prefix, so one bucket can serve several
// deployments (dev, main, ...):
//
//   <BRANCH>/index.json              the community catalog (newest plate first)
//   <BRANCH>/files/<ID>.buildplate   plate file (author injected)
//   <BRANCH>/files/<ID>.png          thumbnail (extracted preview.png)
//
// Index entry URL fields are ABSOLUTE public URLs in virtual-hosted style:
//   https://<bucket>.<endpoint-host>/<BRANCH>/files/<ID>.buildplate
//
// The S3 client is injectable (deps.s3) so tests run without network.

import { createS3Client, publicUrlFor } from './s3.js';
import { normalizeId } from './id.js';

/** schemaVersion written by this bot (unknown top-level fields are preserved). */
export const INDEX_SCHEMA_VERSION = 1;

/** Directory below the branch prefix holding the plate files and thumbnails. */
export const FILES_DIR = 'files';

/** Object key of the catalog for one branch. */
export function indexKey(branch) {
  return `${branch}/index.json`;
}

/** Object key of a plate file. */
export function fileKey(branch, id) {
  return `${branch}/${FILES_DIR}/${id}.buildplate`;
}

/** Object key of a plate thumbnail. */
export function thumbnailKey(branch, id) {
  return `${branch}/${FILES_DIR}/${id}.png`;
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
 * Builds one index.json plate entry.
 * Pure function, exported for tests.
 *
 * @param {object} args
 * @param {string} args.id formatted community ID (`XXX-XXX`)
 * @param {{name: string, type: string, description: string, tags: string[], price?: number | null}} args.meta
 * @param {{name: string, discordId: string, avatarUrl: string}} args.author
 * @param {string} args.file absolute public URL of the plate file
 * @param {string | null} args.thumbnail absolute public URL of the thumbnail, or null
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
 * Creates the S3 storage adapter.
 *
 * @param {object} config validated config (src/config.js): uses config.branch
 *        and config.s3 ({endpoint, bucket, ...})
 * @param {{s3?: object}} [deps] injectable S3 wrapper (src/s3.js); built from
 *        config.s3 when omitted
 */
export function createStorage(config, deps = {}) {
  const branch = config.branch;
  const s3Config = config.s3;
  if (typeof branch !== 'string' || branch === '') {
    throw new Error('createStorage needs config.branch (the S3 key prefix).');
  }
  if (!s3Config || typeof s3Config.endpoint !== 'string' || typeof s3Config.bucket !== 'string') {
    throw new Error('createStorage needs config.s3 with an endpoint and a bucket.');
  }
  const s3 = deps.s3 ?? createS3Client(s3Config);

  const filesPrefix = `${branch}/${FILES_DIR}/`;

  /** Serializes index read-modify-write cycles inside this process, so two
   *  approvals racing each other cannot overwrite one another's entry. */
  let indexWriteTail = Promise.resolve();
  function withIndexLock(task) {
    const run = indexWriteTail.then(task);
    indexWriteTail = run.catch(() => {});
    return run;
  }

  /**
   * Reads the catalog. A missing index.json (404) starts as an empty catalog.
   *
   * @returns {Promise<object>}
   */
  async function getIndex() {
    const object = await s3.getObject({ key: indexKey(branch) });
    if (object === null) return { schemaVersion: INDEX_SCHEMA_VERSION, plates: [] };
    const index = JSON.parse(object.body.toString('utf8'));
    if (index === null || typeof index !== 'object' || Array.isArray(index)) {
      throw new Error(`${indexKey(branch)} does not contain a JSON object.`);
    }
    return index;
  }

  /** Writes the catalog back (pretty-printed JSON + trailing newline). */
  async function putIndex(index) {
    await s3.putObject({
      key: indexKey(branch),
      body: Buffer.from(`${JSON.stringify(index, null, 2)}\n`, 'utf8'),
      contentType: 'application/json',
    });
  }

  /**
   * IDs already in use, for uniqueness checks before approving: the catalog
   * entries plus stray objects under <BRANCH>/files/ (files that never made
   * it into the index), deduplicated by normalized ID.
   *
   * @returns {Promise<string[]>} raw ID strings in any display form
   */
  async function listUsedIds() {
    const index = await getIndex();
    const ids = (index.plates ?? []).map((plate) => plate.id).filter((id) => id !== undefined);
    const seen = new Set(ids.map((id) => normalizeId(id)));
    for (const key of await s3.listKeys({ prefix: filesPrefix })) {
      // "<ID>.buildplate" or "<ID>.png" -> "<ID>"; anything else is ignored
      // by normalizeId below.
      const id = key.slice(filesPrefix.length).replace(/\.(buildplate|png)$/, '');
      const normalized = normalizeId(id);
      if (normalized !== null && !seen.has(normalized)) {
        seen.add(normalized);
        ids.push(id);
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
    const plateKey = fileKey(branch, id);
    await s3.putObject({ key: plateKey, body: plateBuffer, contentType: 'application/zip' });
    const file = publicUrlFor(s3Config.endpoint, s3Config.bucket, plateKey);

    let thumbnail = null;
    if (previewBuffer !== null) {
      const previewKey = thumbnailKey(branch, id);
      await s3.putObject({ key: previewKey, body: previewBuffer, contentType: 'image/png' });
      thumbnail = publicUrlFor(s3Config.endpoint, s3Config.bucket, previewKey);
    }

    const entry = buildIndexEntry({
      id,
      meta,
      author,
      file,
      thumbnail,
      sizeBytes: plateBuffer.length,
    });

    // Read-modify-write the catalog (serialized, see withIndexLock).
    await withIndexLock(async () => {
      const index = await getIndex();
      await putIndex(addToIndex(index, entry));
    });

    return { fileUrl: file, thumbnailUrl: thumbnail };
  }

  return { branch, bucket: s3Config.bucket, listUsedIds, publish };
}
