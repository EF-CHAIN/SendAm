const { test } = require('node:test');
const assert = require('node:assert/strict');
const toml = require('toml');
const { StellarSdk } = require('../src/config/stellar');
const {
  getStellarTomlData,
  serializeToml,
  validateStellarToml,
  getStellarTomlContent,
  resolveSigningKey,
  resolveEndpoints,
  buildCurrencies,
  STELLAR_TOML_MAX_SIZE,
} = require('../src/services/stellarToml.service');

test('resolveEndpoints derives URLs correctly with defaults and requests', () => {
  const endpoints = resolveEndpoints();
  assert.ok(endpoints.homeDomain);
  assert.ok(endpoints.webAuthDomain);
  assert.ok(endpoints.webAuthEndpoint.includes('/api/auth'));
  assert.ok(endpoints.federationServer.includes('/api/federation'));
  assert.ok(endpoints.horizonUrl);

  const mockReq = {
    get: (header) => (header === 'host' ? 'custom.sendam.app' : null),
    protocol: 'https',
  };
  const reqEndpoints = resolveEndpoints(mockReq);
  assert.equal(reqEndpoints.webAuthEndpoint, 'https://custom.sendam.app/api/auth');
});

test('resolveSigningKey returns valid Stellar Ed25519 public key', () => {
  const key = resolveSigningKey();
  assert.ok(typeof key === 'string');
  assert.equal(StellarSdk.StrKey.isValidEd25519PublicKey(key), true);
});

test('resolveSigningKey derives public key from secret seed when provided', () => {
  const testKeypair = StellarSdk.Keypair.random();
  const origKey = process.env.STELLAR_AUTH_SIGNING_KEY;
  const origExplicit = process.env.STELLAR_SIGNING_KEY;
  delete process.env.STELLAR_SIGNING_KEY;

  try {
    process.env.STELLAR_AUTH_SIGNING_KEY = testKeypair.secret();
    const resolved = resolveSigningKey();
    assert.equal(resolved, testKeypair.publicKey());
  } finally {
    if (origKey !== undefined) process.env.STELLAR_AUTH_SIGNING_KEY = origKey;
    else delete process.env.STELLAR_AUTH_SIGNING_KEY;
    if (origExplicit !== undefined) process.env.STELLAR_SIGNING_KEY = origExplicit;
  }
});

test('buildCurrencies declares both USDC and XLM with proper specifications', () => {
  const currencies = buildCurrencies();
  assert.ok(Array.isArray(currencies));
  assert.ok(currencies.length >= 2);

  const usdc = currencies.find((c) => c.code === 'USDC');
  assert.ok(usdc);
  assert.equal(StellarSdk.StrKey.isValidEd25519PublicKey(usdc.issuer), true);
  assert.equal(usdc.display_decimals, 7);
  assert.equal(usdc.is_asset_anchored, true);
  assert.equal(usdc.anchor_asset_type, 'fiat');
  assert.equal(usdc.anchor_asset, 'USD');

  const xlm = currencies.find((c) => c.code === 'XLM');
  assert.ok(xlm);
  assert.equal(xlm.display_decimals, 7);
  assert.equal(xlm.is_asset_anchored, false);
});

test('getStellarTomlData constructs complete SEP-1 data structure', () => {
  const data = getStellarTomlData();
  assert.equal(data.VERSION, '2.0.0');
  assert.ok(data.NETWORK_PASSPHRASE);
  assert.ok(data.SIGNING_KEY);
  assert.ok(data.WEB_AUTH_ENDPOINT);
  assert.ok(data.DOCUMENTATION);
  assert.equal(data.DOCUMENTATION.ORG_NAME, 'SendAm');
  assert.ok(Array.isArray(data.CURRENCIES));
});

