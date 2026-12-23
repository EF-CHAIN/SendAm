'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { xdr, Keypair, StrKey } = require('@stellar/stellar-sdk');

const {
  DEFAULT_SAFETY_MARGINS,
  SorobanSimulator,
  SorobanSimulationError,
  SorobanSimulationConfigError,
  createSorobanSimulator,
  resolveSafetyMargins,
  applyResourceSafetyMargins,
  extractSimulationDiagnostics,
  extractFootprintKeys,
  extractRestorePreamble,
  normalizeAuthEntry,
  diffAuthTrees,
} = require('../src/blockchain/soroban.simulator');

const makeStubLogger = () => {
  const calls = { info: [], warn: [], error: [], debug: [] };
  return {
    calls,
    info: (msg, data) => calls.info.push({ msg, data }),
    warn: (msg, data) => calls.warn.push({ msg, data }),
    error: (msg, data) => calls.error.push({ msg, data }),
    debug: (msg, data) => calls.debug.push({ msg, data }),
  };
};

const buildSampleTransactionDataXdr = ({
  instructions = 1000000,
  readBytes = 2000,
  writeBytes = 500,
  resourceFee = '50000',
  includeKeys = true,
} = {}) => {
  const readOnly = [];
  const readWrite = [];

  if (includeKeys) {
    const kp = Keypair.random();
    readOnly.push(
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: kp.xdrPublicKey() }),
      ),
    );
    const contractHash = Buffer.alloc(32, 0xab);
    readWrite.push(
      xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: contractHash }),
      ),
    );
  }

  const footprint = new xdr.LedgerFootprint({ readOnly, readWrite });
  const resources = new xdr.SorobanResources({
    footprint,
    instructions,
    readBytes,
    writeBytes,
  });

  return new xdr.SorobanTransactionData({
    ext: new xdr.ExtensionPoint(0),
    resources,
    resourceFee: xdr.Int64.fromString(resourceFee),
  });
};

const buildSampleAuthEntryXdr = ({
  contractHexByte = 0x11,
  functionName = 'transfer',
  subFunctionName = null,
  addressKeypair = null,
  nonce = '42',
  expirationLedger = 999999,
} = {}) => {
  const contractId = Buffer.alloc(32, contractHexByte);
  const contractAddress = xdr.ScAddress.scAddressTypeContract(contractId);

  const subInvocations = [];
  if (subFunctionName) {
    subInvocations.push(
      new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress,
            functionName: subFunctionName,
            args: [xdr.ScVal.scvU32(7)],
          }),
        ),
        subInvocations: [],
      }),
    );
  }

  const rootInvocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress,
        functionName,
        args: [xdr.ScVal.scvU32(100)],
      }),
    ),
    subInvocations,
  });

  const credentials = addressKeypair
    ? xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: xdr.ScAddress.scAddressTypeAccount(addressKeypair.xdrPublicKey()),
          nonce: xdr.Int64.fromString(nonce),
          signatureExpirationLedger: expirationLedger,
          signature: xdr.ScVal.scvVoid(),
        }),
      )
    : xdr.SorobanCredentials.sorobanCredentialsSourceAccount();

  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation,
  });
};

test('resolveSafetyMargins returns defaults and validates invalid multipliers', () => {
  const defaults = resolveSafetyMargins();
  assert.equal(defaults.cpuInstructionsMultiplier, DEFAULT_SAFETY_MARGINS.cpuInstructionsMultiplier);
  assert.equal(defaults.resourceFeeMultiplier, DEFAULT_SAFETY_MARGINS.resourceFeeMultiplier);
  assert.equal(defaults.readBytesMultiplier, DEFAULT_SAFETY_MARGINS.readBytesMultiplier);
  assert.equal(defaults.writeBytesMultiplier, DEFAULT_SAFETY_MARGINS.writeBytesMultiplier);

  assert.throws(
    () => resolveSafetyMargins({ cpuInstructionsMultiplier: 0.9 }),
    SorobanSimulationConfigError,
  );
  assert.throws(
    () => resolveSafetyMargins({ resourceFeeMultiplier: Number.NaN }),
    SorobanSimulationConfigError,
  );
  assert.throws(
    () => resolveSafetyMargins({ minResourceFeeFloorStroops: -1n }),
    SorobanSimulationConfigError,
  );
  assert.throws(
    () =>
      resolveSafetyMargins({
        minResourceFeeFloorStroops: 1000n,
        maxResourceFeeCapStroops: 500n,
      }),
    SorobanSimulationConfigError,
  );
});

