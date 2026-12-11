// GitHub REST Contents API client (shared spec, sections 4 and 5).
//
// The bot publishes approved buildplates to the website repository:
//   community/files/<ID>.buildplate   the plate file (author injected)
//   community/files/<ID>.png          the thumbnail (extracted preview.png)
//   community/index.json              the catalog — only the bot writes it
//
// The Contents API round-trip is: GET the file (content + sha), then PUT the
// new base64 content with that sha. Files are <= 1 MB by bot policy, which
// the Contents API handles fine.

const GITHUB_API_BASE = 'https://api.github.com';
const INDEX_PATH = 'community/index.json';

/**
 * Prepend helper — pure, exported for tests.
 *
 * Builds the next index state: `entry` goes FIRST (newest approved first),
 * every other plate entry and every unknown top-level field of the previous
 * index is preserved untouched (forward compatibility: a future
 * schemaVersion 2 file must survive a bot that only knows v1).
 *
 * @param {object} index the current index (may be missing plates/schemaVersion)
 * @param {object} entry the new plate entry
 * @returns {object} the new index
 */
export function addToIndex(index, entry) {
  const previous = index === null || typeof index !== 'object' ? {} : index;
  const plates = Array.isArray(previous.plates) ? previous.plates : [];
  const next = { ...previous };
  if (next.schemaVersion === undefined) next.schemaVersion = 1;
  next.plates = [entry, ...plates];
  return next;
}

/**
 * Creates a GitHub Contents API client bound to one repo+branch.
 *
 * @param {{token: string, repo: string, branch: string, fetch?: typeof fetch}} options
 */
export function createGitHubClient({ token, repo, branch, fetch: fetchImpl = fetch }) {
  if (!token || !repo || !branch) {
    throw new Error('createGitHubClient needs a token, a repo ("owner/name") and a branch.');
  }

  async function api(method, path, body) {
    const response = await fetchImpl(`${GITHUB_API_BASE}/repos/${repo}/contents/${path}`, {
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
    if (response.status === 404) return null;
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const error = new Error(
        `GitHub API ${method} ${path} failed: ${response.status} ${response.statusText} ${text}`.trim()
      );
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }

  return {
    /**
     * Reads a repo file. Returns `{ content: Buffer, sha }`, or null when the
     * file does not exist yet.
     *
     * @param {string} path repo-relative path
     */
    async readFile(path) {
      const data = await api('GET', `${path}?ref=${encodeURIComponent(branch)}`);
      if (data === null || data.encoding !== 'base64') return null;
      return { content: Buffer.from(data.content.replace(/\n/g, ''), 'base64'), sha: data.sha };
    },

    /**
     * Commits a file (base64). Reads the current sha first so it creates
     * missing files and updates existing ones.
     *
     * @param {string} path repo-relative path
     * @param {Buffer} content
     * @param {string} message commit message
     */
    async putFile(path, content, message) {
      const current = await api('GET', `${path}?ref=${encodeURIComponent(branch)}`);
      const body = {
        message,
        content: content.toString('base64'),
        branch,
        ...(current === null ? {} : { sha: current.sha }),
      };
      const data = await api('PUT', path, body);
      return { sha: data?.content?.sha ?? null, path };
    },

    /**
     * Reads community/index.json. A missing file seeds an empty catalog.
     * Unknown fields and a future schemaVersion are preserved by updateIndex.
     */
    async getIndex() {
      const current = await this.readFile(INDEX_PATH);
      if (current === null) {
        return { index: { schemaVersion: 1, plates: [] }, sha: null };
      }
      const index = JSON.parse(current.content.toString('utf8'));
      if (index === null || typeof index !== 'object' || Array.isArray(index)) {
        throw new Error(`${INDEX_PATH} does not contain a JSON object.`);
      }
      return { index, sha: current.sha };
    },

    /**
     * Prepends one plate entry to community/index.json (newest first) and
     * commits it. Retries once on a 409 conflict (two approvals racing).
     *
     * @param {object} entry the new plate entry (shared spec, section 5)
     */
    async updateIndex(entry) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { index, sha } = await this.getIndex();
        const body = {
          message: `community: add buildplate ${entry.id} ("${entry.name}")`,
          content: Buffer.from(JSON.stringify(addToIndex(index, entry), null, 2) + '\n', 'utf8').toString('base64'),
          branch,
          ...(sha === null ? {} : { sha }),
        };
        try {
          await api('PUT', INDEX_PATH, body);
          return;
        } catch (error) {
          if (error.status === 409 && attempt === 0) continue;
          throw error;
        }
      }
    },
  };
}

export { INDEX_PATH };
