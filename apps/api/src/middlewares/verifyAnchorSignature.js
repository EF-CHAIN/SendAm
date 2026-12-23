'use strict';

const config = require('../config/env');
const { verifyAnchorWebhookSignature } = require('../jobs/sep24Poll.job');
const { increment } = require('../observability/metrics');

const SIGNATURE_HEADERS = ['x-sep24-signature', 'x-anchor-signature', 'x-hub-signature-256', 'x-signature'];

const readSignature = (req) => {
  for (const name of SIGNATURE_HEADERS) {
    const value = req.get?.(name) || req.headers?.[name];
    if (value) return value;
  }
  return null;
};

/**
 * Checks that an anchor callback was signed with the shared anchor webhook
 * secret (HMAC-SHA256 over the raw request body).
 *
 * Fails closed: with no secret configured every callback is refused, because
 * an unsigned callback can mark a deposit or withdrawal completed. Signatures
 * are only checked against the raw body captured by the JSON parser, never a
 * re-serialisation of the parsed object.
 *
 * Returns { ok: true } or { ok: false, status, error }.
 */
const checkAnchorSignature = (req, { secret } = {}) => {
  const resolvedSecret = secret !== undefined ? secret : config?.stellar?.anchorWebhookSecret;
  if (!resolvedSecret) {
    return {
      ok: false,
      status: 503,
      error: 'SEP-24 callbacks are disabled: STELLAR_ANCHOR_WEBHOOK_SECRET is not configured',
    };
  }
  const rawBody = req.rawBody;
  if (rawBody === undefined || rawBody === null) {
    return { ok: false, status: 401, error: 'Invalid or missing SEP-24 webhook signature' };
  }
  if (!verifyAnchorWebhookSignature({ rawBody, signature: readSignature(req), secret: resolvedSecret })) {
    return { ok: false, status: 401, error: 'Invalid or missing SEP-24 webhook signature' };
  }
  return { ok: true };
};

const verifyAnchorSignature = (options = {}) => (req, res, next) => {
  const result = checkAnchorSignature(req, options);
  if (!result.ok) {
    increment('sendam_sep24_webhooks_total', {
      status: 'unknown',
      result: result.status === 503 ? 'not_configured' : 'invalid_signature',
    });
    return res.status(result.status).json({ success: false, error: result.error });
  }
  return next();
};

module.exports = { verifyAnchorSignature, checkAnchorSignature, readSignature };
