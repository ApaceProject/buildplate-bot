// Tests for .buildplate validation, preview extraction and author injection
// (shared spec, sections 2 and 6). Fixtures are built in-memory by
// test/helpers/fixture.js with the exporter's exact zip layout.

import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';

import {
  validatePlate,
  injectAuthor,
  METADATA_ENTRY,
  PREVIEW_ENTRY,
  PlateRejectReason,
} from '../src/plate.js';
import { REPLY_TOO_BIG } from '../src/bot.js';
import {
  buildFixturePlate,
  DEFAULT_METADATA,
  V1_METADATA,
  PREVIEW_BYTES,
  REGION_FILE_NAMES,
  ENTRY_DIRS,
} from './helpers/fixture.js';

const AUTHOR = {
  name: 'KotPasztet',
  discordId: '123456789012345678',
  avatarUrl: 'https://cdn.discordapp.com/avatars/123/abc.png',
};

test('a valid fixture passes validation with metadata, preview and size', async () => {
  const buffer = await buildFixturePlate();
  const result = await validatePlate(buffer, { fileName: 'My World_16.buildplate' });

  assert.equal(result.ok, true);
  assert.equal(result.name, 'The Ruined Shrine');
  assert.deepEqual(result.metadata, DEFAULT_METADATA);
  assert.deepEqual(result.preview, PREVIEW_BYTES);
  assert.equal(result.sizeBytes, buffer.length);
});

test('the preview entry is optional', async () => {
  const result = await validatePlate(await buildFixturePlate({ withPreview: false }));
  assert.equal(result.ok, true);
  assert.equal(result.preview, null);
});

test('name falls back to the file name without extension', async () => {
  const metadata = { ...DEFAULT_METADATA, name: undefined };
  const result = await validatePlate(await buildFixturePlate({ metadata }), {
    fileName: 'My World_16.buildplate',
  });
  assert.equal(result.ok, true);
  assert.equal(result.name, 'My World_16');
});

test('a corrupt buffer is rejected as not a zip', async () => {
  const result = await validatePlate(Buffer.from('this is definitely not a zip file'));
  assert.equal(result.ok, false);
  assert.equal(result.code, PlateRejectReason.NOT_A_ZIP);
  assert.match(result.message, /not a valid zip archive/);
});

test('a zip without the exporter metadata entry is rejected', async () => {
  const result = await validatePlate(await buildFixturePlate({ includeMetadata: false }));
  assert.equal(result.ok, false);
  assert.equal(result.code, PlateRejectReason.MISSING_METADATA);
  assert.match(result.message, new RegExp(METADATA_ENTRY));
});

test('metadata that is not valid JSON is rejected', async () => {
  const result = await validatePlate(
    await buildFixturePlate({ metadataRaw: '{"version":1,"size"' })
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, PlateRejectReason.INVALID_METADATA);
});

test('metadata that is JSON but not an object is rejected', async () => {
  const result = await validatePlate(await buildFixturePlate({ metadataRaw: '[1, 2, 3]' }));
  assert.equal(result.ok, false);
  assert.equal(result.code, PlateRejectReason.INVALID_METADATA);
});

test('a v1 file (no community fields) lists all missing publish fields', async () => {
  const result = await validatePlate(await buildFixturePlate({ metadata: V1_METADATA }));
  assert.equal(result.ok, false);
  assert.equal(result.code, PlateRejectReason.MISSING_PUBLISH_FIELDS);
  assert.match(result.message, /description/);
  assert.match(result.message, /tags/);
  assert.match(result.message, /type/);
});

test('an empty description is treated as missing', async () => {
  const result = await validatePlate(
    await buildFixturePlate({ metadata: { ...DEFAULT_METADATA, description: '   ' } })
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, PlateRejectReason.MISSING_PUBLISH_FIELDS);
  // Only description is missing — not tags or type.
  const missingFields = result.message.match(/publishing: (.+?)\./)[1];
  assert.equal(missingFields, 'description');
});

test('an empty tags array is treated as missing', async () => {
  const result = await validatePlate(
    await buildFixturePlate({ metadata: { ...DEFAULT_METADATA, tags: [] } })
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /tags/);
});

test('a tags array with a blank label is treated as missing', async () => {
  const result = await validatePlate(
    await buildFixturePlate({ metadata: { ...DEFAULT_METADATA, tags: ['parkour', '  '] } })
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /tags/);
});

