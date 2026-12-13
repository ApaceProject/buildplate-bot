// Buildplate file handling (shared spec, sections 2 and 6).
//
// A `.buildplate` file is a regular ZIP written by the Apace Creator Mod's
// BuildplateExporter. The exact layout (learned from the exporter source):
//
//   buildplate_metadata.json      plate metadata JSON (REQUIRED):
//     {"version":1,"size":<8|16|32>,"offset":<int>,"night":<bool>}
//     extended by optional v2 fields: name, description, tags, type, price,
//     author (author is only ever written by THIS bot, at approval time).
//   region/r.-1.-1.mca           clean playable plate, block data
//   region/r.-1.0.mca             (the four region files covering chunks
//   region/r.0.-1.mca              -1..0 on both axes; every plate size
//   region/r.0.0.mca               8/16/32 lives there)
//   entities/r.-1.-1.mca          clean playable plate, entity data
//   entities/r.-1.0.mca           (same four names under entities/)
//   entities/r.0.-1.mca
//   entities/r.0.0.mca
//   authoring/region/r.*.*.mca    the plate exactly as built (command
//   authoring/entities/r.*.*.mca  blocks, corner marker, placed chest)
//   preview.png                   OPTIONAL 512x512 render — the community
//                                 thumbnail
//   adventure.json                OPTIONAL adventure definition
//
// The format allows additional entries; readers ignore unknown ones. This
// module only depends on the metadata entry name, the preview entry name and
// unknown-entry tolerance — exactly like the Apace importer.

import JSZip from 'jszip';

/** ZIP entry name of the plate metadata JSON (as written by the exporter). */
export const METADATA_ENTRY = 'buildplate_metadata.json';
/** ZIP entry name of the 512x512 preview render — the community thumbnail. */
export const PREVIEW_ENTRY = 'preview.png';

/** Plate types accepted for community publishing (shared spec, section 2). */
export const PLATE_TYPES = ['buildplate', 'adventure', 'both'];

/**
 * A rejection reason is a machine-readable code plus a user-facing English
 * message. The bot posts `message` verbatim on Discord.
 */
export const PlateRejectReason = Object.freeze({
  TOO_LARGE: 'too_large',
  NOT_A_ZIP: 'not_a_zip',
  MISSING_METADATA: 'missing_metadata',
  INVALID_METADATA: 'invalid_metadata',
  MISSING_PUBLISH_FIELDS: 'missing_publish_fields',
});

/**
 * Validates a submitted .buildplate buffer.
 *
 * Checks, in order:
 *  1. size limit (`maxBytes`),
 *  2. the buffer opens as a zip,
 *  3. the exporter's plate metadata entry (`buildplate_metadata.json`) exists,
 *  4. that entry is a JSON object,
 *  5. description, tags and type are present and non-empty (required for
 *     community publishing; `type` must be one of buildplate|adventure|both).
 *
 * @param {Buffer} buffer raw .buildplate bytes
 * @param {{fileName?: string, maxBytes?: number}} [options]
 * @returns {Promise<{ok: true, name: string, metadata: object, preview: Buffer | null, sizeBytes: number}
 *                | {ok: false, code: string, message: string}>}
 */
