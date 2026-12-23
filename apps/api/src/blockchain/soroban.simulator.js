'use strict';

// Soroban Simulation Resource-Footprint Buffer & Auth-Tree Inspector (#1108).
//
// Applies configurable CPU instruction, footprint I/O, and resource-fee safety
// margin multipliers to Soroban simulation results, extracts typed simulation
// diagnostics (minResourceFee, footprintKeys, restorePreamble), and performs
// structured auth-tree diff logging to catch unexpected authorization drift
// between simulation and submission.

const { xdr, StrKey } = require('@stellar/stellar-sdk');
const logger = require('../utils/logger');

const DEFAULT_SAFETY_MARGINS = Object.freeze({
  cpuInstructionsMultiplier: 1.15,
  resourceFeeMultiplier: 1.2,
  readBytesMultiplier: 1.1,
  writeBytesMultiplier: 1.1,
  restoreFeeMultiplier: 1.2,
  minResourceFeeFloorStroops: 0n,
  maxResourceFeeCapStroops: null,
});

const UINT32_MAX = 0xffffffff;

class SorobanSimulationConfigError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SorobanSimulationConfigError';
    this.code = 'SOROBAN_SIMULATION_CONFIG_ERROR';
    Object.assign(this, details);
  }
}

class SorobanSimulationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SorobanSimulationError';
    this.code = 'SOROBAN_SIMULATION_ERROR';
    this.isSimulationError = true;
    Object.assign(this, details);
  }
}

/**
 * Parse a numeric environment variable or fallback to default.
 * @param {string | undefined} raw
 * @param {number} fallback
 * @returns {number}
 */
const parseEnvMultiplier = (raw, fallback) => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * Parse a BigInt environment variable or fallback to default.
 * @param {string | undefined} raw
 * @param {bigint | null} fallback
 * @returns {bigint | null}
 */
const parseEnvBigInt = (raw, fallback) => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  try {
    return BigInt(raw);
  } catch (_err) {
    return fallback;
  }
};

/**
 * Resolve and validate safety margin configuration.
 * @param {object} [overrides]
 * @returns {object}
 */
const resolveSafetyMargins = (overrides = {}) => {
  const envDefaults = {
    cpuInstructionsMultiplier: parseEnvMultiplier(
      process.env.SOROBAN_SIM_CPU_MULTIPLIER,
      DEFAULT_SAFETY_MARGINS.cpuInstructionsMultiplier,
    ),
    resourceFeeMultiplier: parseEnvMultiplier(
      process.env.SOROBAN_SIM_RESOURCE_FEE_MULTIPLIER,
      DEFAULT_SAFETY_MARGINS.resourceFeeMultiplier,
    ),
    readBytesMultiplier: parseEnvMultiplier(
      process.env.SOROBAN_SIM_READ_BYTES_MULTIPLIER,
      DEFAULT_SAFETY_MARGINS.readBytesMultiplier,
    ),
    writeBytesMultiplier: parseEnvMultiplier(
      process.env.SOROBAN_SIM_WRITE_BYTES_MULTIPLIER,
      DEFAULT_SAFETY_MARGINS.writeBytesMultiplier,
    ),
    restoreFeeMultiplier: parseEnvMultiplier(
      process.env.SOROBAN_SIM_RESTORE_FEE_MULTIPLIER,
      DEFAULT_SAFETY_MARGINS.restoreFeeMultiplier,
    ),
    minResourceFeeFloorStroops: parseEnvBigInt(
      process.env.SOROBAN_SIM_MIN_RESOURCE_FEE_FLOOR,
      DEFAULT_SAFETY_MARGINS.minResourceFeeFloorStroops,
    ),
    maxResourceFeeCapStroops: parseEnvBigInt(
      process.env.SOROBAN_SIM_MAX_RESOURCE_FEE_CAP,
      DEFAULT_SAFETY_MARGINS.maxResourceFeeCapStroops,
    ),
  };

  const merged = { ...envDefaults, ...overrides };

  const multiplierFields = [
    'cpuInstructionsMultiplier',
    'resourceFeeMultiplier',
    'readBytesMultiplier',
    'writeBytesMultiplier',
    'restoreFeeMultiplier',
  ];

  for (const field of multiplierFields) {
    const val = merged[field];
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 1) {
      throw new SorobanSimulationConfigError(
        `Invalid ${field}: expected a finite number >= 1.0, received ${String(val)}`,
        { field, value: val },
      );
    }
  }

  const floor = toBigIntSafe(merged.minResourceFeeFloorStroops, 'minResourceFeeFloorStroops');
  if (floor < 0n) {
    throw new SorobanSimulationConfigError(
      'Invalid minResourceFeeFloorStroops: must be >= 0',
      { field: 'minResourceFeeFloorStroops', value: merged.minResourceFeeFloorStroops },
    );
  }
  merged.minResourceFeeFloorStroops = floor;

  if (merged.maxResourceFeeCapStroops !== null && merged.maxResourceFeeCapStroops !== undefined) {
    const cap = toBigIntSafe(merged.maxResourceFeeCapStroops, 'maxResourceFeeCapStroops');
    if (cap < floor) {
      throw new SorobanSimulationConfigError(
        'Invalid maxResourceFeeCapStroops: must be >= minResourceFeeFloorStroops',
        { field: 'maxResourceFeeCapStroops', value: merged.maxResourceFeeCapStroops },
      );
    }
    merged.maxResourceFeeCapStroops = cap;
  } else {
    merged.maxResourceFeeCapStroops = null;
  }

  return Object.freeze(merged);
};

