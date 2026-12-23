'use strict';

const crypto = require('crypto');
const { isContractStrkey } = require('../config/soroban');
const logger = require('../utils/logger');

const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_RP_ID = process.env.WEBAUTHN_RP_ID || 'sendam.me';
const DEFAULT_ORIGIN = process.env.WEBAUTHN_ORIGIN || 'https://sendam.me';

// NIST P-256 (secp256r1) SPKI prefix for uncompressed 65-byte point (0x04 || X || Y)
const SECP256R1_SPKI_HEADER_HEX = '3059301306072a8648ce3d020106082a8648ce3d030107034200';

// NIST P-256 domain parameters (FIPS 186-4) used for strict point validation
// and CAP-0051 low-S normalization. Stellar's secp256r1_verify host function
// expects the 64-byte compact form r || s with s <= n/2.
const P256 = Object.freeze({
  p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
  a: 0xffffffff00000001000000000000000000000000fffffffffffffffffffffffcn,
  b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
  n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
});
const P256_HALF_N = P256.n >> 1n;
const MAX_DER_SIGNATURE_LENGTH = 72; // 2-byte seq + 2x (2-byte int + 33-byte value)

const bytesToBigInt = (buf) => BigInt(`0x${Buffer.from(buf).toString('hex') || '0'}`);
const bigIntTo32 = (value) => Buffer.from(value.toString(16).padStart(64, '0'), 'hex');

const assertInField = (value, label) => {
  if (value <= 0n || value >= P256.n) {
    throw new PasskeyError(`${label} is out of range for secp256r1`, 'INVALID_SIGNATURE_ENCODING');
  }
};

/**
 * Canonical low-S normalization: ECDSA (r, s) and (r, n - s) are both valid,
 * but CAP-0051 / Stellar secp256r1_verify rejects the malleable high-S form.
 */
function normalizeLowS(s) {
  assertInField(s, 'signature s');
  return s > P256_HALF_N ? P256.n - s : s;
}

/** True when s is already in the canonical lower half of the curve order. */
function isLowS(s) {
  const value = typeof s === 'bigint' ? s : bytesToBigInt(s);
  return value > 0n && value <= P256_HALF_N;
}

/**
 * Strict ASN.1 DER reader for an ECDSA-Sig-Value:
 *   SEQUENCE { r INTEGER, s INTEGER }
 * Rejects indefinite/non-minimal lengths, negative or zero integers,
 * out-of-range scalars, and trailing bytes.
 */
