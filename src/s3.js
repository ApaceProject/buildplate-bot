// S3-compatible object storage client (Filebase, endpoint https://s3.filebase.io)
// on top of @aws-sdk/client-s3.
//
// The bot stores EVERYTHING it publishes in one bucket — the plate files, the
// thumbnails and the community catalog index.json. It never talks to GitHub.
//
// Two layers live here:
//   buildS3Client()   — the configured AWS SDK client (path-style requests,
//                       region us-east-1, WHEN_REQUIRED checksums; see below)
//   createS3Wrapper() — the minimal interface the bot and the check scripts
//                       use. It only needs an object with async send(), so
//                       tests can drive it with a fake.
//
// Checksums: recent AWS SDK versions add CRC checksum headers to every upload
// by default (WHEN_SUPPORTED). Filebase rejects those with a checksum-related
// error, so the client is built with requestChecksumCalculation and
// responseChecksumValidation set to WHEN_REQUIRED — the SDK then only sends
// checksums where S3 itself mandates them.

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  PutBucketAclCommand,
  HeadBucketCommand,
  ListBucketsCommand,
  paginateListObjectsV2,
} from '@aws-sdk/client-s3';

/**
 * Builds the AWS SDK client for the configured endpoint.
 *
 * @param {{endpoint: string, accessKeyId: string, secretAccessKey: string}} s3
 * @returns {S3Client}
 */
export function buildS3Client({ endpoint, accessKeyId, secretAccessKey }) {
  return new S3Client({
    endpoint,
    region: 'us-east-1', // S3-compatible services ignore the region; the SDK needs one.
    forcePathStyle: true, // https://<endpoint>/<bucket>/<key> — required by Filebase.
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

/**
 * Absolute public (virtual-hosted style) URL of one object, derived from the
 * endpoint host:
 *
 *   publicUrlFor('https://s3.filebase.io', 'apace-buildplates', 'dev/files/1BF-1H9.buildplate')
 *   // -> https://apace-buildplates.s3.filebase.io/dev/files/1BF-1H9.buildplate
 *
 * The bucket becomes a subdomain of the endpoint host; the key is appended
 * as the path. Pure function — no network, no credentials.
 *
 * @param {string} endpoint absolute http(s) endpoint, e.g. https://s3.filebase.io
 * @param {string} bucket
 * @param {string} key
 * @returns {string}
 */
export function publicUrlFor(endpoint, bucket, key) {
  const url = new URL(endpoint);
  const path = key.split('/').map(encodeURIComponent).join('/');
  return `${url.protocol}//${bucket}.${url.host}/${path}`;
}

/** True when an S3 error means "no such object" (NoSuchKey or a bare 404). */
function isNotFound(error) {
  return (
    error?.name === 'NoSuchKey' ||
    error?.name === 'NotFound' ||
    error?.$metadata?.httpStatusCode === 404
  );
}

/**
 * Wraps an S3 client into the minimal interface the bot uses.
 *
 * @param {{send: (command: object) => Promise<object>}} client AWS SDK client (or a fake)
 * @param {{bucket: string}} options
 */
export function createS3Wrapper(client, { bucket }) {
  if (!client || typeof client.send !== 'function') {
    throw new Error('createS3Wrapper needs an S3 client with an async send() method.');
  }
  if (!bucket) {
    throw new Error('createS3Wrapper needs a bucket name.');
  }

  return {
    get bucketName() {
      return bucket;
    },

    /**
     * Uploads one object.
     *
     * @param {{key: string, body: Buffer | Uint8Array | string, contentType?: string}} options
     */
    async putObject({ key, body, contentType }) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ...(contentType === undefined ? {} : { ContentType: contentType }),
        })
      );
    },

    /**
     * Downloads one object.
     *
     * @param {{key: string}} options
     * @returns {Promise<{body: Buffer, etag: string | null} | null>} null when the key does not exist
     */
    async getObject({ key }) {
      let response;
      try {
        response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      const bytes = await response.Body.transformToByteArray();
      return { body: Buffer.from(bytes), etag: response.ETag ?? null };
    },

    /**
     * Lists every object key under a prefix, following ListObjectsV2 pagination.
     *
     * @param {{prefix?: string}} [options]
     * @returns {Promise<string[]>}
     */
    async listKeys({ prefix = '' } = {}) {
      const keys = [];
      const paginator = paginateListObjectsV2({ client }, { Bucket: bucket, Prefix: prefix });
      for await (const page of paginator) {
        for (const object of page.Contents ?? []) {
          if (object.Key !== undefined) keys.push(object.Key);
        }
      }
      return keys;
    },

    /** Deletes one object (missing keys are not an error in S3). */
    async deleteObject({ key }) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },

    /**
     * Sets the bucket ACL, e.g. 'public-read' so the website can download the
     * files anonymously.
     *
     * @param {'private' | 'public-read' | 'public-read-write' | 'authenticated-read'} acl
     */
    async putBucketAcl(acl) {
      await client.send(new PutBucketAclCommand({ Bucket: bucket, ACL: acl }));
    },

    /** Resolves when the credentials can see the bucket; rejects otherwise. */
    async headBucket() {
      await client.send(new HeadBucketCommand({ Bucket: bucket }));
    },

    /** Names of the buckets the credentials can list. */
    async listBuckets() {
      const response = await client.send(new ListBucketsCommand({}));
      return (response.Buckets ?? []).map((b) => b.Name).filter((name) => name !== undefined);
    },
  };
}

/**
 * Convenience for production code: builds the client and wraps it in one go.
 *
 * @param {{endpoint: string, accessKeyId: string, secretAccessKey: string, bucket: string}} s3
 */
export function createS3Client(s3) {
  return createS3Wrapper(buildS3Client(s3), { bucket: s3.bucket });
}