/**
 * Convert string/number/bigint to BigInt safely.
 * @param {string | number | bigint} value
 * @param {string} [fieldName]
 * @returns {bigint}
 */
const toBigIntSafe = (value, fieldName = 'value') => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new SorobanSimulationConfigError(`Invalid integer for ${fieldName}: ${String(value)}`, {
        field: fieldName,
        value,
      });
    }
    return BigInt(value);
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  if (value && typeof value.toBigInt === 'function') {
    return value.toBigInt();
  }
  if (value && typeof value.toString === 'function' && /^-?\d+$/.test(value.toString())) {
    return BigInt(value.toString());
  }
  throw new SorobanSimulationConfigError(`Cannot convert ${fieldName} to BigInt: ${String(value)}`, {
    field: fieldName,
    value,
  });
};

/**
 * Scale a non-negative BigInt by a floating-point multiplier using ceiling rounding
 * with 10,000 bps (4 decimal places) precision to avoid floating-point drift.
 * @param {bigint} value
 * @param {number} multiplier
 * @returns {bigint}
 */
const scaleBigIntCeil = (value, multiplier) => {
  if (value <= 0n || multiplier === 1) return value;
  const scale = 10000n;
  const scaledFactor = BigInt(Math.round(multiplier * Number(scale)));
  return (value * scaledFactor + scale - 1n) / scale;
};

/**
 * Scale a non-negative uint32 resource counter by a multiplier using ceiling rounding,
 * clamped to UINT32_MAX.
 * @param {number} value
 * @param {number} multiplier
 * @returns {number}
 */
const scaleUint32Ceil = (value, multiplier) => {
  const num = Number(value || 0);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (multiplier === 1) return Math.min(UINT32_MAX, Math.ceil(num));
  const scaled = Number(scaleBigIntCeil(BigInt(Math.trunc(num)), multiplier));
  return Math.min(UINT32_MAX, scaled);
};

/**
 * Apply floor and optional cap to a resource fee in stroops.
 * @param {bigint} rawStroops
 * @param {number} multiplier
 * @param {bigint} floor
 * @param {bigint | null} cap
 * @returns {{ raw: string, buffered: string, multiplier: number, delta: string, capped: boolean }}
 */
const computeBufferedFee = (rawStroops, multiplier, floor = 0n, cap = null) => {
  let buffered = scaleBigIntCeil(rawStroops, multiplier);
  if (buffered < floor) {
    buffered = floor;
  }
  let capped = false;
  if (cap !== null && buffered > cap) {
    buffered = cap;
    capped = true;
  }
  return {
    raw: rawStroops.toString(),
    buffered: buffered.toString(),
    multiplier,
    delta: (buffered - rawStroops).toString(),
    capped,
  };
};

/**
 * Decode a SorobanTransactionData XDR (from base64 string, Buffer, or xdr instance).
 * Returns null if input is a plain JS object or empty.
 * @param {unknown} rawData
 * @returns {import('@stellar/stellar-sdk').xdr.SorobanTransactionData | null}
 */
