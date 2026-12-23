'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const {
  PasskeyAdapter,
  PasskeyError,
  InvalidSignatureError,
  UserVerificationRequiredError,
  P256,
  P256_HALF_N,
  parseDerEcdsaSignature,
  normalizeLowS,
  isLowS,
  normalizeSignature,
  validateP256Point,
  extractCosePublicKey,
  normalizeSecp256r1PublicKey,
  toBase64Url,
} = require('../src/wallet/passkeyAdapter');

// Helper to simulate a real WebAuthn authenticator producing an assertion
function createMockWebAuthnAssertion({
  keypair,
  challenge,
  origin = 'https://sendam.me',
  rpId = 'sendam.me',
  userVerified = true,
  userPresent = true,
  signCount = 1,
  tamperSignature = false,
}) {
  // 1. Build clientDataJSON
  const clientDataObj = {
    type: 'webauthn.get',
    challenge,
    origin,
    crossOrigin: false,
  };
  const clientDataJSON = Buffer.from(JSON.stringify(clientDataObj));

  // 2. Build authenticatorData (37 bytes minimum)
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
  let flags = 0;
  if (userPresent) flags |= 0x01; // Bit 0: UP
  if (userVerified) flags |= 0x04; // Bit 2: UV

  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32BE(signCount, 0);

  const authenticatorData = Buffer.concat([
    rpIdHash,
    Buffer.from([flags]),
    countBuf,
  ]);

  // 3. Compute dataToSign: authenticatorData || sha256(clientDataJSON)
  const clientDataHash = crypto.createHash('sha256').update(clientDataJSON).digest();
  const dataToSign = Buffer.concat([authenticatorData, clientDataHash]);

  // 4. Sign with secp256r1 (P-256) private key
  let signature = crypto.sign('SHA256', dataToSign, keypair.privateKey);

  if (tamperSignature) {
    const tampered = Buffer.from(signature);
    tampered[tampered.length - 1] ^= 0xff;
    signature = tampered;
  }

  return {
    clientDataJSON: toBase64Url(clientDataJSON),
    authenticatorData: toBase64Url(authenticatorData),
    signature: toBase64Url(signature),
  };
}

test('PasskeyAdapter - challenge creation, lifecycle, and replay prevention', () => {
  const adapter = new PasskeyAdapter({ challengeTtlMs: 1000 });

  const challengeInfo = adapter.createChallenge({
    userId: 'user_123',
    action: 'transfer.authorize',
  });

  assert.ok(challengeInfo.challenge);
  assert.ok(challengeInfo.challengeId);
  assert.equal(challengeInfo.action, 'transfer.authorize');

  // Consuming challenge once succeeds
  const consumed = adapter.consumeChallenge(challengeInfo.challenge);
  assert.equal(consumed.userId, 'user_123');

  // Consuming challenge a second time fails (replay protection)
  assert.throws(
    () => adapter.consumeChallenge(challengeInfo.challenge),
    /Unknown or invalid WebAuthn challenge/
  );
});

test('PasskeyAdapter - verifies valid secp256r1 WebAuthn assertion', () => {
  const adapter = new PasskeyAdapter({
    rpId: 'sendam.me',
    origin: 'https://sendam.me',
  });

  // Generate authentic secp256r1 (P-256) keypair
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rawSpkiDer = kp.publicKey.export({ type: 'spki', format: 'der' });

  const challengeInfo = adapter.createChallenge();

  const assertion = createMockWebAuthnAssertion({
    keypair: kp,
    challenge: challengeInfo.challenge,
  });

  const result = adapter.verifyAssertion({
    clientDataJSON: assertion.clientDataJSON,
    authenticatorData: assertion.authenticatorData,
    signature: assertion.signature,
    publicKey: rawSpkiDer,
    requireUserVerification: true,
  });

  assert.equal(result.verified, true);
  assert.equal(result.userPresent, true);
  assert.equal(result.userVerified, true);
  assert.equal(result.signCount, 1);
});

test('PasskeyAdapter - rejects forged or tampered signatures', () => {
  const adapter = new PasskeyAdapter();
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  const challengeInfo = adapter.createChallenge();

  const assertion = createMockWebAuthnAssertion({
    keypair: kp,
    challenge: challengeInfo.challenge,
    tamperSignature: true,
  });

  assert.throws(
    () => {
      adapter.verifyAssertion({
        clientDataJSON: assertion.clientDataJSON,
        authenticatorData: assertion.authenticatorData,
        signature: assertion.signature,
        publicKey: kp.publicKey,
      });
    },
    InvalidSignatureError
  );
});

