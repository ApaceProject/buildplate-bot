// Web config: the OPTIONAL variables behind the community website API
// (src/api.js). The bot starts fine without any of them — only the routes
// that need a missing value answer 503, everything else works. That keeps
// the Discord side of the bot fully functional on a plain deployment.
//
//   API_PORT              port the HTTP server listens on inside the
//                         container (default 3000; Coolify proxies the
//                         public https domain onto it)
//   PUBLIC_API_BASE       the public https origin of the API, e.g.
//                         https://community.choroszcz.org — builds OAuth
//                         redirect URIs; the site needs to know it too
//   SESSION_SECRET        HMAC key for session tokens (login). When unset,
//                         an ephemeral random key is used and logins die
//                         with every restart — fine for a dev deploy.
//   DISCORD_CLIENT_SECRET OAuth2 client secret of the bot's application
//                         (Discord Developer Portal → OAuth2). Without it
//                         login is disabled: /auth/* answers 503.
//
// The client ID is NOT configured — it is the bot's own application id,
// known at runtime after the client logs in (client.application.id).

/** Where the community website is hosted (the CORS allow-list). */
export const SITE_ORIGIN = 'https://apaceproject.github.io';

/** Local development origins, allowed alongside the site. */
const DEV_ORIGINS = ['http://localhost:1313', 'http://127.0.0.1:1313', 'http://localhost:8080'];

/** Session lifetime: 30 days, in seconds. */
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

function trimmed(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Validates the optional web variables. Pure function, exported for tests.
 *
 * @param {Record<string, string>} vars merged env vars (process.env over .env)
 * @param {{requireDiscordToken?: boolean}} [options] unused, symmetry with validateConfig
 * @returns {{
 *   port: number,
 *   publicApiBase: string | null,
 *   sessionSecret: string,
 *   sessionSecretEphemeral: boolean,
 *   discordClientSecret: string | null,
 *   allowedOrigins: string[],
 * }}
 * @throws {Error} when a PRESENT value is invalid (a missing one is fine)
 */
export function validateWebConfig(vars) {
  const problems = [];

  let port = 3000;
  const rawPort = trimmed(vars.API_PORT);
  if (rawPort !== null) {
    const parsed = Number.parseInt(rawPort, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      problems.push(`API_PORT must be an integer between 1 and 65535 (got "${rawPort}").`);
    } else {
      port = parsed;
    }
  }

  let publicApiBase = trimmed(vars.PUBLIC_API_BASE);
  if (publicApiBase !== null) {
    if (!isHttpUrl(publicApiBase)) {
      problems.push(`PUBLIC_API_BASE must be an http(s) origin like "https://community.choroszcz.org" (got "${publicApiBase}").`);
    } else {
      publicApiBase = publicApiBase.replace(/\/+$/, '');
    }
  }

  const sessionSecret = trimmed(vars.SESSION_SECRET);
  if (sessionSecret !== null && sessionSecret.length < 16) {
    problems.push('SESSION_SECRET must be at least 16 characters (openssl rand -hex 32).');
  }

  const clientSecret = trimmed(vars.DISCORD_CLIENT_SECRET);

  if (problems.length > 0) {
    throw new Error(`Invalid web configuration:\n  - ${problems.join('\n  - ')}`);
  }

  return {
    port,
    publicApiBase,
    sessionSecret: sessionSecret ?? crypto.randomUUID() + crypto.randomUUID(),
    sessionSecretEphemeral: sessionSecret === null,
    discordClientSecret: clientSecret,
    allowedOrigins: [SITE_ORIGIN, ...DEV_ORIGINS],
  };
}

/** Reads the web config from a .env-style vars map (readEnv from config.js). */
export function loadWebConfig(vars) {
  return validateWebConfig(vars);
}