const decodeTransactionDataXdr = (rawData) => {
  if (!rawData) return null;
  if (typeof rawData === 'object' && typeof rawData.toXDR === 'function' && typeof rawData.resources === 'function') {
    return rawData;
  }
  if (typeof rawData === 'string') {
    try {
      return xdr.SorobanTransactionData.fromXDR(rawData, 'base64');
    } catch (_err) {
      return null;
    }
  }
  if (Buffer.isBuffer(rawData)) {
    try {
      return xdr.SorobanTransactionData.fromXDR(rawData);
    } catch (_err) {
      return null;
    }
  }
  return null;
};

/**
 * Format an XDR LedgerKey or plain key representation into a stable, readable string.
 * @param {unknown} ledgerKey
 * @returns {string}
 */
const formatLedgerKey = (ledgerKey) => {
  if (!ledgerKey) return 'unknown';
  if (typeof ledgerKey === 'string') return ledgerKey;
  if (typeof ledgerKey.switch === 'function') {
    const typeName = ledgerKey.switch().name;
    try {
      if (typeName === 'account' && typeof ledgerKey.account === 'function') {
        const accountId = ledgerKey.account().accountId();
        return `account:${StrKey.encodeEd25519PublicKey(accountId.ed25519())}`;
      }
      if (typeName === 'contractData' && typeof ledgerKey.contractData === 'function') {
        const cd = ledgerKey.contractData();
        const contract = formatScAddress(cd.contract());
        const durability = cd.durability ? cd.durability().name : 'unknown';
        const keyXdr = cd.key ? cd.key().toXDR('base64') : '';
        return `contractData:${contract}:${durability}:${keyXdr}`;
      }
      if (typeName === 'contractCode' && typeof ledgerKey.contractCode === 'function') {
        const hash = ledgerKey.contractCode().hash();
        return `contractCode:${Buffer.from(hash).toString('hex')}`;
      }
      if (typeof ledgerKey.toXDR === 'function') {
        return `${typeName}:${ledgerKey.toXDR('base64')}`;
      }
    } catch (_err) {
      if (typeof ledgerKey.toXDR === 'function') {
        return `${typeName}:${ledgerKey.toXDR('base64')}`;
      }
    }
    return typeName;
  }
  if (typeof ledgerKey === 'object') {
    if (ledgerKey.type && ledgerKey.key) {
      return `${ledgerKey.type}:${ledgerKey.key}`;
    }
    return JSON.stringify(ledgerKey);
  }
  return String(ledgerKey);
};

/**
 * Format an XDR ScAddress or plain address representation.
 * @param {unknown} address
 * @returns {string}
 */
const formatScAddress = (address) => {
  if (!address) return 'unknown';
  if (typeof address === 'string') return address;
  if (typeof address.switch === 'function') {
    const kind = address.switch().name;
    try {
      if (kind === 'scAddressTypeAccount' && typeof address.accountId === 'function') {
        return StrKey.encodeEd25519PublicKey(address.accountId().ed25519());
      }
      if (kind === 'scAddressTypeContract' && typeof address.contractId === 'function') {
        return StrKey.encodeContract(address.contractId());
      }
    } catch (_err) {
      // Fallback to XDR below
    }
    if (typeof address.toXDR === 'function') {
      return address.toXDR('base64');
    }
  }
  if (typeof address === 'object' && address.address) {
    return String(address.address);
  }
  return String(address);
};

/**
 * Extract typed footprint keys from SorobanTransactionData (XDR or plain object).
 * @param {unknown} transactionData
 * @returns {{ readOnly: string[], readWrite: string[], total: number }}
 */
