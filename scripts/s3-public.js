// `npm run s3:public` — makes the configured bucket publicly readable
// (PutBucketAcl public-read) and re-runs the anonymous public-read probe.
//
// The community website downloads plate files and thumbnails without
// credentials, so the bucket must allow anonymous reads. On Filebase's free
// plan the ACL request is refused with "Public buckets require a paid
// subscription"; that is reported clearly here, without a stack trace.
//
// It needs ONLY the five S3/branch variables (S3_ACCESS_KEY_ID,
// S3_SECRET_ACCESS_KEY, S3_ENDPOINT, S3_BUCKET, BRANCH); no Discord variables.
//
// Exit codes: 0 = the bucket is publicly readable (or the ACL was applied and
// the probe confirmed it). 1 = the ACL could not be applied or the bucket is
// still not publicly readable.

import { loadS3Config } from '../src/config.js';
import { createS3Client } from '../src/s3.js';
import { describePublicRead, probePublicRead } from './lib/public-probe.js';

function line(text = '') {
  process.stdout.write(`${text}\n`);
}

function fail(...lines) {
  line('Making the bucket public FAILED');
  for (const text of lines) line(`  ${text}`);
  process.exit(1);
}

async function main() {
  let s3Config;
  try {
    s3Config = loadS3Config();
  } catch (error) {
    fail(error.message);
  }
  const { bucket } = s3Config;
  const s3 = createS3Client(s3Config);

  line(`Setting the ACL of bucket "${bucket}" to public-read ...`);
  try {
    await s3.putBucketAcl('public-read');
  } catch (error) {
    const detail = error.message ?? String(error);
    line('  The S3 service refused the request:');
    line(`    ${detail}`);
    if (/public buckets require a paid subscription/i.test(detail)) {
      line();
      line('  Filebase: "Public buckets require a paid subscription".');
      line('  The current plan cannot host a public bucket. Upgrade the plan');
      line('  (or switch to one that allows public buckets) and run');
      line('  `npm run s3:public` again.');
    }
    process.exit(1);
  }
  line('  ACL applied.');
  line();

  line('Re-checking anonymous read access with a fresh probe ...');
  let result;
  try {
    result = await probePublicRead(s3, s3Config);
  } catch (error) {
    fail(error.message);
  }
  line(`  ${result.url}`);
  line(`  ${describePublicRead(result)}`);
  line();

  if (!result.ok) {
    line('The bucket is NOT publicly readable yet — the ACL change may take a');
    line('moment to propagate; run `npm run check:s3` to re-check.');
    process.exit(1);
  }
  line('The bucket is publicly readable — the website can download the files.');
  process.exit(0);
}

main().catch((error) => {
  line('Making the bucket public FAILED');
  line(`  Unexpected error: ${error.message}`);
  process.exit(1);
});
