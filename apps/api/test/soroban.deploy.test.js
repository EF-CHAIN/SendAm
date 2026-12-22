'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const StellarSdk = require('@stellar/stellar-sdk');

const {
  isContractStrkey,
  validateSorobanNetworkPassphrase,
  assertSorobanNetworkPassphrase,
  resolveSorobanConfig,
  SOROBAN_NETWORK_PASSPHRASES,
} = require('../src/config/soroban');

const {
  parseCliArgs,
  compileSorobanContracts,
  optimizeContractWasm,
  deriveDeterministicContractId,
  writeContractIdsToEnv,
  deployContractToNetwork,
  runDeployPipeline,
  resolveWiredContractIds,
  runVerifyWiring,
} = require('../../../scripts/deploy-soroban');

// Minimal valid WebAssembly module: (\0asm + version 1)
const SAMPLE_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

describe('Soroban Network Passphrase & Config Validation (#931)', () => {
  test('validates testnet and mainnet passphrases accurately', () => {
    const testnetCheck = validateSorobanNetworkPassphrase({
      network: 'testnet',
      networkPassphrase: SOROBAN_NETWORK_PASSPHRASES.testnet,
    });
    assert.equal(testnetCheck.valid, true);
    assert.equal(testnetCheck.networkId, 'testnet');
    assert.deepEqual(testnetCheck.problems, []);

    const mainnetDenied = validateSorobanNetworkPassphrase({
      network: 'mainnet',
      networkPassphrase: SOROBAN_NETWORK_PASSPHRASES.public,
      allowMainnet: false,
    });
    assert.equal(mainnetDenied.valid, false);
    assert.match(mainnetDenied.problems[0], /STELLAR_ALLOW_MAINNET=true/);

    const mainnetAllowed = validateSorobanNetworkPassphrase({
      network: 'mainnet',
      networkPassphrase: SOROBAN_NETWORK_PASSPHRASES.public,
      allowMainnet: true,
    });
    assert.equal(mainnetAllowed.valid, true);
    assert.equal(mainnetAllowed.networkId, 'public');
  });

  test('rejects mismatched network passphrases and unknown network identifiers', () => {
    const mismatch = validateSorobanNetworkPassphrase({
      network: 'testnet',
      networkPassphrase: SOROBAN_NETWORK_PASSPHRASES.public,
    });
    assert.equal(mismatch.valid, false);
    assert.match(mismatch.problems[0], /passphrase mismatch/i);

    assert.throws(
      () => assertSorobanNetworkPassphrase({ network: 'unknown-net' }),
      /Invalid Soroban network/,
    );
  });

  test('validates Soroban C-address StrKeys and flags malformed contract IDs in resolveSorobanConfig', () => {
    const { contractId } = deriveDeterministicContractId(
      SAMPLE_WASM,
      SOROBAN_NETWORK_PASSPHRASES.testnet,
    );
    assert.equal(isContractStrkey(contractId), true);
    assert.equal(isContractStrkey('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'), false);
    assert.equal(isContractStrkey('CINVALID'), false);

    const validCfg = resolveSorobanConfig({
      SOROBAN_NETWORK: 'testnet',
      SOROBAN_SMART_WALLET_FACTORY_ID: contractId,
      SOROBAN_RPC_URLS: 'https://rpc1.testnet.stellar.org, https://rpc2.testnet.stellar.org',
    });
    assert.equal(validCfg.problems.length, 0);
    assert.equal(validCfg.contracts.smartWalletFactory, contractId);
    assert.equal(validCfg.rpcUrls.length, 3);

    const invalidCfg = resolveSorobanConfig({
      SOROBAN_NETWORK: 'testnet',
      SOROBAN_ESCROW_CONTRACT_ID: 'NOT_A_C_ADDRESS',
    });
    assert.equal(invalidCfg.problems.length, 1);
    assert.match(invalidCfg.problems[0], /not a valid 56-character C-address/);
  });
});