const extractFootprintKeys = (transactionData) => {
  const empty = { readOnly: [], readWrite: [], total: 0 };
  if (!transactionData) return empty;

  const decoded = decodeTransactionDataXdr(transactionData);
  if (decoded) {
    const footprint = decoded.resources().footprint();
    const readOnly = (footprint.readOnly() || []).map(formatLedgerKey);
    const readWrite = (footprint.readWrite() || []).map(formatLedgerKey);
    return {
      readOnly,
      readWrite,
      total: readOnly.length + readWrite.length,
    };
  }

  if (typeof transactionData === 'object') {
    const footprint =
      transactionData.resources?.footprint ||
      transactionData.footprint ||
      null;
    if (!footprint) return empty;
    const readOnly = Array.isArray(footprint.readOnly)
      ? footprint.readOnly.map(formatLedgerKey)
      : [];
    const readWrite = Array.isArray(footprint.readWrite)
      ? footprint.readWrite.map(formatLedgerKey)
      : [];
    return {
      readOnly,
      readWrite,
      total: readOnly.length + readWrite.length,
    };
  }

  return empty;
};

/**
 * Extract and optionally buffer restorePreamble diagnostics from a simulation response.
 * @param {object} simulationResponse
 * @param {object} [margins]
 * @returns {object | null}
 */
const extractRestorePreamble = (simulationResponse, margins = DEFAULT_SAFETY_MARGINS) => {
  const preamble = simulationResponse?.restorePreamble;
  if (!preamble) return null;

  const rawFee = toBigIntSafe(preamble.minResourceFee ?? '0', 'restorePreamble.minResourceFee');
  const feeInfo = computeBufferedFee(
    rawFee,
    margins.restoreFeeMultiplier,
    margins.minResourceFeeFloorStroops,
    margins.maxResourceFeeCapStroops,
  );
  const footprintKeys = extractFootprintKeys(preamble.transactionData);

  return {
    minResourceFee: feeInfo.raw,
    bufferedMinResourceFee: feeInfo.buffered,
    multiplier: feeInfo.multiplier,
    delta: feeInfo.delta,
    transactionData: preamble.transactionData ?? null,
    footprintKeys,
  };
};

/**
 * Summarize an ScVal or plain argument value without leaking raw binary bloat.
 * @param {unknown} arg
 * @returns {string}
 */
const summarizeArg = (arg) => {
  if (arg === null || arg === undefined) return 'null';
  if (typeof arg === 'string' || typeof arg === 'number' || typeof arg === 'boolean') {
    return String(arg);
  }
  if (typeof arg === 'bigint') return arg.toString();
  if (typeof arg.switch === 'function') {
    const kind = arg.switch().name;
    if (typeof arg.toXDR === 'function') {
      return `${kind}:${arg.toXDR('base64')}`;
    }
    return kind;
  }
  return JSON.stringify(arg);
};

/**
 * Normalize a SorobanAuthorizedInvocation (XDR or plain object) recursively.
 * @param {unknown} invocation
 * @returns {object | null}
 */
const normalizeInvocation = (invocation) => {
  if (!invocation) return null;

  // XDR SorobanAuthorizedInvocation
  if (typeof invocation.function === 'function') {
    const fn = invocation.function();
    const fnType = typeof fn.switch === 'function' ? fn.switch().name : 'unknown';
    let contractId = null;
    let functionName = null;
    let args = [];

    if (fnType === 'sorobanAuthorizedFunctionTypeContractFn' && typeof fn.contractFn === 'function') {
      const contractFn = fn.contractFn();
      contractId = formatScAddress(contractFn.contractAddress());
      functionName = contractFn.functionName().toString();
      args = (contractFn.args() || []).map(summarizeArg);
    } else if (fnType === 'sorobanAuthorizedFunctionTypeCreateContractHostFn') {
      functionName = 'createContract';
    } else if (fnType === 'sorobanAuthorizedFunctionTypeCreateContractV2HostFn') {
      functionName = 'createContractV2';
    }

    const subInvocations = (invocation.subInvocations?.() || [])
      .map(normalizeInvocation)
      .filter(Boolean);

    return {
      type: fnType,
      contractId,
      functionName,
      args,
      subInvocations,
    };
  }

  // Plain JS object representation
  if (typeof invocation === 'object') {
    return {
      type: invocation.type || 'contractFn',
      contractId: invocation.contractId ?? invocation.contractAddress ?? null,
      functionName: invocation.functionName ?? invocation.function ?? null,
      args: Array.isArray(invocation.args) ? invocation.args.map(summarizeArg) : [],
      subInvocations: Array.isArray(invocation.subInvocations)
        ? invocation.subInvocations.map(normalizeInvocation).filter(Boolean)
        : [],
    };
  }

  return null;
};