test('serializeToml produces valid TOML that round-trips via toml.parse', () => {
  const data = getStellarTomlData();
  const serialized = serializeToml(data);

  assert.ok(typeof serialized === 'string');
  assert.match(serialized, /NETWORK_PASSPHRASE\s*=/);
  assert.match(serialized, /SIGNING_KEY\s*=/);
  assert.match(serialized, /WEB_AUTH_ENDPOINT\s*=/);
  assert.match(serialized, /\[\[CURRENCIES\]\]/);

  const parsed = toml.parse(serialized);
  assert.equal(parsed.VERSION, data.VERSION);
  assert.equal(parsed.NETWORK_PASSPHRASE, data.NETWORK_PASSPHRASE);
  assert.equal(parsed.SIGNING_KEY, data.SIGNING_KEY);
  assert.equal(parsed.WEB_AUTH_ENDPOINT, data.WEB_AUTH_ENDPOINT);
  assert.equal(parsed.CURRENCIES.length, data.CURRENCIES.length);
  assert.equal(parsed.CURRENCIES[0].code, data.CURRENCIES[0].code);
});

test('validateStellarToml passes for dynamically generated content', () => {
  const content = getStellarTomlContent();
  const validation = validateStellarToml(content);

  assert.equal(validation.valid, true);
  assert.equal(validation.errors.length, 0);
  assert.ok(validation.summary.networkPassphrase);
  assert.ok(validation.summary.signingKey);
  assert.ok(validation.summary.webAuthEndpoint);
  assert.ok(validation.summary.currencies.includes('USDC'));
  assert.ok(validation.summary.currencies.includes('XLM'));
});

test('validateStellarToml flags errors for missing required fields', () => {
  const badToml = 'VERSION = "2.0.0"\n';
  const validation = validateStellarToml(badToml);

  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((e) => e.includes('NETWORK_PASSPHRASE')));
  assert.ok(validation.errors.some((e) => e.includes('SIGNING_KEY')));
  assert.ok(validation.errors.some((e) => e.includes('WEB_AUTH_ENDPOINT')));
  assert.ok(validation.errors.some((e) => e.includes('CURRENCIES')));
});

test('validateStellarToml rejects invalid public key for SIGNING_KEY', () => {
  const badKeyToml = [
    'NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"',
    'WEB_AUTH_ENDPOINT = "https://api.sendam.app/api/auth"',
    'SIGNING_KEY = "NOT_A_VALID_STELLAR_KEY"',
    '[[CURRENCIES]]',
    'code = "XLM"',
  ].join('\n');

  const validation = validateStellarToml(badKeyToml);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((e) => e.includes('SIGNING_KEY must be a valid Stellar Ed25519 public key')));
});

test('validateStellarToml rejects non-XLM currency without valid issuer', () => {
  const badCurrencyToml = [
    'NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"',
    'WEB_AUTH_ENDPOINT = "https://api.sendam.app/api/auth"',
    'SIGNING_KEY = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"',
    '[[CURRENCIES]]',
    'code = "USDC"',
    'issuer = "INVALID_ISSUER"',
  ].join('\n');

  const validation = validateStellarToml(badCurrencyToml);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((e) => e.includes('issuer must be a valid Stellar public key')));
});

test('validateStellarToml rejects malformed TOML syntax', () => {
  const invalidSyntax = 'KEY = = = BROKEN';
  const validation = validateStellarToml(invalidSyntax);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((e) => e.includes('TOML syntax error')));
});

test('validateStellarToml rejects payloads exceeding maximum size', () => {
  const oversized = 'VERSION = "2.0.0"\n' + 'A'.repeat(STELLAR_TOML_MAX_SIZE + 10);
  const validation = validateStellarToml(oversized);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((e) => e.includes('exceeds maximum allowed size')));
});

// --- #1103: pinning fetched stellar.toml files and SIGNING_KEY drift ---------

const crypto = require('node:crypto');
const {
  computeStellarTomlDigest,
  normalizeStellarTomlPin,
  createStellarTomlPinMonitor,
} = require('../src/services/stellarToml.service');
const { AnchorRegistry } = require('../src/services/anchorRegistry.service');

const KEY_A = StellarSdk.Keypair.random().publicKey();
const KEY_B = StellarSdk.Keypair.random().publicKey();

