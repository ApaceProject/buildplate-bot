// Shared by `npm run check:s3` and `npm run s3:public`: the anonymous
// public-read probe.
//
// The community website downloads plate files and thumbnails from the bucket
// without credentials, so the only meaningful test is a plain, unsigned GET —
// no SDK, no Authorization header — of an object's public URL.

import http from 'node:http';
import https from 'node:https';

import { publicUrlFor } from '../../src/s3.js';

const REQUEST_TIMEOUT_MS = 15000;

/**
 * Performs one unsigned GET and resolves with the HTTP status code, or with
 * null plus the error when the request itself failed (DNS, TLS, connection,
 * timeout). The response body is discarded.
 *
 * @param {string} url
 * @returns {Promise<{status: number | null, error: Error | null}>}
 */
export function anonymousGetStatus(url) {
  return new Promise((resolve) => {
    const transport = url.startsWith('http:') ? http : https;
    const request = transport.get(url, (response) => {
      response.resume(); // drain the body so the socket is released
      resolve({ status: response.statusCode ?? null, error: null });
    });
    request.on('error', (error) => resolve({ status: null, error }));
    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error(`no response within ${REQUEST_TIMEOUT_MS / 1000} s`));
    });
  });
}

/**
 * Uploads a small probe object, fetches its public URL anonymously and
 * deletes the probe again (also when the fetch fails).
 *
 * @param {object} s3 the S3 wrapper (src/s3.js)
 * @param {{endpoint: string, bucket: string, branch: string}} s3Config
 * @returns {Promise<{ok: boolean, url: string, status: number | null, error: Error | null}>}
 */
export async function probePublicRead(s3, { endpoint, bucket, branch }) {
  const key = `${branch}/__probe/probe-${Date.now()}.txt`;
  const url = publicUrlFor(endpoint, bucket, key);
  const body = Buffer.from(`buildplate-bot public-read probe ${new Date().toISOString()}\n`, 'utf8');
  await s3.putObject({ key, body, contentType: 'text/plain' });
  try {
    const { status, error } = await anonymousGetStatus(url);
    return { ok: status === 200, url, status, error };
  } finally {
    await s3.deleteObject({ key });
  }
}

/**
 * One-line, human-readable verdict of a probe result.
 *
 * @param {{status: number | null, error: Error | null}} result
 * @returns {string}
 */
export function describePublicRead({ status, error }) {
  const upgradeHint = 'this Filebase plan does not allow public buckets; upgrade the plan and run npm run s3:public';
  if (status === 200) return 'public read: OK';
  if (status === 404) {
    return (
      `public read: BLOCKED (HTTP 404) — the public URL did not serve the probe object; ` +
      'check that this S3 service supports virtual-hosted URLs (<bucket>.<endpoint host>).'
    );
  }
  if (status !== null) return `public read: BLOCKED (HTTP ${status}) — ${upgradeHint}.`;
  const reason = error?.code ?? error?.message ?? 'unknown error';
  return `public read: BLOCKED (no response: ${reason}) — ${upgradeHint}.`;
}
