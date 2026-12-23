'use strict';

// WebSocket endpoint for the admin console's live transaction feed (#1284).
//
//   ws(s)://<api host>/ws
//
// Protocol:
//   client -> {"type":"auth","token":"<admin session token>"}   first message
//   server -> {"type":"auth_ok"}                                then events:
//   server -> {"type":"transaction_created"|"transaction_settled"|"transaction",
//              "payload":{id,status,type,asset,amount,createdAt,recipientPhoneNumber}}
//   client -> {"type":"ping"}   server -> {"type":"pong"}       heartbeat
//
// Authentication uses the same checks as authenticateAdmin + requirePermission
// (middlewares/requireAdmin.js): a valid session token, no pending password
// change, and the admin.read permission. The token is never read from the URL.
// A socket that has not authenticated within AUTH_TIMEOUT_MS is closed.

const { WebSocketServer } = require('ws');
const logger = require('../utils/logger');
const adminAuth = require('../services/adminAuth.service');
const { subscribeToTransactionEvents } = require('./transactionFeed');

const PATH = '/ws';
const AUTH_TIMEOUT_MS = 5000;
const REQUIRED_PERMISSION = 'admin.read';
const MAX_MESSAGE_BYTES = 4 * 1024;

// Close codes in the private 4000-4999 range, so the client can tell them
// apart from network drops.
const CLOSE = Object.freeze({
  UNAUTHORIZED: 4001,
  FORBIDDEN: 4003,
  AUTH_TIMEOUT: 4008,
  BAD_MESSAGE: 4000,
});

const parse = (raw) => {
  try {
    const value = JSON.parse(raw.toString());
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
};

const sendJson = (socket, message) => {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
};

/**
 * Attach the feed to an existing HTTP server. Returns { wss, close }.
 *
 * Options exist for tests: verifyToken / hasPermission (adminAuth.service by
 * default), subscribe (the shared transaction feed by default) and
 * authTimeoutMs.
 */
const attachAdminFeed = (server, options = {}) => {
  const verifyToken = options.verifyToken || adminAuth.verifyToken;
  const hasPermission = options.hasPermission || adminAuth.hasPermission;
  const subscribe = options.subscribe || subscribeToTransactionEvents;
  const authTimeoutMs = options.authTimeoutMs ?? AUTH_TIMEOUT_MS;

  const wss = new WebSocketServer({ server, path: PATH, maxPayload: MAX_MESSAGE_BYTES });
  const authenticated = new Set();

  const unsubscribe = subscribe((message) => {
    if (!message || typeof message.type !== 'string') return;
    const data = JSON.stringify(message);
    for (const socket of authenticated) {
      if (socket.readyState === socket.OPEN) socket.send(data);
    }
  });

  wss.on('connection', (socket) => {
    let state = 'pending'; // pending -> checking -> open
    const authTimer = setTimeout(() => {
      if (state !== 'open') socket.close(CLOSE.AUTH_TIMEOUT, 'Authentication timeout');
    }, authTimeoutMs);

    const reject = (code, reason) => {
      clearTimeout(authTimer);
      socket.close(code, reason);
    };

    socket.on('message', async (raw) => {
      const message = parse(raw);
      if (!message) {
        if (state !== 'open') reject(CLOSE.BAD_MESSAGE, 'Invalid message');
        return;
      }

      if (message.type === 'ping') {
        sendJson(socket, { type: 'pong' });
        return;
      }

      if (state === 'open' || state === 'checking') return;

      if (message.type !== 'auth' || typeof message.token !== 'string' || !message.token) {
        reject(CLOSE.UNAUTHORIZED, 'Authentication required');
        return;
      }

      state = 'checking';
      let admin;
      try {
        admin = await verifyToken(message.token);
      } catch (error) {
        logger.warn('admin_feed_auth_error', { message: error?.message || String(error) });
        admin = null;
      }
      if (!admin) {
        reject(CLOSE.UNAUTHORIZED, 'Unauthorized');
        return;
      }
      if (admin.mustChangePassword) {
        reject(CLOSE.FORBIDDEN, 'Password change required');
        return;
      }
      if (!hasPermission(admin, REQUIRED_PERMISSION)) {
        reject(CLOSE.FORBIDDEN, 'Forbidden');
        return;
      }
      if (socket.readyState !== socket.OPEN) return;

      clearTimeout(authTimer);
      state = 'open';
      authenticated.add(socket);
      sendJson(socket, { type: 'auth_ok' });
    });

    socket.on('close', () => {
      clearTimeout(authTimer);
      authenticated.delete(socket);
    });
    socket.on('error', (error) => {
      logger.warn('admin_feed_socket_error', { message: error?.message || String(error) });
    });
  });

  const close = async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise((resolve) => wss.close(() => resolve()));
    await unsubscribe?.();
  };

  return { wss, close };
};

module.exports = { attachAdminFeed, PATH, AUTH_TIMEOUT_MS, CLOSE };
