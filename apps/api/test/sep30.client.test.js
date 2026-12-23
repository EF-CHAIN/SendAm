const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  Account,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} = require('@stellar/stellar-sdk');

const {
  Sep30Client,
  Sep30RecoveryCoordinator,
  Sep30RecoveryError,
} = require('../src/services/sep30.client');

const createMockSep30Server = (signerKeypair, expectedToken) => {
  const accounts = new Map();
  return {
    post: async (url, body, config) => {
      assert.equal(config.headers.Authorization, `Bearer ${expectedToken}`);
      const signMatch = url.match(/\/accounts\/([^/]+)\/sign\/([^/]+)$/);
      if (signMatch) {
        const tx = TransactionBuilder.fromXDR(body.transaction, Networks.TESTNET);
        const signature = signerKeypair.sign(tx.hash()).toString('base64');
        return { data: { signature, network_passphrase: Networks.TESTNET } };
      }
      const regMatch = url.match(/\/accounts\/([^/]+)$/);
      if (regMatch) {
        const address = decodeURIComponent(regMatch[1]);
        const record = {
          address,
          identities: body.identities,
          signers: [{ key: signerKeypair.publicKey() }],
        };
        accounts.set(address, record);
        return { data: record };
      }
      throw new Error(`Unexpected POST ${url}`);
    },
    get: async (url) => {
      const regMatch = url.match(/\/accounts\/([^/]+)$/);
      const address = decodeURIComponent(regMatch[1]);
      return { data: accounts.get(address) };
    },
  };
};