describe('Soroban Deployment & Initialization Script (#931)', () => {
  test('parseCliArgs parses network, wasm, env, and flags', () => {
    const parsed = parseCliArgs([
      '--network',
      'mainnet',
      '--allow-mainnet',
      '--dry-run',
      '--skip-build',
      '--rpc-url=https://mainnet.sorobanrpc.com',
    ]);
    assert.equal(parsed.network, 'mainnet');
    assert.equal(parsed.allowMainnet, true);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.skipBuild, true);
    assert.equal(parsed.rpcUrl, 'https://mainnet.sorobanrpc.com');
  });

  test('compileSorobanContracts and optimizeContractWasm invoke CLI and produce .optimized.wasm', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendam-soroban-test-'));
    const wasmPath = path.join(tmpDir, 'test_contract.wasm');
    fs.writeFileSync(wasmPath, SAMPLE_WASM);

    const calls = [];
    const mockExec = (bin, args) => {
      calls.push({ bin, args });
      if (args[0] === 'contract' && args[1] === 'optimize') {
        const outIdx = args.indexOf('--wasm-out');
        fs.writeFileSync(args[outIdx + 1], SAMPLE_WASM);
      }
    };

    compileSorobanContracts({ cwd: tmpDir, wasmPath, exec: mockExec });
    assert.equal(calls[0].bin, 'cargo');
    assert.deepEqual(calls[0].args, ['build', '--target', 'wasm32v1-none', '--release']);

    const optRes = optimizeContractWasm({ wasmPath, exec: mockExec });
    assert.equal(optRes.optimized, true);
    assert.equal(optRes.cliUsed, 'soroban');
    assert.equal(fs.existsSync(optRes.optimizedPath), true);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('deployContractToNetwork validates remote RPC network passphrase and rejects mismatch', async () => {
    const mismatchedRpcClient = {
      getNetwork: async () => ({
        passphrase: SOROBAN_NETWORK_PASSPHRASES.public,
      }),
    };

    await assert.rejects(
      () => deployContractToNetwork({
        wasmBuffer: SAMPLE_WASM,
        network: 'testnet',
        rpcClient: mismatchedRpcClient,
      }),
      /Remote Soroban RPC passphrase validation failed/,
    );
  });

  test('deployContractToNetwork rejects non-WASM buffers', async () => {
    await assert.rejects(
      () => deployContractToNetwork({
        wasmBuffer: Buffer.from('not-a-wasm'),
        network: 'testnet',
        dryRun: true,
      }),
      /missing \\0asm magic header/,
    );
  });

  test('runDeployPipeline compiles, optimizes, deploys via RPC, and writes validated contract IDs to .env', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendam-deploy-pipeline-'));
    const wasmPath = path.join(tmpDir, 'sendam_smart_wallet.wasm');
    const envPath = path.join(tmpDir, '.env');

    fs.writeFileSync(
      envPath,
      'PORT=3002\nSTELLAR_NETWORK=testnet\nSOROBAN_SMART_WALLET_FACTORY_ID=\n',
      'utf8',
    );

    const expectedContractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));

    const mockExec = (bin, args) => {
      if (bin === 'cargo') {
        fs.writeFileSync(wasmPath, SAMPLE_WASM);
      } else if (args[0] === 'contract' && args[1] === 'optimize') {
        const outIdx = args.indexOf('--wasm-out');
        fs.writeFileSync(args[outIdx + 1], SAMPLE_WASM);
      }
    };

    const mockRpcClient = {
      getNetwork: async () => ({
        passphrase: SOROBAN_NETWORK_PASSPHRASES.testnet,
        protocolVersion: 22,
      }),
    };

    const result = await runDeployPipeline({
      network: 'testnet',
      wasmPath,
      envPath,
      forceBuild: true,
      exec: mockExec,
      rpcClient: mockRpcClient,
      deployerFn: async ({ networkId, networkPassphrase }) => {
        assert.equal(networkId, 'testnet');
        assert.equal(networkPassphrase, SOROBAN_NETWORK_PASSPHRASES.testnet);
        return { contractId: expectedContractId };
      },
    });

    assert.equal(result.contractId, expectedContractId);
    assert.equal(result.optimized, true);
    assert.equal(result.network, 'testnet');

    const writtenEnv = fs.readFileSync(envPath, 'utf8');
    assert.match(writtenEnv, new RegExp(`SOROBAN_SMART_WALLET_FACTORY_ID=${expectedContractId}`));
    assert.match(writtenEnv, /SOROBAN_NETWORK=testnet/);
    assert.match(writtenEnv, /PORT=3002/);

    // Verify writeContractIdsToEnv rejects invalid contract IDs
    assert.throws(
      () => writeContractIdsToEnv({
        envPath,
        updates: { SOROBAN_SMART_WALLET_FACTORY_ID: 'INVALID_ID' },
      }),
      /Refusing to write invalid Soroban contract ID/,
    );

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

// ── #1218: deploy fixes and --verify-wiring ─────────────────────────────────

const { xdr, Address } = StellarSdk;

const contractId = (byte) => StellarSdk.StrKey.encodeContract(Buffer.alloc(32, byte));
const ADMIN = StellarSdk.Keypair.random().publicKey();
const OTHER_ADMIN = StellarSdk.Keypair.random().publicKey();
const USDC = contractId(40);
const WALLET_WASM = 'ab'.repeat(32);
const IDS = {
  smartWalletFactory: contractId(1),
  settlement: contractId(2),
  attestation: contractId(3),
  oracle: contractId(4),
  escrow: contractId(5),
};

const key = (variant, ...args) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(variant), ...args]);

