// Content fingerprints for duplicate prevention (shared spec, section 6).
//
// A buildplate's identity is its CONTENT, never its file name: two
// submissions with different file names but byte-identical contents are the
// same plate. The fingerprint of a plate is therefore the SHA-256 of its
// bytes — a lowercase hex string, stable, cheap, and comparable without
// unzipping anything.

import { createHash } from 'node:crypto';

/**
 * Lowercase hex SHA-256 of a buffer — the content fingerprint of a plate.
 * Pure function; no network, no dependencies.
 *
 * @param {Buffer | Uint8Array} buffer the plate bytes
 * @returns {string} 64 lowercase hex characters
 */
export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
