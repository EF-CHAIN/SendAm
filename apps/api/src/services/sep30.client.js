const axios = require('axios');
const {
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  xdr,
} = require('@stellar/stellar-sdk');

const DEFAULT_SERVER_TIMEOUT_MS = 10000;

class Sep30RecoveryError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'Sep30RecoveryError';
    this.details = details;
  }
}

const createTimeoutError = (serverId, timeoutMs) => {
  const err = new Error(`SEP-30 recovery server "${serverId}" timed out after ${timeoutMs}ms`);
  err.code = 'SERVER_TIMEOUT';
  err.isTimeout = true;
  return err;
};

/**
 * Races an async server call against a per-server deadline, clearing the timer
 * immediately upon settlement so no timer handle leaks.
 */
const withServerTimeout = (promise, timeoutMs, serverId) => {
  const limit = Number(timeoutMs);
  if (!Number.isFinite(limit) || limit <= 0) return promise;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(createTimeoutError(serverId, limit));
    }, limit);
    if (typeof timer.unref === 'function') timer.unref();

    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
};

const classifyServerFailure = (err) => {
  const statusCode = err?.response?.status ?? err?.statusCode ?? null;
  const code = err?.code || null;

  if (err?.isTimeout || code === 'SERVER_TIMEOUT' || code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timed?\s*out/i.test(String(err?.message || ''))) {
    return { category: 'timeout', statusCode, code: code || 'SERVER_TIMEOUT' };
  }
  if (typeof statusCode === 'number' && statusCode >= 500) {
    return { category: 'http_5xx', statusCode, code: code || `HTTP_${statusCode}` };
  }
  if (typeof statusCode === 'number' && statusCode >= 400) {
    return { category: 'http_4xx', statusCode, code: code || `HTTP_${statusCode}` };
  }
  if (code === 'INVALID_SIGNATURE') {
    return { category: 'invalid_signature', statusCode: null, code };
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || /unreachable|econnrefused|network/i.test(String(err?.message || ''))) {
    return { category: 'network_error', statusCode: null, code: code || 'NETWORK_ERROR' };
  }
  return { category: 'server_error', statusCode, code: code || 'SERVER_ERROR' };
};

const assertValidAddress = (address) => {
  if (typeof address !== 'string' || !StrKey.isValidEd25519PublicKey(address)) {
    throw new Sep30RecoveryError(`Invalid Stellar public key: ${address}`);
  }
};

const assertValidIdentities = (identities) => {
  if (!Array.isArray(identities) || identities.length === 0) {
    throw new Sep30RecoveryError('SEP-30 registration requires at least one recovery identity.');
  }
  for (const identity of identities) {
    if (!identity || typeof identity !== 'object') {
      throw new Sep30RecoveryError('Each recovery identity must be an object.');
    }
    if (!Array.isArray(identity.auth_methods) || identity.auth_methods.length === 0) {
      throw new Sep30RecoveryError('Each recovery identity must include at least one auth_method.');
    }
    for (const method of identity.auth_methods) {
      if (!method || typeof method.type !== 'string' || !method.type.trim() || typeof method.value !== 'string' || !method.value.trim()) {
        throw new Sep30RecoveryError('Each auth_method requires non-empty string type and value.');
      }
    }
  }
};

/**
 * SEP-30 Recovery Signer HTTP client for registering recovery identities
 * and requesting recovery signatures for a Stellar account.
 */
class Sep30Client {
  /**
   * @param {object} options
   * @param {string} options.serverUrl - Base URL of the SEP-30 recovery server
   * @param {object} [options.httpClient] - Axios-compatible HTTP client
   * @param {number} [options.timeoutMs=10000]
   */
  constructor({ serverUrl, httpClient = axios, timeoutMs = DEFAULT_SERVER_TIMEOUT_MS } = {}) {
    if (typeof serverUrl !== 'string' || !serverUrl.trim()) {
      throw new Sep30RecoveryError('Sep30Client requires a non-empty serverUrl.');
    }
    this.serverUrl = serverUrl.trim().replace(/\/+$/, '');
    this.httpClient = httpClient;
    this.timeoutMs = timeoutMs;
  }