/**
 * Normalize a SorobanAuthorizationEntry (XDR base64, XDR instance, or plain object).
 * @param {unknown} entry
 * @returns {object}
 */
const normalizeAuthEntry = (entry) => {
  if (!entry) {
    return {
      credentialsType: 'unknown',
      address: null,
      nonce: null,
      signatureExpirationLedger: null,
      rootInvocation: null,
    };
  }

  let target = entry;
  if (typeof entry === 'string') {
    try {
      target = xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64');
    } catch (_err) {
      return {
        credentialsType: 'raw',
        address: null,
        nonce: null,
        signatureExpirationLedger: null,
        rootInvocation: null,
        raw: entry,
      };
    }
  }

  // XDR SorobanAuthorizationEntry
  if (typeof target.credentials === 'function' && typeof target.rootInvocation === 'function') {
    const creds = target.credentials();
    const credentialsType = typeof creds.switch === 'function' ? creds.switch().name : 'unknown';
    let address = null;
    let nonce = null;
    let signatureExpirationLedger = null;

    if (
      credentialsType === 'sorobanCredentialsAddress' &&
      typeof creds.address === 'function'
    ) {
      const addrCreds = creds.address();
      address = formatScAddress(addrCreds.address());
      nonce = addrCreds.nonce ? addrCreds.nonce().toString() : null;
      signatureExpirationLedger = addrCreds.signatureExpirationLedger
        ? Number(addrCreds.signatureExpirationLedger())
        : null;
    }

    return {
      credentialsType,
      address,
      nonce,
      signatureExpirationLedger,
      rootInvocation: normalizeInvocation(target.rootInvocation()),
    };
  }

  // Plain JS object representation
  return {
    credentialsType: target.credentialsType || target.credentials?.type || 'sourceAccount',
    address: target.address ?? target.credentials?.address ?? null,
    nonce: target.nonce !== undefined ? String(target.nonce) : (target.credentials?.nonce ?? null),
    signatureExpirationLedger:
      target.signatureExpirationLedger ?? target.credentials?.signatureExpirationLedger ?? null,
    rootInvocation: normalizeInvocation(target.rootInvocation),
  };
};

/**
 * Build a deterministic identity key for an auth entry so diffs match entries reliably.
 * @param {object} normalizedEntry
 * @returns {string}
 */
const authEntryKey = (normalizedEntry) => {
  const root = normalizedEntry.rootInvocation || {};
  return [
    normalizedEntry.credentialsType || 'unknown',
    normalizedEntry.address || 'source',
    root.contractId || 'host',
    root.functionName || 'unknown',
  ].join('|');
};

/**
 * Compute a structured diff between an expected/baseline auth tree and a simulated auth tree.
 * @param {Array<unknown>} expectedAuthEntries
 * @param {Array<unknown>} actualAuthEntries
 * @returns {{ hasDiff: boolean, added: object[], removed: object[], changed: object[], unchangedCount: number }}
 */
const diffAuthTrees = (expectedAuthEntries = [], actualAuthEntries = []) => {
  const expectedNormalized = (expectedAuthEntries || []).map(normalizeAuthEntry);
  const actualNormalized = (actualAuthEntries || []).map(normalizeAuthEntry);

  const expectedMap = new Map();
  for (const entry of expectedNormalized) {
    const key = authEntryKey(entry);
    if (!expectedMap.has(key)) expectedMap.set(key, []);
    expectedMap.get(key).push(entry);
  }

  const actualMap = new Map();
  for (const entry of actualNormalized) {
    const key = authEntryKey(entry);
    if (!actualMap.has(key)) actualMap.set(key, []);
    actualMap.get(key).push(entry);
  }

  const added = [];
  const removed = [];
  const changed = [];
  let unchangedCount = 0;

  const allKeys = new Set([...expectedMap.keys(), ...actualMap.keys()]);
  for (const key of allKeys) {
    const expList = expectedMap.get(key) || [];
    const actList = actualMap.get(key) || [];
    const commonLen = Math.min(expList.length, actList.length);

    for (let i = 0; i < commonLen; i += 1) {
      const exp = expList[i];
      const act = actList[i];
      if (JSON.stringify(exp) === JSON.stringify(act)) {
        unchangedCount += 1;
      } else {
        changed.push({ key, expected: exp, actual: act });
      }
    }

    for (let i = commonLen; i < actList.length; i += 1) {
      added.push({ key, entry: actList[i] });
    }
    for (let i = commonLen; i < expList.length; i += 1) {
      removed.push({ key, entry: expList[i] });
    }
  }

  return {
    hasDiff: added.length > 0 || removed.length > 0 || changed.length > 0,
    added,
    removed,
    changed,
    unchangedCount,
  };
};