test('applyResourceSafetyMargins buffers XDR SorobanTransactionData without mutating input', () => {
  const originalXdr = buildSampleTransactionDataXdr({
    instructions: 1000000,
    readBytes: 2000,
    writeBytes: 500,
    resourceFee: '50000',
  });
  const base64Before = originalXdr.toXDR('base64');

  const { simulation, resources, minResourceFee } = applyResourceSafetyMargins(
    {
      minResourceFee: '50000',
      transactionData: base64Before,
      latestLedger: 12345,
    },
    {
      cpuInstructionsMultiplier: 1.25,
      resourceFeeMultiplier: 1.3,
      readBytesMultiplier: 1.1,
      writeBytesMultiplier: 1.2,
    },
  );

  // Original XDR must remain unchanged
  assert.equal(originalXdr.toXDR('base64'), base64Before);

  assert.equal(minResourceFee.raw, '50000');
  assert.equal(minResourceFee.buffered, '65000');
  assert.equal(minResourceFee.delta, '15000');
  assert.equal(simulation.minResourceFee, '65000');

  assert.equal(resources.instructions.raw, 1000000);
  assert.equal(resources.instructions.buffered, 1250000);
  assert.equal(resources.readBytes.buffered, 2200);
  assert.equal(resources.writeBytes.buffered, 600);

  // Verify decoded buffered XDR matches
  const decoded = xdr.SorobanTransactionData.fromXDR(simulation.transactionData, 'base64');
  assert.equal(decoded.resources().instructions(), 1250000);
  assert.equal(decoded.resources().readBytes(), 2200);
  assert.equal(decoded.resources().writeBytes(), 600);
  assert.equal(decoded.resourceFee().toString(), '65000');
});

test('applyResourceSafetyMargins enforces floor and cap bounds on resource fees', () => {
  const floored = applyResourceSafetyMargins(
    { minResourceFee: '100', transactionData: { resources: { instructions: 100 }, resourceFee: '100' } },
    { resourceFeeMultiplier: 1.2, minResourceFeeFloorStroops: 5000n },
  );
  assert.equal(floored.minResourceFee.buffered, '5000');
  assert.equal(floored.minResourceFee.capped, false);

  const capped = applyResourceSafetyMargins(
    { minResourceFee: '100000', transactionData: { resources: { instructions: 100 }, resourceFee: '100000' } },
    { resourceFeeMultiplier: 1.5, maxResourceFeeCapStroops: 120000n },
  );
  assert.equal(capped.minResourceFee.buffered, '120000');
  assert.equal(capped.minResourceFee.capped, true);
});

test('extractFootprintKeys extracts typed readOnly and readWrite keys from XDR and plain objects', () => {
  const tdXdr = buildSampleTransactionDataXdr({ includeKeys: true });
  const xdrKeys = extractFootprintKeys(tdXdr.toXDR('base64'));
  assert.equal(xdrKeys.readOnly.length, 1);
  assert.ok(xdrKeys.readOnly[0].startsWith('account:G'));
  assert.equal(xdrKeys.readWrite.length, 1);
  assert.ok(xdrKeys.readWrite[0].startsWith('contractCode:abab'));
  assert.equal(xdrKeys.total, 2);

  const plainKeys = extractFootprintKeys({
    resources: {
      footprint: {
        readOnly: ['account:GABC'],
        readWrite: [{ type: 'contractData', key: 'balance:1' }],
      },
    },
  });
  assert.deepEqual(plainKeys, {
    readOnly: ['account:GABC'],
    readWrite: ['contractData:balance:1'],
    total: 2,
  });
});

