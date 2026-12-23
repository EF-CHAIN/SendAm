const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const {
  SUPPORTED_NETWORK_IDS,
  TESTNET_USDC_ISSUER,
  MAINNET_USDC_ISSUER,
  normalizeNetworkId,
  getNetworkProfile,
  resolveNetworkProfile,
  assertNetworkProfile,
  describeNetworkProfile,
  isAccountStrkey,
} = require('../src/config/networkProfiles');

const mainnetOk = {
  network: 'mainnet',
  allowMainnet: true,
  horizonUrl: 'https://horizon.stellar.org',
  usdcIssuer: MAINNET_USDC_ISSUER,
};

test('normalizeNetworkId accepts documented aliases only', () => {
  assert.equal(normalizeNetworkId('testnet'), 'testnet');
  assert.equal(normalizeNetworkId('TESTNET'), 'testnet');
  assert.equal(normalizeNetworkId(' mainnet '), 'public');
  assert.equal(normalizeNetworkId('pubnet'), 'public');
  assert.equal(normalizeNetworkId('public'), 'public');
});

test('normalizeNetworkId rejects typos and non-strings', () => {
  // The exact failure from #284: `testent` previously selected mainnet.
  assert.equal(normalizeNetworkId('testent'), null);
  assert.equal(normalizeNetworkId('mainet'), null);
  assert.equal(normalizeNetworkId(''), null);
  assert.equal(normalizeNetworkId(undefined), null);
  assert.equal(normalizeNetworkId(42), null);
});

test('a typo is rejected outright rather than resolving to a network', () => {
  const { profile, problems } = resolveNetworkProfile({ network: 'testent' });
  assert.equal(profile, null);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /STELLAR_NETWORK must be one of/);
  SUPPORTED_NETWORK_IDS.forEach((id) => assert.match(problems[0], new RegExp(id)));
});

test('testnet resolves cleanly with its own defaults', () => {
  const { profile, problems } = resolveNetworkProfile({ network: 'testnet' });
  assert.deepEqual(problems, []);
  assert.equal(profile.id, 'testnet');
  assert.equal(profile.isMainnet, false);
  assert.equal(profile.passphrase, 'Test SDF Network ; September 2015');
  assert.equal(profile.supportsFriendbot, true);
});

test('mainnet requires an explicit confirmation control', () => {
  const withoutConfirmation = resolveNetworkProfile({
    network: 'mainnet',
    horizonUrl: 'https://horizon.stellar.org',
    usdcIssuer: MAINNET_USDC_ISSUER,
  });
  assert.equal(withoutConfirmation.problems.length, 1);
  assert.match(withoutConfirmation.problems[0], /STELLAR_ALLOW_MAINNET=true/);

  assert.deepEqual(resolveNetworkProfile(mainnetOk).problems, []);
});

test('a Horizon endpoint from another network is rejected', () => {
  const { problems } = resolveNetworkProfile({
    ...mainnetOk,
    horizonUrl: 'https://horizon-testnet.stellar.org',
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not belong to Stellar Public Network/);
});

test('every failover Horizon URL is checked, not just the primary', () => {
  const { problems } = resolveNetworkProfile({
    ...mainnetOk,
    horizonUrls: ['https://horizon-testnet.stellar.org'],
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not belong to/);
});

test('a malformed Horizon URL is reported as such', () => {
  const { problems } = resolveNetworkProfile({ network: 'testnet', horizonUrl: 'not a url' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /is not a valid URL/);
});

test('mainnet Horizon must use HTTPS', () => {
  const { problems } = resolveNetworkProfile({
    ...mainnetOk,
    horizonUrl: 'http://horizon.stellar.org',
  });
  assert.ok(problems.some((p) => /must use HTTPS/.test(p)));
});

test('the testnet USDC issuer is refused on mainnet, and named as such', () => {
  const { problems } = resolveNetworkProfile({ ...mainnetOk, usdcIssuer: TESTNET_USDC_ISSUER });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /That is the Testnet issuer/);
});

test('the mainnet USDC issuer is refused on testnet', () => {
  const { problems } = resolveNetworkProfile({ network: 'testnet', usdcIssuer: MAINNET_USDC_ISSUER });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /That is the mainnet issuer/);
});

test('a malformed issuer is rejected before it is compared', () => {
  // Contains `1`, which is not in the base32 strkey alphabet.
  const bad = 'GBBD47IF6LWK7P7MDEVNCWR7DPUWV3NY3DT1QEVFL4NAT4AQ3HZLLFLA5';
  const { problems } = resolveNetworkProfile({ network: 'testnet', usdcIssuer: bad });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /is not a valid Stellar account address/);
});