/**
 * Extract auth entries from a Soroban simulation response (supports both
 * single `result.auth` and array `results[i].auth` shapes).
 * @param {object} simulationResponse
 * @returns {Array<unknown>}
 */
const extractRawAuthEntries = (simulationResponse) => {
  if (!simulationResponse) return [];
  const entries = [];
  if (Array.isArray(simulationResponse.result?.auth)) {
    entries.push(...simulationResponse.result.auth);
  }
  if (Array.isArray(simulationResponse.results)) {
    for (const res of simulationResponse.results) {
      if (Array.isArray(res?.auth)) {
        entries.push(...res.auth);
      }
    }
  }
  return entries;
};

/**
 * Apply configurable CPU, footprint I/O, and resource-fee safety margin multipliers
 * to a Soroban simulation response without mutating the caller's original object.
 *
 * @param {object} simulationResponse
 * @param {object} [marginOverrides]
 * @returns {{ simulation: object, resources: object, minResourceFee: object }}
 */
const applyResourceSafetyMargins = (simulationResponse, marginOverrides = {}) => {
  if (!simulationResponse || typeof simulationResponse !== 'object') {
    throw new SorobanSimulationError('Simulation response must be a non-null object.');
  }
  if (simulationResponse.error) {
    throw new SorobanSimulationError(
      `Soroban simulation failed: ${simulationResponse.error}`,
      { simulationResponse },
    );
  }

  const margins = resolveSafetyMargins(marginOverrides);
  const rawMinFee = toBigIntSafe(simulationResponse.minResourceFee ?? '0', 'minResourceFee');
  const minResourceFee = computeBufferedFee(
    rawMinFee,
    margins.resourceFeeMultiplier,
    margins.minResourceFeeFloorStroops,
    margins.maxResourceFeeCapStroops,
  );

  const cloned = {
    ...simulationResponse,
    minResourceFee: minResourceFee.buffered,
  };

  let resources = {
    instructions: { raw: 0, buffered: 0, multiplier: margins.cpuInstructionsMultiplier },
    readBytes: { raw: 0, buffered: 0, multiplier: margins.readBytesMultiplier },
    writeBytes: { raw: 0, buffered: 0, multiplier: margins.writeBytesMultiplier },
    resourceFee: minResourceFee,
  };

  // Buffer XDR SorobanTransactionData if present
  const decodedXdr = decodeTransactionDataXdr(simulationResponse.transactionData);
  if (decodedXdr) {
    // Re-decode from XDR bytes to avoid mutating caller's XDR instance
    const clonedXdr = xdr.SorobanTransactionData.fromXDR(decodedXdr.toXDR());
    const xdrRes = clonedXdr.resources();

    const rawInstructions = Number(xdrRes.instructions());
    const rawReadBytes = Number(xdrRes.readBytes());
    const rawWriteBytes = Number(xdrRes.writeBytes());
    const rawDataFee = toBigIntSafe(clonedXdr.resourceFee(), 'transactionData.resourceFee');

    const bufferedInstructions = scaleUint32Ceil(rawInstructions, margins.cpuInstructionsMultiplier);
    const bufferedReadBytes = scaleUint32Ceil(rawReadBytes, margins.readBytesMultiplier);
    const bufferedWriteBytes = scaleUint32Ceil(rawWriteBytes, margins.writeBytesMultiplier);
    const dataFeeInfo = computeBufferedFee(
      rawDataFee,
      margins.resourceFeeMultiplier,
      margins.minResourceFeeFloorStroops,
      margins.maxResourceFeeCapStroops,
    );

    xdrRes.instructions(bufferedInstructions);
    xdrRes.readBytes(bufferedReadBytes);
    xdrRes.writeBytes(bufferedWriteBytes);
    clonedXdr.resourceFee(xdr.Int64.fromString(dataFeeInfo.buffered));

    cloned.transactionData =
      typeof simulationResponse.transactionData === 'string'
        ? clonedXdr.toXDR('base64')
        : clonedXdr;

    resources = {
      instructions: {
        raw: rawInstructions,
        buffered: bufferedInstructions,
        multiplier: margins.cpuInstructionsMultiplier,
      },
      readBytes: {
        raw: rawReadBytes,
        buffered: bufferedReadBytes,
        multiplier: margins.readBytesMultiplier,
      },
      writeBytes: {
        raw: rawWriteBytes,
        buffered: bufferedWriteBytes,
        multiplier: margins.writeBytesMultiplier,
      },
      resourceFee: dataFeeInfo,
    };
  } else if (
    simulationResponse.transactionData &&
    typeof simulationResponse.transactionData === 'object'
  ) {
    // Plain JS object transactionData (e.g., from mocked RPC or builder)
    const td = simulationResponse.transactionData;
    const rawRes = td.resources || {};
    const rawInstructions = Number(rawRes.instructions || 0);
    const rawReadBytes = Number(rawRes.readBytes || 0);
    const rawWriteBytes = Number(rawRes.writeBytes || 0);
    const rawDataFee = toBigIntSafe(td.resourceFee ?? rawMinFee, 'transactionData.resourceFee');

    const bufferedInstructions = scaleUint32Ceil(rawInstructions, margins.cpuInstructionsMultiplier);
    const bufferedReadBytes = scaleUint32Ceil(rawReadBytes, margins.readBytesMultiplier);
    const bufferedWriteBytes = scaleUint32Ceil(rawWriteBytes, margins.writeBytesMultiplier);
    const dataFeeInfo = computeBufferedFee(
      rawDataFee,
      margins.resourceFeeMultiplier,
      margins.minResourceFeeFloorStroops,
      margins.maxResourceFeeCapStroops,
    );

    cloned.transactionData = {
      ...td,
      resourceFee: dataFeeInfo.buffered,
      resources: {
        ...rawRes,
        instructions: bufferedInstructions,
        readBytes: bufferedReadBytes,
        writeBytes: bufferedWriteBytes,
      },
    };

    resources = {
      instructions: {
        raw: rawInstructions,
        buffered: bufferedInstructions,
        multiplier: margins.cpuInstructionsMultiplier,
      },
      readBytes: {
        raw: rawReadBytes,
        buffered: bufferedReadBytes,
        multiplier: margins.readBytesMultiplier,
      },
      writeBytes: {
        raw: rawWriteBytes,
        buffered: bufferedWriteBytes,
        multiplier: margins.writeBytesMultiplier,
      },
      resourceFee: dataFeeInfo,
    };
  }

  // Buffer restorePreamble if present
  if (simulationResponse.restorePreamble) {
    const restoreDiag = extractRestorePreamble(simulationResponse, margins);
    cloned.restorePreamble = {
      ...simulationResponse.restorePreamble,
      minResourceFee: restoreDiag.bufferedMinResourceFee,
    };
  }

  return {
    simulation: cloned,
    resources,
    minResourceFee,
  };
};

