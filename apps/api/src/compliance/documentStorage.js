'use strict';

/**
 * Client-side encrypted document storage for passport/national ID images.
 *
 * Security invariants:
 * - Strict magic-byte verification (JPEG, PNG, PDF only) and anti-spoofing checks
 * - Hard 5 MB maximum upload size
 * - Client-side AES-256-GCM encryption with ephemeral per-file DEK wrapped via KMS
 * - Short-lived presigned read URLs capped at 5 minutes (300 seconds) for admin KYC review
 */

const crypto = require('crypto');
const path = require('path');
const {
  encryptEnvelope,
  decryptEnvelope,
  parseEnvelopeCiphertext,
} = require('../services/crypto.service');
const config = require('../config/env');
const logger = require('../utils/logger');

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_PRESIGNED_URL_TTL_SECONDS = 300; // 5 minutes
const MAX_PRESIGNED_URL_TTL_SECONDS = 300; // Hard cap: 5 minutes

const ALLOWED_MIME_TYPES = Object.freeze([
  'image/jpeg',
  'image/png',
  'application/pdf',
]);

const EXTENSION_TO_MIME = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.pdf': 'application/pdf',
});

const createStorageError = (code, message) => {
  const err = new Error(message);
  err.code = code;
  return err;
};

/**
 * Generate a fresh 256-bit (32-byte) Data Encryption Key (DEK) for each file.
 * This key is used only for this single encryption operation and then zeroed
 * from memory immediately after use.
 */
const generateDataKey = () => crypto.randomBytes(32);

/**
 * Inspects file magic bytes to identify the true MIME type.
 * Only JPEG, PNG, and PDF are recognized; everything else returns null.
 *
 * @param {Buffer} buffer
 * @returns {'image/jpeg'|'image/png'|'application/pdf'|null}
 */
const detectMagicMimeType = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 3) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8
    && buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
    && buffer[4] === 0x0d
    && buffer[5] === 0x0a
    && buffer[6] === 0x1a
    && buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // PDF: %PDF- (25 50 44 46 2D)
  if (
    buffer.length >= 5
    && buffer[0] === 0x25
    && buffer[1] === 0x50
    && buffer[2] === 0x44
    && buffer[3] === 0x46
    && buffer[4] === 0x2d
  ) {
    return 'application/pdf';
  }

  return null;
};

/**
 * Extracts the logical file extension from a filename or S3 key, ignoring a
 * trailing `.enc` ciphertext suffix (e.g. `passport.jpg.enc` -> `.jpg`).
 */
const extractLogicalExtension = (nameOrKey) => {
  if (!nameOrKey || typeof nameOrKey !== 'string') return '';
  const base = path.posix.basename(nameOrKey.replace(/\\/g, '/')).trim();
  const stripped = base.toLowerCase().endsWith('.enc') ? base.slice(0, -4) : base;
  return path.posix.extname(stripped).toLowerCase();
};

/**
 * Validates KYC document bytes, size, magic-byte MIME type, filename/key
 * extension, and optional declared Content-Type header.
 *
 * @param {Buffer} imageBytes
 * @param {object} [options]
 * @param {string} [options.key]
 * @param {string} [options.filename]
 * @param {string} [options.declaredContentType]
 * @param {number} [options.maxBytes=MAX_UPLOAD_BYTES]
 * @returns {{ contentType: string, sizeBytes: number, extension: string }}
 */
const validateDocumentUpload = (
  imageBytes,
  { key, filename, declaredContentType, maxBytes = MAX_UPLOAD_BYTES } = {}
) => {
  if (!Buffer.isBuffer(imageBytes)) {
    throw createStorageError('INVALID_DOCUMENT_BUFFER', 'imageBytes must be a Buffer');
  }

  if (imageBytes.length === 0) {
    throw createStorageError('EMPTY_DOCUMENT', 'Document upload cannot be empty');
  }

  const effectiveMaxBytes = Math.min(Number(maxBytes) || MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES);
  if (imageBytes.length > effectiveMaxBytes) {
    throw createStorageError(
      'DOCUMENT_TOO_LARGE',
      `Document exceeds maximum allowed size of ${effectiveMaxBytes} bytes (received ${imageBytes.length} bytes)`
    );
  }

  const detectedMime = detectMagicMimeType(imageBytes);
  if (!detectedMime || !ALLOWED_MIME_TYPES.includes(detectedMime)) {
    throw createStorageError(
      'UNSUPPORTED_DOCUMENT_TYPE',
      'Unsupported document content: magic bytes must match JPEG, PNG, or PDF'
    );
  }

  const ext = extractLogicalExtension(filename || key);
  if (ext) {
    const expectedMime = EXTENSION_TO_MIME[ext];
    if (!expectedMime) {
      throw createStorageError(
        'SPOOFED_DOCUMENT_EXTENSION',
        `Disallowed file extension "${ext}": only .jpg, .jpeg, .png, and .pdf are permitted`
      );
    }
    if (expectedMime !== detectedMime) {
      throw createStorageError(
        'SPOOFED_DOCUMENT_EXTENSION',
        `File extension "${ext}" (${expectedMime}) does not match detected magic bytes (${detectedMime})`
      );
    }
  }

  if (declaredContentType) {
    const normalizedDeclared = String(declaredContentType).split(';')[0].trim().toLowerCase();
    if (!ALLOWED_MIME_TYPES.includes(normalizedDeclared) || normalizedDeclared !== detectedMime) {
      throw createStorageError(
        'CONTENT_TYPE_MISMATCH',
        `Declared Content-Type "${normalizedDeclared}" does not match detected magic bytes (${detectedMime})`
      );
    }
  }

  return {
    contentType: detectedMime,
    sizeBytes: imageBytes.length,
    extension: ext,
  };
};

