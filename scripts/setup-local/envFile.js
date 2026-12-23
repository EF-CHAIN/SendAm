'use strict';

// The .env writer behind `npm run setup:local` (#1289). Pure apart from the
// injectable `fs`, so apps/api/test/setupLocalEnv.test.js can cover it.

const crypto = require('node:crypto');

// Example-file values that are obviously placeholders, so a fill replaces them.
const PLACEHOLDER = /USER:PASSWORD@HOST|^your_[a-z0-9_]*$|^changeme$/i;

const LINE = (key) => new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=(.*)$`, 'm');

/** First value for each KEY=value line; comments and blank lines are skipped. */
function parseEnv(text) {
  const values = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!(key in values)) values[key] = line.slice(eq + 1).trim();
  }
  return values;
}

/**
 * Applies values to env-file text without disturbing anything else.
 * - `fills` set a key only when it is missing, empty or a placeholder;
 *   a real value already in the text is kept.
 * - `overrides` always set the key (used for local-only settings such as the
 *   docker-compose DATABASE_URL).
 * Keys that are not in the text are appended. Returns the new text and which
 * keys were set or kept.
 */
function fillEnvText(text, { fills = {}, overrides = {} } = {}) {
  let out = String(text);
  const set = [];
  const kept = [];
  const apply = (key, value, force) => {
    const match = out.match(LINE(key));
    if (!match) {
      out = `${out.replace(/\s*$/, '')}\n${key}=${value}\n`;
      set.push(key);
      return;
    }
    const current = match[1].trim();
    if (!force && current && !PLACEHOLDER.test(current)) {
      kept.push(key);
      return;
    }
    out = out.replace(LINE(key), () => `${key}=${value}`);
    set.push(key);
  };
  for (const [key, value] of Object.entries(overrides)) apply(key, value, true);
  for (const [key, value] of Object.entries(fills)) apply(key, value, false);
  return { text: out, set, kept };
}

/**
 * Creates `target` from `example` with the given fills and overrides. A target
 * that already exists is never read for writing or changed: the result says
 * so and nothing happens. The write uses the exclusive `wx` flag, so even a
 * file that appears in the meantime is not overwritten.
 */
function writeEnvFile({ target, example, fills = {}, overrides = {}, fs = require('node:fs') }) {
  if (fs.existsSync(target)) return { written: false, reason: 'exists', set: [], kept: [] };
  const template = fs.existsSync(example) ? fs.readFileSync(example, 'utf8') : '';
  const result = fillEnvText(template, { fills, overrides });
  try {
    fs.writeFileSync(target, result.text, { flag: 'wx' });
  } catch (error) {
    if (error && error.code === 'EEXIST') return { written: false, reason: 'exists', set: [], kept: [] };
    throw error;
  }
  return { written: true, set: result.set, kept: result.kept };
}

/** Fresh local-only secrets. ADMIN_PASSWORD meets the 12-character minimum. */
function generateLocalSecrets(randomBytes = crypto.randomBytes) {
  return {
    ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    JWT_SECRET: randomBytes(32).toString('hex'),
    ADMIN_PASSWORD: randomBytes(18).toString('base64url'),
  };
}

module.exports = { parseEnv, fillEnvText, writeEnvFile, generateLocalSecrets, PLACEHOLDER };
