// Community buildplate IDs (shared spec, section 3).
//
// An ID is 6 random chars from [A-Z0-9], stored and displayed as two triples
// with a dash: `1BF-1H9`. Normalization for lookup strips everything that is
// not alphanumeric, uppercases, and inserts a dash after the third character.

import crypto from 'node:crypto';

export const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
export const ID_LENGTH = 6;
export const ID_PATTERN = /^[A-Z0-9]{3}-[A-Z0-9]{3}$/;

/**
 * Generates one fresh community ID, e.g. `1BF-1H9`.
 * Uses crypto randomness so IDs are not guessable.
 *
 * @returns {string}
 */
export function generateId() {
  const bytes = crypto.randomBytes(ID_LENGTH);
  let raw = '';
  for (let i = 0; i < ID_LENGTH; i++) {
    raw += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  }
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
}

/**
 * Normalizes any user-typed form for lookup: `1bf1h9`, `1bf-1h9` and
 * `1BF 1H9` all become `1BF-1H9`. Returns null when the input cannot be a
 * community ID (wrong number of alphanumeric chars, empty, null...).
 *
 * @param {string} input
 * @returns {string | null}
 */
export function normalizeId(input) {
  if (typeof input !== 'string') return null;
  const stripped = input.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (stripped.length !== ID_LENGTH) return null;
  if (!/^[A-Z0-9]+$/.test(stripped)) return null;
  return `${stripped.slice(0, 3)}-${stripped.slice(3)}`;
}

/**
 * Tells whether `id` already occurs in `existingIds`. Existing entries may be
 * in any display form; they are normalized before comparison.
 *
 * @param {string} id a formatted ID (`XXX-XXX`)
 * @param {Iterable<string>} existingIds IDs (any form) already in use
 * @returns {boolean}
 */
export function isIdCollision(id, existingIds) {
  const normalized = normalizeId(id);
  if (normalized === null) return true;
  for (const existing of existingIds) {
    if (normalizeId(existing) === normalized) return true;
  }
  return false;
}

/**
 * Generates an ID guaranteed not to occur in `existingIds`, regenerating on
 * collision. `generate` is injectable for tests.
 *
 * @param {Iterable<string>} existingIds
 * @param {{generate?: () => string, maxAttempts?: number}} [options]
 * @returns {string}
 * @throws {Error} when no free ID is found within maxAttempts
 */
export function generateUniqueId(existingIds, { generate = generateId, maxAttempts = 100 } = {}) {
  const existing = [...existingIds];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidate = generate();
    if (!isIdCollision(candidate, existing)) return candidate;
  }
  throw new Error(
    `Could not generate a unique community ID after ${maxAttempts} attempts ` +
      `(${existing.length} IDs already in use).`
  );
}
