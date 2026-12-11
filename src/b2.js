// BackBlaze B2 native REST client (shared spec, section 4, STORAGE=b2).
//
// Implements just the calls the bot needs, on plain fetch:
//   b2_authorize_account  — basic auth, returns the account's API+download
//                           URLs and the authorization token
//   b2_list_buckets       — resolves the bucket id and its visibility
//   b2_get_upload_url     — per-file upload URL+token
//   b2_upload_file        — the actual upload (raw bytes + X-Bz-* headers)
//   b2_list_file_names    — bucket listing, used for ID collision checks
//
// Authorization pattern: b2_authorize_account is called with Basic auth; every
// later call sends the returned authorizationToken in the Authorization
// header (b2_upload_file uses the token from b2_get_upload_url instead).
//
// Public URLs are absolute: `<downloadUrl>/file/<bucket>/<fileName>`.

import crypto from 'node:crypto';

const AUTH_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';
const MAX_LIST_PAGES = 10;
const LIST_PAGE_SIZE = 100;

/**
 * Creates a B2 client. `authorize()` is called lazily by every high-level
 * method, so constructing the client performs no network request (tests and
 * the check script drive the calls they need).
 *
 * @param {{keyId: string, applicationKey: string, bucket: string, fetch?: typeof fetch}} options
 */
export function createB2Client({ keyId, applicationKey, bucket, fetch: fetchImpl = fetch }) {
  let auth = null; // { accountId, authorizationToken, apiUrl, downloadUrl }

  /** Parses a B2 error response body into a readable detail string. */
  async function errorDetail(response) {
    const text = await response.text().catch(() => '');
    try {
      const parsed = JSON.parse(text);
      return `${parsed.code ?? 'unknown'}: ${parsed.message ?? text}`;
    } catch {
      return text || response.statusText;
    }
  }

  async function authorize() {
    if (auth !== null) return auth;
    const response = await fetchImpl(AUTH_URL, {
      method: 'GET',
      headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${applicationKey}`).toString('base64')}` },
    });
    if (!response.ok) {
      throw new Error(`B2 b2_authorize_account failed: ${response.status} ${await errorDetail(response)}`);
    }
    auth = await response.json();
    return auth;
  }

  /** JSON API call with the account authorization token. */
  async function call(functionName, body) {
    const a = await authorize();
    const response = await fetchImpl(`${a.apiUrl}/b2api/v2/${functionName}`, {
      method: 'POST',
      headers: { Authorization: a.authorizationToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`B2 ${functionName} failed: ${response.status} ${await errorDetail(response)}`);
    }
    return response.json();
  }

  /**
   * Lists all buckets of the account. Used by the check script and to resolve
   * the configured bucket's id.
   *
   * @returns {Promise<Array<{bucketId: string, bucketName: string, bucketType: string}>>}
   */
  async function listBuckets() {
    const a = await authorize();
    const data = await call('b2_list_buckets', { accountId: a.accountId });
    return data.buckets ?? [];
  }

  /**
   * Finds the configured bucket. Returns null when it does not exist.
   * `bucketType` is "allPublic" or "allPrivate".
   */
  async function findBucket() {
    const buckets = await listBuckets();
    return buckets.find((b) => b.bucketName === bucket) ?? null;
  }

  /**
   * Uploads one file to the bucket. The upload URL is fetched fresh per call
   * (the bot uploads at most two files per approval).
   *
   * @param {{fileName: string, data: Buffer, contentType: string}} options
   * @returns {Promise<{fileName: string, fileId: string}>}
   */
  async function uploadFile({ fileName, data, contentType }) {
    const bucketInfo = await findBucket();
    if (bucketInfo === null) {
      throw new Error(`B2 bucket "${bucket}" does not exist (b2_list_buckets).`);
    }
    const upload = await call('b2_get_upload_url', { bucketId: bucketInfo.bucketId });
    const response = await fetchImpl(upload.uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: upload.authorizationToken,
        'Content-Type': contentType,
        'Content-Length': String(data.length),
        'X-Bz-File-Name': encodeURIComponent(fileName),
        'X-Bz-Content-Sha1': crypto.createHash('sha1').update(data).digest('hex'),
      },
      body: data,
    });
    if (!response.ok) {
      throw new Error(`B2 b2_upload_file failed: ${response.status} ${await errorDetail(response)}`);
    }
    const result = await response.json();
    return { fileName: result.fileName, fileId: result.fileId };
  }

  /**
   * Lists file names in the bucket, following pagination, optionally from a
   * prefix. Used for ID collision checks (community IDs must be unique across
   * the bucket too).
   *
   * @param {{prefix?: string, maxCount?: number}} [options]
   * @returns {Promise<string[]>}
   */
  async function listFileNames({ prefix = '', maxCount = MAX_LIST_PAGES * LIST_PAGE_SIZE } = {}) {
    const bucketInfo = await findBucket();
    if (bucketInfo === null) {
      throw new Error(`B2 bucket "${bucket}" does not exist (b2_list_buckets).`);
    }
    const names = [];
    let startFileName = prefix;
    for (let page = 0; page < MAX_LIST_PAGES && names.length < maxCount; page++) {
      const data = await call('b2_list_file_names', {
        bucketId: bucketInfo.bucketId,
        startFileName,
        maxFileCount: Math.min(LIST_PAGE_SIZE, maxCount - names.length),
        prefix,
      });
      for (const file of data.files ?? []) names.push(file.fileName);
      if (data.nextFileName === undefined || (data.files ?? []).length === 0) break;
      startFileName = data.nextFileName;
    }
    return names;
  }

  /** Absolute public URL for a file in the bucket. */
  async function publicUrl(fileName) {
    const a = await authorize();
    return `${a.downloadUrl}/file/${bucket}/${fileName.split('/').map(encodeURIComponent).join('/')}`;
  }

  return {
    authorize,
    listBuckets,
    findBucket,
    uploadFile,
    listFileNames,
    publicUrl,
    get bucketName() {
      return bucket;
    },
  };
}