// A ledger entry shaped like getContractData's result, round-tripped through
// XDR so the script decodes real encodings rather than hand-made objects.
const ledgerEntry = (id, entryKey, val) => {
  const data = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext: new xdr.ExtensionPoint(0),
    contract: new Address(id).toScAddress(),
    key: entryKey,
    durability: xdr.ContractDataDurability.persistent(),
    val,
  }));
  return { key: entryKey, val: xdr.LedgerEntryData.fromXDR(data.toXDR()) };
};

const instanceEntry = (id, storage) => ledgerEntry(
  id,
  xdr.ScVal.scvLedgerKeyContractInstance(),
  xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 9)),
    storage: Object.entries(storage).map(([variant, val]) => new xdr.ScMapEntry({ key: key(variant), val })),
  })),
);

const corridorEntry = (id, corridorId, token) => ledgerEntry(
  id,
  key('Corridor', xdr.ScVal.scvSymbol(corridorId)),
  StellarSdk.nativeToScVal(
    { active: true, corridor_id: corridorId, token: new Address(token) },
    { type: { active: ['symbol'], corridor_id: ['symbol', 'symbol'], token: ['symbol'] } },
  ),
);

// An RPC client serving a deployment. `overrides` swaps out one contract's
// storage; `missing` lists contracts with no on-chain instance.
const mockRpc = ({ admin = ADMIN, overrides = {}, missing = [], corridorToken = USDC, passphrase } = {}) => {
  const adminVal = (a) => new Address(a).toScVal();
  const storage = {
    smartWalletFactory: { Admin: adminVal(admin), WalletWasmHash: xdr.ScVal.scvBytes(Buffer.from(WALLET_WASM, 'hex')) },
    settlement: { Admin: adminVal(admin) },
    attestation: { Admin: adminVal(admin) },
    oracle: { Admin: adminVal(admin) },
    escrow: { NextId: xdr.ScVal.scvU64(xdr.Uint64.fromString('1')) },
    ...overrides,
  };
  const entries = new Map();
  for (const [name, id] of Object.entries(IDS)) {
    if (missing.includes(name)) continue;
    entries.set(`${id}:${xdr.ScVal.scvLedgerKeyContractInstance().toXDR('base64')}`, instanceEntry(id, storage[name]));
  }
  if (corridorToken) {
    const entry = corridorEntry(IDS.settlement, 'NGN_GHS', corridorToken);
    entries.set(`${IDS.settlement}:${entry.key.toXDR('base64')}`, entry);
  }
  const calls = [];
  return {
    calls,
    getNetwork: async () => {
      calls.push('getNetwork');
      return { passphrase: passphrase || SOROBAN_NETWORK_PASSPHRASES.testnet };
    },
    getContractData: async (id, entryKey) => {
      calls.push('getContractData');
      const entry = entries.get(`${id}:${entryKey.toXDR('base64')}`);
      if (!entry) throw { code: 404, message: `Contract data not found. Contract: ${id}` };
      return entry;
    },
  };
};