test('extractRestorePreamble returns null when absent and typed diagnostics when present', () => {
  assert.equal(extractRestorePreamble({ minResourceFee: '1000' }), null);

  const restoreTd = buildSampleTransactionDataXdr({ resourceFee: '25000', includeKeys: true });
  const preamble = extractRestorePreamble(
    {
      restorePreamble: {
        minResourceFee: '25000',
        transactionData: restoreTd.toXDR('base64'),
      },
    },
    resolveSafetyMargins({ restoreFeeMultiplier: 1.2 }),
  );

  assert.equal(preamble.minResourceFee, '25000');
  assert.equal(preamble.bufferedMinResourceFee, '30000');
  assert.equal(preamble.delta, '5000');
  assert.equal(preamble.footprintKeys.total, 2);
});

test('normalizeAuthEntry and diffAuthTrees detect added, removed, changed, and unchanged entries', () => {
  const kp = Keypair.random();
  const entryA = buildSampleAuthEntryXdr({
    contractHexByte: 0x11,
    functionName: 'transfer',
    subFunctionName: 'approve',
    addressKeypair: kp,
    nonce: '10',
  });
  const entryAUpdatedNonce = buildSampleAuthEntryXdr({
    contractHexByte: 0x11,
    functionName: 'transfer',
    subFunctionName: 'approve',
    addressKeypair: kp,
    nonce: '11',
  });
  const entryB = buildSampleAuthEntryXdr({
    contractHexByte: 0x22,
    functionName: 'mint',
  });

  const normalized = normalizeAuthEntry(entryA.toXDR('base64'));
  assert.equal(normalized.credentialsType, 'sorobanCredentialsAddress');
  assert.equal(normalized.address, kp.publicKey());
  assert.equal(normalized.nonce, '10');
  assert.equal(normalized.rootInvocation.functionName, 'transfer');
  assert.equal(normalized.rootInvocation.contractId, StrKey.encodeContract(Buffer.alloc(32, 0x11)));
  assert.equal(normalized.rootInvocation.subInvocations.length, 1);
  assert.equal(normalized.rootInvocation.subInvocations[0].functionName, 'approve');

  // Identical trees
  const noDiff = diffAuthTrees([entryA], [entryA.toXDR('base64')]);
  assert.equal(noDiff.hasDiff, false);
  assert.equal(noDiff.unchangedCount, 1);

  // Changed + added + removed
  const diff = diffAuthTrees([entryA, entryB], [entryAUpdatedNonce]);
  assert.equal(diff.hasDiff, true);
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.added.length, 0);
  assert.equal(diff.unchangedCount, 0);
});

test('SorobanSimulator.simulate logs auth-tree diff, restorePreamble, and returns typed diagnostics', async () => {
  const stubLogger = makeStubLogger();
  const tdXdr = buildSampleTransactionDataXdr({
    instructions: 500000,
    readBytes: 1000,
    writeBytes: 200,
    resourceFee: '40000',
  });
  const restoreXdr = buildSampleTransactionDataXdr({ resourceFee: '10000' });
  const expectedAuth = [buildSampleAuthEntryXdr({ functionName: 'transfer' })];
  const actualAuth = [
    buildSampleAuthEntryXdr({ functionName: 'transfer' }),
    buildSampleAuthEntryXdr({ contractHexByte: 0x33, functionName: 'fee_collect' }),
  ];

  const rpcClient = {
    simulateTransaction: async () => ({
      latestLedger: 55500,
      minResourceFee: '40000',
      transactionData: tdXdr.toXDR('base64'),
      restorePreamble: {
        minResourceFee: '10000',
        transactionData: restoreXdr.toXDR('base64'),
      },
      results: [{ auth: actualAuth.map((e) => e.toXDR('base64')) }],
      events: [{ id: 'ev-1' }],
    }),
  };

  const simulator = createSorobanSimulator({
    rpcClient,
    safetyMargins: {
      cpuInstructionsMultiplier: 1.2,
      resourceFeeMultiplier: 1.25,
      restoreFeeMultiplier: 1.5,
    },
    logger: stubLogger,
  });

  const { simulation, diagnostics } = await simulator.simulate(
    { mockTx: true },
    { expectedAuth, operationLabel: 'remittance_transfer' },
  );

  assert.equal(simulation.minResourceFee, '50000');
  assert.equal(simulation.restorePreamble.minResourceFee, '15000');

  // Typed diagnostics assertions
  assert.equal(diagnostics.minResourceFee.raw, '40000');
  assert.equal(diagnostics.minResourceFee.buffered, '50000');
  assert.equal(diagnostics.footprintKeys.total, 2);
  assert.equal(diagnostics.restorePreamble.bufferedMinResourceFee, '15000');
  assert.equal(diagnostics.latestLedger, 55500);
  assert.equal(diagnostics.eventsCount, 1);
  assert.equal(diagnostics.authTree.length, 2);
  assert.equal(diagnostics.authDiff.hasDiff, true);
  assert.equal(diagnostics.authDiff.added.length, 1);

  // Structured logs assertions
  assert.equal(stubLogger.calls.warn.length, 1);
  assert.equal(stubLogger.calls.warn[0].msg, 'soroban.simulation.auth_tree_diff');
  assert.equal(stubLogger.calls.warn[0].data.operationLabel, 'remittance_transfer');
  assert.equal(stubLogger.calls.warn[0].data.addedCount, 1);

  assert.equal(stubLogger.calls.info.length, 1);
  assert.equal(stubLogger.calls.info[0].msg, 'soroban.simulation.restore_preamble_detected');
});

