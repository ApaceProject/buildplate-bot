// Tests for the content fingerprint helper (src/hash.js) — pure, no network.

import test from 'node:test';
import assert from 'node:assert/strict';

import { sha256Hex } from '../src/hash.js';

test('sha256Hex matches the known digests of "" and "abc"', () => {
  assert.equal(sha256Hex(Buffer.alloc(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('sha256Hex is lowercase hex, stable, and content-addressed', () => {
  const digest = sha256Hex(Buffer.from('a .buildplate file'));
  assert.match(digest, /^[0-9a-f]{64}$/);
  // Equal bytes -> equal fingerprints, whatever the buffer's provenance.
  assert.equal(sha256Hex(Buffer.from('a .buildplate file')), digest);
  assert.notEqual(sha256Hex(Buffer.from('a different plate')), digest);
});