const anchorToml = (signingKey, extra = '') => [
  'NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"',
  ...(signingKey ? [`SIGNING_KEY = "${signingKey}"`] : []),
  'TRANSFER_SERVER_SEP0024 = "https://anchor.example/sep24"',
  extra,
  '',
].join('\n');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** A logger that records what it was told, by level. */
const recordingLog = () => {
  const entries = [];
  return {
    entries,
    warn: (event, meta) => entries.push({ level: 'warn', event, meta }),
    error: (event, meta) => entries.push({ level: 'error', event, meta }),
    events: () => entries.map((e) => `${e.level}:${e.event}`),
  };
};

test('computeStellarTomlDigest hashes the bytes as served, for a string or a Buffer', () => {
  const body = anchorToml(KEY_A);
  assert.equal(computeStellarTomlDigest(body), sha256(body));
  assert.equal(computeStellarTomlDigest(Buffer.from(body, 'utf8')), sha256(body));
  // A known vector, so the digest is SHA-256 and not something that merely agrees with itself.
  assert.equal(computeStellarTomlDigest(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  // The digest is over the file, not its meaning: a comment is a different file.
  assert.notEqual(computeStellarTomlDigest(`# hello\n${body}`), computeStellarTomlDigest(body));
});

test('normalizeStellarTomlPin accepts hex in either case and a sha256: prefix', () => {
  const digest = sha256('x');
  assert.equal(normalizeStellarTomlPin(digest), digest);
  assert.equal(normalizeStellarTomlPin(digest.toUpperCase()), digest);
  assert.equal(normalizeStellarTomlPin(`  sha256:${digest}  `), digest);
  assert.equal(normalizeStellarTomlPin(`SHA256:${digest.toUpperCase()}`), digest);
});

test('normalizeStellarTomlPin reads null, undefined and blank as "no pin"', () => {
  for (const value of [null, undefined, '', '   ', 'sha256:']) {
    assert.equal(normalizeStellarTomlPin(value), null);
  }
});

test('normalizeStellarTomlPin refuses a pin that could never match', () => {
  const digest = sha256('x');
  for (const bad of [digest.slice(0, 63), `${digest}0`, digest.replace(/.$/, 'g'), 'sha1:abc', 'not-a-hash', 12345]) {
    assert.throws(() => normalizeStellarTomlPin(bad), /must be a SHA-256 digest/, `expected ${bad} to be refused`);
  }
});

test('an anchor with no pin is recorded as unpinned, and its first sighting logs nothing', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log, now: () => 1_000 });
  const body = anchorToml(KEY_A);

  const seen = monitor.observe('cowrie', body);

  assert.deepEqual(seen, {
    anchorId: 'cowrie',
    digest: sha256(body),
    sizeBytes: Buffer.byteLength(body),
    signingKey: KEY_A,
    expectedHash: null,
    status: 'unpinned',
    firstSeen: true,
    digestChanged: false,
    signingKeyDrift: null,
    observedAt: 1_000,
  });
  assert.deepEqual(log.entries, []);
  assert.equal(monitor.size(), 1);
  assert.equal(monitor.get('cowrie').digest, sha256(body));
});

test('a file that matches its pin is a match and logs nothing, however often it is fetched', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });
  const body = anchorToml(KEY_A);

  for (const expectedHash of [sha256(body), `sha256:${sha256(body).toUpperCase()}`]) {
    const seen = monitor.observe('cowrie', body, { expectedHash });
    assert.equal(seen.status, 'match');
    assert.equal(seen.expectedHash, sha256(body));
  }
  assert.deepEqual(log.entries, []);
});

test('a file that does not match its pin logs one structured error with both hashes', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });
  const pinned = anchorToml(KEY_A);
  const served = anchorToml(KEY_A, 'TRANSFER_SERVER = "https://evil.example/sep6"');

  const seen = monitor.observe('cowrie', served, { expectedHash: sha256(pinned) });

  assert.equal(seen.status, 'mismatch');
  assert.equal(seen.firstSeen, true);
  assert.deepEqual(log.entries, [{
    level: 'error',
    event: 'stellar_toml_pin_mismatch',
    meta: { anchorId: 'cowrie', expectedHash: sha256(pinned), observedHash: sha256(served), signingKey: KEY_A },
  }]);
});

