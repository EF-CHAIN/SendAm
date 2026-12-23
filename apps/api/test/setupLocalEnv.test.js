'use strict';

// #1289: the .env writer behind `npm run setup:local`. It fills missing keys,
// keeps existing values, and never writes over a file that is already there.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseEnv,
  fillEnvText,
  writeEnvFile,
  generateLocalSecrets,
} = require('../../../scripts/setup-local/envFile');

const EXAMPLE = [
  '# comment',
  'PORT=3002',
  'DATABASE_URL=postgresql://USER:PASSWORD@HOST/sendam?sslmode=require',
  'ENCRYPTION_KEY=',
  'JWT_SECRET=already-set-by-someone',
  'ADMIN_BOOTSTRAP_EMAIL=admin@example.com',
  'ENABLE_CHAT_SIM=false',
  '',
].join('\n');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sendam-setup-env-'));

test('fills empty, placeholder and missing keys, and keeps real values', () => {
  const { text, set, kept } = fillEnvText(EXAMPLE, {
    fills: { ENCRYPTION_KEY: 'k'.repeat(64), JWT_SECRET: 'new-secret', ADMIN_PASSWORD: 'pw-123456789012', DATABASE_URL: 'postgresql://x' },
  });
  const env = parseEnv(text);
  assert.equal(env.ENCRYPTION_KEY, 'k'.repeat(64), 'empty value is filled');
  assert.equal(env.ADMIN_PASSWORD, 'pw-123456789012', 'missing key is appended');
  assert.equal(env.DATABASE_URL, 'postgresql://x', 'placeholder is replaced');
  assert.equal(env.JWT_SECRET, 'already-set-by-someone', 'a real value is kept');
  assert.equal(env.PORT, '3002', 'untouched keys stay');
  assert.ok(text.startsWith('# comment\n'), 'comments stay in place');
  assert.deepEqual(set.sort(), ['ADMIN_PASSWORD', 'DATABASE_URL', 'ENCRYPTION_KEY']);
  assert.deepEqual(kept, ['JWT_SECRET']);
});

test('overrides always set the key, even over a real value', () => {
  const { text } = fillEnvText(EXAMPLE, { overrides: { ENABLE_CHAT_SIM: '', DATABASE_URL: 'postgresql://local' } });
  const env = parseEnv(text);
  assert.equal(env.ENABLE_CHAT_SIM, '');
  assert.equal(env.DATABASE_URL, 'postgresql://local');
});

test('a value containing $ and & is written literally', () => {
  const { text } = fillEnvText('PASSWORD=\n', { fills: { PASSWORD: 'a$1&b$&' } });
  assert.equal(parseEnv(text).PASSWORD, 'a$1&b$&');
});

test('creates a missing file from the example with the fills applied', () => {
  const dir = tmpDir();
  try {
    const example = path.join(dir, '.env.example');
    const target = path.join(dir, '.env');
    fs.writeFileSync(example, EXAMPLE);
    const result = writeEnvFile({ target, example, fills: { ENCRYPTION_KEY: 'e'.repeat(64) } });
    assert.equal(result.written, true);
    const env = parseEnv(fs.readFileSync(target, 'utf8'));
    assert.equal(env.ENCRYPTION_KEY, 'e'.repeat(64));
    assert.equal(env.JWT_SECRET, 'already-set-by-someone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('never writes over a file that already exists, and running twice is safe', () => {
  const dir = tmpDir();
  try {
    const example = path.join(dir, '.env.example');
    const target = path.join(dir, '.env');
    fs.writeFileSync(example, EXAMPLE);
    fs.writeFileSync(target, 'MY_OWN=value\n');
    const first = writeEnvFile({ target, example, fills: { ENCRYPTION_KEY: 'x' }, overrides: { DATABASE_URL: 'y' } });
    const second = writeEnvFile({ target, example, fills: { ENCRYPTION_KEY: 'x' } });
    assert.deepEqual([first.written, second.written], [false, false]);
    assert.equal(first.reason, 'exists');
    assert.equal(fs.readFileSync(target, 'utf8'), 'MY_OWN=value\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file that appears between the check and the write is not overwritten', () => {
  const written = [];
  const fakeFs = {
    existsSync: (p) => p.endsWith('.env.example'),
    readFileSync: () => EXAMPLE,
    writeFileSync: (p, _text, opts) => {
      written.push(opts);
      const error = new Error('exists');
      error.code = 'EEXIST';
      throw error;
    },
  };
  const result = writeEnvFile({ target: '/x/.env', example: '/x/.env.example', fs: fakeFs });
  assert.equal(result.written, false);
  assert.deepEqual(written, [{ flag: 'wx' }]);
});

test('generated secrets have the shapes the API requires', () => {
  const secrets = generateLocalSecrets();
  assert.match(secrets.ENCRYPTION_KEY, /^[0-9a-f]{64}$/);
  assert.ok(secrets.JWT_SECRET.length >= 32);
  assert.ok(secrets.ADMIN_PASSWORD.length >= 12);
  assert.notEqual(generateLocalSecrets().ENCRYPTION_KEY, secrets.ENCRYPTION_KEY);
});