test('SorobanSimulator.simulate throws SorobanSimulationError on RPC simulation error', async () => {
  const stubLogger = makeStubLogger();
  const simulator = new SorobanSimulator({
    rpcClient: {
      simulateTransaction: async () => ({
        error: 'HostError: Error(Contract, #4)',
        latestLedger: 9001,
      }),
    },
    logger: stubLogger,
  });

  await assert.rejects(
    () => simulator.simulate({ mockTx: true }, { operationLabel: 'failing_call' }),
    (err) => {
      assert.ok(err instanceof SorobanSimulationError);
      assert.equal(err.isSimulationError, true);
      assert.match(err.message, /HostError/);
      return true;
    },
  );

  assert.equal(stubLogger.calls.error.length, 1);
  assert.equal(stubLogger.calls.error[0].msg, 'soroban.simulation.failed');
});

test('SorobanSimulator constructor rejects invalid rpcClient', () => {
  assert.throws(() => new SorobanSimulator({}), SorobanSimulationConfigError);
  assert.throws(() => new SorobanSimulator({ rpcClient: {} }), SorobanSimulationConfigError);
});

test('extractSimulationDiagnostics works directly on plain simulation response', () => {
  const diagnostics = extractSimulationDiagnostics({
    minResourceFee: '10000',
    latestLedger: 42,
    transactionData: {
      resourceFee: '10000',
      resources: {
        instructions: 1000,
        readBytes: 100,
        writeBytes: 50,
        footprint: { readOnly: ['k1'], readWrite: ['k2'] },
      },
    },
  });

  assert.equal(diagnostics.minResourceFee.buffered, '12000');
  assert.equal(diagnostics.footprintKeys.total, 2);
  assert.equal(diagnostics.restorePreamble, null);
  assert.equal(diagnostics.resources.instructions.buffered, 1150);
const { test } = require('node:test');
const assert = require('node:assert/strict');
const StellarSdk = require('@stellar/stellar-sdk');

const {
  SorobanSimulator,
  SorobanSimulationError,
  SorobanRestoreRequiredError,
  SorobanFeeLimitError,
  extractFootprint,
  calculateTotalFee,
} = require('../src/blockchain/soroban.simulator');

const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;
const SAMPLE_CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));

const buildUnsignedContractTx = ({ fee = '100', method = 'deposit', args = [] } = {}) => {
  const sourceKeypair = StellarSdk.Keypair.random();
  const account = new StellarSdk.Account(sourceKeypair.publicKey(), '100');
  const contract = new StellarSdk.Contract(SAMPLE_CONTRACT_ID);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  return { tx, sourceKeypair, account };
};

