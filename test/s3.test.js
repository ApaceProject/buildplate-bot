// Tests for the S3 wrapper (src/s3.js) with the AWS SDK client replaced by a
// fake send() — no network. They pin the command shapes the wrapper sends and
// the 404 handling.

import test from 'node:test';
import assert from 'node:assert/strict';

import { S3Client } from '@aws-sdk/client-s3';

import { buildS3Client, createS3Wrapper, publicUrlFor } from '../src/s3.js';

/**
 * Fake S3 client: records every command and answers from `responses`, in
 * order. A response may be a plain object (resolved), an Error (rejected) or
 * a function of the command. It extends S3Client because the SDK's
 * paginators insist on a real client instance (send() is fully replaced —
 * no request ever leaves the process).
 */
class FakeS3Client extends S3Client {
  constructor(responses = []) {
    super({});
    this.responses = [...responses];
    this.calls = [];
    this.inputs = []; // command input snapshots (the SDK paginator mutates its input object)
  }

  async send(command) {
    this.calls.push(command);
    this.inputs.push({ ...command.input });
    const next = this.responses.shift();
    if (next === undefined) throw new Error(`fake S3: unexpected ${command.constructor.name}`);
    if (typeof next === 'function') return next(command);
    if (next instanceof Error) throw next;
    return next;
  }
}

function fakeClient(responses = []) {
  return new FakeS3Client(responses);
}

/** An SDK-style error with $metadata, as thrown by the real client. */
function s3Error(name, httpStatusCode) {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });
}

function sdkBody(bytes) {
  return { transformToByteArray: async () => Uint8Array.from(bytes) };
}

test('buildS3Client uses the endpoint, us-east-1, path-style requests and WHEN_REQUIRED checksums', async () => {
  const client = buildS3Client({ endpoint: 'https://s3.filebase.io', accessKeyId: 'k', secretAccessKey: 's' });
  assert.equal(client.config.forcePathStyle, true);
  assert.equal(await client.config.region(), 'us-east-1');
  assert.equal(await client.config.requestChecksumCalculation(), 'WHEN_REQUIRED');
  assert.equal(await client.config.responseChecksumValidation(), 'WHEN_REQUIRED');
  const credentials = await client.config.credentials();
  assert.equal(credentials.accessKeyId, 'k');
  assert.equal(credentials.secretAccessKey, 's');
});

test('putObject sends a PutObjectCommand with bucket, key, body and content type', async () => {
  const client = fakeClient([{}, {}]);
  const s3 = createS3Wrapper(client, { bucket: 'apace-buildplates' });
  await s3.putObject({ key: 'dev/index.json', body: Buffer.from('{}'), contentType: 'application/json' });
  await s3.putObject({ key: 'dev/files/A.bin', body: 'text' }); // no content type -> no header

  const [withType, withoutType] = client.calls;
  assert.equal(withType.constructor.name, 'PutObjectCommand');
  assert.deepEqual(withType.input, {
    Bucket: 'apace-buildplates',
    Key: 'dev/index.json',
    Body: Buffer.from('{}'),
    ContentType: 'application/json',
  });
  assert.equal(withoutType.input.ContentType, undefined);
  assert.equal(s3.bucketName, 'apace-buildplates');
});

test('getObject returns the body as a Buffer plus the ETag', async () => {
  const client = fakeClient([{ Body: sdkBody([1, 2, 3]), ETag: '"abc"' }]);
  const s3 = createS3Wrapper(client, { bucket: 'apace-buildplates' });
  const object = await s3.getObject({ key: 'dev/index.json' });

  assert.equal(client.calls[0].constructor.name, 'GetObjectCommand');
  assert.deepEqual(client.calls[0].input, { Bucket: 'apace-buildplates', Key: 'dev/index.json' });
  assert.ok(Buffer.isBuffer(object.body));
  assert.deepEqual([...object.body], [1, 2, 3]);
  assert.equal(object.etag, '"abc"');
});

test('getObject returns null when the key does not exist (NoSuchKey or a bare 404)', async () => {
  for (const error of [s3Error('NoSuchKey', 404), s3Error('NotFound', 404), s3Error('Unknown', 404)]) {
    const s3 = createS3Wrapper(fakeClient([error]), { bucket: 'b' });
    assert.equal(await s3.getObject({ key: 'missing' }), null);
  }
});

test('getObject rethrows every other error', async () => {
  const s3 = createS3Wrapper(fakeClient([s3Error('AccessDenied', 403)]), { bucket: 'b' });
  await assert.rejects(s3.getObject({ key: 'private' }), /AccessDenied/);
});

test('listKeys follows ListObjectsV2 pagination and returns every key', async () => {
  const client = fakeClient([
    {
      Contents: [{ Key: 'dev/files/A.buildplate' }, { Key: 'dev/files/A.png' }],
      IsTruncated: true,
      NextContinuationToken: 'token-1',
    },
    { Contents: [{ Key: 'dev/index.json' }], IsTruncated: false },
  ]);
  const s3 = createS3Wrapper(client, { bucket: 'apace-buildplates' });

  assert.deepEqual(await s3.listKeys({ prefix: 'dev/' }), [
    'dev/files/A.buildplate',
    'dev/files/A.png',
    'dev/index.json',
  ]);
  // The paginator passes the continuation token of the previous page.
  const [first, second] = client.inputs;
  assert.equal(first.Bucket, 'apace-buildplates');
  assert.equal(first.Prefix, 'dev/');
  assert.equal(first.ContinuationToken, undefined);
  assert.equal(second.ContinuationToken, 'token-1');
  assert.deepEqual(
    await createS3Wrapper(fakeClient([{}]), { bucket: 'b' }).listKeys(),
    [] // empty page
  );
});

test('deleteObject, putBucketAcl, headBucket and listBuckets send the expected commands', async () => {
  const client = fakeClient([{}, {}, {}, { Buckets: [{ Name: 'apace-buildplates' }, { Name: 'other' }, {}] }]);
  const s3 = createS3Wrapper(client, { bucket: 'apace-buildplates' });

  await s3.deleteObject({ key: 'dev/files/A.png' });
  await s3.putBucketAcl('public-read');
  await s3.headBucket();
  assert.deepEqual(await s3.listBuckets(), ['apace-buildplates', 'other']);

  assert.deepEqual(
    client.calls.map((command) => [command.constructor.name, command.input]),
    [
      ['DeleteObjectCommand', { Bucket: 'apace-buildplates', Key: 'dev/files/A.png' }],
      ['PutBucketAclCommand', { Bucket: 'apace-buildplates', ACL: 'public-read' }],
      ['HeadBucketCommand', { Bucket: 'apace-buildplates' }],
      ['ListBucketsCommand', {}],
    ]
  );
});

test('publicUrlFor derives virtual-hosted style URLs (see storage.test.js for more cases)', () => {
  assert.equal(
    publicUrlFor('https://s3.filebase.io', 'apace-buildplates', 'dev/files/1BF-1H9.buildplate'),
    'https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.buildplate'
  );
});

test('createS3Wrapper rejects unusable inputs', () => {
  assert.throws(() => createS3Wrapper(null, { bucket: 'b' }), /send\(\)/);
  assert.throws(() => createS3Wrapper({}, { bucket: 'b' }), /send\(\)/);
  assert.throws(() => createS3Wrapper({ send: async () => ({}) }, {}), /bucket name/);
});