test('Sep30RecoveryCoordinator registers identities and executes 2-of-2 threshold recovery', async () => {
  const userKeypair = Keypair.random();
  const newOwnerKeypair = Keypair.random();
  const signer1 = Keypair.random();
  const signer2 = Keypair.random();

  const client1 = new Sep30Client({
    serverUrl: 'https://recovery-1.sendam.local',
    httpClient: createMockSep30Server(signer1, 'tok-1'),
  });
  const client2 = new Sep30Client({
    serverUrl: 'https://recovery-2.sendam.local',
    httpClient: createMockSep30Server(signer2, 'tok-2'),
  });

  const coordinator = new Sep30RecoveryCoordinator({
    servers: [
      { id: 'rs1', client: client1 },
      { id: 'rs2', client: client2 },
    ],
    threshold: 2,
    networkPassphrase: Networks.TESTNET,
  });

  const identities = [
    {
      role: 'owner',
      auth_methods: [
        { type: 'phone_number', value: '+2348012345678' },
        { type: 'email', value: 'ada@example.com' },
      ],
    },
  ];

  const registration = await coordinator.registerRecovery({
    address: userKeypair.publicKey(),
    identities,
    authTokens: { rs1: 'tok-1', rs2: 'tok-2' },
  });

  assert.equal(registration.signers.length, 2);
  assert.equal(registration.signers[0].key, signer1.publicKey());
  assert.equal(registration.signers[1].key, signer2.publicKey());

  // Build recovery transaction rotating master weight to a new signer
  const recoveryTx = new TransactionBuilder(new Account(userKeypair.publicKey(), '100'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.setOptions({
      signer: { ed25519PublicKey: newOwnerKeypair.publicKey(), weight: 2 },
      masterWeight: 0,
    }))
    .setTimeout(300)
    .build();

  const recovered = await coordinator.recoverAccount({
    address: userKeypair.publicKey(),
    transactionXdr: recoveryTx.toXDR(),
    authTokens: { rs1: 'tok-1', rs2: 'tok-2' },
  });

  assert.equal(recovered.signaturesCollected, 2);
  assert.deepEqual(recovered.signersUsed, [signer1.publicKey(), signer2.publicKey()]);

  const signedTx = TransactionBuilder.fromXDR(recovered.transactionXdr, Networks.TESTNET);
  assert.equal(signedTx.signatures.length, 2);
  assert.equal(signer1.verify(signedTx.hash(), signedTx.signatures[0].signature()), true);
  assert.equal(signer2.verify(signedTx.hash(), signedTx.signatures[1].signature()), true);
});

test('Sep30RecoveryCoordinator throws Sep30RecoveryError when threshold signatures cannot be met', async () => {
  const userKeypair = Keypair.random();
  const signer1 = Keypair.random();
  const client1 = new Sep30Client({
    serverUrl: 'https://recovery-1.sendam.local',
    httpClient: createMockSep30Server(signer1, 'tok-1'),
  });

  const coordinator = new Sep30RecoveryCoordinator({
    servers: [{ id: 'rs1', client: client1, signingAddress: signer1.publicKey() }],
    threshold: 2,
    networkPassphrase: Networks.TESTNET,
  });

  const tx = new TransactionBuilder(new Account(userKeypair.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.setOptions({ masterWeight: 1 }))
    .setTimeout(300)
    .build();

  await assert.rejects(
    () => coordinator.recoverAccount({
      address: userKeypair.publicKey(),
      transactionXdr: tx.toXDR(),
      authTokens: { rs1: 'tok-1' },
    }),
    (err) => err instanceof Sep30RecoveryError && /Insufficient recovery signatures/.test(err.message),
  );
});

// ── Multi-region quorum health & 2-of-3 failover signing (#1378) ─────────

const buildRecoveryTx = (accountPublicKey) => new TransactionBuilder(new Account(accountPublicKey, '10'), {
  fee: '100',
  networkPassphrase: Networks.TESTNET,
})
  .addOperation(Operation.setOptions({ masterWeight: 1 }))
  .setTimeout(300)
  .build();

test('2-of-3 recovery succeeds when 1 of 3 SEP-30 servers is unreachable and records partial-failure diagnostics', async () => {
  const userKeypair = Keypair.random();
  const signer1 = Keypair.random();
  const signer2 = Keypair.random();
  const signer3 = Keypair.random();

  const unreachableHttp = {
    post: async () => {
      const err = new Error('connect ECONNREFUSED 10.0.1.5:443');
      err.code = 'ECONNREFUSED';
      throw err;
    },
    get: async () => {
      const err = new Error('connect ECONNREFUSED 10.0.1.5:443');
      err.code = 'ECONNREFUSED';
      throw err;
    },
  };

  const coordinator = new Sep30RecoveryCoordinator({
    servers: [
      { id: 'rs-us', region: 'us-east', signingAddress: signer1.publicKey(), client: new Sep30Client({ serverUrl: 'https://us.sep30.local', httpClient: unreachableHttp }) },
      { id: 'rs-eu', region: 'eu-west', signingAddress: signer2.publicKey(), client: new Sep30Client({ serverUrl: 'https://eu.sep30.local', httpClient: createMockSep30Server(signer2, 'tok-eu') }) },
      { id: 'rs-af', region: 'af-west', signingAddress: signer3.publicKey(), client: new Sep30Client({ serverUrl: 'https://af.sep30.local', httpClient: createMockSep30Server(signer3, 'tok-af') }) },
    ],
    threshold: 2,
    networkPassphrase: Networks.TESTNET,
  });

  const tx = buildRecoveryTx(userKeypair.publicKey());
  const recovered = await coordinator.recoverAccount({
    address: userKeypair.publicKey(),
    transactionXdr: tx.toXDR(),
    authTokens: { 'rs-us': 'tok-us', 'rs-eu': 'tok-eu', 'rs-af': 'tok-af' },
  });

  assert.equal(recovered.signaturesCollected, 2);
  assert.equal(recovered.partialFailure, true);
  assert.deepEqual(recovered.signersUsed, [signer2.publicKey(), signer3.publicKey()]);
  assert.equal(recovered.failures.length, 1);
  assert.equal(recovered.failures[0].serverId, 'rs-us');
  assert.equal(recovered.failures[0].region, 'us-east');
  assert.equal(recovered.failures[0].category, 'network_error');

  const signedTx = TransactionBuilder.fromXDR(recovered.transactionXdr, Networks.TESTNET);
  assert.equal(signedTx.signatures.length, 2);
  assert.equal(signer2.verify(signedTx.hash(), signedTx.signatures[0].signature()), true);
  assert.equal(signer3.verify(signedTx.hash(), signedTx.signatures[1].signature()), true);
});

test('2-of-3 recovery enforces per-server timeout and fails over past hung or 5xx servers', async () => {
  const userKeypair = Keypair.random();
  const signer1 = Keypair.random();
  const signer2 = Keypair.random();
  const signer3 = Keypair.random();

  const hangingHttp = {
    post: () => new Promise(() => {}), // never resolves; perServerTimeoutMs must abort it
  };

  const coordinator = new Sep30RecoveryCoordinator({
    servers: [
      { id: 'rs-hang', region: 'us-west', signingAddress: signer1.publicKey(), client: new Sep30Client({ serverUrl: 'https://hang.sep30.local', httpClient: hangingHttp }) },
      { id: 'rs-eu', region: 'eu-central', signingAddress: signer2.publicKey(), client: new Sep30Client({ serverUrl: 'https://eu.sep30.local', httpClient: createMockSep30Server(signer2, 'tok-eu') }) },
      { id: 'rs-ap', region: 'ap-south', signingAddress: signer3.publicKey(), client: new Sep30Client({ serverUrl: 'https://ap.sep30.local', httpClient: createMockSep30Server(signer3, 'tok-ap') }) },
    ],
    threshold: 2,
    perServerTimeoutMs: 40,
    networkPassphrase: Networks.TESTNET,
  });

  const startedAt = Date.now();
  const recovered = await coordinator.recoverAccount({
    address: userKeypair.publicKey(),
    transactionXdr: buildRecoveryTx(userKeypair.publicKey()).toXDR(),
    authTokens: { 'rs-hang': 'tok-hang', 'rs-eu': 'tok-eu', 'rs-ap': 'tok-ap' },
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(recovered.signaturesCollected, 2);
  assert.equal(recovered.partialFailure, true);
  assert.equal(recovered.failures[0].serverId, 'rs-hang');
  assert.equal(recovered.failures[0].category, 'timeout');
  assert.equal(recovered.failures[0].code, 'SERVER_TIMEOUT');
  assert.ok(elapsedMs < 1000, `Expected fast timeout failover, took ${elapsedMs}ms`);
});

test('2-of-3 recovery rejects corrupted signatures from a faulty server and fails over to healthy signers', async () => {
  const userKeypair = Keypair.random();
  const signer1 = Keypair.random();
  const signer2 = Keypair.random();
  const signer3 = Keypair.random();

  const forgedSigHttp = {
    post: async () => ({
      data: { signature: Buffer.alloc(64, 0xaa).toString('base64') },
    }),
  };

  const coordinator = new Sep30RecoveryCoordinator({
    servers: [
      { id: 'rs-bad', region: 'us-east', signingAddress: signer1.publicKey(), client: new Sep30Client({ serverUrl: 'https://bad.sep30.local', httpClient: forgedSigHttp }) },
      { id: 'rs-eu', region: 'eu-west', signingAddress: signer2.publicKey(), client: new Sep30Client({ serverUrl: 'https://eu.sep30.local', httpClient: createMockSep30Server(signer2, 'tok-eu') }) },
      { id: 'rs-af', region: 'af-west', signingAddress: signer3.publicKey(), client: new Sep30Client({ serverUrl: 'https://af.sep30.local', httpClient: createMockSep30Server(signer3, 'tok-af') }) },
    ],
    threshold: 2,
    networkPassphrase: Networks.TESTNET,
  });

  const recovered = await coordinator.recoverAccount({
    address: userKeypair.publicKey(),
    transactionXdr: buildRecoveryTx(userKeypair.publicKey()).toXDR(),
    authTokens: { 'rs-bad': 'tok-bad', 'rs-eu': 'tok-eu', 'rs-af': 'tok-af' },
  });

  assert.equal(recovered.signaturesCollected, 2);
  assert.equal(recovered.failures[0].category, 'invalid_signature');
  assert.deepEqual(recovered.signersUsed, [signer2.publicKey(), signer3.publicKey()]);
});

test('recovery fails closed with structured diagnostics when fewer than threshold servers respond', async () => {
  const userKeypair = Keypair.random();
  const signer1 = Keypair.random();
  const signer2 = Keypair.random();
  const signer3 = Keypair.random();

  const server503Http = {
    post: async () => {
      const err = new Error('Service Unavailable');
      err.response = { status: 503 };
      throw err;
    },
  };
  const timeoutHttp = {
    post: () => new Promise(() => {}),
  };

  const coordinator = new Sep30RecoveryCoordinator({
    servers: [
      { id: 'rs-us', region: 'us-east', signingAddress: signer1.publicKey(), client: new Sep30Client({ serverUrl: 'https://us.sep30.local', httpClient: createMockSep30Server(signer1, 'tok-us') }) },
      { id: 'rs-eu', region: 'eu-west', signingAddress: signer2.publicKey(), client: new Sep30Client({ serverUrl: 'https://eu.sep30.local', httpClient: server503Http }) },
      { id: 'rs-af', region: 'af-west', signingAddress: signer3.publicKey(), client: new Sep30Client({ serverUrl: 'https://af.sep30.local', httpClient: timeoutHttp }) },
    ],
    threshold: 2,
    perServerTimeoutMs: 30,
    networkPassphrase: Networks.TESTNET,
  });

  await assert.rejects(
    () => coordinator.recoverAccount({
      address: userKeypair.publicKey(),
      transactionXdr: buildRecoveryTx(userKeypair.publicKey()).toXDR(),
      authTokens: { 'rs-us': 'tok-us', 'rs-eu': 'tok-eu', 'rs-af': 'tok-af' },
    }),
    (err) => {
      assert.ok(err instanceof Sep30RecoveryError);
      assert.equal(err.details.signaturesCollected, 1);
      assert.equal(err.details.threshold, 2);
      assert.equal(err.details.serversAttempted, 3);
      assert.equal(err.details.failures.length, 2);
      assert.equal(err.details.failures[0].serverId, 'rs-eu');
      assert.equal(err.details.failures[0].category, 'http_5xx');
      assert.equal(err.details.failures[0].statusCode, 503);
      assert.equal(err.details.failures[1].serverId, 'rs-af');
      assert.equal(err.details.failures[1].category, 'timeout');
      return true;
    },
  );
});

test('checkQuorumHealth reports degraded healthy quorum (2/3) and unhealthy quorum (1/3)', async () => {
  const okHttp = { get: async () => ({ status: 200, data: { status: 'ok' } }) };
  const err500Http = {
    get: async () => {
      const err = new Error('Internal Server Error');
      err.response = { status: 500 };
      throw err;
    },
  };
  const timeoutHttp = { get: () => new Promise(() => {}) };

  const degradedCoord = new Sep30RecoveryCoordinator({
    servers: [
      { id: 'rs-us', region: 'us-east', client: new Sep30Client({ serverUrl: 'https://us.sep30.local', httpClient: okHttp }) },
      { id: 'rs-eu', region: 'eu-west', client: new Sep30Client({ serverUrl: 'https://eu.sep30.local', httpClient: okHttp }) },
      { id: 'rs-af', region: 'af-west', client: new Sep30Client({ serverUrl: 'https://af.sep30.local', httpClient: err500Http }) },
    ],
    threshold: 2,
    perServerTimeoutMs: 30,
  });

  const degradedHealth = await degradedCoord.checkQuorumHealth();
  assert.equal(degradedHealth.healthy, true);
  assert.equal(degradedHealth.quorumMet, true);
  assert.equal(degradedHealth.degraded, true);
  assert.equal(degradedHealth.healthyCount, 2);
  assert.equal(degradedHealth.unhealthyCount, 1);
  assert.deepEqual(degradedHealth.regionsHealthy.sort(), ['eu-west', 'us-east']);

  const failedCoord = new Sep30RecoveryCoordinator({
    servers: [
      { id: 'rs-us', region: 'us-east', client: new Sep30Client({ serverUrl: 'https://us.sep30.local', httpClient: okHttp }) },
      { id: 'rs-eu', region: 'eu-west', client: new Sep30Client({ serverUrl: 'https://eu.sep30.local', httpClient: err500Http }) },
      { id: 'rs-af', region: 'af-west', client: new Sep30Client({ serverUrl: 'https://af.sep30.local', httpClient: timeoutHttp }) },
    ],
    threshold: 2,
    perServerTimeoutMs: 30,
  });

  const failedHealth = await failedCoord.checkQuorumHealth();
  assert.equal(failedHealth.healthy, false);
  assert.equal(failedHealth.quorumMet, false);
  assert.equal(failedHealth.healthyCount, 1);
  assert.equal(failedHealth.unhealthyCount, 2);
});