test('isAccountStrkey enforces the strkey shape', () => {
  assert.equal(isAccountStrkey(TESTNET_USDC_ISSUER), true);
  assert.equal(isAccountStrkey(MAINNET_USDC_ISSUER), true);
  assert.equal(isAccountStrkey(`G${'A'.repeat(54)}`), false); // too short
  assert.equal(isAccountStrkey(`C${'A'.repeat(55)}`), false); // contract, not account
  assert.equal(isAccountStrkey(`G${'1'.repeat(55)}`), false); // not base32
  assert.equal(isAccountStrkey(null), false);
});

test('Friendbot cannot be enabled under a mainnet profile', () => {
  const { problems } = resolveNetworkProfile({ ...mainnetOk, enableFriendbot: true });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Friendbot funding is not available/);

  assert.deepEqual(
    resolveNetworkProfile({ network: 'testnet', enableFriendbot: true }).problems,
    [],
  );
});

test('every inconsistency is reported at once, not one per restart', () => {
  const { problems } = resolveNetworkProfile({
    network: 'mainnet',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    usdcIssuer: TESTNET_USDC_ISSUER,
    enableFriendbot: true,
  });
  assert.equal(problems.length, 4);
});

test('assertNetworkProfile throws on an inconsistent bundle and returns a valid one', () => {
  assert.throws(
    () => assertNetworkProfile({ network: 'testent' }),
    /Invalid Stellar network configuration/,
  );
  assert.equal(assertNetworkProfile(mainnetOk).id, 'public');
});

test('getNetworkProfile returns null for an unknown id', () => {
  assert.equal(getNetworkProfile('nope'), null);
  assert.equal(getNetworkProfile('testnet').id, 'testnet');
});

test('describeNetworkProfile exposes identifiers but no secrets', () => {
  const described = describeNetworkProfile(getNetworkProfile('public'));
  assert.equal(described.network, 'public');
  assert.equal(described.isMainnet, true);
  assert.equal(described.usdcIssuer, MAINNET_USDC_ISSUER);
  const serialized = JSON.stringify(described).toLowerCase();
  ['secret', 'token', 'password', 'signingkey', 'privatekey'].forEach((forbidden) => {
    assert.equal(serialized.includes(forbidden), false, `must not expose ${forbidden}`);
  });
});

test('describeNetworkProfile is safe for an unresolved network', () => {
  assert.deepEqual(describeNetworkProfile(null), { network: 'unresolved', isMainnet: false });
});

// env.js caches its resolution at require time, so each case runs in a fresh
// process with only the environment changed.
const loadEnv = (env) => {
  const script = "const c = require('./src/config/env');"
    + 'process.stdout.write(JSON.stringify({'
    + 'network: c.stellar.network, isMainnet: c.stellar.isMainnet,'
    + 'problems: c.stellar.networkProblems.length, passphrase: c.stellar.networkPassphrase,'
    + 'issuer: c.stellar.usdcIssuer }));';
  const out = execFileSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out);
};

// --- #1101: the passphrase and the Soroban RPC must be the selected network's ---

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
const MAINNET_PASSPHRASE = 'Public Global Stellar Network ; September 2015';

test('a matching passphrase and RPC endpoint resolve cleanly on both networks', () => {
  assert.deepEqual(resolveNetworkProfile({
    network: 'testnet',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    networkPassphrase: TESTNET_PASSPHRASE,
    sorobanRpcUrl: 'https://soroban-testnet.stellar.org',
  }).problems, []);
  assert.deepEqual(resolveNetworkProfile({
    ...mainnetOk,
    networkPassphrase: MAINNET_PASSPHRASE,
    sorobanRpcUrl: 'https://mainnet.sorobanrpc.com',
    sorobanRpcUrls: ['https://rpc.example-provider.io/stellar'],
  }).problems, []);
});

test('the testnet passphrase is refused on mainnet, and named as such', () => {
  const { problems } = resolveNetworkProfile({ ...mainnetOk, networkPassphrase: TESTNET_PASSPHRASE });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /STELLAR_NETWORK_PASSPHRASE does not match Stellar Public Network/);
  assert.match(problems[0], /That is the Stellar Testnet passphrase/);
});

test('the mainnet passphrase is refused on testnet', () => {
  const { problems } = resolveNetworkProfile({ network: 'testnet', networkPassphrase: MAINNET_PASSPHRASE });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not match Stellar Testnet/);
  assert.match(problems[0], /That is the Stellar Public Network \(mainnet\) passphrase/);
});

