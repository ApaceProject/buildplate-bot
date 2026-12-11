// Configuration: a tiny .env loader (plain fs, no dotenv dependency) plus
// fail-fast validation with clear English error messages.
//
// The bot reads EXACTLY these seven variables and nothing else:
//
//   DISCORD_TOKEN          bot token (only needed to actually start the bot)
//   PUBLIC_CHANNEL_ID      public intake channel
//   PRIVATE_CHANNEL_ID     private approval channel
//   ALLOWED_ROLE_ID        the curator role
//   GITHUB_TOKEN           token with Contents write access to the catalog repo
//   GITHUB_REPO            the public catalog repository, e.g. ApaceProject/buildplates
//   BRANCH                 the catalog repo branch the bot commits to (dev or main)
//
// Required variables depend on the use case:
//  - `npm start`        -> loadConfig() with the Discord token required.
//  - `npm test`         -> tests build their own configs; no token needed.
//  - `npm run check:gh` -> loadGhConfig(): only the three catalog variables.
//
// Precedence: real environment variables win over .env values, so a var can
// be overridden without editing the file.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_ENV_PATH = path.join(REPO_ROOT, '.env');

/**
 * Bot policy: the maximum accepted .buildplate size (1 MiB). Deliberately NOT
 * configurable — the user-facing reply says "max 1 MB".
 */
export const MAX_FILE_BYTES = 1048576;

/** The community website is hosted on GitHub Pages from this origin. */
const SITE_ORIGIN = 'https://apaceproject.github.io';

/**
 * `BRANCH` names a branch of the catalog repository and appears in raw
 * URLs, so it must not contain a slash (or any character that needs special
 * handling in a URL path).
 */
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Names of the catalog-storage variables (the only ones `check:gh` needs). */
export const GH_VAR_NAMES = Object.freeze(['GITHUB_TOKEN', 'GITHUB_REPO', 'BRANCH']);

/**
 * Base URL of the deployed website for one branch. The approval DM links to
 * `<base>community.html#<ID>`.
 *
 * @param {string} branch
 * @returns {string} always ends with a slash
 */
export function siteBaseForBranch(branch) {
  return branch === 'main' ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}/${branch}/`;
}

/**
 * Normalizes a GITHUB_REPO value to "owner/name", or returns null when the
 * input cannot name a GitHub repository. Accepted shapes:
 *
 *   owner/name
 *   https://github.com/owner/name
 *   github.com/owner/name
 *
 * each with or without a trailing ".git" (and with or without surrounding
 * whitespace). Two non-empty segments of [A-Za-z0-9_.-] — anything else is a
 * plain-English config error. Pure function; exported for tests.
 *
 * @param {string} input
 * @returns {string | null} "owner/name" or null
 */
export function normalizeRepo(input) {
  if (typeof input !== 'string') return null;
  let value = input.trim();
  if (value === '') return null;
  value = value
    .replace(/^(https?:)?\/\//i, '') // drop the protocol of a full URL
    .replace(/^(www\.)?github\.com\//i, '') // drop the host of a full URL
    .replace(/\.git$/i, '') // drop a git-style suffix
    .replace(/\/+$/, ''); // drop trailing slashes
  const segments = value.split('/');
  if (segments.length !== 2) return null;
  if (segments.some((segment) => segment === '' || !/^[A-Za-z0-9_.-]+$/.test(segment))) return null;
  return segments.join('/');
}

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

/** Trims a value, or returns null when blank. */
function trimmed(value) {
  return isBlank(value) ? null : String(value).trim();
}

/** Plain-English problem line for a list of missing variable names. */
function missingMessage(names) {
  return (
    `Missing required environment variable(s): ${names.join(', ')}. ` +
    'Fill them in your .env file (see .env.example).'
  );
}

/**
 * Validates the catalog-storage part of the configuration (shared by
 * validateConfig and loadGhConfig). Appends plain-English problems for
 * invalid values to `problems` and returns the typed values plus the names
 * of missing variables (the caller decides how to report them, so one
 * combined list is printed).
 *
 * @param {Record<string, string>} vars
 * @param {string[]} problems
 * @returns {{values: {githubToken: string, githubRepo: string, branch: string}, missing: string[]}}
 */
function validateGhVars(vars, problems) {
  const missing = GH_VAR_NAMES.filter((name) => isBlank(vars[name]));

  const repo = trimmed(vars.GITHUB_REPO);
  if (repo !== null && normalizeRepo(repo) === null) {
    problems.push(
      `GITHUB_REPO must be a GitHub repository like "owner/name" or ` +
        `"https://github.com/owner/name" (got "${vars.GITHUB_REPO}").`
    );
  }

  const branch = trimmed(vars.BRANCH);
  if (branch !== null && !BRANCH_PATTERN.test(branch)) {
    problems.push(
      `BRANCH must start with a letter or digit and may only contain letters, digits, ".", "_" and "-" ` +
        `(no slashes — it names a branch of the catalog repo), e.g. "dev" (got "${vars.BRANCH}").`
    );
  }

  return {
    values: {
      githubToken: trimmed(vars.GITHUB_TOKEN),
      githubRepo: repo === null ? null : normalizeRepo(repo),
      branch,
    },
    missing,
  };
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
  const problems = [];
  const missing = [];

  const discordIds = {};
  for (const name of ['ALLOWED_ROLE_ID', 'PUBLIC_CHANNEL_ID', 'PRIVATE_CHANNEL_ID']) {
    const value = trimmed(vars[name]);
    if (value === null) {
      missing.push(name);
    } else if (!/^\d+$/.test(value)) {
      problems.push(`${name} must be a numeric Discord ID (got "${vars[name]}").`);
    } else {
      discordIds[name] = value;
    }
  }
  if (requireDiscordToken && isBlank(vars.DISCORD_TOKEN)) missing.push('DISCORD_TOKEN');

  const { values: gh, missing: ghMissing } = validateGhVars(vars, problems);
  missing.push(...ghMissing);
  if (missing.length > 0) problems.unshift(missingMessage(missing));

  if (problems.length > 0) {
    throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  }

  return {
    discordToken: vars.DISCORD_TOKEN,
    allowedRoleId: discordIds.ALLOWED_ROLE_ID,
    publicChannelId: discordIds.PUBLIC_CHANNEL_ID,
    privateChannelId: discordIds.PRIVATE_CHANNEL_ID,
    githubToken: gh.githubToken,
    githubRepo: gh.githubRepo,
    branch: gh.branch,
    siteBase: siteBaseForBranch(gh.branch),
    maxFileBytes: MAX_FILE_BYTES,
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
 * Loads only what the GitHub check script needs: the three catalog-storage
 * variables (GITHUB_TOKEN, GITHUB_REPO, BRANCH). Deliberately does NOT
 * require the Discord variables.
 *
 * @param {{envPath?: string}} [options]
 * @returns {{githubToken: string, githubRepo: string, branch: string}}
 */
export function loadGhConfig({ envPath = DEFAULT_ENV_PATH } = {}) {
  const problems = [];
  const { values, missing } = validateGhVars(readEnv(envPath), problems);
  if (missing.length > 0) problems.unshift(missingMessage(missing));
  if (problems.length > 0) {
    throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  }
  return values;
}

export { DEFAULT_ENV_PATH, BRANCH_PATTERN };
