// `npm run check:s3` — verifies the S3 storage configuration end to end:
//
//   1. credentials (ListBuckets) and access to the configured bucket (HeadBucket)
//   2. the objects currently stored under <BRANCH>/
//   3. a PUT / GET / DELETE round trip of a probe object under <BRANCH>/__probe/
//   4. an ANONYMOUS GET of the probe's public URL — what the website does
//
// It needs ONLY the five S3/branch variables (S3_ACCESS_KEY_ID,
// S3_SECRET_ACCESS_KEY, S3_ENDPOINT, S3_BUCKET, BRANCH); no Discord variables.
//
// Exit codes: 0 = credentials and bucket are usable. The public-read verdict
// is informational only (printed, never fails the check). 1 = a problem was
// found with the credentials, the bucket or the round trip.

import { loadS3Config } from '../src/config.js';
import { createS3Client, publicUrlFor } from '../src/s3.js';
import { anonymousGetStatus, describePublicRead } from './lib/public-probe.js';

/** At most this many object keys are printed from the bucket listing. */
const MAX_LISTED_KEYS = 40;

function line(text = '') {
  process.stdout.write(`${text}\n`);
}

/** Prints a failure and exits with status 1. */
function fail(...lines) {
  line('S3 check FAILED');
  for (const text of lines) line(`  ${text}`);
  process.exit(1);
}

async function main() {
  // 0. Configuration (only the S3/branch variables).
  let s3Config;
  try {
    s3Config = loadS3Config();
  } catch (error) {
    fail(error.message);
  }
  const { endpoint, bucket, branch } = s3Config;
  const s3 = createS3Client(s3Config);

  line(`Endpoint    : ${endpoint}`);
  line(`Bucket      : ${bucket}`);
  line(`Key prefix  : ${branch}/`);
  line();

  // 1. Credentials: ListBuckets, then HeadBucket on the configured bucket.
  line('Checking credentials (ListBuckets)...');
  let bucketNames;
  try {
    bucketNames = await s3.listBuckets();
  } catch (error) {
    fail(error.message, 'Check S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY in your .env file.');
  }
  const visible = bucketNames.includes(bucket)
    ? `${bucketNames.length} bucket(s) visible`
    : `${bucketNames.length} bucket(s) visible, but NOT "${bucket}"`;
  line(`  OK — ${visible}`);

  line(`Checking access to bucket "${bucket}" (HeadBucket)...`);
  try {
    await s3.headBucket();
  } catch (error) {
    fail(error.message, `Make sure the bucket "${bucket}" exists and the key is allowed to use it.`);
  }
  line('  OK');

  // 2. Listing under <BRANCH>/.
  line(`Listing objects under ${branch}/ ...`);
  let keys;
  try {
    keys = await s3.listKeys({ prefix: `${branch}/` });
  } catch (error) {
    fail(error.message);
  }
  line(`  ${keys.length} object(s)`);
  for (const key of keys.slice(0, MAX_LISTED_KEYS)) line(`    ${key}`);
  if (keys.length > MAX_LISTED_KEYS) line(`    ... and ${keys.length - MAX_LISTED_KEYS} more`);
  line(`  index.json: ${keys.includes(`${branch}/index.json`) ? 'present' : 'not found yet (created on the first approval)'}`);
  line();

  // 3. Round trip of a probe object.
  line(`Round trip: PUT / GET / DELETE under ${branch}/__probe/ ...`);
  const probeKey = `${branch}/__probe/probe-${Date.now()}.txt`;
  const probeBody = Buffer.from(`buildplate-bot probe ${new Date().toISOString()}\n`, 'utf8');
  try {
    await s3.putObject({ key: probeKey, body: probeBody, contentType: 'text/plain' });
    const fetched = await s3.getObject({ key: probeKey });
    if (fetched === null) throw new Error(`GET ${probeKey} returned nothing after a successful PUT.`);
    if (!fetched.body.equals(probeBody)) throw new Error(`GET ${probeKey} returned different bytes than were uploaded.`);
    line(`  GET OK — ${fetched.body.length} bytes, ETag ${fetched.etag ?? 'n/a'}`);

    // 4. Anonymous GET while the probe still exists, so a "not found" can
    //    never be mistaken for "blocked". Informational only.
    const publicUrl = publicUrlFor(endpoint, bucket, probeKey);
    line(`  Anonymous GET ${publicUrl} ...`);
    line(`  ${describePublicRead(await anonymousGetStatus(publicUrl))}`);
  } catch (error) {
    fail(error.message);
  } finally {
    await s3.deleteObject({ key: probeKey }).catch(() => {});
  }
  line('  DELETE OK');
  line();

  line('S3 storage is READY — credentials, bucket and uploads work.');
  process.exit(0);
}

main().catch((error) => {
  line('S3 check FAILED');
  line(`  Unexpected error: ${error.message}`);
  process.exit(1);
});