const verify = (rpcClient, extra = {}) => runVerifyWiring({
  network: 'testnet',
  rpcClient,
  contractIds: IDS,
  expectedAdmin: ADMIN,
  corridors: { NGN_GHS: USDC },
  expectedWalletWasmHash: WALLET_WASM,
  now: new Date('2026-12-19T00:00:00Z'),
  ...extra,
});

const failedLinks = (manifest) => manifest.checks.filter((c) => !c.ok).map((c) => `${c.contract} ${c.link}`);

describe('Soroban --verify-wiring (#1218)', () => {
  test('parseCliArgs reads the wiring flags', () => {
    const parsed = parseCliArgs([
      '--verify-wiring',
      '--expected-admin', ADMIN,
      '--corridor', `NGN_GHS=${USDC}`,
      '--expected-wallet-wasm-hash', WALLET_WASM,
      '--manifest', 'out/manifest.json',
    ]);
    assert.equal(parsed.verifyWiring, true);
    assert.equal(parsed.expectedAdmin, ADMIN);
    assert.deepEqual(parsed.corridors, { NGN_GHS: USDC });
    assert.equal(parsed.expectedWalletWasmHash, WALLET_WASM);
    assert.equal(parsed.manifestPath, path.resolve('out/manifest.json'));
  });

  test('a correctly wired deployment passes and the manifest is written', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendam-wiring-'));
    const manifestPath = path.join(tmpDir, 'manifest.json');

    const manifest = await verify(mockRpc(), { manifestPath });

    assert.equal(manifest.ok, true, JSON.stringify(failedLinks(manifest)));
    assert.equal(manifest.network, 'testnet');
    assert.equal(manifest.contracts.settlement.admin, ADMIN);
    assert.equal(manifest.contracts.escrow.wasmHash, '09'.repeat(32));
    assert.equal(manifest.contracts.escrow.admin, undefined, 'escrow holds no admin');
    assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), manifest);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('a contract with the wrong admin fails and names both addresses', async () => {
    const wrong = { Admin: new Address(OTHER_ADMIN).toScVal() };

    const manifest = await verify(mockRpc({ overrides: { attestation: wrong } }));

    assert.equal(manifest.ok, false);
    assert.deepEqual(failedLinks(manifest), ['attestation admin']);
    const bad = manifest.checks.find((c) => !c.ok);
    assert.equal(bad.expected, ADMIN);
    assert.equal(bad.actual, OTHER_ADMIN);
  });

  test('a settlement corridor on the wrong token fails', async () => {
    const manifest = await verify(mockRpc({ corridorToken: contractId(41) }));

    assert.deepEqual(failedLinks(manifest), ['settlement corridor NGN_GHS token']);
  });

  test('an unconfigured corridor fails instead of passing silently', async () => {
    const manifest = await verify(mockRpc({ corridorToken: null }));

    assert.deepEqual(failedLinks(manifest), ['settlement corridor NGN_GHS token']);
    assert.equal(manifest.checks.find((c) => !c.ok).actual, null);
  });

  test('a factory pointing at a different wallet WASM fails', async () => {
    const manifest = await verify(mockRpc(), { expectedWalletWasmHash: 'cd'.repeat(32) });

    assert.deepEqual(failedLinks(manifest), ['smartWalletFactory walletWasmHash']);
  });

  test('a contract ID with no on-chain instance fails as not deployed', async () => {
    const manifest = await verify(mockRpc({ missing: ['oracle'] }));

    assert.deepEqual(failedLinks(manifest), ['oracle deployed']);
    assert.match(manifest.checks.find((c) => !c.ok).problem, /not found/);
  });

  test('a contract with no ID configured fails', async () => {
    const manifest = await verify(mockRpc(), { contractIds: { ...IDS, escrow: null } });

    assert.deepEqual(failedLinks(manifest), ['escrow configured']);
  });

  test('mainnet is refused without --allow-mainnet before any RPC call', async () => {
    const rpc = mockRpc({ passphrase: SOROBAN_NETWORK_PASSPHRASES.public });

    await assert.rejects(verify(rpc, { network: 'mainnet' }), /STELLAR_ALLOW_MAINNET=true/);
    assert.deepEqual(rpc.calls, []);
  });

  test('an RPC node on another network is refused', async () => {
    await assert.rejects(
      verify(mockRpc({ passphrase: SOROBAN_NETWORK_PASSPHRASES.public })),
      /Remote Soroban RPC passphrase validation failed/,
    );
  });

  test('contract IDs resolve from the existing .env keys, factory alias included', () => {
    assert.deepEqual(resolveWiredContractIds({
      SOROBAN_FACTORY_CONTRACT_ID: IDS.smartWalletFactory,
      SOROBAN_SETTLEMENT_CONTRACT_ID: ` ${IDS.settlement} `,
      SOROBAN_ORACLE_CONTRACT_ID: '',
    }), {
      smartWalletFactory: IDS.smartWalletFactory,
      settlement: IDS.settlement,
      attestation: null,
      oracle: null,
      escrow: null,
    });
  });
});

