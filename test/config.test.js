// Tests for the config loader: .env parsing, precedence and fail-fast
// validation with clear English messages for exactly the seven variables the
// bot reads.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseEnvFile,
  normalizeRepo,
  validateConfig,
  loadConfig,
  loadGhConfig,
  siteBaseForBranch,
  MAX_FILE_BYTES,
  GH_VAR_NAMES,
} from '../src/config.js';

/** The seven variables — and nothing else — the bot reads. */
const BASE_VARS = {
  DISCORD_TOKEN: 'token',
  ALLOWED_ROLE_ID: '111111111111111111',
  PUBLIC_CHANNEL_ID: '222222222222222222',
  PRIVATE_CHANNEL_ID: '333333333333333333',
  GITHUB_TOKEN: 'gh-token',
  GITHUB_REPO: 'https://github.com/ApaceProject/buildplates',
  BRANCH: 'dev',
};

const GH_ONLY_VARS = {
  GITHUB_TOKEN: 'gh-token',
  GITHUB_REPO: 'https://github.com/ApaceProject/buildplates',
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
      ' export GITHUB_TOKEN="quoted value" # trailing comment',
      "GITHUB_REPO = 'single quoted'",
      'ALLOWED_ROLE_ID=123',
      'this line is invalid',
      '=also invalid',
      'BRANCH=dev',
    ].join('\r\n')
  );
  assert.equal(vars.DISCORD_TOKEN, 'abc123');
  assert.equal(vars.GITHUB_TOKEN, 'quoted value');
  assert.equal(vars.GITHUB_REPO, 'single quoted');
  assert.equal(vars.ALLOWED_ROLE_ID, '123');
  assert.equal(vars.BRANCH, 'dev');
  assert.equal(Object.keys(vars).length, 5); // invalid lines are dropped
});

test('validateConfig accepts the seven variables and builds the typed config', () => {
  const config = validateConfig(BASE_VARS);
  assert.equal(config.discordToken, 'token');
  assert.equal(config.allowedRoleId, '111111111111111111');
  assert.equal(config.publicChannelId, '222222222222222222');
  assert.equal(config.privateChannelId, '333333333333333333');
  assert.equal(config.githubToken, 'gh-token');
  assert.equal(config.githubRepo, 'ApaceProject/buildplates'); // normalized
  assert.equal(config.branch, 'dev');
  assert.equal(config.siteBase, 'https://apaceproject.github.io/dev/');
  assert.equal(config.maxFileBytes, MAX_FILE_BYTES);
  assert.equal(config.maxFileBytes, 1048576); // 1 MiB, hardcoded
});

test('values are trimmed', () => {
  const config = validateConfig({ ...BASE_VARS, GITHUB_REPO: ' ApaceProject/buildplates ', BRANCH: ' main ' });
  assert.equal(config.githubRepo, 'ApaceProject/buildplates');
  assert.equal(config.branch, 'main');
});