test('an unknown type value is rejected with the allowed values', async () => {
  const result = await validatePlate(
    await buildFixturePlate({ metadata: { ...DEFAULT_METADATA, type: 'quest' } })
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, PlateRejectReason.MISSING_PUBLISH_FIELDS);
  assert.match(result.message, /type/);
  assert.match(result.message, /buildplate, adventure, both/);
});

test('every valid plate type is accepted', async () => {
  for (const type of ['buildplate', 'adventure', 'both']) {
    const result = await validatePlate(
      await buildFixturePlate({ metadata: { ...DEFAULT_METADATA, type } })
    );
    assert.equal(result.ok, true, type);
  }
});

test('oversized buffers are rejected with the exact spec reply text', async () => {
  const buffer = await buildFixturePlate();
  const result = await validatePlate(buffer, { maxBytes: 100 });
  assert.equal(result.ok, false);
  assert.equal(result.code, PlateRejectReason.TOO_LARGE);
  // The bot posts this message verbatim, so it must match the spec text.
  assert.equal(result.message, REPLY_TOO_BIG);
  assert.equal(result.message, 'File too big (max 1 MB).');
});

test('buffer exactly at the limit is accepted', async () => {
  const buffer = await buildFixturePlate();
  const result = await validatePlate(buffer, { maxBytes: buffer.length });
  assert.equal(result.ok, true);
});

test('injectAuthor adds the author object while keeping every other entry byte-identical', async () => {
  const buffer = await buildFixturePlate({
    withAdventure: true,
    extraEntries: { 'notes.txt': 'extra unknown entry', 'deep/dir/file.bin': Buffer.from([1, 2, 3]) },
  });
  const injected = await injectAuthor(buffer, AUTHOR);

  const before = await JSZip.loadAsync(buffer);
  const after = await JSZip.loadAsync(injected);

  // Same entry set: nothing added, nothing dropped (the metadata rewrite is
  // in place, not a rebuild with different entries).
  assert.deepEqual(Object.keys(after.files).sort(), Object.keys(before.files).sort());

  for (const [name, entry] of Object.entries(before.files)) {
    if (entry.dir) continue;
    const originalBytes = await entry.async('nodebuffer');
    const injectedBytes = await after.file(name).async('nodebuffer');
    if (name === METADATA_ENTRY) {
      const metadata = JSON.parse(injectedBytes.toString('utf8'));
      // Author injected, everything else untouched.
      assert.deepEqual(metadata.author, AUTHOR);
      const expected = { ...DEFAULT_METADATA, author: AUTHOR };
      assert.deepEqual(metadata, expected);
    } else {
      assert.deepEqual(injectedBytes, originalBytes, `entry changed: ${name}`);
    }
  }

  // The repacked file still validates and keeps its preview.
  const revalidated = await validatePlate(injected, { fileName: 'x.buildplate' });
  assert.equal(revalidated.ok, true);
  assert.deepEqual(revalidated.preview, PREVIEW_BYTES);
});

test('injectAuthor replaces a pre-existing author object', async () => {
  const metadata = { ...DEFAULT_METADATA, author: { name: 'old', discordId: '0', avatarUrl: '' } };
  const injected = await injectAuthor(await buildFixturePlate({ metadata }), AUTHOR);
  const after = await JSZip.loadAsync(injected);
  assert.deepEqual(JSON.parse(await after.file(METADATA_ENTRY).async('string')).author, AUTHOR);
});

test('injectAuthor preserves the original metadata key order', async () => {
  const injected = await injectAuthor(await buildFixturePlate(), AUTHOR);
  const after = await JSZip.loadAsync(injected);
  const text = await after.file(METADATA_ENTRY).async('string');
  const keys = Object.keys(JSON.parse(text));
  // Author goes last; the exporter's base keys stay in their original order.
  assert.deepEqual(keys, [...Object.keys(DEFAULT_METADATA), 'author']);
});

test('injectAuthor throws on a buffer without a metadata entry', async () => {
  await assert.rejects(
    injectAuthor(await buildFixturePlate({ includeMetadata: false }), AUTHOR),
    /missing/
  );
});

test('a zip missing preview.png has no preview entry, by the exporter name', async () => {
  const result = await validatePlate(await buildFixturePlate({ withPreview: false }));
  assert.equal(result.ok, true);
  // PREVIEW_ENTRY is exactly the name the exporter writes.
  assert.equal(PREVIEW_ENTRY, 'preview.png');
});