test('PasskeyAdapter - enforces biometric User Verification (UV flag)', () => {
  const adapter = new PasskeyAdapter();
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  const challengeInfo = adapter.createChallenge();

  // Assertion without biometric verification (UV = false)
  const assertion = createMockWebAuthnAssertion({
    keypair: kp,
    challenge: challengeInfo.challenge,
    userVerified: false,
  });

  assert.throws(
    () => {
      adapter.verifyAssertion({
        clientDataJSON: assertion.clientDataJSON,
        authenticatorData: assertion.authenticatorData,
        signature: assertion.signature,
        publicKey: kp.publicKey,
        requireUserVerification: true,
      });
    },
    UserVerificationRequiredError
  );
});

test('PasskeyAdapter - supports raw 65-byte uncompressed point public key', () => {
  const adapter = new PasskeyAdapter();
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  // Extract raw 65-byte point (0x04 || X || Y) from SPKI (last 65 bytes)
  const spkiDer = kp.publicKey.export({ type: 'spki', format: 'der' });
  const rawPoint = spkiDer.slice(-65);
  assert.equal(rawPoint.length, 65);
  assert.equal(rawPoint[0], 0x04);

  const challengeInfo = adapter.createChallenge();
  const assertion = createMockWebAuthnAssertion({
    keypair: kp,
    challenge: challengeInfo.challenge,
  });

  const result = adapter.verifyAssertion({
    clientDataJSON: assertion.clientDataJSON,
    authenticatorData: assertion.authenticatorData,
    signature: assertion.signature,
    publicKey: rawPoint,
  });

  assert.equal(result.verified, true);
});

test('PasskeyAdapter - authorizes direct customer custody transfer with Soroban smart wallet payload', async () => {
  const adapter = new PasskeyAdapter();
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  // Soroban smart wallet contract address
  const smartWalletAddress = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

  const challengeInfo = adapter.createChallenge({
    smartWalletAddress,
    action: 'transfer.authorize',
  });

  const assertion = createMockWebAuthnAssertion({
    keypair: kp,
    challenge: challengeInfo.challenge,
  });

  const transferDetails = {
    amount: '100.00',
    asset: 'USDC',
    destination: 'GAAAZ2P5VXQNQ3HAWCF3VTETUR6Z4M46JV2ZQFOJAV323MN66JFAZ4SF',
  };

  const authResult = await adapter.authorizeSelfCustodyTransfer({
    smartWalletAddress,
    publicKey: kp.publicKey,
    passkeyAssertion: assertion,
    transferDetails,
  });

  assert.equal(authResult.authorized, true);
  assert.equal(authResult.smartWalletAuth.smartWalletAddress, smartWalletAddress);
  assert.equal(authResult.smartWalletAuth.authMethod, 'webauthn_secp256r1');
  assert.ok(authResult.smartWalletAuth.signature);
  assert.ok(authResult.smartWalletAuth.authenticatorData);
  assert.ok(authResult.smartWalletAuth.clientDataJSON);
});
// ---------------------------------------------------------------------------
// #1111 — CAP-0051 WebAuthn P-256 low-S normalization, strict DER, COSE keys
// ---------------------------------------------------------------------------


// RFC 6979 P-256 / SHA-256 test vector for the message "sample".
const RFC6979 = {
  privateKey: Buffer.from('C9AFA9D845BA75166B5C215767B1D6934E50C3DB36E89B127B8A622B120F6721', 'hex'),
  publicKey: Buffer.from(
    '0460FED4BA255A9D31C961EB74C6356D68C049B8923B61FA6CE669622E60F29FB67903FE1008B8BC99A41AE9E95628BC64F2F1B20C2D7E9F5177A3C294D4462299',
    'hex',
  ),
  message: Buffer.from('sample'),
  r: 0xEFD48B2AACB6A8FD1140DD9CD45E81D69D2C877B56AAF991C34D0EA84EAF3716n,
  sHigh: 0xF7CB1C942D657C41D436C7A1B6E29F65F3E900DBB9AFF4064DC4AB2F843ACDA8n,
  sLow: 0x0834E36AD29A83BF2BC9385E491D6099C8FDF9D1ED67AA7EA5F51F93782857A9n,
};

const hex32 = (value) => Buffer.from(value.toString(16).padStart(64, '0'), 'hex');

const derInteger = (value) => {
  let bytes = hex32(value);
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i += 1;
  bytes = bytes.subarray(i);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
  return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes]);
};