function parseDerEcdsaSignature(der) {
  const buf = Buffer.isBuffer(der) ? der : toBuffer(der, 'signature');
  if (buf.length < 8 || buf.length > MAX_DER_SIGNATURE_LENGTH) {
    throw new PasskeyError(`Malformed DER signature length: ${buf.length} bytes`, 'INVALID_SIGNATURE_ENCODING');
  }
  if (buf[0] !== 0x30) {
    throw new PasskeyError('Malformed DER signature: expected SEQUENCE tag', 'INVALID_SIGNATURE_ENCODING');
  }

  let offset = 1;
  const readLength = () => {
    if (offset >= buf.length) throw new PasskeyError('Malformed DER length: truncated', 'INVALID_SIGNATURE_ENCODING');
    const first = buf[offset];
    offset += 1;
    if (first < 0x80) return first;
    if (first === 0x80) throw new PasskeyError('Malformed DER length: indefinite length is not allowed', 'INVALID_SIGNATURE_ENCODING');
    const byteCount = first & 0x7f;
    if (byteCount > 2 || offset + byteCount > buf.length) {
      throw new PasskeyError('Malformed DER length: unsupported or truncated', 'INVALID_SIGNATURE_ENCODING');
    }
    let length = 0;
    for (let i = 0; i < byteCount; i += 1) {
      length = (length << 8) | buf[offset];
      offset += 1;
    }
    // DER requires the shortest possible length encoding.
    if (length < 0x80 || (byteCount === 2 && length < 0x100)) {
      throw new PasskeyError('Malformed DER length: non-minimal encoding', 'INVALID_SIGNATURE_ENCODING');
    }
    return length;
  };

  const sequenceLength = readLength();
  if (offset + sequenceLength !== buf.length) {
    throw new PasskeyError('Malformed DER signature: length does not match payload', 'INVALID_SIGNATURE_ENCODING');
  }

  const readInteger = (label) => {
    if (offset >= buf.length || buf[offset] !== 0x02) {
      throw new PasskeyError(`Malformed DER signature: expected INTEGER for ${label}`, 'INVALID_SIGNATURE_ENCODING');
    }
    offset += 1;
    const length = readLength();
    if (length < 1 || length > 33 || offset + length > buf.length) {
      throw new PasskeyError(`Malformed DER signature: invalid ${label} length`, 'INVALID_SIGNATURE_ENCODING');
    }
    const valueBytes = buf.subarray(offset, offset + length);
    offset += length;
    if (valueBytes[0] & 0x80) {
      throw new PasskeyError(`Malformed DER signature: ${label} is negative`, 'INVALID_SIGNATURE_ENCODING');
    }
    // Minimal encoding: a leading 0x00 is only allowed to clear the sign bit.
    if (length > 1 && valueBytes[0] === 0x00 && !(valueBytes[1] & 0x80)) {
      throw new PasskeyError(`Malformed DER signature: ${label} has redundant leading zero`, 'INVALID_SIGNATURE_ENCODING');
    }
    const value = bytesToBigInt(valueBytes);
    assertInField(value, `signature ${label}`);
    return value;
  };

  const r = readInteger('r');
  const s = readInteger('s');
  if (offset !== buf.length) {
    throw new PasskeyError('Malformed DER signature: trailing bytes', 'INVALID_SIGNATURE_ENCODING');
  }
  return { r, s };
}

/**
 * Parse DER or 64-byte IEEE P1363 (r || s) and return the canonical 64-byte
 * compact low-S form required on-chain.
 */
function normalizeSignature(signature) {
  const buf = Buffer.isBuffer(signature) ? signature : toBuffer(signature, 'signature');
  let r;
  let s;
  if (buf.length === 64) {
    r = bytesToBigInt(buf.subarray(0, 32));
    s = bytesToBigInt(buf.subarray(32));
    assertInField(r, 'signature r');
    assertInField(s, 'signature s');
  } else if (buf[0] === 0x30) {
    ({ r, s } = parseDerEcdsaSignature(buf));
  } else {
    throw new PasskeyError('Unsupported signature encoding', 'INVALID_SIGNATURE_ENCODING');
  }
  return Buffer.concat([bigIntTo32(r), bigIntTo32(normalizeLowS(s))]);
}

/** Check that a 65-byte uncompressed point (0x04 || X || Y) lies on P-256. */
function validateP256Point(point) {
  const buf = Buffer.isBuffer(point) ? point : toBuffer(point, 'publicKey');
  if (buf.length !== 65 || buf[0] !== 0x04) {
    throw new PasskeyError('Expected a 65-byte uncompressed secp256r1 point', 'INVALID_PUBLIC_KEY');
  }
  const x = bytesToBigInt(buf.subarray(1, 33));
  const y = bytesToBigInt(buf.subarray(33, 65));
  if (x >= P256.p || y >= P256.p) {
    throw new PasskeyError('Invalid secp256r1 public key: coordinate out of field range', 'INVALID_PUBLIC_KEY');
  }
  const lhs = (y * y) % P256.p;
  const rhs = (((x * x) % P256.p) * x + P256.a * x + P256.b) % P256.p;
  if (lhs !== rhs) {
    throw new PasskeyError('Invalid secp256r1 public key: point is not on the curve', 'INVALID_PUBLIC_KEY');
  }
  return buf;
}

