'use strict';

// Live transaction feed for the admin console (#1284).
//
// Payments change state in the API and in the worker, so events cross
// processes through Redis pub/sub when Redis is configured. Without Redis
// (local dev) an in-process emitter carries them, which only reaches sockets
// in the same process.
//
// Publishing is best-effort and never throws: the feed is a convenience for
// the console, and a payment must never fail because nobody could be told.

const { EventEmitter } = require('events');
const config = require('../config/env');
const logger = require('../utils/logger');
const { getRedisConnection } = require('../config/redis');

const CHANNEL = 'sendam:admin:transactions';
const EVENT_TYPES = Object.freeze({
  CREATED: 'transaction_created',
  SETTLED: 'transaction_settled',
  UPDATED: 'transaction',
});

const localBus = new EventEmitter();
localBus.setMaxListeners(0);

/** "+2348012345678" -> "+234****5678". Anything short or missing -> null. */
const maskPhone = (phone) => {
  if (!phone || typeof phone !== 'string') return null;
  if (phone.length <= 6) return '***';
  return `${phone.slice(0, 4)}****${phone.slice(-4)}`;
};

const isoOrNull = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/**
 * The only fields that leave the server: no user id, destination address,
 * metadata, hashes or full phone numbers.
 */
const toFeedPayload = (transaction) => ({
  id: String(transaction.id),
  status: transaction.status ?? null,
  type: transaction.type ?? null,
  asset: transaction.asset ?? null,
  amount: transaction.amount == null ? null : String(transaction.amount),
  createdAt: isoOrNull(transaction.createdAt),
  recipientPhoneNumber: maskPhone(transaction.recipientPhoneNumber),
});

/** Event type for a committed status change. */
const eventTypeForStatus = (status) => (status === 'success' ? EVENT_TYPES.SETTLED : EVENT_TYPES.UPDATED);

/** null when Redis is not configured, so callers fall back to the local bus. */
const redisClient = (options) => {
  if (options && 'redis' in options) return options.redis;
  return getRedisConnection(config);
};

/**
 * Publish one transaction event. Resolves once handed off (or dropped);
 * never rejects.
 */
const publishTransactionEvent = async (type, transaction, options = {}) => {
  if (!transaction?.id) return;
  let message;
  try {
    message = { type, payload: toFeedPayload(transaction) };
    const redis = redisClient(options);
    if (redis) {
      await redis.publish(CHANNEL, JSON.stringify(message));
      return;
    }
    localBus.emit(CHANNEL, message);
  } catch (error) {
    logger.warn('admin_feed_publish_failed', { type, message: error?.message || String(error) });
  }
};

/** Fire-and-forget form for payment code paths. */
const notifyTransactionCreated = (transaction, options) => {
  publishTransactionEvent(EVENT_TYPES.CREATED, transaction, options);
};

const notifyTransactionStatus = (transaction, options) => {
  publishTransactionEvent(eventTypeForStatus(transaction?.status), transaction, options);
};

/**
 * Receive every published event. With Redis this opens a dedicated subscriber
 * connection (a subscribed ioredis client cannot run other commands).
 * Returns a function that stops the subscription.
 */
const subscribeToTransactionEvents = (listener, options = {}) => {
  const redis = redisClient(options);
  if (!redis) {
    localBus.on(CHANNEL, listener);
    return async () => { localBus.off(CHANNEL, listener); };
  }

  const subscriber = redis.duplicate();
  subscriber.on('message', (channel, raw) => {
    if (channel !== CHANNEL) return;
    try {
      listener(JSON.parse(raw));
    } catch (error) {
      logger.warn('admin_feed_message_invalid', { message: error?.message || String(error) });
    }
  });
  subscriber.on('error', (error) => {
    logger.warn('admin_feed_subscriber_error', { message: error?.message || String(error) });
  });
  Promise.resolve(subscriber.subscribe(CHANNEL)).catch((error) => {
    logger.error('admin_feed_subscribe_failed', { message: error?.message || String(error) });
  });
  return async () => {
    try {
      await subscriber.unsubscribe(CHANNEL);
    } finally {
      subscriber.disconnect();
    }
  };
};

module.exports = {
  CHANNEL,
  EVENT_TYPES,
  maskPhone,
  toFeedPayload,
  eventTypeForStatus,
  publishTransactionEvent,
  notifyTransactionCreated,
  notifyTransactionStatus,
  subscribeToTransactionEvents,
};