const derSequence = (...items) => {
  const body = Buffer.concat(items);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
};

const derSignature = (r, s) => derSequence(derInteger(r), derInteger(s));

// NIST P-256 generator point.
const G = {
  x: '6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296',
  y: '4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5',
};
const generatorPoint = Buffer.from(`04${G.x}${G.y}`, 'hex');

// Minimal CBOR encoder for a COSE_Key map with integer keys and int/bytes values.
const cborInt = (value) => {
  if (value >= 0) {
    if (value < 24) return Buffer.from([value]);
    return Buffer.from([0x18, value]);
  }
  const n = -1 - value;
  if (n < 24) return Buffer.from([0x20 | n]);
  return Buffer.from([0x38, n]);
};
const cborBytes = (buf) => Buffer.concat([Buffer.from([0x58, buf.length]), buf]);
const cborMap = (entries) => {
  const parts = [Buffer.from([0xa0 | entries.length])];
  for (const [k, v] of entries) {
    parts.push(cborInt(k));
    parts.push(Buffer.isBuffer(v) ? cborBytes(v) : cborInt(v));
  }
  return Buffer.concat(parts);
};
const coseKey = ({ kty = 2, alg = -7, crv = 1, x = Buffer.from(G.x, 'hex'), y = Buffer.from(G.y, 'hex') } = {}) => {
  const entries = [];
  if (kty !== undefined) entries.push([1, kty]);
  if (alg !== undefined) entries.push([3, alg]);
  entries.push([-1, crv], [-2, x], [-3, y]);
  return cborMap(entries);
};

test('P-256 parameters and low-S boundary are correct', () => {
  assert.equal(P256_HALF_N, P256.n >> 1n);
  assert.equal(isLowS(P256_HALF_N), true);
  assert.equal(isLowS(P256_HALF_N + 1n), false);
  assert.equal(normalizeLowS(P256_HALF_N), P256_HALF_N);
  assert.equal(normalizeLowS(P256_HALF_N + 1n), P256.n - P256_HALF_N - 1n);
  assert.throws(() => normalizeLowS(0n), PasskeyError);
  assert.throws(() => normalizeLowS(P256.n), PasskeyError);
});

test('RFC 6979 deterministic vectors: low-S and high-S DER parse to the same compact low-S signature', () => {
  const derLow = derSignature(RFC6979.r, RFC6979.sLow);
  const derHigh = derSignature(RFC6979.r, RFC6979.sHigh);

  assert.deepEqual(parseDerEcdsaSignature(derLow), { r: RFC6979.r, s: RFC6979.sLow });
  assert.deepEqual(parseDerEcdsaSignature(derHigh), { r: RFC6979.r, s: RFC6979.sHigh });

  assert.equal(isLowS(RFC6979.sLow), true);
  assert.equal(isLowS(RFC6979.sHigh), false);
  assert.equal(normalizeLowS(RFC6979.sHigh), RFC6979.sLow);

  const expectedCompact = Buffer.concat([hex32(RFC6979.r), hex32(RFC6979.sLow)]);
  assert.equal(expectedCompact.length, 64);
  assert.deepEqual(normalizeSignature(derLow), expectedCompact);
  assert.deepEqual(normalizeSignature(derHigh), expectedCompact);

  // Both encodings are valid ECDSA signatures over the message.
  const key = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), RFC6979.publicKey]),
    format: 'der',
    type: 'spki',
  });
  assert.equal(crypto.verify('SHA256', RFC6979.message, key, derLow), true);
  assert.equal(crypto.verify('SHA256', RFC6979.message, key, derHigh), true);
  assert.equal(
    crypto.verify('SHA256', RFC6979.message, { key, dsaEncoding: 'ieee-p1363' }, expectedCompact),
    true,
  );
});

test('raw 64-byte IEEE P1363 signatures are normalized to low-S', () => {
  const high = Buffer.concat([hex32(RFC6979.r), hex32(RFC6979.sHigh)]);
  const low = Buffer.concat([hex32(RFC6979.r), hex32(RFC6979.sLow)]);
  assert.deepEqual(normalizeSignature(high), low);
  assert.deepEqual(normalizeSignature(low), low);
  assert.throws(() => normalizeSignature(Buffer.concat([Buffer.alloc(32), hex32(RFC6979.sLow)])), PasskeyError);
  assert.throws(() => normalizeSignature(Buffer.concat([hex32(RFC6979.r), Buffer.alloc(32)])), PasskeyError);
  assert.throws(() => normalizeSignature(Buffer.from([0x31, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01])), PasskeyError);
});