const buildMockSimulationSuccess = ({
  minResourceFee = '12500',
  instructions = 250000,
  readBytes = 2048,
  writeBytes = 512,
  latestLedger = 42000,
} = {}) => {
  const readKey = StellarSdk.xdr.LedgerKey.contractCode(
    new StellarSdk.xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 1) }),
  );
  const writeKey = StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: StellarSdk.Address.fromString(SAMPLE_CONTRACT_ID).toScAddress(),
      key: StellarSdk.nativeToScVal('escrow_1', { type: 'symbol' }),
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
    }),
  );

  const sorobanData = new StellarSdk.SorobanDataBuilder()
    .setReadOnly([readKey])
    .setReadWrite([writeKey])
    .setResources(instructions, readBytes, writeBytes)
    .setResourceFee(minResourceFee)
    .build();

  return StellarSdk.rpc.parseRawSimulation({
    id: 'sim-1',
    latestLedger,
    minResourceFee,
    transactionData: sorobanData.toXDR('base64'),
    results: [
      {
        auth: [],
        xdr: StellarSdk.nativeToScVal(true).toXDR('base64'),
      },
    ],
    cost: {
      cpuInsns: String(instructions),
      memBytes: '1048576',
    },
    events: [],
  });
};

test('simulateAndPrepare extracts read/write footprints, resource fees, and injects them into unsigned envelope', async () => {
  const { tx } = buildUnsignedContractTx({ fee: '100' });
  const mockSim = buildMockSimulationSuccess({
    minResourceFee: '15000',
    instructions: 300000,
    readBytes: 4096,
    writeBytes: 1024,
  });

  let simulatedCount = 0;
  const simulator = new SorobanSimulator({
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcServer: {
      simulateTransaction: async (inputTx) => {
        simulatedCount += 1;
        assert.equal(inputTx.signatures.length, 0);
        return mockSim;
      },
    },
  });

  const prepared = await simulator.simulateAndPrepare(tx);

  assert.equal(simulatedCount, 1);
  assert.equal(prepared.minResourceFee, '15000');
  assert.equal(prepared.totalFee, '15100');
  assert.equal(prepared.footprint.readOnlyCount, 1);
  assert.equal(prepared.footprint.readWriteCount, 1);
  assert.equal(prepared.footprint.instructions, 300000);
  assert.equal(prepared.footprint.readBytes, 4096);
  assert.equal(prepared.footprint.writeBytes, 1024);
  assert.equal(prepared.preparedTransaction.fee, '15100');
  assert.equal(prepared.preparedTransaction.signatures.length, 0);

  // Verify the XDR envelope actually carries the injected SorobanData footprint.
  const envelopeSorobanData = prepared.preparedTransaction.toEnvelope().v1().tx().ext().sorobanData();
  assert.equal(envelopeSorobanData.resources().footprint().readOnly().length, 1);
  assert.equal(envelopeSorobanData.resources().footprint().readWrite().length, 1);
});

test('simulateAndPrepare applies resourceFeeMultiplier and resourceFeeBufferStroops cleanly', async () => {
  const { tx } = buildUnsignedContractTx({ fee: '100' });
  const mockSim = buildMockSimulationSuccess({ minResourceFee: '10000' });

  const simulator = new SorobanSimulator({
    networkPassphrase: NETWORK_PASSPHRASE,
    resourceFeeMultiplier: 1.2,
    resourceFeeBufferStroops: 500,
    rpcServer: {
      simulateTransaction: async () => mockSim,
    },
  });

  const prepared = await simulator.simulateAndPrepare(tx);

  // base 100 + (10000 * 1.2 = 12000) + buffer 500 = 12600
  assert.equal(prepared.totalFee, '12600');
  assert.equal(prepared.preparedTransaction.fee, '12600');
  assert.equal(prepared.preparedTransaction.signatures.length, 0);
});

test('simulateAndPrepare rejects already-signed transactions to enforce simulate-before-sign', async () => {
  const { tx, sourceKeypair } = buildUnsignedContractTx();
  tx.sign(sourceKeypair);

  let called = false;
  const simulator = new SorobanSimulator({
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcServer: {
      simulateTransaction: async () => {
        called = true;
        return buildMockSimulationSuccess();
      },
    },
  });

  await assert.rejects(
    simulator.simulateAndPrepare(tx),
    /already signed/i,
  );
  assert.equal(called, false);
});