/**
 * Build typed simulation diagnostics (minResourceFee, footprintKeys, restorePreamble,
 * resources, authTree, authDiff, latestLedger, eventsCount).
 *
 * @param {object} simulationResponse
 * @param {object} [options]
 * @returns {object}
 */
const extractSimulationDiagnostics = (simulationResponse, options = {}) => {
  const margins = resolveSafetyMargins(options.safetyMargins || options);
  const { simulation, resources, minResourceFee } = applyResourceSafetyMargins(
    simulationResponse,
    margins,
  );

  const footprintKeys = extractFootprintKeys(simulationResponse.transactionData);
  const restorePreamble = extractRestorePreamble(simulationResponse, margins);
  const rawAuthEntries = extractRawAuthEntries(simulationResponse);
  const authTree = rawAuthEntries.map(normalizeAuthEntry);
  const authDiff = options.expectedAuth
    ? diffAuthTrees(options.expectedAuth, rawAuthEntries)
    : null;

  return {
    minResourceFee,
    footprintKeys,
    restorePreamble,
    resources,
    authTree,
    authDiff,
    latestLedger: simulationResponse.latestLedger ?? null,
    eventsCount: Array.isArray(simulationResponse.events) ? simulationResponse.events.length : 0,
    bufferedSimulation: simulation,
  };
};