test('malformed DER lengths, non-minimal integers, and out-of-range scalars are rejected cleanly', () => {
  const validInt = derInteger(RFC6979.r);
  const badCases = {
    'empty buffer': Buffer.alloc(0),
    'wrong tag': Buffer.concat([Buffer.from([0x31]), derSignature(RFC6979.r, RFC6979.sLow).subarray(1)]),
    'indefinite length': Buffer.from([0x30, 0x80, 0x02, 0x01, 0x01, 0x00, 0x00]),
    'non-minimal length 0x81': Buffer.concat([Buffer.from([0x30, 0x81, derSequence(derInteger(RFC6979.r), derInteger(RFC6979.sLow)).length - 2]), derSequence(derInteger(RFC6979.r), derInteger(RFC6979.sLow)).subarray(2)]),
    'truncated sequence': derSignature(RFC6979.r, RFC6979.sLow).subarray(0, 20),
    'trailing byte': Buffer.concat([derSignature(RFC6979.r, RFC6979.sLow), Buffer.from([0x00])]),
    'negative r': derSequence(Buffer.from([0x02, 0x01, 0x80]), derInteger(RFC6979.sLow)),
    'zero r': derSequence(Buffer.from([0x02, 0x01, 0x00]), derInteger(RFC6979.sLow)),
    'redundant leading zero in r': derSequence(Buffer.concat([Buffer.from([0x02, validInt.length]), Buffer.from([0x00]), validInt.subarray(2)]), derInteger(RFC6979.sLow)),
    'r equal to n': derSequence(derInteger(P256.n), derInteger(RFC6979.sLow)),
    'missing s': derSequence(derInteger(RFC6979.r)),
    's tag is not INTEGER': derSequence(derInteger(RFC6979.r), Buffer.from([0x03, 0x02, 0x00, 0x01])),
  };

  for (const [name, der] of Object.entries(badCases)) {
    assert.throws(
      () => parseDerEcdsaSignature(der),
      (error) => {
        assert.ok(error instanceof PasskeyError, `${name}: PasskeyError expected`);
        assert.equal(error.code, 'INVALID_SIGNATURE_ENCODING', name);
        return true;
      },
      name,
    );
  }
});