/** Minimal CBOR decoder for a COSE_Key map (integer keys to ints/byte strings). */
function decodeCoseKeyMap(input) {
  let buf;
  if (Buffer.isBuffer(input)) buf = input;
  else if (input instanceof Uint8Array) buf = Buffer.from(input);
  else if (typeof input === 'string') buf = toBuffer(input, 'coseKey');
  else throw new PasskeyError('Expected COSE key bytes or a decoded map', 'INVALID_COSE_KEY');

  let pos = 0;
  const readHead = () => {
    if (pos >= buf.length) throw new PasskeyError('Malformed COSE key: truncated CBOR', 'INVALID_COSE_KEY');
    const initial = buf[pos];
    pos += 1;
    const major = initial >> 5;
    const ai = initial & 0x1f;
    let value;
    if (ai < 24) value = ai;
    else if (ai === 24) {
      if (pos + 1 > buf.length) throw new PasskeyError('Malformed COSE key: truncated CBOR', 'INVALID_COSE_KEY');
      value = buf[pos]; pos += 1;
      if (value < 24) throw new PasskeyError('Malformed COSE key: non-minimal CBOR length', 'INVALID_COSE_KEY');
    } else if (ai === 25) {
      if (pos + 2 > buf.length) throw new PasskeyError('Malformed COSE key: truncated CBOR', 'INVALID_COSE_KEY');
      value = buf.readUInt16BE(pos); pos += 2;
      if (value < 0x100) throw new PasskeyError('Malformed COSE key: non-minimal CBOR length', 'INVALID_COSE_KEY');
    } else {
      throw new PasskeyError('Malformed COSE key: unsupported CBOR length', 'INVALID_COSE_KEY');
    }
    return { major, value };
  };

  const { major, value: mapLength } = readHead();
  if (major !== 5) throw new PasskeyError('Malformed COSE key: expected CBOR map', 'INVALID_COSE_KEY');
  const map = new Map();
  for (let i = 0; i < mapLength; i += 1) {
    const keyHead = readHead();
    if (keyHead.major !== 0 && keyHead.major !== 1) {
      throw new PasskeyError('Malformed COSE key: keys must be integers', 'INVALID_COSE_KEY');
    }
    const key = keyHead.major === 0 ? keyHead.value : -1 - keyHead.value;
    const valHead = readHead();
    if (valHead.major === 0) map.set(key, valHead.value);
    else if (valHead.major === 1) map.set(key, -1 - valHead.value);
    else if (valHead.major === 2) {
      if (pos + valHead.value > buf.length) {
        throw new PasskeyError('Malformed COSE key: truncated byte string', 'INVALID_COSE_KEY');
      }
      map.set(key, Buffer.from(buf.subarray(pos, pos + valHead.value)));
      pos += valHead.value;
    } else {
      throw new PasskeyError('Malformed COSE key: unsupported CBOR value type', 'INVALID_COSE_KEY');
    }
  }
  if (pos !== buf.length) throw new PasskeyError('Malformed COSE key: trailing bytes', 'INVALID_COSE_KEY');
  return map;
}

/**
 * Extract a validated 65-byte uncompressed P-256 public key (0x04 || X || Y)
 * from a WebAuthn COSE_Key (ES256 / EC2 / P-256), as returned by
 * `credential.response.getPublicKey()`.
 */
function extractCosePublicKey(coseKey) {
  const map = coseKey instanceof Map
    ? coseKey
    : (Buffer.isBuffer(coseKey) || coseKey instanceof Uint8Array || typeof coseKey === 'string')
      ? decodeCoseKeyMap(coseKey)
      : coseKey && typeof coseKey === 'object'
        ? new Map(Object.entries(coseKey).map(([k, v]) => [Number(k), v]))
        : null;
  if (!map) throw new PasskeyError('Invalid COSE key', 'INVALID_COSE_KEY');

  const kty = map.get(1);
  const alg = map.get(3);
  const crv = map.get(-1);
  const x = map.get(-2);
  const y = map.get(-3);
  if (kty !== 2) throw new PasskeyError('Unsupported COSE key type: expected EC2 (2)', 'INVALID_COSE_KEY');
  if (alg !== undefined && alg !== -7) throw new PasskeyError('Unsupported COSE algorithm: expected ES256 (-7)', 'INVALID_COSE_KEY');
  if (crv !== 1) throw new PasskeyError('Unsupported COSE curve: expected P-256 (1)', 'INVALID_COSE_KEY');
  if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
    throw new PasskeyError('Malformed COSE key: x and y must be 32-byte strings', 'INVALID_COSE_KEY');
  }
  return validateP256Point(Buffer.concat([Buffer.from([0x04]), x, y]));
}

