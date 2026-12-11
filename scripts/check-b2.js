// `npm run check:b2` — verifies the BackBlaze B2 credentials from .env and
// reports whether the configured bucket exists and is public.
//
// Intended to be run once STORAGE=b2 is about to be enabled. It does NOT need
// DISCORD_TOKEN or GITHUB_TOKEN — it only talks to the B2 API.
//
// Exit codes: 0 = B2 storage is ready, 1 = a problem was found (bad
// credentials, missing bucket, or a private bucket).

import { loadB2Credentials } from '../src/config.js';
import { createB2Client } from '../src/b2.js';

function line(text = '') {
  process.stdout.write(`${text}\n`);
}

async function main() {
  let credentials;
  try {
    credentials = loadB2Credentials();
  } catch (error) {
    line('B2 check FAILED');
    line(`  ${error.message}`);
    process.exit(1);
  }

  const { keyId, applicationKey, bucket } = credentials;
  const client = createB2Client({ keyId, applicationKey, bucket });

  // 1. Credentials: b2_authorize_account with basic auth.
  line(`Checking B2 credentials (key ID ${keyId.slice(0, 4)}...${keyId.slice(-2)})...`);
  let accountId;
  try {
    const auth = await client.authorize();
    accountId = auth.accountId;
    line(`  Authorization OK — account ${accountId}`);
  } catch (error) {
    line('B2 check FAILED');
    line(`  ${error.message}`);
    line('  Check B2_KEY_ID / B2_APPLICATION_KEY in your .env file.');
    process.exit(1);
  }

  // 2. Bucket: exists? public?
  line(`Looking up bucket "${bucket}"...`);
  let bucketInfo;
  try {
    bucketInfo = await client.findBucket();
  } catch (error) {
    line('B2 check FAILED');
    line(`  ${error.message}`);
    process.exit(1);
  }

  if (bucketInfo === null) {
    line('B2 check FAILED');
    line(`  The bucket "${bucket}" does not exist on account ${accountId}.`);
    line('  Note: if the account cannot create public buckets yet');
    line('  (BackBlaze "no_payment_history" — a payment method is required');
    line('  first), create the bucket in the BackBlaze web console once a');
    line('  payment method is on the account.');
    process.exit(1);
  }

  const isPublic = bucketInfo.bucketType === 'allPublic';
  line(`  Bucket found — bucketType: ${bucketInfo.bucketType}`);

  line();
  line('Summary');
  line(`  Credentials : OK (account ${accountId})`);
  line(`  Bucket      : ${bucketInfo.bucketName} (${bucketInfo.bucketType})`);
  line(`  Public URLs : ${isPublic ? 'yes — <downloadUrl>/file/' + bucket + '/plates/<ID>.buildplate' : 'NO — files would not be downloadable'}`);

  if (!isPublic) {
    line();
    line('B2 check FAILED');
    line(`  The bucket "${bucket}" is PRIVATE (${bucketInfo.bucketType}).`);
    line('  The bot needs an allPublic bucket so the website can link the');
    line('  plate files directly. Make the bucket public in the BackBlaze');
    line('  console (Bucket Settings -> Access -> Public), or pick another bucket.');
    process.exit(1);
  }

  line();
  line('B2 storage is READY — STORAGE=b2 can be used.');
  process.exit(0);
}

main().catch((error) => {
  line('B2 check FAILED');
  line(`  Unexpected error: ${error.message}`);
  process.exit(1);
});
