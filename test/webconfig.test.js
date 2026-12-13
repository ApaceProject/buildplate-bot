// Tests for the optional web configuration (API_PORT, PUBLIC_API_BASE,
// SESSION_SECRET, DISCORD_CLIENT_SECRET) — every value optional, every
// present value validated.

import test from 'node:test';
import assert from 'node:assert/strict';

import { validateWebConfig, SITE_ORIGIN } from '../src/webconfig.js';

test('an empty environment is fine: defaults everywhere, login simply off', () => {
  const config = validateWebConfig({});
  assert.equal(config.port, 3000);
  assert.equal(config.publicApiBase, null);
  assert.equal(config.discordClientSecret, null);
  assert.equal(config.sessionSecretEphemeral, true);
  assert.ok(config.sessionSecret.length >= 16);
  assert.ok(config.allowedOrigins.includes(SITE_ORIGIN));
});

test('every variable can be set and comes back normalized', () => {
  const config = validateWebConfig({
    API_PORT: '8123',
    PUBLIC_API_BASE: 'https://community.choroszcz.org/',
    SESSION_SECRET: 'a'.repeat(32),
    DISCORD_CLIENT_SECRET: 'secret',
  });
  assert.equal(config.port, 8123);
  assert.equal(config.publicApiBase, 'https://community.choroszcz.org'); // trailing / dropped
  assert.equal(config.sessionSecretEphemeral, false);
  assert.equal(config.discordClientSecret, 'secret');
});

test('bad values fail fast with the variable name in the message', () => {
  assert.throws(() => validateWebConfig({ API_PORT: 'nope' }), /API_PORT/);
  assert.throws(() => validateWebConfig({ API_PORT: '0' }), /API_PORT/);
  assert.throws(() => validateWebConfig({ API_PORT: '70000' }), /API_PORT/);
  assert.throws(() => validateWebConfig({ PUBLIC_API_BASE: 'choroszcz' }), /PUBLIC_API_BASE/);
  assert.throws(() => validateWebConfig({ SESSION_SECRET: 'short' }), /SESSION_SECRET/);
});