class SorobanSimulator {
  /**
   * @param {object} options
   * @param {object} options.rpcClient - Soroban RPC client with `simulateTransaction(tx)`
   * @param {object} [options.safetyMargins] - Configurable safety margin multipliers
   * @param {object} [options.logger] - Structured logger (defaults to app logger)
   */
  constructor(options = {}) {
    if (!options.rpcClient || typeof options.rpcClient.simulateTransaction !== 'function') {
      throw new SorobanSimulationConfigError(
        'SorobanSimulator requires an rpcClient with a simulateTransaction(tx) method.',
      );
    }
    this.rpcClient = options.rpcClient;
    this.safetyMargins = resolveSafetyMargins(options.safetyMargins);
    this.log = options.logger || logger;
  }

  /**
   * Simulate a Soroban transaction, apply resource safety margins, inspect auth trees,
   * log structured auth-tree diffs, and return typed diagnostics.
   *
   * @param {unknown} transaction
   * @param {object} [options]
   * @param {Array<unknown>} [options.expectedAuth] - Baseline auth entries to diff against
   * @param {object} [options.safetyMargins] - Per-call safety margin overrides
   * @param {string} [options.operationLabel] - Optional label for structured logs
   * @returns {Promise<{ simulation: object, diagnostics: object }>}
   */
  async simulate(transaction, options = {}) {
    const effectiveMargins = options.safetyMargins
      ? resolveSafetyMargins({ ...this.safetyMargins, ...options.safetyMargins })
      : this.safetyMargins;

    const rawResponse = await this.rpcClient.simulateTransaction(transaction);

    if (!rawResponse || rawResponse.error) {
      const errorMsg = rawResponse?.error || 'Empty simulation response from Soroban RPC.';
      this.log.error('soroban.simulation.failed', {
        operationLabel: options.operationLabel || null,
        error: errorMsg,
        latestLedger: rawResponse?.latestLedger ?? null,
      });
      throw new SorobanSimulationError(`Soroban simulation failed: ${errorMsg}`, {
        simulationResponse: rawResponse,
      });
    }

    const diagnostics = extractSimulationDiagnostics(rawResponse, {
      safetyMargins: effectiveMargins,
      expectedAuth: options.expectedAuth,
    });

    const { bufferedSimulation, ...typedDiagnostics } = diagnostics;

    if (typedDiagnostics.authDiff) {
      if (typedDiagnostics.authDiff.hasDiff) {
        this.log.warn('soroban.simulation.auth_tree_diff', {
          operationLabel: options.operationLabel || null,
          latestLedger: typedDiagnostics.latestLedger,
          addedCount: typedDiagnostics.authDiff.added.length,
          removedCount: typedDiagnostics.authDiff.removed.length,
          changedCount: typedDiagnostics.authDiff.changed.length,
          unchangedCount: typedDiagnostics.authDiff.unchangedCount,
          diff: typedDiagnostics.authDiff,
        });
      } else {
        this.log.debug('soroban.simulation.auth_tree_matched', {
          operationLabel: options.operationLabel || null,
          latestLedger: typedDiagnostics.latestLedger,
          unchangedCount: typedDiagnostics.authDiff.unchangedCount,
        });
      }
    }

    if (typedDiagnostics.restorePreamble) {
      this.log.info('soroban.simulation.restore_preamble_detected', {
        operationLabel: options.operationLabel || null,
        latestLedger: typedDiagnostics.latestLedger,
        restoreMinResourceFee: typedDiagnostics.restorePreamble.minResourceFee,
        restoreBufferedMinResourceFee: typedDiagnostics.restorePreamble.bufferedMinResourceFee,
        restoreFootprintCount: typedDiagnostics.restorePreamble.footprintKeys.total,
      });
    }

    return {
      simulation: bufferedSimulation,
      diagnostics: typedDiagnostics,
    };
  }
}

const createSorobanSimulator = (options) => new SorobanSimulator(options);

module.exports = {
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
};