test('extra variables have no effect on the resulting config', () => {
  const config = validateConfig({
    ...BASE_VARS,
    WEBSITE_REPO: 'owner/name',
    WEBSITE_BRANCH: 'other',
    SITE_BASE: 'https://example.org/',
    MAX_FILE_BYTES: '999',
    SOMETHING_ELSE: 'x',
  });
  // None of them has any effect on the resulting config.
  assert.equal(config.siteBase, 'https://apaceproject.github.io/dev/');
  assert.equal(config.maxFileBytes, 1048576);
  for (const key of ['websiteRepo', 'websiteBranch', 'siteBaseOverride', 'somethingElse']) {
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

// --------------------------------------------------------------- normalizeRepo

test('normalizeRepo accepts owner/name, full URLs and .git suffixes', () => {
  assert.equal(normalizeRepo('ApaceProject/buildplates'), 'ApaceProject/buildplates');
  assert.equal(normalizeRepo('https://github.com/ApaceProject/buildplates'), 'ApaceProject/buildplates');
  assert.equal(normalizeRepo('http://github.com/ApaceProject/buildplates'), 'ApaceProject/buildplates');
  assert.equal(normalizeRepo('github.com/ApaceProject/buildplates'), 'ApaceProject/buildplates');
  assert.equal(normalizeRepo('https://github.com/ApaceProject/buildplates.git'), 'ApaceProject/buildplates');
  assert.equal(normalizeRepo('github.com/ApaceProject/buildplates.git'), 'ApaceProject/buildplates');
  assert.equal(normalizeRepo('ApaceProject/buildplates.git'), 'ApaceProject/buildplates');
  assert.equal(normalizeRepo('  ApaceProject/buildplates  '), 'ApaceProject/buildplates');
  // Case is kept as-is; both forms stay valid.
  assert.equal(normalizeRepo('apaceproject/BuildPlates'), 'apaceproject/BuildPlates');
});

test('normalizeRepo returns null for junk', () => {
  for (const junk of [
    '',
    '   ',
    'ApaceProject',
    'ApaceProject/buildplates/extra',
    'https://github.com/ApaceProject',
    'git@github.com:ApaceProject/buildplates.git',
    'https://gitlab.com/owner/name',
    'owner name',
    'owner/name with spaces',
    'owner/name$',
    'owner//name',
    null,
    undefined,
    42,
  ]) {
    assert.equal(normalizeRepo(junk), null, `expected null for ${JSON.stringify(junk)}`);
  }
});

test('GITHUB_REPO must normalize — the error shows the got value', () => {
  for (const bad of ['ApaceProject', 'owner/name/extra', 'owner name', 'https://gitlab.com/owner/name']) {
    assert.throws(
      () => validateConfig({ ...BASE_VARS, GITHUB_REPO: bad }),
      new RegExp(`GITHUB_REPO must be a GitHub repository .*\\(got "${escapeRegExp(bad)}"\\)`)
    );
  }
});

// ------------------------------------------------------------------ validation

test('every required variable is listed when missing (all at once, in English)', () => {
  const expected = [
    'ALLOWED_ROLE_ID',
    'PUBLIC_CHANNEL_ID',
    'PRIVATE_CHANNEL_ID',
    'DISCORD_TOKEN',
    ...GH_VAR_NAMES,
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
        GITHUB_TOKEN: '',
        GITHUB_REPO: 'not a repo',
        BRANCH: 'features/dev',
      }),
    (error) => {
      assert.match(error.message, /Missing required environment variable\(s\): DISCORD_TOKEN, GITHUB_TOKEN\./);
      assert.match(error.message, /PUBLIC_CHANNEL_ID must be a numeric Discord ID \(got "general"\)/);
      assert.match(error.message, /GITHUB_REPO must be a GitHub repository/);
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

test('BRANCH must be a safe branch name (no slashes)', () => {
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

// ---------------------------------------------------------------- loadGhConfig

test('loadGhConfig needs only the three catalog variables (no Discord variables)', () => {
  assert.deepEqual(loadGhConfig({ envPath: writeEnv(GH_ONLY_VARS) }), {
    githubToken: 'gh-token',
    githubRepo: 'ApaceProject/buildplates',
    branch: 'dev',
  });
});

test('loadGhConfig lists every missing catalog variable and nothing else', () => {
  const envPath = path.join(os.tmpdir(), `buildplate-bot-missing-${process.pid}.env`);
  fs.rmSync(envPath, { force: true });
  assert.throws(
    () => loadGhConfig({ envPath }),
    (error) => {
      assert.match(
        error.message,
        /Missing required environment variable\(s\): GITHUB_TOKEN, GITHUB_REPO, BRANCH\./
      );
      assert.doesNotMatch(error.message, /DISCORD_TOKEN|CHANNEL|ROLE/);
      return true;
    }
  );
});

test('loadGhConfig validates the repository and the branch like the full config', () => {
  assert.throws(
    () => loadGhConfig({ envPath: writeEnv({ ...GH_ONLY_VARS, GITHUB_REPO: 'ApaceProject' }) }),
    /GITHUB_REPO must be a GitHub repository/
  );
  assert.throws(
    () => loadGhConfig({ envPath: writeEnv({ ...GH_ONLY_VARS, BRANCH: 'a/b' }) }),
    /BRANCH must start with a letter or digit/
  );
});

// ------------------------------------------------------------------ loadConfig

test('loadConfig reads a .env file and lets process.env win', () => {
  const envPath = writeEnv(BASE_VARS);
  // File values.
  const config = loadConfig({ envPath });
  assert.equal(config.discordToken, 'token');
  assert.equal(config.githubToken, 'gh-token');
  assert.equal(config.githubRepo, 'ApaceProject/buildplates');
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
