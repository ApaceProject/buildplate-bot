// `npm run check:gh` — verifies the GitHub catalog storage configuration end
// to end, using ONLY the three storage variables (GITHUB_TOKEN, GITHUB_REPO,
// BRANCH; no Discord variables) and plain Node fetch (no dependencies):
//
//   1. the token can see the repository (GET /repos/{repo}) — and the repo
//      must be PUBLIC, because the website and the Apace panel read it
//      anonymously
//   2. the configured branch exists (GET /repos/{repo}/branches/{branch})
//      and its head commit is captured
//   3. the branch state: top-level contents listing, index.json, files/
//   4. a full write round trip (PUT / GET / DELETE via the Contents API) on
//      a TEMPORARY branch created from the branch head — never on BRANCH
//   5. an ANONYMOUS GET of the probe's raw URL — what the website does
//
// Exit codes: 0 = token, repository, branch and the write round trip are
// good. The public-read verdict is informational only (raw.githubusercontent
// may lag a minute behind a fresh commit). 1 = a problem was found.

import { loadGhConfig } from '../src/config.js';
import { rawUrlFor } from '../src/github.js';

const GITHUB_API = 'https://api.github.com';

function line(text = '') {
  process.stdout.write(`${text}\n`);
}

/** Thrown by fail() instead of process.exit() so the `finally` blocks (the
 *  temporary branch cleanup) still run on the way out. */
class CheckFailure extends Error {}

/** Prints a failure (later) and aborts the check. */
function fail(...lines) {
  throw new CheckFailure(lines.join('\n'));
}

/** Short excerpt of an error body, so messages stay readable. */
function excerpt(text, max = 200) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