test('a passphrase that belongs to no known network is refused and quoted back', () => {
  const { problems } = resolveNetworkProfile({ network: 'testnet', networkPassphrase: 'Test SDF Network; September 2015' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /got "Test SDF Network; September 2015"/);
  assert.doesNotMatch(problems[0], /That is the/);
});

test('the passphrase is compared exactly: case and inner spacing matter, outer whitespace does not', () => {
  const bad = (networkPassphrase) => resolveNetworkProfile({ network: 'testnet', networkPassphrase }).problems.length;
  assert.equal(bad(TESTNET_PASSPHRASE.toLowerCase()), 1);
  assert.equal(bad('Test SDF Network ;  September 2015'), 1);
  assert.equal(bad(`  ${TESTNET_PASSPHRASE}\n`), 0);
});

test('an unset or blank passphrase is not a problem: the profile supplies it', () => {
  for (const networkPassphrase of [undefined, null, '', '   ']) {
    assert.deepEqual(resolveNetworkProfile({ network: 'testnet', networkPassphrase }).problems, []);
  }
});

test('a testnet Soroban RPC endpoint is refused on mainnet', () => {
  const { problems } = resolveNetworkProfile({ ...mainnetOk, sorobanRpcUrl: 'https://soroban-testnet.stellar.org' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Soroban RPC URL https:\/\/soroban-testnet\.stellar\.org belongs to Stellar Testnet/);
});

test('a mainnet Soroban RPC endpoint is refused on testnet', () => {
  const { problems } = resolveNetworkProfile({ network: 'testnet', sorobanRpcUrl: 'https://mainnet.sorobanrpc.com' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /belongs to Stellar Public Network/);
});

test('a Horizon host of the other network is refused as a Soroban RPC endpoint too', () => {
  const { problems } = resolveNetworkProfile({ network: 'testnet', sorobanRpcUrl: 'https://horizon.stellar.org' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /belongs to Stellar Public Network/);
});

test('a provider host that names the other network is refused, by label and not by substring', () => {
  const onMainnet = (sorobanRpcUrl) => resolveNetworkProfile({ ...mainnetOk, sorobanRpcUrl }).problems;
  assert.match(onMainnet('https://stellar-testnet.provider.example/rpc')[0], /names "testnet" in its host/);
  assert.match(onMainnet('https://rpc-futurenet.stellar.org')[0], /names "futurenet"/);
  // A path or a longer word is not a host label.
  assert.deepEqual(onMainnet('https://rpc.provider.example/testnet'), []);
  assert.deepEqual(onMainnet('https://contestnet.example.org'), []);

  const onTestnet = (sorobanRpcUrl) => resolveNetworkProfile({ network: 'testnet', sorobanRpcUrl }).problems;
  assert.match(onTestnet('https://soroban-rpc.mainnet.provider.example')[0], /names "mainnet"/);
  assert.match(onTestnet('https://stellar-pubnet.provider.example')[0], /names "pubnet"/);
  assert.deepEqual(onTestnet('http://localhost:8000/soroban/rpc'), []);
});

test('every failover Soroban RPC URL is checked, not just the primary', () => {
  const { problems } = resolveNetworkProfile({
    ...mainnetOk,
    sorobanRpcUrl: 'https://mainnet.sorobanrpc.com',
    sorobanRpcUrls: ['https://soroban-testnet.stellar.org', 'not a url'],
  });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /belongs to Stellar Testnet/);
  assert.match(problems[1], /Soroban RPC URL "not a url" is not a valid URL/);
});

test('mainnet Soroban RPC must use HTTPS; a local testnet endpoint may use HTTP', () => {
  const { problems } = resolveNetworkProfile({ ...mainnetOk, sorobanRpcUrl: 'http://mainnet.sorobanrpc.com' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /must use HTTPS/);
  assert.deepEqual(resolveNetworkProfile({ network: 'testnet', sorobanRpcUrl: 'http://127.0.0.1:8000' }).problems, []);
});

test('a mixed-up deployment reports the passphrase, Horizon and RPC mismatches together', () => {
  const { problems } = resolveNetworkProfile({
    network: 'mainnet',
    allowMainnet: true,
    horizonUrl: 'https://horizon-testnet.stellar.org',
    networkPassphrase: TESTNET_PASSPHRASE,
    sorobanRpcUrl: 'https://soroban-testnet.stellar.org',
  });
  assert.equal(problems.length, 3);
  assert.throws(
    () => assertNetworkProfile({
      ...mainnetOk,
      networkPassphrase: TESTNET_PASSPHRASE,
    }),
    /Invalid Stellar network configuration:\n {2}- STELLAR_NETWORK_PASSPHRASE does not match/,
  );
});

test('env.js fails closed: an unrecognised network is never treated as mainnet', () => {
  const result = loadEnv({ STELLAR_NETWORK: 'testent', STELLAR_ALLOW_MAINNET: '' });
  // Before #284 this selected the public network passphrase.
  assert.equal(result.isMainnet, false);
  assert.equal(result.problems, 1);
});

test('env.js resolves a confirmed mainnet deployment', () => {
  const result = loadEnv({
    STELLAR_NETWORK: 'mainnet',
    STELLAR_ALLOW_MAINNET: 'true',
    STELLAR_HORIZON_URL: 'https://horizon.stellar.org',
    STELLAR_USDC_ISSUER: MAINNET_USDC_ISSUER,
    HORIZON_URLS: '',
    HORIZON_URL: '',
    STELLAR_NETWORK_PASSPHRASE: '',
    SOROBAN_RPC_URL: '',
    SOROBAN_RPC_URLS: '',
  });
  assert.equal(result.network, 'public');
  assert.equal(result.isMainnet, true);
  assert.equal(result.problems, 0);
  assert.equal(result.passphrase, 'Public Global Stellar Network ; September 2015');
});

test('env.js defaults the USDC issuer from the resolved profile', () => {
  const result = loadEnv({ STELLAR_NETWORK: 'testnet', STELLAR_USDC_ISSUER: '', HORIZON_URLS: '' });
  assert.equal(result.issuer, TESTNET_USDC_ISSUER);
  assert.equal(result.problems, 0);
});

// The four variables #1101 names, as a deployment sets them. Each case starts
// from a clean slate so a developer's own shell cannot change the count.
const cleanStellarEnv = {
  STELLAR_NETWORK: 'testnet',
  STELLAR_ALLOW_MAINNET: '',
  STELLAR_HORIZON_URL: '',
  HORIZON_URL: '',
  HORIZON_URLS: '',
  STELLAR_USDC_ISSUER: '',
  STELLAR_NETWORK_PASSPHRASE: '',
  SOROBAN_RPC_URL: '',
  SOROBAN_RPC_URLS: '',
  STELLAR_ENABLE_FRIENDBOT: '',
};

test('env.js reports a testnet passphrase and RPC endpoint on a mainnet deployment', () => {
  const result = loadEnv({
    ...cleanStellarEnv,
    STELLAR_NETWORK: 'mainnet',
    STELLAR_ALLOW_MAINNET: 'true',
    STELLAR_HORIZON_URL: 'https://horizon.stellar.org',
    STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
    SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
  });
  assert.equal(result.problems, 2);
  // The passphrase the service signs with is still the selected network's.
  assert.equal(result.passphrase, 'Public Global Stellar Network ; September 2015');
});

test('env.js checks HORIZON_URL and every SOROBAN_RPC_URLS entry', () => {
  const result = loadEnv({
    ...cleanStellarEnv,
    HORIZON_URL: 'https://horizon.stellar.org',
    SOROBAN_RPC_URLS: 'https://soroban-testnet.stellar.org, https://mainnet.sorobanrpc.com',
  });
  assert.equal(result.problems, 2);
});

test('env.js accepts a consistent testnet deployment that sets all four', () => {
  const result = loadEnv({
    ...cleanStellarEnv,
    STELLAR_HORIZON_URL: 'https://horizon-testnet.stellar.org',
    HORIZON_URL: 'https://horizon-testnet.stellar.org',
    STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
    SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
  });
  assert.equal(result.problems, 0);
});

test('boot refuses a mismatched deployment: validateEnv carries the problems', () => {
  const script = "const c = require('./src/config/env'); const { validateEnv } = require('./src/config/validateEnv');"
    + 'let message = ""; try { validateEnv(c); } catch (e) { message = e.message; }'
    + 'process.stdout.write(JSON.stringify({ message }));';
  const out = execFileSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      ...cleanStellarEnv,
      STELLAR_NETWORK_PASSPHRASE: 'Public Global Stellar Network ; September 2015',
    },
    encoding: 'utf8',
  });
  assert.match(JSON.parse(out).message, /STELLAR_NETWORK_PASSPHRASE does not match Stellar Testnet/);
});
