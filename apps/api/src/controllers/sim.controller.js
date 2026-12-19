const { isValidPhoneNumber, canonicalizePhoneNumber } = require('../utils/validators');
const { sendError } = require('../utils/response');

const serializeMessage = (message) => ({
  id: message.id,
  direction: message.direction,
  text: message.text,
  createdAt: message.createdAt.toISOString(),
});

// `processMessage` defaults to the real assistant pipeline, lazily required
// so tests can inject a fake pipeline without pulling in assistant.service.js
// (and, transitively, the Prisma client) at all.
//
// `store` defaults to the SimMessage table (simMessage.service.js), the same
// table the sim transport writes to, so messages sent outside a request
// (deposit alerts, worker receipts) show up in the conversation too.
const createSimController = ({ processMessage, store } = {}) => {
  const pipeline = processMessage || require('../whatsapp/assistant.service').processMessage;
  const messageStore = store || require('../services/simMessage.service');

  // POST /api/sim/message — runs the real assistant pipeline (the same
  // processMessage the WhatsApp webhook uses) and returns its replies
  // inline, instead of sending them out through Meta.
  const handleMessage = async (req, res, next) => {
    try {
      const { phoneNumber, name, text } = req.body || {};
      if (!isValidPhoneNumber(phoneNumber)) {
        return sendError(res, 'A valid phoneNumber is required');
      }
      if (typeof text !== 'string' || !text.trim()) {
        return sendError(res, 'text is required');
      }

      const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
      await messageStore.appendMessage({ phoneNumber: canonicalPhone, direction: 'in', text });

      const replies = [];
      await pipeline(canonicalPhone, name, text, {
        notify: async (_phoneNumber, replyText) => {
          replies.push(replyText);
          await messageStore.appendMessage({ phoneNumber: canonicalPhone, direction: 'out', text: replyText });
        },
      });

      return res.status(200).json({ replies });
    } catch (error) {
      next(error);
    }
  };

  // GET /api/sim/messages/:phone?since=<ISO date> — the ordered conversation
  // for that phone, optionally narrowed to messages newer than `since`.
  const listMessages = async (req, res, next) => {
    try {
      const { phone } = req.params;
      if (!isValidPhoneNumber(phone)) {
        return sendError(res, 'A valid phone number is required');
      }

      const { since } = req.query;
      if (since !== undefined && Number.isNaN(new Date(since).getTime())) {
        return sendError(res, 'since must be a valid ISO date');
      }

      const canonicalPhone = canonicalizePhoneNumber(phone);
      const history = since === undefined
        ? await messageStore.listMessages(canonicalPhone)
        : await messageStore.listMessagesSince(canonicalPhone, since);

      return res.status(200).json({ messages: history.map(serializeMessage) });
    } catch (error) {
      next(error);
    }
  };

  return { handleMessage, listMessages };
};

module.exports = createSimController;