  _headers(authToken) {
    if (typeof authToken !== 'string' || !authToken.trim()) {
      throw new Sep30RecoveryError('SEP-30 request requires a non-empty bearer authToken.');
    }
    return {
      Authorization: `Bearer ${authToken.trim()}`,
      'Content-Type': 'application/json',
    };
  }

  async registerAccount(address, identities, authToken) {
    assertValidAddress(address);
    assertValidIdentities(identities);
    const res = await this.httpClient.post(
      `${this.serverUrl}/accounts/${encodeURIComponent(address)}`,
      { identities },
      { headers: this._headers(authToken), timeout: this.timeoutMs },
    );
    return res.data;
  }

  async updateAccount(address, identities, authToken) {
    assertValidAddress(address);
    assertValidIdentities(identities);
    const res = await this.httpClient.put(
      `${this.serverUrl}/accounts/${encodeURIComponent(address)}`,
      { identities },
      { headers: this._headers(authToken), timeout: this.timeoutMs },
    );
    return res.data;
  }

  async getAccount(address, authToken) {
    assertValidAddress(address);
    const res = await this.httpClient.get(
      `${this.serverUrl}/accounts/${encodeURIComponent(address)}`,
      { headers: this._headers(authToken), timeout: this.timeoutMs },
    );
    return res.data;
  }

  async deleteAccount(address, authToken) {
    assertValidAddress(address);
    const res = await this.httpClient.delete(
      `${this.serverUrl}/accounts/${encodeURIComponent(address)}`,
      { headers: this._headers(authToken), timeout: this.timeoutMs },
    );
    return res.data;
  }

  async checkHealth({ address = null, authToken = null, timeoutMs = this.timeoutMs } = {}) {
    if (address && authToken) {
      return this.getAccount(address, authToken);
    }
    const res = await this.httpClient.get(`${this.serverUrl}/health`, { timeout: timeoutMs });
    return res.data;
  }

  async signTransaction(address, signingAddress, transactionXdr, authToken, { timeoutMs = this.timeoutMs } = {}) {
    assertValidAddress(address);
    assertValidAddress(signingAddress);
    if (typeof transactionXdr !== 'string' || !transactionXdr.trim()) {
      throw new Sep30RecoveryError('transactionXdr must be a non-empty base64 XDR string.');
    }
    const res = await this.httpClient.post(
      `${this.serverUrl}/accounts/${encodeURIComponent(address)}/sign/${encodeURIComponent(signingAddress)}`,
      { transaction: transactionXdr },
      { headers: this._headers(authToken), timeout: timeoutMs },
    );
    if (!res.data || typeof res.data.signature !== 'string') {
      throw new Sep30RecoveryError('SEP-30 server did not return a valid signature.');
    }
    return res.data;
  }
}

/**
 * Coordinates multi-party threshold recovery across multiple SEP-30 recovery servers
 * with per-server timeouts, multi-region quorum health checks, and structured
 * partial-failure failover diagnostics (#1378).
 */
class Sep30RecoveryCoordinator {
  /**
   * @param {object} options
   * @param {Array<{ id?: string, region?: string, client: Sep30Client, signingAddress?: string, timeoutMs?: number }>} options.servers
   * @param {number} [options.threshold=2]
   * @param {string} [options.networkPassphrase]
   * @param {number} [options.perServerTimeoutMs]
   */
  constructor({
    servers = [],
    threshold = 2,
    networkPassphrase = Networks.TESTNET,
    perServerTimeoutMs = null,
  } = {}) {
    if (!Array.isArray(servers) || servers.length === 0) {
      throw new Sep30RecoveryError('Sep30RecoveryCoordinator requires at least one recovery server.');
    }
    this.servers = servers.map((s, idx) => ({
      id: s.id || `recovery-server-${idx + 1}`,
      region: s.region || 'default',
      client: s.client,
      signingAddress: s.signingAddress || null,
      timeoutMs: s.timeoutMs ?? null,
    }));
    this.threshold = Math.max(1, Number(threshold) || 1);
    this.networkPassphrase = networkPassphrase;
    this.perServerTimeoutMs = perServerTimeoutMs;
  }