test('verifyAssertion accepts high-S DER and returns the canonical compact low-S signature', () => {
  const adapter = new PasskeyAdapter({ rpId: 'sendam.me', origin: 'https://sendam.me' });
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubDer = kp.publicKey.export({ type: 'spki', format: 'der' });

  const makeAssertion = (malleate) => {
    const challenge = adapter.createChallenge();
    const assertion = createMockWebAuthnAssertion({ keypair: kp, challenge: challenge.challenge });
    const der = Buffer.from(assertion.signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const { r, s } = parseDerEcdsaSignature(der);
    const normalized = normalizeSignature(der);
    const signature = malleate ? toBase64Url(derSignature(r, P256.n - s)) : toBase64Url(derSignature(r, normalizeLowS(s)));
    return {
      challenge: challenge.challenge,
      assertion: {
        clientDataJSON: assertion.clientDataJSON,
        authenticatorData: assertion.authenticatorData,
        signature,
      },
      normalized,
    };
  };

  for (const highS of [false, true]) {
    const { assertion, normalized } = makeAssertion(highS);
    const result = adapter.verifyAssertion({
      clientDataJSON: assertion.clientDataJSON,
      authenticatorData: assertion.authenticatorData,
      signature: assertion.signature,
      publicKey: pubDer,
      requireUserVerification: true,
    });
    assert.equal(result.verified, true, `highS=${highS}`);
    assert.equal(result.signatureFormat, 'compact-low-s');
    assert.equal(result.normalizedSignature, toBase64Url(normalized));
    assert.equal(isLowS(Buffer.from(result.normalizedSignature.replace(/-/g, '+').replace(/_/g, '/'), 'base64').subarray(32)), true);
  }
});

test('verifyAssertion rejects malformed DER before signature verification', () => {
  const adapter = new PasskeyAdapter();
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const challenge = adapter.createChallenge();
  const assertion = createMockWebAuthnAssertion({ keypair: kp, challenge: challenge.challenge });

  // Truncated DER integer length.
  const malformed = Buffer.from([0x30, 0x08, 0x02, 0x20, 0x01, 0x02, 0x01, 0x01, 0x00, 0x00]);
  assert.throws(
    () => adapter.verifyAssertion({
      clientDataJSON: assertion.clientDataJSON,
      authenticatorData: assertion.authenticatorData,
      signature: toBase64Url(malformed),
      publicKey: kp.publicKey,
    }),
    (error) => error instanceof PasskeyError && error.code === 'INVALID_SIGNATURE_ENCODING',
  );
});

test('buildSorobanSmartWalletAuth emits a 64-byte compact low-S signature', () => {
  const adapter = new PasskeyAdapter();
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const challenge = adapter.createChallenge();
  const assertion = createMockWebAuthnAssertion({ keypair: kp, challenge: challenge.challenge });
  const der = Buffer.from(assertion.signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const { r, s } = parseDerEcdsaSignature(der);
  const highSDer = derSignature(r, P256.n - s);

  const auth = adapter.buildSorobanSmartWalletAuth({
    smartWalletAddress: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
    clientDataJSON: assertion.clientDataJSON,
    authenticatorData: assertion.authenticatorData,
    signature: toBase64Url(highSDer),
    publicKey: kp.publicKey,
  });

  assert.equal(auth.signatureFormat, 'compact-low-s');
  const compact = Buffer.from(auth.signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  assert.equal(compact.length, 64);
  assert.deepEqual(compact, normalizeSignature(highSDer));
  assert.equal(isLowS(compact.subarray(32)), true);
});

test('validateP256Point accepts on-curve points and rejects invalid curve points cleanly', () => {
  assert.deepEqual(validateP256Point(generatorPoint), generatorPoint);

  const badY = Buffer.from(generatorPoint);
  badY[64] ^= 0x01;
  const outOfRange = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0xff)]);
  const atInfinity = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x00)]);

  for (const [name, point] of Object.entries({ 'off-curve y': badY, 'coordinate >= p': outOfRange, 'origin point': atInfinity })) {
    assert.throws(
      () => validateP256Point(point),
      (error) => error instanceof PasskeyError && error.code === 'INVALID_PUBLIC_KEY',
      name,
    );
    assert.throws(
      () => normalizeSecp256r1PublicKey(point),
      (error) => error instanceof PasskeyError && error.code === 'INVALID_PUBLIC_KEY',
      `normalizeSecp256r1PublicKey rejects ${name}`,
    );
  }
  assert.throws(() => validateP256Point(Buffer.alloc(64, 0x01)), PasskeyError);
  assert.throws(() => validateP256Point(Buffer.concat([Buffer.from([0x02]), generatorPoint.subarray(1)])), PasskeyError);
});

test('extractCosePublicKey decodes a CBOR ES256 COSE_Key into the 65-byte uncompressed point', () => {
  const cbor = coseKey();
  const point = extractCosePublicKey(cbor);
  assert.equal(point.length, 65);
  assert.deepEqual(point, generatorPoint);

  // A decoded Map is accepted too.
  const map = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(G.x, 'hex')], [-3, Buffer.from(G.y, 'hex')]]);
  assert.deepEqual(extractCosePublicKey(map), generatorPoint);

  // normalizeSecp256r1PublicKey accepts the COSE bytes directly.
  const keyObject = normalizeSecp256r1PublicKey(cbor);
  assert.equal(keyObject.asymmetricKeyType, 'ec');
  assert.equal(keyObject.asymmetricKeyDetails.namedCurve, 'prime256v1');
});

test('extractCosePublicKey rejects malformed CBOR, wrong key parameters, and off-curve coordinates', () => {
  const badY = Buffer.from(G.y, 'hex');
  badY[31] ^= 0x01;
  const cases = {
    'wrong kty': coseKey({ kty: 1 }),
    'wrong curve': coseKey({ crv: 2 }),
    'wrong algorithm': coseKey({ alg: -35 }),
    'off-curve point': coseKey({ y: badY }),
    'short x': coseKey({ x: Buffer.alloc(31, 1) }),
    'trailing bytes': Buffer.concat([coseKey(), Buffer.from([0x00])]),
    'not a map': Buffer.from([0x82, 0x01, 0x02]),
    'truncated': coseKey().subarray(0, 10),
  };
  for (const [name, bad] of Object.entries(cases)) {
    assert.throws(
      () => extractCosePublicKey(bad),
      (error) => error instanceof PasskeyError && (error.code === 'INVALID_COSE_KEY' || error.code === 'INVALID_PUBLIC_KEY'),
      name,
    );
  }
});