/**
 * Encrypt document bytes client-side before uploading to S3.
 *
 * @param {Buffer} imageBytes - Raw document bytes (JPEG, PNG, or PDF <= 5 MB)
 * @param {object} options
 * @param {string} options.bucket - S3 bucket name
 * @param {string} options.key - S3 object key (e.g. `kyc/${userId}/passport.jpg.enc`)
 * @param {string} [options.filename] - Original filename for extension validation
 * @param {string} [options.declaredContentType] - Client-declared Content-Type header
 * @param {object} [options.kmsProvider] - KMS provider (defaults to configured one)
 * @param {string} [options.keyVersion] - Key version to use (defaults to active)
 * @returns {Promise<object>} - Encryption metadata for DB storage and S3 upload
 */
const encryptAndUpload = async (
  imageBytes,
  { bucket, key, filename, declaredContentType, kmsProvider, keyVersion } = {}
) => {
  if (!bucket) {
    throw createStorageError('MISSING_BUCKET', 'S3 bucket is required');
  }

  if (!key) {
    throw createStorageError('MISSING_KEY', 'S3 object key is required');
  }

  const validated = validateDocumentUpload(imageBytes, {
    key,
    filename,
    declaredContentType,
  });

  const version = keyVersion || config.activeKeyVersion || 'v1';
  const dek = generateDataKey();

  try {
    const encryptedDEKResult = await encryptEnvelope(dek.toString('hex'), {
      keyVersion: version,
      provider: kmsProvider,
    });

    const iv = crypto.randomBytes(12); // 96-bit nonce
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv, { authTagLength: 16 });
    const encryptedBytes = Buffer.concat([
      cipher.update(imageBytes),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    const providerName = encryptedDEKResult.provider || 'local-kms';
    const keyIdB64 = Buffer.from(String(encryptedDEKResult.keyId || version), 'utf8').toString('base64url');
    const wrappedKeyB64 = Buffer.from(String(encryptedDEKResult.serialized), 'utf8').toString('base64url');

    const result = {
      s3Key: key,
      s3Bucket: bucket,

      // 7-segment envelope format compatible with parseEnvelopeCiphertext
      encryptedData: `env:v1:${providerName}:${version}:${keyIdB64}:${wrappedKeyB64}:${iv.toString('hex')}:${authTag.toString('hex')}:${encryptedBytes.toString('hex')}`,

      // Components for decryption
      encryptedDataKey: encryptedDEKResult.serialized,
      dataKeyVersion: encryptedDEKResult.keyVersion,
      keyId: encryptedDEKResult.keyId,

      // Raw components
      ivHex: iv.toString('hex'),
      authTagHex: authTag.toString('hex'),
      ciphertextHex: encryptedBytes.toString('hex'),

      // Verified metadata
      keyVersion: version,
      contentType: validated.contentType,
      sizeBytes: validated.sizeBytes,
      encryptedAt: new Date().toISOString(),
    };

    logger.info('document_encrypted_for_s3', {
      s3Key: key,
      keyVersion: version,
      contentType: validated.contentType,
      bytes: validated.sizeBytes,
    });

    return result;
  } catch (err) {
    logger.error('document_encryption_failed', { error: err.message });
    throw err;
  } finally {
    dek.fill(0);
  }
};

/**
 * Decrypt document bytes that were encrypted by encryptAndUpload.
 * Only authorized compliance officers with the KMS master key can decrypt.
 *
 * @param {object} encryptedMetadata - The result object from encryptAndUpload
 * @param {object} [options]
 * @param {object} [options.kmsProvider] - Optional KMS provider override
 * @returns {Promise<Buffer>} - Decrypted document bytes
 */
const decrypt = async (encryptedMetadata, { kmsProvider } = {}) => {
  if (!encryptedMetadata || !encryptedMetadata.encryptedData) {
    throw createStorageError('INVALID_METADATA', 'Invalid or missing encrypted data metadata');
  }

  let dekBuf = null;
  try {
    const parsed = parseEnvelopeCiphertext(encryptedMetadata.encryptedData);
    if (!parsed) {
      throw createStorageError('MALFORMED_ENVELOPE', 'Failed to parse envelope ciphertext');
    }

    const wrappedDek = encryptedMetadata.encryptedDataKey || parsed.encryptedDataKey;
    const dekHex = await decryptEnvelope(wrappedDek, {
      provider: kmsProvider,
    });

    dekBuf = Buffer.from(dekHex, 'hex');
    if (dekBuf.length !== 32) {
      throw createStorageError('INVALID_DEK', 'Decrypted data encryption key is invalid');
    }

    const iv = Buffer.from(parsed.ivHex, 'hex');
    const authTag = Buffer.from(parsed.authTagHex, 'hex');
    const data = Buffer.from(parsed.dataHex, 'hex');

    const decipher = crypto.createDecipheriv('aes-256-gcm', dekBuf, iv, { authTagLength: 16 });
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch (err) {
    logger.error('document_decryption_failed', { error: err.message });
    throw err;
  } finally {
    if (dekBuf) dekBuf.fill(0);
  }
};

/**
 * Computes an HMAC-SHA256 signature for short-TTL admin document read URLs.
 */
const signPresignedParams = ({ bucket, key, expiresAtUnix, contentType, reviewerId }) => {
  const secret = config.encryptionKey;
  const canonical = `${bucket}\n${key}\n${expiresAtUnix}\n${contentType}\n${reviewerId || ''}`;
  return crypto.createHmac('sha256', Buffer.from(secret, 'hex')).update(canonical).digest('base64url');
};

/**
 * Issues a short-lived presigned read URL (strictly <= 5 minutes) for an
 * admin KYC reviewer. Never permits public ACLs or TTL > 300 seconds.
 *
 * @param {object} encryptedMetadata - Result from encryptAndUpload (must include s3Bucket, s3Key, contentType)
 * @param {object} [options]
 * @param {number} [options.ttlSeconds=300] - URL expiry in seconds (1..300)
 * @param {string} [options.reviewerId] - Admin reviewer ID for audit/binding
 * @param {string} [options.baseUrl] - Optional S3/proxy base URL for fallback HMAC signer
 * @param {Function} [options.signer] - Optional S3 presigner callback
 * @param {number} [options.nowMs=Date.now()] - Current epoch ms (injectable for tests)
 * @returns {Promise<{ url: string, expiresAt: string, expiresInSeconds: number, contentType: string, contentDisposition: string }>}
 */
const createPresignedReadUrl = async (
  encryptedMetadata,
  {
    ttlSeconds = DEFAULT_PRESIGNED_URL_TTL_SECONDS,
    reviewerId = null,
    baseUrl = 'https://kyc-vault.internal.sendam.app',
    signer = null,
    nowMs = Date.now(),
  } = {}
) => {
  const bucket = getS3Bucket(encryptedMetadata);
  const key = getS3Key(encryptedMetadata);
  const contentType = encryptedMetadata?.contentType;

  if (!bucket || !key) {
    throw createStorageError('INVALID_METADATA', 's3Bucket and s3Key are required to generate a presigned URL');
  }

  if (!contentType || !ALLOWED_MIME_TYPES.includes(contentType)) {
    throw createStorageError(
      'UNSUPPORTED_DOCUMENT_TYPE',
      `Document contentType "${contentType || ''}" is not in allowed KYC MIME types`
    );
  }

  const parsedTtl = Number(ttlSeconds);
  if (!Number.isFinite(parsedTtl) || parsedTtl <= 0 || parsedTtl > MAX_PRESIGNED_URL_TTL_SECONDS) {
    throw createStorageError(
      'INVALID_PRESIGNED_URL_TTL',
      `Presigned URL TTL must be between 1 and ${MAX_PRESIGNED_URL_TTL_SECONDS} seconds (received ${ttlSeconds})`
    );
  }

  const expiresInSeconds = Math.floor(parsedTtl);
  const expiresAtUnix = Math.floor(nowMs / 1000) + expiresInSeconds;
  const expiresAt = new Date(expiresAtUnix * 1000).toISOString();
  const safeFilename = path.posix.basename(key).replace(/[^a-zA-Z0-9._-]/g, '_');
  const contentDisposition = `attachment; filename="${safeFilename}"`;

  let url;
  if (typeof signer === 'function') {
    url = await signer({
      bucket,
      key,
      expiresIn: expiresInSeconds,
      responseContentType: contentType,
      responseContentDisposition: contentDisposition,
      reviewerId,
    });
  } else {
    const signature = signPresignedParams({
      bucket,
      key,
      expiresAtUnix,
      contentType,
      reviewerId,
    });
    const parsed = new URL(`${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`);
    parsed.searchParams.set('X-SendAm-Expires', String(expiresAtUnix));
    parsed.searchParams.set('X-SendAm-Content-Type', contentType);
    if (reviewerId) parsed.searchParams.set('X-SendAm-Reviewer', String(reviewerId));
    parsed.searchParams.set('X-SendAm-Signature', signature);
    url = parsed.toString();
  }

  logger.info('document_presigned_url_issued', {
    s3Key: key,
    contentType,
    expiresInSeconds,
    reviewerId: reviewerId || 'unspecified',
  });

  return {
    url,
    expiresAt,
    expiresInSeconds,
    contentType,
    contentDisposition,
  };
};

/**
 * Verifies an HMAC-signed short-TTL presigned read URL (expiry & signature).
 */
const verifyPresignedReadUrl = (urlString, { nowMs = Date.now() } = {}) => {
  if (!urlString || typeof urlString !== 'string') {
    return { valid: false, reason: 'missing_url' };
  }

  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return { valid: false, reason: 'invalid_url' };
  }

  const expiresRaw = parsed.searchParams.get('X-SendAm-Expires');
  const contentType = parsed.searchParams.get('X-SendAm-Content-Type');
  const reviewerId = parsed.searchParams.get('X-SendAm-Reviewer') || null;
  const signature = parsed.searchParams.get('X-SendAm-Signature');

  if (!expiresRaw || !contentType || !signature) {
    return { valid: false, reason: 'missing_signature_params' };
  }

  if (!ALLOWED_MIME_TYPES.includes(contentType)) {
    return { valid: false, reason: 'disallowed_content_type' };
  }

  const expiresAtUnix = Number(expiresRaw);
  if (!Number.isFinite(expiresAtUnix) || Math.floor(nowMs / 1000) > expiresAtUnix) {
    return { valid: false, reason: 'expired' };
  }

  const segments = parsed.pathname.replace(/^\/+/, '').split('/').map(decodeURIComponent);
  if (segments.length < 2) {
    return { valid: false, reason: 'malformed_path' };
  }
  const bucket = segments[0];
  const key = segments.slice(1).join('/');

  const expected = signPresignedParams({
    bucket,
    key,
    expiresAtUnix,
    contentType,
    reviewerId,
  });

  const sigBuf = Buffer.from(signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  return { valid: true, bucket, key, contentType, reviewerId, expiresAtUnix };
};

/**
 * Get the S3 key (object name) for a given encrypted metadata record.
 */
const getS3Key = (encryptedMetadata) => encryptedMetadata?.s3Key || encryptedMetadata?.key;

/**
 * Get the S3 bucket name for a given encrypted metadata record.
 */
const getS3Bucket = (encryptedMetadata) => encryptedMetadata?.s3Bucket || '';

/**
 * Build a KycProfile metadata update that stores the encrypted document reference.
 */
const buildKycMetadataUpdate = (encryptedMetadata) => ({
  metadata: {
    encryptedDocument: {
      s3Key: encryptedMetadata.s3Key,
      s3Bucket: encryptedMetadata.s3Bucket,
      encryptedDataKey: encryptedMetadata.encryptedDataKey,
      dataKeyVersion: encryptedMetadata.dataKeyVersion,
      keyId: encryptedMetadata.keyId,
      ivHex: encryptedMetadata.ivHex,
      authTagHex: encryptedMetadata.authTagHex,
      ciphertextHex: encryptedMetadata.ciphertextHex,
      keyVersion: encryptedMetadata.keyVersion,
      contentType: encryptedMetadata.contentType,
      sizeBytes: encryptedMetadata.sizeBytes,
      encryptedAt: encryptedMetadata.encryptedAt,
    },
    documentType: 'passport',
  },
});

module.exports = {
  MAX_UPLOAD_BYTES,
  DEFAULT_PRESIGNED_URL_TTL_SECONDS,
  MAX_PRESIGNED_URL_TTL_SECONDS,
  ALLOWED_MIME_TYPES,
  detectMagicMimeType,
  validateDocumentUpload,
  encryptAndUpload,
  decrypt,
  createPresignedReadUrl,
  verifyPresignedReadUrl,
  getS3Key,
  getS3Bucket,
  buildKycMetadataUpdate,
  generateDataKey,
};
