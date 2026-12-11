// Tests for the config loader: .env parsing, precedence and fail-fast
// validation with clear English messages for exactly the nine variables the
// bot reads.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseEnvFile,
  validateConfig,
  loadConfig,
  loadS3Config,
  siteBaseForBranch,
  MAX_FILE_BYTES,
  S3_VAR_NAMES,
} from '../src/config.js';

/** The nine variables — and nothing else — the bot reads. */
const BASE_VARS = {
  DISCORD_TOKEN: 'token',
  ALLOWED_ROLE_ID: '111111111111111111',
  PUBLIC_CHANNEL_ID: '222222222222222222',
  PRIVATE_CHANNEL_ID: '333333333333333333',
  S3_ACCESS_KEY_ID: 'key-id',
  S3_SECRET_ACCESS_KEY: 'secret',
  S3_ENDPOINT: 'https://s3.filebase.io',
  S3_BUCKET: 'apace-buildplates',
  BRANCH: 'dev',
};

const S3_ONLY_VARS = {
  S3_ACCESS_KEY_ID: 'key-id',
  S3_SECRET_ACCESS_KEY: 'secret',
  S3_ENDPOINT: 'https://s3.filebase.io',
  S3_BUCKET: 'apace-buildplates',
  BRANCH: 'dev',
};

/** Temporary directories created by writeEnv(); removed after all tests. */
const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Writes vars to a fresh temporary .env file and returns its path. */
function writeEnv(vars) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildplate-bot-test-'));
  tempDirs.push(dir);
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, Object.entries(vars).map(([key, value]) => `${key}=${value}`).join('\n'));
  return envPath;
}

/** Escapes a literal for use inside a RegExp. */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('parseEnvFile handles comments, quotes, spacing, exports and CRLF', () => {
  const vars = parseEnvFile(
    [
      '# full line comment',
      '',
      'DISCORD_TOKEN=abc123',
      ' export S3_SECRET_ACCESS_KEY="quoted value" # trailing comment',
      "S3_ENDPOINT = 'single quoted'",
      'ALLOWED_ROLE_ID=123',
      'this line is invalid',
      '=also invalid',
      'BRANCH=dev',
    ].join('\r\n')
  );
  assert.equal(vars.DISCORD_TOKEN, 'abc123');
  assert.equal(vars.S3_SECRET_ACCESS_KEY, 'quoted value');
  assert.equal(vars.S3_ENDPOINT, 'single quoted');
  assert.equal(vars.ALLOWED_ROLE_ID, '123');
  assert.equal(vars.BRANCH, 'dev');
  assert.equal(Object.keys(vars).length, 5); // invalid lines are dropped
});

test('validateConfig accepts the nine variables and builds the typed config', () => {
  const config = validateConfig(BASE_VARS);
  assert.equal(config.discordToken, 'token');
  assert.equal(config.allowedRoleId, '111111111111111111');
  assert.equal(config.publicChannelId, '222222222222222222');
  assert.equal(config.privateChannelId, '333333333333333333');
  assert.equal(config.branch, 'dev');
  assert.equal(config.siteBase, 'https://apaceproject.github.io/dev/');
  assert.equal(config.maxFileBytes, MAX_FILE_BYTES);
  assert.equal(config.maxFileBytes, 1048576); // 1 MiB, hardcoded
  assert.deepEqual(config.s3, {
    accessKeyId: 'key-id',
    secretAccessKey: 'secret',
    endpoint: 'https://s3.filebase.io',
    bucket: 'apace-buildplates',
  });
});

test('values are trimmed', () => {
  const config = validateConfig({ ...BASE_VARS, S3_BUCKET: ' my-bucket ', BRANCH: ' main ' });
  assert.equal(config.s3.bucket, 'my-bucket');
  assert.equal(config.branch, 'main');
});