test('a mismatch that persists is logged once, and again when the file or the pin changes', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });
  const pin = sha256(anchorToml(KEY_A));
  const tampered = anchorToml(KEY_A, '# one');

  monitor.observe('cowrie', tampered, { expectedHash: pin });
  monitor.observe('cowrie', tampered, { expectedHash: pin });
  monitor.observe('cowrie', tampered, { expectedHash: pin });
  assert.deepEqual(log.events(), ['error:stellar_toml_pin_mismatch']);

  // The file changes again and still does not match.
  monitor.observe('cowrie', anchorToml(KEY_A, '# two'), { expectedHash: pin });
  assert.equal(log.events().filter((e) => e === 'error:stellar_toml_pin_mismatch').length, 2);

  // The operator re-pins, to something the file still is not.
  monitor.observe('cowrie', anchorToml(KEY_A, '# two'), { expectedHash: sha256('other') });
  assert.equal(log.events().filter((e) => e === 'error:stellar_toml_pin_mismatch').length, 3);

  // The right file comes back: a match, then a later mismatch is news again.
  assert.equal(monitor.observe('cowrie', anchorToml(KEY_A), { expectedHash: pin }).status, 'match');
  monitor.observe('cowrie', tampered, { expectedHash: pin });
  assert.equal(log.events().filter((e) => e === 'error:stellar_toml_pin_mismatch').length, 4);
});

test('a changed SIGNING_KEY is reported as drift, with the old key and the new', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });

  monitor.observe('cowrie', anchorToml(KEY_A));
  const seen = monitor.observe('cowrie', anchorToml(KEY_B));

  assert.deepEqual(seen.signingKeyDrift, { previous: KEY_A, current: KEY_B });
  assert.equal(seen.digestChanged, true);
  // One event: the key change is the news, not also "the file changed".
  assert.deepEqual(log.entries, [{
    level: 'error',
    event: 'stellar_toml_signing_key_drift',
    meta: {
      anchorId: 'cowrie',
      previousSigningKey: KEY_A,
      signingKey: KEY_B,
      observedHash: sha256(anchorToml(KEY_B)),
      pinned: false,
    },
  }]);
});

test('a SIGNING_KEY that disappears, or appears, is drift too', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });

  monitor.observe('cowrie', anchorToml(KEY_A));
  assert.deepEqual(monitor.observe('cowrie', anchorToml(null)).signingKeyDrift, { previous: KEY_A, current: null });
  assert.deepEqual(monitor.observe('cowrie', anchorToml(KEY_A)).signingKeyDrift, { previous: null, current: KEY_A });
  assert.deepEqual(log.events(), ['error:stellar_toml_signing_key_drift', 'error:stellar_toml_signing_key_drift']);
});

test('a pinned anchor whose key changes reports both the mismatch and the drift', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });
  const pin = sha256(anchorToml(KEY_A));

  monitor.observe('cowrie', anchorToml(KEY_A), { expectedHash: pin });
  const seen = monitor.observe('cowrie', anchorToml(KEY_B), { expectedHash: pin });

  assert.equal(seen.status, 'mismatch');
  assert.deepEqual(log.events(), ['error:stellar_toml_pin_mismatch', 'error:stellar_toml_signing_key_drift']);
  assert.equal(log.entries[1].meta.pinned, true);
});

test('an unpinned file that changes without touching the key is a warning, not an error', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });

  monitor.observe('cowrie', anchorToml(KEY_A));
  const seen = monitor.observe('cowrie', anchorToml(KEY_A, 'FEDERATION_SERVER = "https://anchor.example/fed"'));

  assert.equal(seen.digestChanged, true);
  assert.equal(seen.signingKeyDrift, null);
  assert.deepEqual(log.events(), ['warn:stellar_toml_changed']);
  assert.equal(log.entries[0].meta.previousHash, sha256(anchorToml(KEY_A)));
});

