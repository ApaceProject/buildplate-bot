// Tests for the config loader: .env parsing, precedence and fail-fast
// validation with clear English messages (shared spec, section 6).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseEnvFile, validateConfig, loadConfig, DEFAULTS } from '../src/config.js';

const BASE_VARS = {
  DISCORD_TOKEN: 'token',
  ALLOWED_ROLE_ID: '111111111111111111',
  PUBLIC_CHANNEL_ID: '222222222222222222',
  PRIVATE_CHANNEL_ID: '333333333333333333',
  STORAGE: 'repo',
  GITHUB_TOKEN: 'gh-token',
};

test('parseEnvFile handles comments, quotes, spacing, exports and CRLF', () => {
  const vars = parseEnvFile(
    [
      '# full line comment',
      '',
      'DISCORD_TOKEN=abc123',
      ' export GITHUB_TOKEN="quoted value" # trailing comment',
      "SITE_BASE = 'single quoted'",
      'ALLOWED_ROLE_ID=123',
      'this line is invalid',
      '=also invalid',
      'MAX_FILE_BYTES=1048576',
    ].join('\r\n')
  );
  assert.equal(vars.DISCORD_TOKEN, 'abc123');
  assert.equal(vars.GITHUB_TOKEN, 'quoted value');
  assert.equal(vars.SITE_BASE, 'single quoted');
  assert.equal(vars.ALLOWED_ROLE_ID, '123');
  assert.equal(vars.MAX_FILE_BYTES, '1048576');
  assert.equal(Object.keys(vars).length, 5); // invalid lines are dropped
});

test('validateConfig accepts a full repo-mode env and applies defaults', () => {
  const config = validateConfig(BASE_VARS);
  assert.equal(config.storage, 'repo');
  assert.equal(config.websiteRepo, DEFAULTS.WEBSITE_REPO);
  assert.equal(config.websiteBranch, DEFAULTS.WEBSITE_BRANCH);
  assert.equal(config.siteBase, 'https://apaceproject.github.io/dev/');
  assert.equal(config.maxFileBytes, 1048576);
  assert.equal(config.b2.bucket, DEFAULTS.B2_BUCKET);
});

test('SITE_BASE gets a trailing slash appended when missing', () => {
  const config = validateConfig({ ...BASE_VARS, SITE_BASE: 'https://example.org/dev' });
  assert.equal(config.siteBase, 'https://example.org/dev/');
});

test('every required variable is listed when missing (all at once, in English)', () => {
  assert.throws(
    () => validateConfig({}),
    (error) => {
      assert.match(error.message, /Missing required environment variable/);
      assert.match(error.message, /DISCORD_TOKEN/);
      assert.match(error.message, /ALLOWED_ROLE_ID/);
      assert.match(error.message, /PUBLIC_CHANNEL_ID/);
      assert.match(error.message, /PRIVATE_CHANNEL_ID/);
      assert.match(error.message, /GITHUB_TOKEN/);
      return true;
    }
  );
});

test('DISCORD_TOKEN is not required when requireDiscordToken is false', () => {
  const { DISCORD_TOKEN, ...withoutToken } = BASE_VARS;
  const config = validateConfig(withoutToken, { requireDiscordToken: false });
  assert.equal(config.discordToken, undefined);
  // For npm start it IS required.
  assert.throws(
    () => validateConfig({ ...withoutToken, DISCORD_TOKEN: '' }),
    /DISCORD_TOKEN/
  );
});

test('STORAGE must be repo or b2', () => {
  assert.throws(
    () => validateConfig({ ...BASE_VARS, STORAGE: 'ftp' }),
    /STORAGE .*must be either "repo" or "b2"/
  );
});

test('b2 mode requires the BackBlaze credentials', () => {
  assert.throws(
    () => validateConfig({ ...BASE_VARS, STORAGE: 'b2' }),
    (error) => {
      assert.match(error.message, /B2_KEY_ID/);
      assert.match(error.message, /B2_APPLICATION_KEY/);
      return true;
    }
  );
  const config = validateConfig({ ...BASE_VARS, STORAGE: 'b2', B2_KEY_ID: 'k', B2_APPLICATION_KEY: 'a' });
  assert.equal(config.storage, 'b2');
  assert.equal(config.b2.keyId, 'k');
});

test('MAX_FILE_BYTES must be a positive integer', () => {
  assert.throws(() => validateConfig({ ...BASE_VARS, MAX_FILE_BYTES: 'abc' }), /MAX_FILE_BYTES/);
  assert.throws(() => validateConfig({ ...BASE_VARS, MAX_FILE_BYTES: '0' }), /MAX_FILE_BYTES/);
  assert.throws(() => validateConfig({ ...BASE_VARS, MAX_FILE_BYTES: '-5' }), /MAX_FILE_BYTES/);
  assert.equal(validateConfig({ ...BASE_VARS, MAX_FILE_BYTES: '2097152' }).maxFileBytes, 2097152);
});

test('Discord IDs must be numeric', () => {
  assert.throws(
    () => validateConfig({ ...BASE_VARS, ALLOWED_ROLE_ID: 'curator' }),
    /ALLOWED_ROLE_ID must be a numeric Discord ID/
  );
});

test('SITE_BASE must be an absolute URL', () => {
  assert.throws(() => validateConfig({ ...BASE_VARS, SITE_BASE: 'apaceproject' }), /SITE_BASE/);
});

test('loadConfig reads a .env file and lets process.env win', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildplate-bot-test-'));
  const envPath = path.join(dir, '.env');
  try {
    fs.writeFileSync(
      envPath,
      [
        'DISCORD_TOKEN=file-token',
        'ALLOWED_ROLE_ID=111111111111111111',
        'PUBLIC_CHANNEL_ID=222222222222222222',
        'PRIVATE_CHANNEL_ID=333333333333333333',
        'GITHUB_TOKEN=file-gh-token',
        'WEBSITE_BRANCH=dev',
      ].join('\n')
    );
    // File value.
    assert.equal(loadConfig({ envPath }).githubToken, 'file-gh-token');
    // Real env overrides the file.
    process.env.WEBSITE_BRANCH = 'feature-x';
    try {
      assert.equal(loadConfig({ envPath }).websiteBranch, 'feature-x');
    } finally {
      delete process.env.WEBSITE_BRANCH;
    }
    // Missing file behaves like an empty env: every required var is listed.
    assert.throws(
      () => loadConfig({ envPath: path.join(dir, 'missing.env') }),
      /Missing required environment variable/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