test('simulateAndPrepare fails early with clear SorobanSimulationError when contract reverts', async () => {
  const { tx } = buildUnsignedContractTx();

  const simulator = new SorobanSimulator({
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcServer: {
      simulateTransaction: async () => ({
        id: 'sim-err',
        latestLedger: 42001,
        error: 'HostError: Error(Contract, #6)',
        events: ['diagnostic-event-1'],
      }),
    },
  });

  await assert.rejects(
    simulator.simulateAndPrepare(tx),
    (err) => {
      assert.ok(err instanceof SorobanSimulationError);
      assert.equal(err.code, 'SOROBAN_SIMULATION_REVERTED');
      assert.match(err.message, /contract error #6/i);
      assert.equal(err.latestLedger, 42001);
      assert.deepEqual(err.events, ['diagnostic-event-1']);
      return true;
    },
  );
});

test('simulateAndPrepare throws SorobanRestoreRequiredError when archived state needs restoration', async () => {
  const { tx } = buildUnsignedContractTx();
  const restoreData = new StellarSdk.SorobanDataBuilder().setResourceFee('8000');

  const simulator = new SorobanSimulator({
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcServer: {
      simulateTransaction: async () => ({
        id: 'sim-restore',
        latestLedger: 42005,
        minResourceFee: '12000',
        transactionData: new StellarSdk.SorobanDataBuilder(),
        restorePreamble: {
          minResourceFee: '8000',
          transactionData: restoreData,
        },
      }),
    },
  });

  await assert.rejects(
    simulator.simulateAndPrepare(tx),
    (err) => {
      assert.ok(err instanceof SorobanRestoreRequiredError);
      assert.equal(err.code, 'SOROBAN_RESTORE_REQUIRED');
      assert.equal(err.restorePreamble.minResourceFee, '8000');
      return true;
    },
  );
});

test('simulateAndPrepare enforces maxFeeStroops safety cap', async () => {
  const { tx } = buildUnsignedContractTx({ fee: '100' });
  const mockSim = buildMockSimulationSuccess({ minResourceFee: '500000' });

  const simulator = new SorobanSimulator({
    networkPassphrase: NETWORK_PASSPHRASE,
    maxFeeStroops: 100000,
    rpcServer: {
      simulateTransaction: async () => mockSim,
    },
  });

  await assert.rejects(
    simulator.simulateAndPrepare(tx),
    (err) => {
      assert.ok(err instanceof SorobanFeeLimitError);
      assert.equal(err.code, 'SOROBAN_FEE_LIMIT_EXCEEDED');
      assert.equal(err.requiredFeeStroops, '500100');
      assert.equal(err.maxFeeStroops, '100000');
      return true;
    },
  );
});

test('prepareContractInvocation builds contract call and runs through simulation pipeline', async () => {
  const sourceKeypair = StellarSdk.Keypair.random();
  const sourceAccount = new StellarSdk.Account(sourceKeypair.publicKey(), '50');
  const mockSim = buildMockSimulationSuccess({ minResourceFee: '22000' });

  const simulator = new SorobanSimulator({
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcServer: {
      simulateTransaction: async () => mockSim,
    },
  });

  const prepared = await simulator.prepareContractInvocation({
    sourceAccount,
    contractId: SAMPLE_CONTRACT_ID,
    method: 'release',
    args: [StellarSdk.nativeToScVal(1n, { type: 'u64' })],
    baseFeeStroops: '200',
  });

  assert.equal(prepared.totalFee, '22200');
  assert.equal(prepared.footprint.readOnlyCount, 1);
  assert.equal(prepared.footprint.readWriteCount, 1);
  // Caller can now sign the prepared envelope after simulation succeeded.
  prepared.preparedTransaction.sign(sourceKeypair);
  assert.equal(prepared.preparedTransaction.signatures.length, 1);
});

test('extractFootprint supports base64-encoded SorobanTransactionData XDR', () => {
  const mockSim = buildMockSimulationSuccess({ minResourceFee: '9000' });
  const base64Data = mockSim.transactionData.build().toXDR('base64');

  const extracted = extractFootprint({
    minResourceFee: '9000',
    transactionData: base64Data,
  });

  assert.equal(extracted.readOnlyCount, 1);
  assert.equal(extracted.readWriteCount, 1);
  assert.equal(extracted.minResourceFee, '9000');
  assert.equal(extracted.readOnlyXdr.length, 1);
  assert.equal(extracted.readWriteXdr.length, 1);
});

test('calculateTotalFee validates multiplier bounds', () => {
  assert.throws(
    () => calculateTotalFee('100', '1000', { resourceFeeMultiplier: 0.5 }),
    /resourceFeeMultiplier/i,
  );
});