test('the same file fetched again reports no change', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });
  monitor.observe('cowrie', anchorToml(KEY_A));
  const again = monitor.observe('cowrie', anchorToml(KEY_A));
  assert.equal(again.firstSeen, false);
  assert.equal(again.digestChanged, false);
  assert.equal(again.signingKeyDrift, null);
  assert.deepEqual(log.entries, []);
});

test('anchors are tracked separately, and a forgotten one starts over', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });
  monitor.observe('cowrie', anchorToml(KEY_A));
  // Another anchor with another key is not drift.
  assert.equal(monitor.observe('clickpesa', anchorToml(KEY_B)).signingKeyDrift, null);
  assert.equal(monitor.size(), 2);

  assert.equal(monitor.forget('cowrie'), true);
  assert.equal(monitor.get('cowrie'), null);
  const fresh = monitor.observe('cowrie', anchorToml(KEY_B));
  assert.equal(fresh.firstSeen, true);
  assert.equal(fresh.signingKeyDrift, null);
  assert.deepEqual(log.entries, []);
});

test('a file that does not parse is still hashed and compared with its pin, without throwing', () => {
  const log = recordingLog();
  const monitor = createStellarTomlPinMonitor({ log });
  const garbage = '<html>502 Bad Gateway</html>';

  const unpinned = monitor.observe('a', garbage);
  assert.equal(unpinned.signingKey, null);
  assert.equal(unpinned.digest, sha256(garbage));

  assert.equal(monitor.observe('b', garbage, { expectedHash: sha256(garbage) }).status, 'match');
  assert.equal(monitor.observe('c', garbage, { expectedHash: sha256('the real file') }).status, 'mismatch');
  // A good file replaced by an error page loses its key: that is drift.
  monitor.observe('d', anchorToml(KEY_A));
  assert.deepEqual(monitor.observe('d', garbage).signingKeyDrift, { previous: KEY_A, current: null });
});

test('a malformed pin is refused when observing, not treated as "no pin"', () => {
  const monitor = createStellarTomlPinMonitor({ log: recordingLog() });
  assert.throws(() => monitor.observe('cowrie', anchorToml(KEY_A), { expectedHash: 'abc123' }), /must be a SHA-256 digest/);
  assert.equal(monitor.size(), 0);
});

test('the anchor registry reports the SIGNING_KEY it saw and when it drifted', () => {
  const registry = new AnchorRegistry({ now: () => Date.parse('2026-12-22T10:00:00Z') });
  const first = anchorToml(KEY_A);
  registry.registerAnchor({ id: 'cowrie', baseUrl: 'https://anchor.example', expectedTomlHash: sha256(first) });

  const ok = registry.recordTomlProbe('cowrie', { rawToml: first });
  assert.equal(ok.toml.hashValid, true);
  assert.equal(ok.toml.signingKey, KEY_A);
  assert.equal(ok.toml.signingKeyDrift, null);

  const rotated = registry.recordTomlProbe('cowrie', { rawToml: anchorToml(KEY_B) });
  // Routing is decided as before: the pin no longer matches.
  assert.equal(rotated.toml.hashValid, false);
  assert.equal(rotated.toml.signingKey, KEY_B);
  assert.deepEqual(rotated.toml.signingKeyDrift, {
    previous: KEY_A,
    current: KEY_B,
    detectedAt: '2026-12-22T10:00:00.000Z',
  });
});

test('the anchor registry still fails closed on a malformed pin, and forgets an unregistered anchor', () => {
  const registry = new AnchorRegistry();
  registry.registerAnchor({ id: 'cowrie', baseUrl: 'https://anchor.example', expectedTomlHash: 'not-a-hash' });
  const snap = registry.recordTomlProbe('cowrie', { rawToml: anchorToml(KEY_A) });
  assert.equal(snap.toml.hashValid, false);

  registry.registerAnchor({ id: 'other', baseUrl: 'https://other.example' });
  registry.recordTomlProbe('other', { rawToml: anchorToml(KEY_A) });
  assert.equal(registry.tomlPins.size(), 1);
  registry.unregisterAnchor('other');
  assert.equal(registry.tomlPins.size(), 0);
});
