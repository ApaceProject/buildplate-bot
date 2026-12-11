// Test fixtures: builds .buildplate zips in memory with jszip, mirroring the
// exact entry layout of the Apace Creator Mod's BuildplateExporter:
//
//   region/r.-1.-1.mca, region/r.-1.0.mca, region/r.0.-1.mca, region/r.0.0.mca
//   entities/<same four>
//   authoring/region/<same four>, authoring/entities/<same four>
//   buildplate_metadata.json (root, required)
//   preview.png (root, optional)      adventure.json (root, optional)

import JSZip from 'jszip';

export const METADATA_ENTRY = 'buildplate_metadata.json';
export const REGION_FILE_NAMES = ['r.-1.-1.mca', 'r.-1.0.mca', 'r.0.-1.mca', 'r.0.0.mca'];
export const ENTRY_DIRS = ['region', 'entities', 'authoring/region', 'authoring/entities'];

/** A tiny stand-in for a real PNG (content is irrelevant for these tests). */
export const PREVIEW_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

/** Complete, publishable metadata v2. */
export const DEFAULT_METADATA = Object.freeze({
  version: 1,
  size: 16,
  offset: 64,
  night: false,
  name: 'The Ruined Shrine',
  description: 'A short atmospheric adventure in an overgrown shrine.',
  tags: ['adventure', 'exploration'],
  type: 'adventure',
  price: 120,
});

/** A v1 file's metadata: none of the community publishing fields. */
export const V1_METADATA = Object.freeze({ version: 1, size: 8, offset: 32, night: true });

// Deterministic pseudo-random bytes (mulberry32) so fixtures are reproducible.
function seededBytes(seed, length) {
  let state = seed >>> 0;
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    bytes[i] = (t ^ (t >>> 14)) & 0xff;
  }
  return bytes;
}

function hashString(text) {
  let hash = 2166136261;
  for (const ch of text) {
    hash ^= ch.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Stable fake region-file bytes per entry name. */
export function regionBytes(entryName) {
  return seededBytes(hashString(entryName), 4096);
}

/**
 * Builds a fixture .buildplate buffer.
 *
 * @param {object} [options]
 * @param {object} [options.metadata] metadata object (default: publishable v2)
 * @param {string} [options.metadataRaw] raw metadata entry text (overrides
 *        `metadata`; use for invalid-JSON cases)
 * @param {boolean} [options.includeMetadata] set false to omit the entry
 * @param {boolean} [options.withPreview] include preview.png (default true)
 * @param {boolean} [options.withAdventure] include adventure.json (default false)
 * @param {Record<string, Buffer | string>} [options.extraEntries] extra entries
 * @returns {Promise<Buffer>}
 */
export async function buildFixturePlate({
  metadata = DEFAULT_METADATA,
  metadataRaw = undefined,
  includeMetadata = true,
  withPreview = true,
  withAdventure = false,
  extraEntries = {},
} = {}) {
  const zip = new JSZip();
  for (const name of REGION_FILE_NAMES) {
    for (const dir of ENTRY_DIRS) {
      zip.file(`${dir}/${name}`, regionBytes(`${dir}/${name}`));
    }
  }
  if (includeMetadata) {
    zip.file(METADATA_ENTRY, metadataRaw ?? JSON.stringify(metadata));
  }
  if (withAdventure) {
    zip.file('adventure.json', JSON.stringify({ name: 'Shrine raid', rarity: 'rare' }));
  }
  if (withPreview) {
    zip.file('preview.png', PREVIEW_BYTES);
  }
  for (const [name, content] of Object.entries(extraEntries)) {
    zip.file(name, content);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
