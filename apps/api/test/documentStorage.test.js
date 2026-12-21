'use strict';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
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
  buildKycMetadataUpdate,
} = require('../src/compliance/documentStorage');

const makeJpegBuffer = (payload = 'jpeg-body') => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from(payload, 'utf8'),
]);

const makePngBuffer = (payload = 'png-body') => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from(payload, 'utf8'),
]);

const makePdfBuffer = (payload = '1.7\n%pdf-body') => Buffer.concat([
  Buffer.from('%PDF-', 'ascii'),
  Buffer.from(payload, 'ascii'),
]);

describe('compliance/documentStorage', () => {
  describe('detectMagicMimeType & validateDocumentUpload', () => {
    it('accepts valid JPEG, PNG, and PDF buffers with matching extensions', () => {
      const jpeg = validateDocumentUpload(makeJpegBuffer(), {
        key: 'kyc/u1/passport.jpg.enc',
        declaredContentType: 'image/jpeg',
      });
      assert.equal(jpeg.contentType, 'image/jpeg');

      const png = validateDocumentUpload(makePngBuffer(), {
        filename: 'national-id.png',
        declaredContentType: 'image/png',
      });
      assert.equal(png.contentType, 'image/png');

      const pdf = validateDocumentUpload(makePdfBuffer(), {
        key: 'kyc/u1/utility-bill.pdf',
        declaredContentType: 'application/pdf',
      });
      assert.equal(pdf.contentType, 'application/pdf');
      assert.deepEqual(ALLOWED_MIME_TYPES, ['image/jpeg', 'image/png', 'application/pdf']);
    });

    it('rejects oversized uploads exceeding 5 MB cap', () => {
      const oversized = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        Buffer.alloc(MAX_UPLOAD_BYTES),
      ]);

      assert.throws(
        () => validateDocumentUpload(oversized, { key: 'kyc/u1/huge.jpg' }),
        (err) => err.code === 'DOCUMENT_TOO_LARGE'
      );
    });

    it('rejects empty buffers and non-Buffer inputs', () => {
      assert.throws(
        () => validateDocumentUpload(Buffer.alloc(0), { key: 'kyc/u1/empty.jpg' }),
        (err) => err.code === 'EMPTY_DOCUMENT'
      );
      assert.throws(
        () => validateDocumentUpload('not-a-buffer', { key: 'kyc/u1/bad.jpg' }),
        (err) => err.code === 'INVALID_DOCUMENT_BUFFER'
      );
    });

    it('rejects executables and scripts masquerading as .jpg or .pdf (spoofed extensions)', () => {
      const elfBinary = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
      const peBinary = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
      const shellScript = Buffer.from('#!/bin/sh\necho pwned\n', 'utf8');
      const htmlDoc = Buffer.from('<html><script>alert(1)</script></html>', 'utf8');

      assert.equal(detectMagicMimeType(elfBinary), null);
      assert.equal(detectMagicMimeType(peBinary), null);

      for (const payload of [elfBinary, peBinary, shellScript, htmlDoc]) {
        assert.throws(
          () => validateDocumentUpload(payload, { filename: 'passport.jpg', declaredContentType: 'image/jpeg' }),
          (err) => err.code === 'UNSUPPORTED_DOCUMENT_TYPE'
        );
      }
    });

    it('rejects cross-type spoofed extensions and mismatched Content-Type headers', () => {
      // Valid PNG magic bytes with spoofed .jpg extension
      assert.throws(
        () => validateDocumentUpload(makePngBuffer(), { filename: 'spoofed.jpg' }),
        (err) => err.code === 'SPOOFED_DOCUMENT_EXTENSION'
      );

      // Valid JPEG magic bytes with disallowed .exe extension
      assert.throws(
        () => validateDocumentUpload(makeJpegBuffer(), { filename: 'payload.exe' }),
        (err) => err.code === 'SPOOFED_DOCUMENT_EXTENSION'
      );

      // Valid PDF magic bytes with mismatched declared Content-Type
      assert.throws(
        () => validateDocumentUpload(makePdfBuffer(), { filename: 'doc.pdf', declaredContentType: 'image/png' }),
        (err) => err.code === 'CONTENT_TYPE_MISMATCH'
      );
    });
  });

  describe('encryptAndUpload & decrypt roundtrip', () => {
    it('encrypts valid KYC documents client-side and decrypts back to exact bytes', async () => {
      const original = makePngBuffer('sensitive-kyc-passport-scan');
      const meta = await encryptAndUpload(original, {
        bucket: 'sendam-kyc-private',
        key: 'kyc/user-42/passport.png.enc',
        declaredContentType: 'image/png',
      });

      assert.equal(meta.contentType, 'image/png');
      assert.equal(meta.sizeBytes, original.length);
      assert.notEqual(meta.ciphertextHex, original.toString('hex'));

      const decrypted = await decrypt(meta);
      assert.deepEqual(decrypted, original);

      const dbUpdate = buildKycMetadataUpdate(meta);
      assert.equal(dbUpdate.metadata.encryptedDocument.contentType, 'image/png');
      assert.equal(dbUpdate.metadata.encryptedDocument.sizeBytes, original.length);
    });

    it('blocks encryptAndUpload on oversized or spoofed uploads before encryption', async () => {
      await assert.rejects(
        () => encryptAndUpload(Buffer.from('not-an-image'), {
          bucket: 'sendam-kyc-private',
          key: 'kyc/user-42/shell.jpg',
        }),
        (err) => err.code === 'UNSUPPORTED_DOCUMENT_TYPE'
      );
    });
  });

  describe('createPresignedReadUrl & verifyPresignedReadUrl', () => {
    it('issues a short-TTL (default 5 min) presigned URL and verifies signature & expiry', async () => {
      const meta = await encryptAndUpload(makeJpegBuffer('kyc-id'), {
        bucket: 'sendam-kyc-private',
        key: 'kyc/user-99/id.jpg.enc',
      });

      const nowMs = 1_700_000_000_000;
      const issued = await createPresignedReadUrl(meta, {
        reviewerId: 'admin_1',
        nowMs,
      });

      assert.equal(issued.expiresInSeconds, DEFAULT_PRESIGNED_URL_TTL_SECONDS);
      assert.equal(issued.contentType, 'image/jpeg');
      assert.ok(issued.contentDisposition.startsWith('attachment;'));

      // Valid within TTL
      const ok = verifyPresignedReadUrl(issued.url, { nowMs: nowMs + 60_000 });
      assert.equal(ok.valid, true);
      assert.equal(ok.bucket, 'sendam-kyc-private');
      assert.equal(ok.key, 'kyc/user-99/id.jpg.enc');
      assert.equal(ok.contentType, 'image/jpeg');
      assert.equal(ok.reviewerId, 'admin_1');

      // Expired after 5 minutes + 1s
      const expired = verifyPresignedReadUrl(issued.url, {
        nowMs: nowMs + (MAX_PRESIGNED_URL_TTL_SECONDS + 1) * 1000,
      });
      assert.equal(expired.valid, false);
      assert.equal(expired.reason, 'expired');

      // Tampered URL fails signature verification
      const tampered = issued.url.replace('id.jpg.enc', 'other.jpg.enc');
      const badSig = verifyPresignedReadUrl(tampered, { nowMs: nowMs + 10_000 });
      assert.equal(badSig.valid, false);
      assert.equal(badSig.reason, 'invalid_signature');
    });

    it('rejects presigned URLs with TTL exceeding 5 minutes (300s) or <= 0', async () => {
      const meta = {
        s3Bucket: 'sendam-kyc-private',
        s3Key: 'kyc/u1/doc.pdf.enc',
        contentType: 'application/pdf',
      };

      await assert.rejects(
        () => createPresignedReadUrl(meta, { ttlSeconds: 301 }),
        (err) => err.code === 'INVALID_PRESIGNED_URL_TTL'
      );

      await assert.rejects(
        () => createPresignedReadUrl(meta, { ttlSeconds: 0 }),
        (err) => err.code === 'INVALID_PRESIGNED_URL_TTL'
      );
    });

    it('delegates to a custom S3 signer while enforcing TTL and Content-Type bounds', async () => {
      const calls = [];
      const meta = {
        s3Bucket: 'sendam-kyc-private',
        s3Key: 'kyc/u1/doc.pdf.enc',
        contentType: 'application/pdf',
      };

      const issued = await createPresignedReadUrl(meta, {
        ttlSeconds: 180,
        reviewerId: 'officer_7',
        signer: async (params) => {
          calls.push(params);
          return 'https://s3.amazonaws.com/sendam-kyc-private/kyc/u1/doc.pdf.enc?X-Amz-Expires=180';
        },
      });

      assert.equal(calls.length, 1);
      assert.equal(calls[0].expiresIn, 180);
      assert.equal(calls[0].responseContentType, 'application/pdf');
      assert.ok(issued.url.includes('X-Amz-Expires=180'));
    });
  });
});