  _resolveTimeoutMs(server, overrideTimeoutMs) {
    const candidate = overrideTimeoutMs ?? server.timeoutMs ?? this.perServerTimeoutMs ?? server.client?.timeoutMs ?? DEFAULT_SERVER_TIMEOUT_MS;
    return Math.max(1, Number(candidate) || DEFAULT_SERVER_TIMEOUT_MS);
  }

  /**
   * Checks quorum health across all configured multi-region SEP-30 servers
   * concurrently, enforcing per-server timeouts.
   */
  async checkQuorumHealth({
    address = null,
    authTokens = {},
    perServerTimeoutMs = null,
    requiredThreshold = this.threshold,
  } = {}) {
    const serverChecks = await Promise.all(this.servers.map(async (server) => {
      const startedAt = Date.now();
      const timeoutMs = this._resolveTimeoutMs(server, perServerTimeoutMs);
      try {
        const token = authTokens[server.id] || null;
        await withServerTimeout(
          server.client.checkHealth({ address, authToken: token, timeoutMs }),
          timeoutMs,
          server.id,
        );
        return {
          serverId: server.id,
          region: server.region,
          healthy: true,
          latencyMs: Date.now() - startedAt,
          category: null,
          statusCode: 200,
          error: null,
        };
      } catch (err) {
        const classified = classifyServerFailure(err);
        return {
          serverId: server.id,
          region: server.region,
          healthy: false,
          latencyMs: Date.now() - startedAt,
          category: classified.category,
          statusCode: classified.statusCode,
          code: classified.code,
          error: err && err.message ? err.message : String(err),
        };
      }
    }));

    const healthyServers = serverChecks.filter((s) => s.healthy);
    const unhealthyServers = serverChecks.filter((s) => !s.healthy);
    const quorumMet = healthyServers.length >= requiredThreshold;

    return {
      healthy: quorumMet,
      quorumMet,
      degraded: quorumMet && unhealthyServers.length > 0,
      threshold: requiredThreshold,
      totalServers: this.servers.length,
      healthyCount: healthyServers.length,
      unhealthyCount: unhealthyServers.length,
      regionsHealthy: [...new Set(healthyServers.map((s) => s.region))],
      servers: serverChecks,
    };
  }

  /**
   * Registers recovery identities across configured SEP-30 recovery servers.
   * Isolates per-server failures and succeeds if at least `threshold` servers register.
   */
  async registerRecovery({
    address,
    identities,
    authTokens = {},
    perServerTimeoutMs = null,
  }) {
    assertValidAddress(address);
    assertValidIdentities(identities);

    const signers = [];
    const failures = [];

    for (const server of this.servers) {
      const startedAt = Date.now();
      const timeoutMs = this._resolveTimeoutMs(server, perServerTimeoutMs);
      const token = authTokens[server.id];
      try {
        const result = await withServerTimeout(
          server.client.registerAccount(address, identities, token),
          timeoutMs,
          server.id,
        );
        const primarySigner = Array.isArray(result.signers) && result.signers[0] ? result.signers[0].key : null;
        if (primarySigner) {
          server.signingAddress = primarySigner;
          signers.push({ serverId: server.id, region: server.region, key: primarySigner });
        } else {
          failures.push({
            serverId: server.id,
            region: server.region,
            category: 'server_error',
            code: 'MISSING_SIGNER_KEY',
            statusCode: null,
            durationMs: Date.now() - startedAt,
            error: 'SEP-30 registration response contained no signer key',
          });
        }
      } catch (err) {
        const classified = classifyServerFailure(err);
        failures.push({
          serverId: server.id,
          region: server.region,
          category: classified.category,
          code: classified.code,
          statusCode: classified.statusCode,
          durationMs: Date.now() - startedAt,
          error: err && err.message ? err.message : String(err),
        });
      }
    }

    if (signers.length < this.threshold) {
      throw new Sep30RecoveryError(
        `Registered only ${signers.length} recovery signer(s), fewer than required threshold ${this.threshold}.`,
        { signers, threshold: this.threshold, failures },
      );
    }

    return {
      address,
      signers,
      threshold: this.threshold,
      partialFailure: failures.length > 0,
      failures,
    };
  }