class PasskeyError extends Error {
  constructor(message, code = 'PASSKEY_ERROR', statusCode = 400) {
    super(message);
    this.name = 'PasskeyError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

class ChallengeExpiredError extends PasskeyError {
  constructor(message = 'WebAuthn challenge has expired') {
    super(message, 'CHALLENGE_EXPIRED', 400);
  }
}

class InvalidSignatureError extends PasskeyError {
  constructor(message = 'Invalid secp256r1 passkey signature') {
    super(message, 'INVALID_SIGNATURE', 401);
  }
}

class UserVerificationRequiredError extends PasskeyError {
  constructor(message = 'Biometric user verification (FaceID/TouchID) was not confirmed by the authenticator') {
    super(message, 'USER_VERIFICATION_REQUIRED', 403);
  }
}

/**
 * Normalizes base64url or base64 or Buffer to Buffer.
 */
function toBuffer(val, name = 'input') {
  if (Buffer.isBuffer(val)) return val;
  if (val && typeof val.export === 'function') {
    return val.export({ type: 'spki', format: 'der' });
  }
  if (typeof val === 'string') {
    if (val.includes('-----BEGIN')) {
      const b64 = val.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
      return Buffer.from(b64, 'base64');
    }
    const base64 = val.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(base64, 'base64');
  }
  throw new PasskeyError(`Expected ${name} to be a Buffer or base64 string`, 'INVALID_INPUT_TYPE');
}

/**
 * Base64url encodes a buffer or string.
 */
function toBase64Url(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

/**
 * Parse and normalize an uncompressed or SPKI secp256r1 public key into a Node KeyObject.
 */
function normalizeSecp256r1PublicKey(pubKeyInput) {
  if (pubKeyInput && typeof pubKeyInput.export === 'function') {
    return pubKeyInput; // Already a KeyObject
  }

  let buf;
  if (typeof pubKeyInput === 'string' && pubKeyInput.includes('-----BEGIN PUBLIC KEY-----')) {
    return crypto.createPublicKey(pubKeyInput);
  }

  buf = toBuffer(pubKeyInput, 'publicKey');

  // If already standard SPKI DER (89 or 91 bytes)
  if (buf.length === 91 || buf.length === 89) {
    return crypto.createPublicKey({ key: buf, format: 'der', type: 'spki' });
  }

  // If 65-byte uncompressed point (0x04 || X || Y)
  if (buf.length === 65 && buf[0] === 0x04) {
    validateP256Point(buf);
    const spkiDer = Buffer.concat([Buffer.from(SECP256R1_SPKI_HEADER_HEX, 'hex'), buf]);
    return crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  }

  // If 64-byte raw coordinates (X || Y) — prefix and validate on the curve.
  if (buf.length === 64) {
    const point = validateP256Point(Buffer.concat([Buffer.from([0x04]), buf]));
    const spkiDer = Buffer.concat([Buffer.from(SECP256R1_SPKI_HEADER_HEX, 'hex'), point]);
    return crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  }

  // COSE_Key (CBOR map) as returned by WebAuthn getPublicKey().
  if (buf.length > 0 && (buf[0] >> 5) === 5) {
    const point = extractCosePublicKey(buf);
    const spkiDer = Buffer.concat([Buffer.from(SECP256R1_SPKI_HEADER_HEX, 'hex'), point]);
    return crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  }

  throw new PasskeyError(
    `Unsupported secp256r1 public key format (length: ${buf.length} bytes)`,
    'INVALID_PUBLIC_KEY'
  );
}

/**
 * WebAuthn Passkey Signing Adapter for Direct Customer Custody.
 *
 * Implements self-custody authorization for Soroban smart wallet accounts using FaceID/TouchID.
 * The backend generates cryptographic challenges and verifies WebAuthn secp256r1 signatures
 * without ever storing user private keys or passkey secrets.
 */
class PasskeyAdapter {
  constructor({
    rpId = DEFAULT_RP_ID,
    origin = DEFAULT_ORIGIN,
    challengeTtlMs = DEFAULT_CHALLENGE_TTL_MS,
  } = {}) {
    this.rpId = rpId;
    this.origin = origin;
    this.challengeTtlMs = challengeTtlMs;
    this._challenges = new Map(); // challengeId -> challenge record
  }

  /**
   * Generates a cryptographic WebAuthn challenge for mobile FaceID/TouchID prompt.
   * Can be bound to a specific transfer action, amount, or recipient.
   */
  createChallenge({
    userId = null,
    smartWalletAddress = null,
    action = 'transfer.authorize',
    payloadHash = null,
    ttlMs = null,
    origin = null,
    rpId = null,
  } = {}) {
    if (smartWalletAddress && !isContractStrkey(smartWalletAddress)) {
      throw new PasskeyError(`Invalid Soroban smart wallet address: ${smartWalletAddress}`, 'INVALID_SMART_WALLET');
    }

    const rawRandom = crypto.randomBytes(32);
    const challenge = toBase64Url(rawRandom);
    const challengeId = `ch_${crypto.randomBytes(16).toString('hex')}`;
    const expiresAt = Date.now() + (ttlMs || this.challengeTtlMs);

    const record = {
      challengeId,
      challenge,
      userId,
      smartWalletAddress,
      action,
      payloadHash,
      rpId: rpId || this.rpId,
      origin: origin || this.origin,
      createdAt: Date.now(),
      expiresAt,
      consumed: false,
    };

    this._challenges.set(challenge, record);

    // Clean up expired challenges periodically
    this._purgeExpiredChallenges();

    return {
      challengeId,
      challenge,
      rpId: record.rpId,
      origin: record.origin,
      expiresAt,
      smartWalletAddress,
      action,
    };
  }

  /**
   * Consumes a challenge ensuring it is valid, unconsumed, and not expired.
   */
  consumeChallenge(challengeString) {
    if (!challengeString) {
      throw new PasskeyError('Challenge string is required', 'MISSING_CHALLENGE');
    }

    const record = this._challenges.get(challengeString);
    if (!record) {
      throw new PasskeyError('Unknown or invalid WebAuthn challenge', 'CHALLENGE_NOT_FOUND');
    }

    if (record.consumed) {
      throw new PasskeyError('Challenge has already been consumed (replay prevention)', 'CHALLENGE_REPLAYED');
    }

    if (Date.now() > record.expiresAt) {
      this._challenges.delete(challengeString);
      throw new ChallengeExpiredError();
    }

    record.consumed = true;
    this._challenges.delete(challengeString); // Delete to guarantee single use
    return record;
  }

  /**
   * Verifies an incoming WebAuthn assertion:
   * 1. Validates clientDataJSON (challenge match, type, origin).
   * 2. Validates authenticatorData (flags: User Present UP, User Verified UV).
   * 3. Validates secp256r1 signature over authenticatorData || sha256(clientDataJSON).
   */
  verifyAssertion({
    clientDataJSON,
    authenticatorData,
    signature,
    publicKey,
    expectedChallenge = null,
    expectedOrigin = null,
    expectedRpId = null,
    requireUserVerification = true,
  }) {
    if (!clientDataJSON) throw new PasskeyError('Missing clientDataJSON', 'MISSING_CLIENT_DATA');
    if (!authenticatorData) throw new PasskeyError('Missing authenticatorData', 'MISSING_AUTHENTICATOR_DATA');
    if (!signature) throw new PasskeyError('Missing signature', 'MISSING_SIGNATURE');
    if (!publicKey) throw new PasskeyError('Missing secp256r1 public key', 'MISSING_PUBLIC_KEY');

    const clientDataBuf = toBuffer(clientDataJSON, 'clientDataJSON');
    const authDataBuf = toBuffer(authenticatorData, 'authenticatorData');
    const sigBuf = toBuffer(signature, 'signature');

    // 1. Parse and validate clientDataJSON
    let parsedClientData;
    try {
      parsedClientData = JSON.parse(clientDataBuf.toString('utf8'));
    } catch (err) {
      throw new PasskeyError(`Invalid clientDataJSON: ${err.message}`, 'INVALID_CLIENT_DATA_JSON');
    }

    if (parsedClientData.type !== 'webauthn.get') {
      throw new PasskeyError(
        `Unexpected clientDataJSON type: expected "webauthn.get", got "${parsedClientData.type}"`,
        'INVALID_CLIENT_DATA_TYPE'
      );
    }

    // Verify challenge match
    const resolvedExpectedChallenge = expectedChallenge || parsedClientData.challenge;
    if (parsedClientData.challenge !== resolvedExpectedChallenge) {
      throw new PasskeyError('Challenge mismatch in clientDataJSON', 'CHALLENGE_MISMATCH');
    }

    // If challenge was stored in our pool, consume it
    let challengeRecord = null;
    if (this._challenges.has(parsedClientData.challenge)) {
      challengeRecord = this.consumeChallenge(parsedClientData.challenge);
    }

    // Verify origin
    const resolvedExpectedOrigin = expectedOrigin || (challengeRecord?.origin || this.origin);
    if (resolvedExpectedOrigin && parsedClientData.origin !== resolvedExpectedOrigin) {
      throw new PasskeyError(
        `Origin mismatch: expected "${resolvedExpectedOrigin}", got "${parsedClientData.origin}"`,
        'ORIGIN_MISMATCH'
      );
    }

    // 2. Parse and validate authenticatorData
    if (authDataBuf.length < 37) {
      throw new PasskeyError('authenticatorData is shorter than minimum 37 bytes', 'INVALID_AUTHENTICATOR_DATA');
    }

    const rpIdHash = authDataBuf.slice(0, 32);
    const flags = authDataBuf[32];
    const signCount = authDataBuf.readUInt32BE(33);

    // Flag bits:
    // Bit 0: User Present (UP)
    // Bit 2: User Verified (UV) - biometrics/PIN
    const userPresent = Boolean(flags & 0x01);
    const userVerified = Boolean(flags & 0x04);

    if (!userPresent) {
      throw new PasskeyError('Authenticator reported User Present flag not set', 'USER_NOT_PRESENT');
    }

    if (requireUserVerification && !userVerified) {
      throw new UserVerificationRequiredError(
        'User biometrics (FaceID/TouchID) or PIN verification was not performed'
      );
    }

    // Optional RP ID Hash check
    const resolvedRpId = expectedRpId || (challengeRecord?.rpId || this.rpId);
    if (resolvedRpId) {
      const expectedRpIdHash = crypto.createHash('sha256').update(resolvedRpId).digest();
      if (!crypto.timingSafeEqual(rpIdHash, expectedRpIdHash)) {
        throw new PasskeyError('RP ID hash mismatch in authenticatorData', 'RP_ID_MISMATCH');
      }
    }

    // 3. Cryptographic signature verification (secp256r1)
    // The authenticator signs: authenticatorData || sha256(clientDataJSON)
    const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
    const signedData = Buffer.concat([authDataBuf, clientDataHash]);

    const keyObject = normalizeSecp256r1PublicKey(publicKey);

    // Strict DER/P1363 parsing rejects malformed lengths and out-of-range
    // scalars before any crypto call; both low-S and high-S DER are accepted
    // here and normalized to the canonical 64-byte low-S form.
    const normalizedSignature = normalizeSignature(sigBuf);

    let isValid = false;
    try {
      isValid = crypto.verify(
        'SHA256',
        signedData,
        { key: keyObject, dsaEncoding: 'ieee-p1363' },
        normalizedSignature
      );
    } catch (_verifyErr) {
      isValid = false;
    }

    if (!isValid) {
      throw new InvalidSignatureError();
    }

    return {
      verified: true,
      userPresent,
      userVerified,
      signCount,
      challenge: parsedClientData.challenge,
      origin: parsedClientData.origin,
      challengeRecord,
      normalizedSignature: toBase64Url(normalizedSignature),
      signatureFormat: 'compact-low-s',
    };
  }

  /**
   * Prepares the Soroban smart wallet authorization payload.
   * Packages the verified passkey assertion into a contract-compatible format
   * for Soroban smart wallet accounts (secp256r1 verification on-chain).
   */
  buildSorobanSmartWalletAuth({
    smartWalletAddress,
    clientDataJSON,
    authenticatorData,
    signature,
    publicKey,
  }) {
    if (!isContractStrkey(smartWalletAddress)) {
      throw new PasskeyError(`Invalid Soroban smart wallet address: ${smartWalletAddress}`, 'INVALID_SMART_WALLET');
    }

    const clientDataBuf = toBuffer(clientDataJSON, 'clientDataJSON');
    const authDataBuf = toBuffer(authenticatorData, 'authenticatorData');
    const sigBuf = toBuffer(signature, 'signature');
    const pubKeyBuf = toBuffer(publicKey, 'publicKey');

    // CAP-0051: the on-chain secp256r1_verify host function takes the 64-byte
    // compact (r || s) signature with a canonical low-S scalar.
    const compactSignature = normalizeSignature(sigBuf);
    const normalizedPublicKey = pubKeyBuf.length === 65
      ? validateP256Point(pubKeyBuf)
      : pubKeyBuf;

    return {
      smartWalletAddress,
      authMethod: 'webauthn_secp256r1',
      clientDataJSON: toBase64Url(clientDataBuf),
      authenticatorData: toBase64Url(authDataBuf),
      signature: toBase64Url(compactSignature),
      signatureFormat: 'compact-low-s',
      publicKey: toBase64Url(normalizedPublicKey),
      verifiedAt: Date.now(),
    };
  }

  /**
   * High-level helper: verifies a mobile customer's FaceID/TouchID passkey assertion
   * for a direct self-custody transfer and prepares the Soroban smart wallet auth.
   */
  async authorizeSelfCustodyTransfer({
    smartWalletAddress,
    publicKey,
    passkeyAssertion,
    transferDetails,
  }) {
    if (!passkeyAssertion) {
      throw new PasskeyError('Passkey assertion is required', 'MISSING_ASSERTION');
    }

    const { clientDataJSON, authenticatorData, signature } = passkeyAssertion;

    // Verify assertion cryptographically
    const verification = this.verifyAssertion({
      clientDataJSON,
      authenticatorData,
      signature,
      publicKey,
      requireUserVerification: true,
    });

    // Build Soroban smart wallet invocation authorization
    const smartWalletAuth = this.buildSorobanSmartWalletAuth({
      smartWalletAddress,
      clientDataJSON,
      authenticatorData,
      signature,
      publicKey,
    });

    logger.info('passkey_transfer_authorized', {
      smartWalletAddress,
      userVerified: verification.userVerified,
      amount: transferDetails?.amount,
      destination: transferDetails?.destination,
    });

    return {
      authorized: true,
      verification,
      smartWalletAuth,
      transferDetails,
    };
  }

  _purgeExpiredChallenges() {
    const now = Date.now();
    for (const [key, val] of this._challenges.entries()) {
      if (now > val.expiresAt) {
        this._challenges.delete(key);
      }
    }
  }
}

module.exports = {
  P256,
  P256_HALF_N,
  PasskeyAdapter,
  PasskeyError,
  ChallengeExpiredError,
  InvalidSignatureError,
  UserVerificationRequiredError,
  normalizeSecp256r1PublicKey,
  parseDerEcdsaSignature,
  normalizeLowS,
  isLowS,
  normalizeSignature,
  validateP256Point,
  extractCosePublicKey,
  toBase64Url,
  toBuffer,
  SECP256R1_SPKI_HEADER_HEX,
};