export async function validatePlate(buffer, { fileName, maxBytes } = {}) {
  if (maxBytes !== undefined && buffer.length > maxBytes) {
    return {
      ok: false,
      code: PlateRejectReason.TOO_LARGE,
      message: 'File too big (max 1 MB).',
    };
  }

  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    return {
      ok: false,
      code: PlateRejectReason.NOT_A_ZIP,
      message: 'That file is not a valid zip archive — please re-export it from the Creator Mod.',
    };
  }

  const metadataFile = zip.file(METADATA_ENTRY);
  if (metadataFile === null) {
    return {
      ok: false,
      code: PlateRejectReason.MISSING_METADATA,
      message: `This .buildplate is missing ${METADATA_ENTRY} — please re-export it from the Creator Mod.`,
    };
  }

  let metadata;
  try {
    metadata = JSON.parse(await metadataFile.async('string'));
  } catch {
    return {
      ok: false,
      code: PlateRejectReason.INVALID_METADATA,
      message: `The ${METADATA_ENTRY} entry is not valid JSON — please re-export it from the Creator Mod.`,
    };
  }
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {
      ok: false,
      code: PlateRejectReason.INVALID_METADATA,
      message: `The ${METADATA_ENTRY} entry must contain a JSON object — please re-export it from the Creator Mod.`,
    };
  }

  // Publishing requires description + tags + type, present and non-empty.
  const missingFields = [];
  if (typeof metadata.description !== 'string' || metadata.description.trim() === '') {
    missingFields.push('description');
  }
  if (
    !Array.isArray(metadata.tags) ||
    metadata.tags.length === 0 ||
    metadata.tags.some((tag) => typeof tag !== 'string' || tag.trim() === '')
  ) {
    missingFields.push('tags');
  }
  if (typeof metadata.type !== 'string' || metadata.type.trim() === '') {
    missingFields.push('type');
  } else if (!PLATE_TYPES.includes(metadata.type)) {
    return {
      ok: false,
      code: PlateRejectReason.MISSING_PUBLISH_FIELDS,
      message:
        `The metadata field "type" must be one of ${PLATE_TYPES.join(', ')} ` +
        `(got "${metadata.type}") — please re-export it from the Creator Mod.`,
    };
  }
  if (missingFields.length > 0) {
    return {
      ok: false,
      code: PlateRejectReason.MISSING_PUBLISH_FIELDS,
      message:
        `Missing required metadata for publishing: ${missingFields.join(', ')}. ` +
        'Fill it in the Creator Mod (name, description, tags, type) before exporting.',
    };
  }

  // Display name: metadata name, or the file name without extension.
  let name = typeof metadata.name === 'string' && metadata.name.trim() !== '' ? metadata.name : null;
  if (name === null && typeof fileName === 'string' && fileName.trim() !== '') {
    name = fileName.replace(/\.buildplate$/i, '');
  }
  if (name === null) name = 'Unnamed buildplate';

  const previewFile = zip.file(PREVIEW_ENTRY);
  const preview = previewFile === null ? null : await previewFile.async('nodebuffer');

  return {
    ok: true,
    name: name.trim(),
    metadata,
    preview,
    sizeBytes: buffer.length,
  };
}

/**
 * Injects the `author` object (shared spec, section 2) into the plate
 * metadata entry, keeping EVERY other zip entry byte-identical (same entry
 * names, same entry contents). Only `buildplate_metadata.json` is rewritten.
 *
 * @param {Buffer} buffer raw .buildplate bytes
 * @param {{name: string, discordId: string, avatarUrl: string}} author
 * @returns {Promise<Buffer>} the repacked .buildplate bytes
 */
export async function injectAuthor(buffer, author) {
  return patchMetadata(buffer, { author });
}

/**
 * Merges arbitrary fields into the plate's `buildplate_metadata.json`,
 * keeping EVERY other zip entry byte-identical (same entry names, same
 * entry contents) — the editing half of injectAuthor: the site's authors
 * change their plates' name/description/tags/price through this exact
 * function, so an edited file is as clean as a fresh export.
 *
 * @param {Buffer} buffer raw .buildplate bytes
 * @param {object} patch the metadata fields to merge in
 * @returns {Promise<Buffer>} the repacked .buildplate bytes
 */
export async function patchMetadata(buffer, patch) {
  const source = await JSZip.loadAsync(buffer);
  const metadataFile = source.file(METADATA_ENTRY);
  if (metadataFile === null) {
    throw new Error(`Cannot patch metadata: ${METADATA_ENTRY} is missing from the zip.`);
  }
  const metadata = JSON.parse(await metadataFile.async('string'));
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error(`Cannot patch metadata: ${METADATA_ENTRY} does not contain a JSON object.`);
  }

  const rebuilt = new JSZip();
  for (const entry of Object.values(source.files)) {
    if (entry.dir) continue; // Directory nodes are recreated implicitly.
    if (entry.name === METADATA_ENTRY) {
      // Spread preserves the original key insertion order; the patched keys
      // are replaced in place (or added last when new).
      rebuilt.file(entry.name, JSON.stringify({ ...metadata, ...patch }));
    } else {
      rebuilt.file(entry.name, await entry.async('nodebuffer'));
    }
  }
  return rebuilt.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