  /**
   * Collects threshold signatures from recovery servers with per-server timeout
   * enforcement, cryptographic verification, clean failover across healthy
   * signers, and structured partial-failure diagnostics.
   */
  async recoverAccount({
    address,
    transactionXdr,
    authTokens = {},
    requiredThreshold = this.threshold,
    perServerTimeoutMs = null,
  }) {
    assertValidAddress(address);
    const tx = TransactionBuilder.fromXDR(transactionXdr, this.networkPassphrase);
    const txHash = tx.hash();
    const signersUsed = [];
    const serversUsed = [];
    const errors = [];
    const serverResults = [];

    for (const server of this.servers) {
      if (signersUsed.length >= requiredThreshold) break;

      const startedAt = Date.now();
      const timeoutMs = this._resolveTimeoutMs(server, perServerTimeoutMs);
      const token = authTokens[server.id];
      if (!token) {
        const diag = {
          serverId: server.id,
          region: server.region,
          ok: false,
          category: 'missing_config',
          code: 'MISSING_AUTH_TOKEN',
          statusCode: null,
          durationMs: Date.now() - startedAt,
          error: 'Missing recovery auth token',
        };
        errors.push(diag);
        serverResults.push(diag);
        continue;
      }

      if (!server.signingAddress) {
        const diag = {
          serverId: server.id,
          region: server.region,
          ok: false,
          category: 'missing_config',
          code: 'MISSING_SIGNING_ADDRESS',
          statusCode: null,
          durationMs: Date.now() - startedAt,
          error: 'Missing signingAddress for recovery server',
        };
        errors.push(diag);
        serverResults.push(diag);
        continue;
      }

      try {
        const { signature } = await withServerTimeout(
          server.client.signTransaction(
            address,
            server.signingAddress,
            transactionXdr,
            token,
            { timeoutMs },
          ),
          timeoutMs,
          server.id,
        );
        const sigBytes = Buffer.from(signature, 'base64');
        const signerKeypair = Keypair.fromPublicKey(server.signingAddress);
        if (!signerKeypair.verify(txHash, sigBytes)) {
          const badSigErr = new Error(`Signature returned by "${server.id}" failed Ed25519 verification.`);
          badSigErr.code = 'INVALID_SIGNATURE';
          throw badSigErr;
        }
        const hint = signerKeypair.signatureHint();
        const decoratedSig = new xdr.DecoratedSignature({
          hint,
          signature: sigBytes,
        });
        tx.signatures.push(decoratedSig);
        signersUsed.push(server.signingAddress);
        serversUsed.push({ serverId: server.id, region: server.region, signingAddress: server.signingAddress });
        serverResults.push({
          serverId: server.id,
          region: server.region,
          ok: true,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        const classified = classifyServerFailure(err);
        const diag = {
          serverId: server.id,
          region: server.region,
          ok: false,
          category: classified.category,
          code: classified.code,
          statusCode: classified.statusCode,
          durationMs: Date.now() - startedAt,
          error: err && err.message ? err.message : String(err),
        };
        errors.push(diag);
        serverResults.push(diag);
      }
    }

    if (signersUsed.length < requiredThreshold) {
      throw new Sep30RecoveryError(
        `Insufficient recovery signatures: collected ${signersUsed.length}, required ${requiredThreshold}.`,
        {
          signaturesCollected: signersUsed.length,
          threshold: requiredThreshold,
          serversAttempted: serverResults.length,
          serversSucceeded: signersUsed.length,
          errors,
          failures: errors,
          serverResults,
        },
      );
    }

    return {
      transactionXdr: tx.toXDR(),
      signaturesCollected: signersUsed.length,
      threshold: requiredThreshold,
      signersUsed,
      serversUsed,
      partialFailure: errors.length > 0,
      failures: errors,
      serverResults,
    };
  }
}

module.exports = {
  DEFAULT_SERVER_TIMEOUT_MS,
  Sep30Client,
  Sep30RecoveryCoordinator,
  Sep30RecoveryError,
  withServerTimeout,
  classifyServerFailure,
};
