// Tests for community ID generation, normalization and collision handling
// (shared spec, section 3).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ID_ALPHABET,
  ID_PATTERN,
  generateId,
  normalizeId,
  isIdCollision,
  generateUniqueId,
} from '../src/id.js';

test('generateId matches the XXX-XXX format over many draws', () => {
  for (let i = 0; i < 1000; i++) {
    const id = generateId();
    assert.match(id, ID_PATTERN);
    assert.match(id, /^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
  }
});

test('generateId only uses the [A-Z0-9] alphabet', () => {
  for (let i = 0; i < 500; i++) {
    for (const ch of generateId().replace('-', '')) {
      assert.ok(ID_ALPHABET.includes(ch), `unexpected char ${ch}`);
    }
  }
});

test('generateId produces unique values in practice', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) seen.add(generateId());
  assert.equal(seen.size, 500);
});

test('normalizeId accepts every spec example form', () => {
  assert.equal(normalizeId('1bf1h9'), '1BF-1H9');
  assert.equal(normalizeId('1bf-1h9'), '1BF-1H9');
  assert.equal(normalizeId('1BF 1H9'), '1BF-1H9');
  assert.equal(normalizeId(' 1Bf_1h9!'), '1BF-1H9');
  assert.equal(normalizeId('1BF-1H9'), '1BF-1H9');
});

test('normalizeId rejects invalid input', () => {
  assert.equal(normalizeId(''), null);
  assert.equal(normalizeId('1bf1h'), null); // too short
  assert.equal(normalizeId('1bf1h99'), null); // too long
  assert.equal(normalizeId('--------'), null); // nothing alphanumeric left
  assert.equal(normalizeId('------g'), null); // too short after stripping
  assert.equal(normalizeId(null), null);
  assert.equal(normalizeId(undefined), null);
  assert.equal(normalizeId(123456), null);
});

test('isIdCollision matches existing IDs in any stored form', () => {
  const existing = ['1BF-1H9', 'abc-def', 'ZZZ-999'];
  assert.equal(isIdCollision('1BF-1H9', existing), true);
  assert.equal(isIdCollision('1bf1h9', existing), true);
  assert.equal(isIdCollision('ABCDEF', existing), true);
  assert.equal(isIdCollision('abc-deF', existing), true);
  assert.equal(isIdCollision('QQQ-111', existing), false);
  // A malformed candidate is treated as a collision (never usable).
  assert.equal(isIdCollision('nope', existing), true);
  assert.equal(isIdCollision('QQQ-111', []), false);
});

test('generateUniqueId returns an ID not in the existing set', () => {
  const existing = Array.from({ length: 50 }, () => generateId());
  const id = generateUniqueId(existing);
  assert.equal(isIdCollision(id, existing), false);
});

test('generateUniqueId regenerates on collision until a free ID appears', () => {
  const taken = ['AAA-111', 'BBB-222'];
  const queue = ['AAA-111', 'BBB-222', 'BBB-222', 'CCC-333'];
  const generate = () => queue.shift();
  assert.equal(generateUniqueId(taken, { generate }), 'CCC-333');
});

test('generateUniqueId throws after exhausting maxAttempts', () => {
  const taken = ['AAA-111'];
  const generate = () => 'AAA-111'; // always collides
  assert.throws(() => generateUniqueId(taken, { generate, maxAttempts: 5 }), /unique community ID/);
});
