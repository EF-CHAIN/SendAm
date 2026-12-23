'use strict';

const express = require('express');
const sep24Client = require('../services/sep24.client');
const { writeAuditLog } = require('../common/audit.service');
const { sendSuccess, sendError } = require('../utils/response');
const requireRestApiEnabled = require('../middlewares/requireRestApiEnabled');
const requireRestSession = require('../middlewares/requireRestSession');
const { verifyAnchorSignature } = require('../middlewares/verifyAnchorSignature');

const router = express.Router();

// The anchor's SEP-10 JWT travels in its own header, because `Authorization`
// carries the SendAm REST session. Tokens are never read from the query string,
// where they would end up in access logs.
const extractAnchorJwt = (req) => {
  const header = req.get?.('x-anchor-authorization') || req.headers?.['x-anchor-authorization'] || '';
  if (header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  return typeof req.body?.jwt === 'string' ? req.body.jwt : null;
};

// Only these request fields reach the anchor. Identity (userId, phoneNumber),
// the anchor's server URL, the callback URL and the public base URL used in the
// WhatsApp short link all come from the session and server config, never from
// the caller: taking them from the body let any caller act for another user,
// make the server fetch arbitrary URLs, or put their own link into a SendAm
// WhatsApp message.
const INTERACTIVE_FIELDS = [
  'assetCode', 'asset_code',
  'assetIssuer', 'asset_issuer',
  'amount',
  'account',
  'memo', 'memoType', 'memo_type',
  'lang',
  'claimableBalanceSupported', 'claimable_balance_supported',
];

const pickInteractiveParams = (body = {}) => {
  const params = {};
  for (const key of INTERACTIVE_FIELDS) {
    if (body[key] !== undefined && body[key] !== null && typeof body[key] !== 'object') {
      params[key] = body[key];
    }
  }
  return params;
};

router.use(express.json({
  limit: '100kb',
  verify: (req, res, buf) => {
    // Kept for anchor callback signature checks over the exact bytes received.
    req.rawBody = buf.toString('utf8');
  },
}));
router.use(express.urlencoded({ extended: false, limit: '100kb' }));

router.get('/info', async (req, res) => {
  try {
    const info = await sep24Client.getInfo({ lang: req.query?.lang });
    return sendSuccess(res, info, 'SEP-24 anchor info retrieved');
  } catch (error) {
    return sendError(res, error.message, error.statusCode || 502);
  }
});

const handleInteractiveStart = (kind) => async (req, res) => {
  try {
    const user = req.restUser;
    const result = await sep24Client.startInteractiveFlow({
      ...pickInteractiveParams(req.body),
      kind,
      jwt: extractAnchorJwt(req),
      userId: user.id,
      phoneNumber: user.phoneNumber || null,
    });

    await writeAuditLog({
      actorType: 'user',
      actorId: user.id,
      action: `sep24.${kind}.initiated`,
      entityType: 'Transaction',
      entityId: result.transactionId || result.anchorTransactionId,
      metadata: {
        kind: result.kind,
        anchorTransactionId: result.anchorTransactionId,
        shortCode: result.shortCode,
      },
      req,
    });

    return res.status(200).json({
      success: true,
      message: `Interactive SEP-24 ${kind} session initiated`,
      type: result.type,
      id: result.anchorTransactionId,
      url: result.interactiveUrl,
      shortUrl: result.shortUrl,
      shortCode: result.shortCode,
      data: result,
    });
  } catch (error) {
    await writeAuditLog({
      actorType: 'user',
      actorId: req.restUser?.id || null,
      action: `sep24.${kind}.failed`,
      metadata: { reason: error.message },
      req,
    });
    return sendError(res, error.message, error.statusCode || 400);
  }
};

const requireCustomer = [requireRestApiEnabled, requireRestSession];

router.post('/deposit/interactive', requireCustomer, handleInteractiveStart('deposit'));
router.post('/transactions/deposit/interactive', requireCustomer, handleInteractiveStart('deposit'));
router.post('/withdraw/interactive', requireCustomer, handleInteractiveStart('withdrawal'));
router.post('/transactions/withdraw/interactive', requireCustomer, handleInteractiveStart('withdrawal'));

router.get('/transaction', requireCustomer, async (req, res) => {
  try {
    const transaction = await sep24Client.getTransaction({
      jwt: extractAnchorJwt(req),
      id: req.query?.id,
      stellar_transaction_id: req.query?.stellar_transaction_id || req.query?.stellarTransactionId,
      external_transaction_id: req.query?.external_transaction_id || req.query?.externalTransactionId,
      lang: req.query?.lang,
    });
    return res.status(200).json({
      success: true,
      transaction,
      data: { transaction },
    });
  } catch (error) {
    return sendError(res, error.message, error.statusCode || 400);
  }
});

// Public by design: this is the link sent to the customer on WhatsApp. The JSON
// form returns only what the link itself reveals, never the user id or phone.
router.get('/r/:code', async (req, res) => {
  try {
    const session = await sep24Client.resolveShortLink(req.params.code);
    if (!session || !session.interactiveUrl) {
      return sendError(res, 'Interactive payment link is invalid or has expired', 404);
    }
    if (req.query?.format === 'json') {
      return sendSuccess(res, {
        interactiveUrl: session.interactiveUrl,
        kind: session.kind,
        assetCode: session.assetCode,
        amount: session.amount,
        status: session.status,
        expiresAt: session.expiresAt,
      }, 'Short link resolved');
    }
    return res.redirect(302, session.interactiveUrl);
  } catch (error) {
    return sendError(res, error.message, error.statusCode || 500);
  }
});

router.post('/callback', verifyAnchorSignature(), async (req, res) => {
  try {
    const result = await sep24Client.handleAnchorCallback(req.body);
    await writeAuditLog({
      actorType: 'provider',
      actorId: 'sep24_anchor',
      action: 'sep24.callback.received',
      entityType: 'Transaction',
      entityId: result.transactionId || result.anchorTransactionId,
      metadata: {
        anchorTransactionId: result.anchorTransactionId,
        anchorStatus: result.anchorStatus,
        internalStatus: result.internalStatus,
        kind: result.kind,
      },
      req,
    });
    return sendSuccess(res, result, 'SEP-24 transaction callback processed');
  } catch (error) {
    await writeAuditLog({
      actorType: 'provider',
      actorId: 'sep24_anchor',
      action: 'sep24.callback.failed',
      metadata: { reason: error.message },
      req,
    });
    return sendError(res, error.message, error.statusCode || 400);
  }
});

module.exports = router;