test('retired variables (STORAGE, GITHUB_TOKEN, B2..., SITE_BASE, MAX_FILE_BYTES) are ignored', () => {
  const config = validateConfig({
    ...BASE_VARS,
    STORAGE: 'b2',
    GITHUB_TOKEN: 'gh',
    WEBSITE_REPO: 'owner/name',
    WEBSITE_BRANCH: 'other',
    SITE_BASE: 'https://example.org/',
    MAX_FILE_BYTES: '999',
    B2_KEY_ID: 'k',
    B2_APPLICATION_KEY: 'a',
    B2_BUCKET: 'bucket',
  });
  // None of them has any effect on the resulting config.
  assert.equal(config.siteBase, 'https://apaceproject.github.io/dev/');
  assert.equal(config.maxFileBytes, 1048576);
  for (const key of ['storage', 'githubToken', 'websiteRepo', 'websiteBranch', 'b2']) {
    assert.equal(key in config, false, key);
  }
});

test('siteBaseForBranch: main is served at the site root, every other branch in a folder', () => {
  assert.equal(siteBaseForBranch('main'), 'https://apaceproject.github.io/');
  assert.equal(siteBaseForBranch('dev'), 'https://apaceproject.github.io/dev/');
  assert.equal(siteBaseForBranch('feature-x'), 'https://apaceproject.github.io/feature-x/');
  assert.equal(siteBaseForBranch('release_1.0'), 'https://apaceproject.github.io/release_1.0/');
  // config.siteBase follows the branch.
  assert.equal(validateConfig({ ...BASE_VARS, BRANCH: 'main' }).siteBase, 'https://apaceproject.github.io/');
});

test('every required variable is listed when missing (all at once, in English)', () => {
  const expected = [
    'ALLOWED_ROLE_ID',
    'PUBLIC_CHANNEL_ID',
    'PRIVATE_CHANNEL_ID',
    'DISCORD_TOKEN',
    ...S3_VAR_NAMES,
  ];
  for (const vars of [
    {}, // nothing at all
    Object.fromEntries(Object.keys(BASE_VARS).map((name) => [name, '   '])), // blank values
  ]) {
    assert.throws(
      () => validateConfig(vars),
      (error) => {
        assert.match(error.message, /Invalid configuration/);
        assert.match(error.message, /Missing required environment variable/);
        for (const name of expected) assert.match(error.message, new RegExp(name));
        return true;
      }
    );
  }
});

test('every invalid value is reported together with the missing ones', () => {
  assert.throws(
    () =>
      validateConfig({
        ...BASE_VARS,
        DISCORD_TOKEN: '',
        PUBLIC_CHANNEL_ID: 'general',
        S3_ENDPOINT: 's3.filebase.io',
        BRANCH: 'features/dev',
        S3_BUCKET: '',
      }),
    (error) => {
      assert.match(error.message, /Missing required environment variable\(s\): DISCORD_TOKEN, S3_BUCKET\./);
      assert.match(error.message, /PUBLIC_CHANNEL_ID must be a numeric Discord ID \(got "general"\)/);
      assert.match(error.message, /S3_ENDPOINT must be an absolute http\(s\) URL/);
      assert.match(error.message, /BRANCH must start with a letter or digit/);
      return true;
    }
  );
});

test('DISCORD_TOKEN is not required when requireDiscordToken is false', () => {
  const { DISCORD_TOKEN, ...withoutToken } = BASE_VARS;
  const config = validateConfig(withoutToken, { requireDiscordToken: false });
  assert.equal(config.discordToken, undefined);
  // For npm start it IS required.
  assert.throws(() => validateConfig({ ...withoutToken, DISCORD_TOKEN: '' }), /DISCORD_TOKEN/);
  assert.throws(() => validateConfig(withoutToken), /DISCORD_TOKEN/);
});

test('Discord IDs must be numeric', () => {
  for (const name of ['ALLOWED_ROLE_ID', 'PUBLIC_CHANNEL_ID', 'PRIVATE_CHANNEL_ID']) {
    assert.throws(
      () => validateConfig({ ...BASE_VARS, [name]: 'curator' }),
      new RegExp(`${name} must be a numeric Discord ID \\(got "curator"\\)`)
    );
  }
});

