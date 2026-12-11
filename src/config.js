// Configuration: a tiny .env loader (plain fs, no dotenv dependency) plus
// fail-fast validation with clear English error messages.
//
// Required variables depend on the use case:
//  - `npm start`       -> loadConfig() with the Discord token required.
//  - `npm test`        -> tests build their own configs; no token needed.
//  - `npm run check:b2`-> only the B2 credentials are required (see below).
//
// Precedence: real environment variables win over .env values, so a var can
// be overridden without editing the file.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_ENV_PATH = path.join(REPO_ROOT, '.env');

export const DEFAULTS = Object.freeze({
  STORAGE: 'repo',
  WEBSITE_REPO: 'ApaceProject/ApaceProject.github.io',
  WEBSITE_BRANCH: 'dev',
  SITE_BASE: 'https://apaceproject.github.io/dev/',
  MAX_FILE_BYTES: '1048576',
  B2_BUCKET: 'apace-buildplates',
});

/**
 * Parses .env text into a key/value map. Supports blank lines, `#` comments,
 * optional `export ` prefixes, `KEY = value` spacing, and single/double quotes.
 * Invalid lines are ignored (they carry no secret, they are just noise).
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseEnvFile(text) {
  const vars = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice('export '.length) : line;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    let value = withoutExport.slice(eq + 1).trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      // Quoted value: take the content between the opening and closing quote;
      // anything after the closing quote (e.g. a trailing comment) is ignored.
      const quote = value[0];
      const end = value.indexOf(quote, 1);
      value = end === -1 ? value.slice(1) : value.slice(1, end);
    } else {
      // Unquoted value: strip a trailing inline comment.
      const hash = value.indexOf(' #');
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    vars[key] = value;
  }
  return vars;
}

/** Reads the .env file at `envPath` (missing file -> empty map, callers fail later). */
export function readEnvFile(envPath = DEFAULT_ENV_PATH) {
  try {
    return parseEnvFile(fs.readFileSync(envPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

/** Merged view: process.env wins over the .env file. */
export function readEnv(envPath = DEFAULT_ENV_PATH) {
  return { ...readEnvFile(envPath), ...process.env };
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === '';
}

/**
 * Validates raw variables and builds the typed config object.
 * Pure function (no fs) so tests can drive it directly.
 *
 * @param {Record<string, string>} vars merged env vars
 * @param {{requireDiscordToken?: boolean}} [options]
 * @returns {object} the validated config
 * @throws {Error} listing EVERY missing/invalid variable at once, in plain English
 */
export function validateConfig(vars, { requireDiscordToken = true } = {}) {
  const missing = [];
  const missingToken = requireDiscordToken && isBlank(vars.DISCORD_TOKEN);
  for (const name of ['ALLOWED_ROLE_ID', 'PUBLIC_CHANNEL_ID', 'PRIVATE_CHANNEL_ID']) {
    if (isBlank(vars[name])) missing.push(name);
  }

  const storage = isBlank(vars.STORAGE) ? DEFAULTS.STORAGE : vars.STORAGE.trim().toLowerCase();
  if (storage !== 'repo' && storage !== 'b2') {
    throw new Error(`Invalid STORAGE "${vars.STORAGE}" — it must be either "repo" or "b2".`);
  }

  // The community index is always written to the website repo, so the GitHub
  // token is required in BOTH storage modes (see the shared spec, section 4).
  const githubTokenMissing = isBlank(vars.GITHUB_TOKEN);

  const b2Required = storage === 'b2';
  const b2Missing = [];
  if (b2Required) {
    for (const name of ['B2_KEY_ID', 'B2_APPLICATION_KEY']) {
      if (isBlank(vars[name])) b2Missing.push(name);
    }
  }

  const problems = [];
  if (missingToken) missing.push('DISCORD_TOKEN');
  if (missing.length > 0) {
    problems.push(
      `Missing required environment variable(s): ${missing.join(', ')}. ` +
        'Fill them in your .env file (see .env.example).'
    );
  }
  if (githubTokenMissing) {
    problems.push(
      'Missing required environment variable GITHUB_TOKEN. ' +
        'It needs write access to the website repo (Contents API) because the bot ' +
        'commits community/index.json in every storage mode.'
    );
  }
  if (b2Missing.length > 0) {
    problems.push(
      `STORAGE=b2 needs ${b2Missing.join(' and ')} (BackBlaze B2 credentials) in your .env file.`
    );
  }

  for (const name of ['ALLOWED_ROLE_ID', 'PUBLIC_CHANNEL_ID', 'PRIVATE_CHANNEL_ID']) {
    if (!isBlank(vars[name]) && !/^\d+$/.test(vars[name].trim())) {
      problems.push(`${name} must be a numeric Discord ID (got "${vars[name]}").`);
    }
  }

  const maxFileBytesRaw = isBlank(vars.MAX_FILE_BYTES) ? DEFAULTS.MAX_FILE_BYTES : vars.MAX_FILE_BYTES.trim();
  const maxFileBytes = Number(maxFileBytesRaw);
  if (!Number.isInteger(maxFileBytes) || maxFileBytes <= 0) {
    problems.push(`MAX_FILE_BYTES must be a positive integer number of bytes (got "${maxFileBytesRaw}").`);
  }

  let siteBase = isBlank(vars.SITE_BASE) ? DEFAULTS.SITE_BASE : vars.SITE_BASE.trim();
  if (!/^https?:\/\//i.test(siteBase)) {
    problems.push(`SITE_BASE must be an absolute http(s) URL (got "${vars.SITE_BASE}").`);
  } else {
    if (!siteBase.endsWith('/')) siteBase += '/';
  }

  if (problems.length > 0) {
    throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  }

  return {
    discordToken: vars.DISCORD_TOKEN,
    allowedRoleId: vars.ALLOWED_ROLE_ID.trim(),
    publicChannelId: vars.PUBLIC_CHANNEL_ID.trim(),
    privateChannelId: vars.PRIVATE_CHANNEL_ID.trim(),
    storage,
    githubToken: vars.GITHUB_TOKEN,
    websiteRepo: isBlank(vars.WEBSITE_REPO) ? DEFAULTS.WEBSITE_REPO : vars.WEBSITE_REPO.trim(),
    websiteBranch: isBlank(vars.WEBSITE_BRANCH) ? DEFAULTS.WEBSITE_BRANCH : vars.WEBSITE_BRANCH.trim(),
    siteBase,
    maxFileBytes,
    b2: {
      keyId: vars.B2_KEY_ID,
      applicationKey: vars.B2_APPLICATION_KEY,
      bucket: isBlank(vars.B2_BUCKET) ? DEFAULTS.B2_BUCKET : vars.B2_BUCKET.trim(),
    },
  };
}

/**
 * Reads and validates the full configuration.
 *
 * @param {{envPath?: string, requireDiscordToken?: boolean}} [options]
 */
export function loadConfig({ envPath = DEFAULT_ENV_PATH, requireDiscordToken = true } = {}) {
  return validateConfig(readEnv(envPath), { requireDiscordToken });
}

/**
 * Loads only what the B2 check script needs: the BackBlaze credentials.
 * Deliberately does NOT require the Discord token or the GitHub token.
 *
 * @param {{envPath?: string}} [options]
 */
export function loadB2Credentials({ envPath = DEFAULT_ENV_PATH } = {}) {
  const vars = readEnv(envPath);
  const missing = [];
  for (const name of ['B2_KEY_ID', 'B2_APPLICATION_KEY']) {
    if (isBlank(vars[name])) missing.push(name);
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. ` +
        'B2 credentials are needed to run this check (see .env.example).'
    );
  }
  return {
    keyId: vars.B2_KEY_ID,
    applicationKey: vars.B2_APPLICATION_KEY,
    bucket: isBlank(vars.B2_BUCKET) ? DEFAULTS.B2_BUCKET : vars.B2_BUCKET.trim(),
  };
}

export { DEFAULT_ENV_PATH };