describe('Soroban deploy result handling (#1218)', () => {
  const deployer = StellarSdk.Keypair.random();

  // A live-path RPC client: sendTransaction only queues, getTransaction
  // reports NOT_FOUND once and then the final status.
  const liveRpc = ({ createStatus = 'SUCCESS', createdId = contractId(77) } = {}) => {
    let sent = 0;
    const polls = {};
    return {
      getNetwork: async () => ({ passphrase: SOROBAN_NETWORK_PASSPHRASES.testnet }),
      getAccount: async () => new StellarSdk.Account(deployer.publicKey(), String(sent + 1)),
      prepareTransaction: async (tx) => tx,
      sendTransaction: async () => {
        sent += 1;
        return { status: 'PENDING', hash: `hash-${sent}` };
      },
      getTransaction: async (hash) => {
        polls[hash] = (polls[hash] || 0) + 1;
        if (polls[hash] === 1) return { status: 'NOT_FOUND' };
        if (hash === 'hash-1') return { status: 'SUCCESS', returnValue: xdr.ScVal.scvBytes(Buffer.alloc(32, 1)) };
        if (createStatus !== 'SUCCESS') return { status: createStatus };
        return { status: 'SUCCESS', returnValue: new Address(createdId).toScVal() };
      },
    };
  };
  const pollOptions = { pollIntervalMs: 0, sleep: async () => {} };

  test('the contract ID comes from the confirmed create transaction', async () => {
    const result = await deployContractToNetwork({
      wasmBuffer: SAMPLE_WASM,
      network: 'testnet',
      secretKey: deployer.secret(),
      rpcClient: liveRpc(),
      pollOptions,
    });

    assert.equal(result.contractId, contractId(77));
    assert.equal(result.dryRun, false);
  });

  test('a create transaction that fails on-chain is an error, not a made-up ID', async () => {
    await assert.rejects(
      deployContractToNetwork({
        wasmBuffer: SAMPLE_WASM,
        network: 'testnet',
        secretKey: deployer.secret(),
        rpcClient: liveRpc({ createStatus: 'FAILED' }),
        pollOptions,
      }),
      /Contract creation transaction hash-2 failed on-chain/,
    );
  });

  test('a missing secret key is an error unless --dry-run is passed', async () => {
    await assert.rejects(
      deployContractToNetwork({ wasmBuffer: SAMPLE_WASM, network: 'testnet', rpcClient: liveRpc() }),
      /deployer secret key is required/,
    );
  });

  test('a dry run never writes .env', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendam-dry-run-'));
    const wasmPath = path.join(tmpDir, 'sendam_smart_wallet.wasm');
    const envPath = path.join(tmpDir, '.env');
    fs.writeFileSync(wasmPath, SAMPLE_WASM);
    fs.writeFileSync(envPath, 'SOROBAN_SMART_WALLET_FACTORY_ID=\n', 'utf8');

    const result = await runDeployPipeline({
      network: 'testnet',
      wasmPath,
      envPath,
      skipBuild: true,
      skipOptimize: true,
      dryRun: true,
    });

    assert.equal(result.dryRun, true);
    assert.equal(result.envWritten, false);
    assert.equal(fs.readFileSync(envPath, 'utf8'), 'SOROBAN_SMART_WALLET_FACTORY_ID=\n');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