test('S3_ENDPOINT must be an absolute http(s) URL', () => {
  for (const endpoint of ['s3.filebase.io', 'ftp://s3.filebase.io', 'https://', 'not a url']) {
    assert.throws(
      () => validateConfig({ ...BASE_VARS, S3_ENDPOINT: endpoint }),
      new RegExp(`S3_ENDPOINT must be an absolute http\\(s\\) URL.*\\(got "${escapeRegExp(endpoint)}"\\)`)
    );
  }
  // http and a port are fine (e.g. a local MinIO); a trailing slash too.
  assert.equal(
    validateConfig({ ...BASE_VARS, S3_ENDPOINT: 'http://127.0.0.1:9000' }).s3.endpoint,
    'http://127.0.0.1:9000'
  );
  assert.equal(
    validateConfig({ ...BASE_VARS, S3_ENDPOINT: 'https://s3.filebase.io/' }).s3.endpoint,
    'https://s3.filebase.io/'
  );
});

test('BRANCH must be a safe S3 key prefix (no slashes)', () => {
  for (const branch of ['features/dev', '/dev', '../dev', '-dev', '.dev', 'my branch', 'dev#1']) {
    assert.throws(
      () => validateConfig({ ...BASE_VARS, BRANCH: branch }),
      (error) => {
        assert.match(error.message, /BRANCH must start with a letter or digit/);
        assert.match(error.message, /no slashes/);
        assert.match(error.message, new RegExp(`got "${escapeRegExp(branch)}"`));
        return true;
      }
    );
  }
  for (const branch of ['main', 'dev', 'feature-x', 'release_1.0', 'v2', 'A.b_c-d']) {
    assert.equal(validateConfig({ ...BASE_VARS, BRANCH: branch }).branch, branch);
  }
});

test('loadS3Config needs only the five S3/branch variables (no Discord variables)', () => {
  assert.deepEqual(loadS3Config({ envPath: writeEnv(S3_ONLY_VARS) }), {
    accessKeyId: 'key-id',
    secretAccessKey: 'secret',
    endpoint: 'https://s3.filebase.io',
    bucket: 'apace-buildplates',
    branch: 'dev',
  });
});

test('loadS3Config lists every missing S3/branch variable and nothing else', () => {
  const envPath = path.join(os.tmpdir(), `buildplate-bot-missing-${process.pid}.env`);
  fs.rmSync(envPath, { force: true });
  assert.throws(
    () => loadS3Config({ envPath }),
    (error) => {
      assert.match(
        error.message,
        /Missing required environment variable\(s\): S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT, S3_BUCKET, BRANCH\./
      );
      assert.doesNotMatch(error.message, /DISCORD_TOKEN|CHANNEL|ROLE/);
      return true;
    }
  );
});

test('loadS3Config validates the endpoint and the branch like the full config', () => {
  assert.throws(
    () => loadS3Config({ envPath: writeEnv({ ...S3_ONLY_VARS, S3_ENDPOINT: 'filebase' }) }),
    /S3_ENDPOINT must be an absolute http\(s\) URL/
  );
  assert.throws(
    () => loadS3Config({ envPath: writeEnv({ ...S3_ONLY_VARS, BRANCH: 'a/b' }) }),
    /BRANCH must start with a letter or digit/
  );
});

test('loadConfig reads a .env file and lets process.env win', () => {
  const envPath = writeEnv(BASE_VARS);
  // File values.
  const config = loadConfig({ envPath });
  assert.equal(config.discordToken, 'token');
  assert.equal(config.s3.accessKeyId, 'key-id');
  assert.equal(config.s3.secretAccessKey, 'secret');
  assert.equal(config.branch, 'dev');
  assert.equal(config.siteBase, 'https://apaceproject.github.io/dev/');
  // Real env overrides the file.
  process.env.BRANCH = 'main';
  try {
    const overridden = loadConfig({ envPath });
    assert.equal(overridden.branch, 'main');
    assert.equal(overridden.siteBase, 'https://apaceproject.github.io/');
  } finally {
    delete process.env.BRANCH;
  }
  // Missing file behaves like an empty env: every required var is listed.
  assert.throws(
    () => loadConfig({ envPath: path.join(os.tmpdir(), `buildplate-bot-none-${process.pid}.env`) }),
    /Missing required environment variable/
  );
});