async function run() {
  // 0. Configuration (only the three catalog-storage variables).
  let gh;
  try {
    gh = loadGhConfig();
  } catch (error) {
    fail(error.message);
  }
  const { githubToken: token, githubRepo: repo, branch } = gh;

  /** One authenticated GitHub API request; returns the raw Response. */
  async function api(method, apiPath, body) {
    return fetch(`${GITHUB_API}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'buildplate-bot',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  line(`Repository : ${repo}`);
  line(`Branch     : ${branch}`);
  line();

  // 1. Token + repository (and it must be public).
  line('Checking the token and the repository (GET /repos/{repo})...');
  const repoResponse = await api('GET', `/repos/${repo}`);
  if (repoResponse.status === 404) {
    fail(
      `The repository "${repo}" was not found (HTTP 404).`,
      'Check GITHUB_TOKEN / GITHUB_REPO in your .env file.'
    );
  }
  if (!repoResponse.ok) {
    const text = await repoResponse.text().catch(() => '');
    fail(
      `GitHub answered HTTP ${repoResponse.status} for the repository.`,
      `Check GITHUB_TOKEN in your .env file. Body: ${excerpt(text)}`
    );
  }
  const repoData = await repoResponse.json();
  line(`  OK — ${repoData.full_name ?? repo}`);
  if (repoData.private === true) {
    fail(
      'the catalog repo must be public — the website and the panel read it anonymously.',
      `Make ${repo} public on GitHub (Settings → General → Danger Zone) and re-run this check.`
    );
  }
  line('  OK — the repository is public.');

  // 2. The configured branch; capture its head commit.
  line(`Checking the branch "${branch}" (GET /repos/{repo}/branches/{branch})...`);
  const branchResponse = await api('GET', `/repos/${repo}/branches/${encodeURIComponent(branch)}`);
  if (branchResponse.status === 404) {
    fail(
      `The branch "${branch}" was not found in ${repo} (HTTP 404).`,
      'Set BRANCH to an existing branch of the catalog repository (e.g. dev or main).'
    );
  }
  if (!branchResponse.ok) {
    fail(`GitHub answered HTTP ${branchResponse.status} for the branch "${branch}".`);
  }
  const branchData = await branchResponse.json();
  const headSha = branchData?.commit?.sha;
  if (typeof headSha !== 'string' || headSha === '') {
    fail(`Could not read the head commit of the branch "${branch}".`);
  }
  line(`  OK — head commit ${headSha.slice(0, 10)}`);

  // 3. Branch state: top-level contents, index.json, files/.
  line(`Branch state (top-level contents of "${branch}")...`);
  const contentsResponse = await api('GET', `/repos/${repo}/contents?ref=${encodeURIComponent(branch)}`);
  if (!contentsResponse.ok) {
    fail(`GitHub answered HTTP ${contentsResponse.status} for the branch contents.`);
  }
  const entries = await contentsResponse.json();
  if (!Array.isArray(entries)) {
    fail('Unexpected answer for the branch contents (expected a list of entries).');
  }
  const names = entries.map((item) => item?.name).filter((name) => name !== undefined);
  line(`  top-level entries (${names.length}):`);
  for (const name of names) line(`    ${name}`);
  if (names.length === 0) line('    (empty branch)');
  line(`  index.json: ${names.includes('index.json') ? 'present' : 'not found yet (created on the first approval)'}`);
  const filesDir = entries.find((item) => item?.name === 'files' && item?.type === 'dir');
  line(`  files/: ${filesDir ? 'present' : 'not found yet (created on the first approval)'}`);
  line();

  // 4. Write round trip on a TEMPORARY branch (never on BRANCH).
  const timestamp = Date.now();
  const tempBranch = `bot-check-${timestamp}`;
  const probePath = `__probe/probe-${timestamp}.txt`;
  const probeBody = Buffer.from(`buildplate-bot probe ${new Date().toISOString()}\n`, 'utf8');
  line(`Write round trip on the temporary branch "${tempBranch}" (never on "${branch}")...`);

  let refCreated = false;
  try {
    // Create the temporary branch at the branch head.
    const refResponse = await api('POST', `/repos/${repo}/git/refs`, {
      ref: `refs/heads/${tempBranch}`,
      sha: headSha,
    });
    if (!refResponse.ok) {
      const text = await refResponse.text().catch(() => '');
      fail(
        `Could not create the temporary branch (HTTP ${refResponse.status}).`,
        'The token needs Contents/push write access to the repository.',
        `Body: ${excerpt(text)}`
      );
    }
    refCreated = true;
    line(`  Temporary branch created at ${headSha.slice(0, 10)}.`);

    // PUT a probe file via the Contents API — with "branch": tempBranch,
    // otherwise the commit would land on the default branch.
    const encodedProbePath = probePath.split('/').map(encodeURIComponent).join('/');
    const putResponse = await api('PUT', `/repos/${repo}/contents/${encodedProbePath}`, {
      message: 'check: write round-trip probe',
      content: probeBody.toString('base64'),
      branch: tempBranch,
    });
    if (!putResponse.ok) {
      const text = await putResponse.text().catch(() => '');
      fail(
        `Could not PUT the probe file (HTTP ${putResponse.status}).`,
        `Body: ${excerpt(text)}`
      );
    }
    line(`  PUT OK — ${probePath} committed to "${tempBranch}".`);

    // GET it back and compare the bytes.
    const getResponse = await api(
      'GET',
      `/repos/${repo}/contents/${encodedProbePath}?ref=${encodeURIComponent(tempBranch)}`
    );
    if (!getResponse.ok) {
      fail(`Could not GET the probe file back (HTTP ${getResponse.status}).`);
    }
    const data = await getResponse.json();
    if (data?.encoding !== 'base64' || typeof data.content !== 'string') {
      fail('Unexpected answer when reading the probe file back.');
    }
    const fetched = Buffer.from(data.content.replace(/\n/g, ''), 'base64');
    if (!fetched.equals(probeBody)) {
      fail('The probe file came back with different bytes than were committed.');
    }
    line(`  GET OK — ${fetched.length} bytes, sha ${String(data.sha).slice(0, 10)}.`);

    // 5. Anonymous GET of the probe's raw URL — what the website does.
    //    Informational only: raw.githubusercontent.com may lag a minute
    //    behind a fresh commit.
    const publicUrl = rawUrlFor(repo, tempBranch, probePath);
    line(`  Anonymous GET ${publicUrl} ...`);
    try {
      const raw = await fetch(publicUrl, { headers: { 'User-Agent': 'buildplate-bot' } });
      if (raw.ok) {
        line('  public read: OK');
      } else {
        line(`  public read: BLOCKED (HTTP ${raw.status}) — raw.githubusercontent.com may lag a minute behind a fresh commit.`);
      }
    } catch (error) {
      line(`  public read: BLOCKED (no response: ${error.message}).`);
    }

    // DELETE the probe file (the Contents API wants the blob sha).
    const deleteResponse = await api('DELETE', `/repos/${repo}/contents/${encodedProbePath}`, {
      message: 'check: remove the write round-trip probe',
      sha: data.sha,
      branch: tempBranch,
    });
    if (!deleteResponse.ok) {
      const text = await deleteResponse.text().catch(() => '');
      fail(`Could not DELETE the probe file (HTTP ${deleteResponse.status}). Body: ${excerpt(text)}`);
    }
    line(`  DELETE OK — ${probePath} removed.`);
  } finally {
    // ALWAYS delete the temporary ref, even after a failed step.
    if (refCreated) {
      const deleteRef = await api('DELETE', `/repos/${repo}/git/refs/heads/${encodeURIComponent(tempBranch)}`);
      if (deleteRef.ok || deleteRef.status === 404) {
        line(`  Temporary branch "${tempBranch}" deleted.`);
      } else {
        line(`  WARNING: could not delete the temporary branch "${tempBranch}" (HTTP ${deleteRef.status}) — delete it manually.`);
      }
    }
  }

  line();
  line('GitHub storage is READY — token, repository, branch and the write round trip work.');
  process.exit(0);
}

run().catch((error) => {
  line('GitHub check FAILED');
  for (const text of String(error.message).split('\n')) line(`  ${text}`);
  if (!(error instanceof CheckFailure)) {
    line(`  Unexpected error: ${error.message}`);
  }
  process.exit(1);
});
