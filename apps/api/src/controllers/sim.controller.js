const { isValidPhoneNumber, canonicalizePhoneNumber } = require('../utils/validators');
const { sendError } = require('../utils/response');

const serializeMessage = (message) => ({
  direction: message.direction,
  text: message.text,
  ...(message.interactive ? { interactive: message.interactive } : {}),
  ...(message.voice ? { voice: true } : {}),
  createdAt: message.createdAt.toISOString(),
});

// `processMessage` defaults to the real assistant pipeline, lazily required
// so tests can inject a fake pipeline without pulling in assistant.service.js
// (and, transitively, the Prisma client) at all.
//
// The conversation store is an interim in-memory Map. It stands in for the
// SimMessage table + simMessage.service.js (see issue #9, not merged yet) so
// these endpoints (#10) can ship independently. It resets on process restart
// and isn't shared across instances — swap for the real store once #9 lands.
// The latest transfers for a phone (#1278), so chat-sim can show a transfer's
// real status instead of simulated timers. Same fields the receipt shows.
const SIM_TRANSFER_LIMIT = 10;
const serializeTransfer = (tx) => ({
  id: tx.id,
  receiptId: `SDA-${tx.id}`,
  amount: tx.amount,
  asset: tx.asset,
  status: tx.status,
  txHash: tx.txHash || null,
  explorerUrl: tx.explorerUrl || null,
  createdAt: tx.createdAt instanceof Date ? tx.createdAt.toISOString() : tx.createdAt,
  updatedAt: tx.updatedAt instanceof Date ? tx.updatedAt.toISOString() : tx.updatedAt,
});

// `processSimVoiceNote` likewise defaults to voice.service.js, required on
// first use of /api/sim/voice only.
const createSimController = ({ processMessage, processSimVoiceNote, prisma } = {}) => {
  const pipeline = processMessage || require('../whatsapp/assistant.service').processMessage;
  const voiceNote = (...args) =>
    (processSimVoiceNote || require('../voice/voice.service').processSimVoiceNote)(...args);
  // Lazily required, like the pipeline, so tests that never read transfers
  // don't load the Prisma client.
  const db = () => prisma || require('../common/prisma');
  const conversations = new Map();

  const appendMessage = (phoneNumber, direction, text, interactive, extra) => {
    const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
    const message = {
      direction,
      text,
      ...(interactive ? { interactive } : {}),
      ...(extra || {}),
      createdAt: new Date(),
    };
    const history = conversations.get(canonicalPhone) || [];
    history.push(message);
    conversations.set(canonicalPhone, history);
    return message;
  };

  // POST /api/sim/message — runs the real assistant pipeline (the same
  // processMessage the WhatsApp webhook uses) and returns its replies
  // inline, instead of sending them out through Meta.
  const handleMessage = async (req, res, next) => {
    try {
      const { phoneNumber, name, text, interactiveReplyId } = req.body || {};
      if (!isValidPhoneNumber(phoneNumber)) {
        return sendError(res, 'A valid phoneNumber is required');
      }
      if (typeof text !== 'string' || !text.trim()) {
        return sendError(res, 'text is required');
      }

      const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
      const pipelineText =
        typeof interactiveReplyId === 'string' && interactiveReplyId.trim()
          ? interactiveReplyId.trim()
          : text;
      appendMessage(canonicalPhone, 'in', text);

      const replies = [];
      const messages = [];
      await pipeline(canonicalPhone, name, pipelineText, {
        notify: async (_phoneNumber, replyText, options) => {
          const interactive = options && typeof options === 'object' ? options.interactive : undefined;
          replies.push(replyText);
          messages.push({
            text: replyText,
            ...(interactive ? { interactive } : {}),
          });
          appendMessage(canonicalPhone, 'out', replyText, interactive);
        },
      });

      return res.status(200).json({ replies, messages });
    } catch (error) {
      next(error);
    }
  };

  // POST /api/sim/voice — a simulated voice note (#1281). The transcript is
  // supplied by the simulator, so media download and speaker verification are
  // skipped (listed in `voice.skipped`); everything after transcription runs
  // the same code as a WhatsApp voice note, including the VoiceCommand record
  // (metadata.source = 'sim'), the confidence guard and the readback.
  const handleVoice = async (req, res, next) => {
    try {
      const { phoneNumber, name, transcript } = req.body || {};
      if (!isValidPhoneNumber(phoneNumber)) {
        return sendError(res, 'A valid phoneNumber is required');
      }
      if (typeof transcript !== 'string') {
        return sendError(res, 'transcript is required');
      }

      const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
      appendMessage(canonicalPhone, 'in', transcript, undefined, { voice: true });

      const replies = [];
      const messages = [];
      const notify = async (_phoneNumber, replyText, options) => {
        const interactive = options && typeof options === 'object' ? options.interactive : undefined;
        replies.push(replyText);
        messages.push({
          text: replyText,
          ...(interactive ? { interactive } : {}),
        });
        appendMessage(canonicalPhone, 'out', replyText, interactive);
      };

      const result = await voiceNote({
        phoneNumber: canonicalPhone,
        whatsappName: name,
        transcript,
        notify,
        pipelineOptions: { notify },
      });

      return res.status(200).json({
        replies,
        messages,
        voice: {
          voiceCommandId: result.voiceCommandId,
          source: 'sim',
          status: result.status,
          transcript: result.transcript,
          skipped: result.skipped,
        },
      });
    } catch (error) {
      next(error);
    }
  };

  // GET /api/sim/messages/:phone?since=<ISO date> — the ordered conversation
  // for that phone, optionally narrowed to messages newer than `since`.
  const listMessages = (req, res) => {
    const { phone } = req.params;
    if (!isValidPhoneNumber(phone)) {
      return sendError(res, 'A valid phone number is required');
    }

    const canonicalPhone = canonicalizePhoneNumber(phone);
    let history = conversations.get(canonicalPhone) || [];

    const { since } = req.query;
    if (since !== undefined) {
      const sinceDate = new Date(since);
      if (Number.isNaN(sinceDate.getTime())) {
        return sendError(res, 'since must be a valid ISO date');
      }
      history = history.filter((message) => message.createdAt > sinceDate);
    }

    return res.status(200).json({ messages: history.map(serializeMessage) });
  };

  // GET /api/sim/transfers/:phone — that phone's latest transfers, newest
  // first. An unknown phone has no transfers, not an error.
  const listTransfers = async (req, res, next) => {
    try {
      const { phone } = req.params;
      if (!isValidPhoneNumber(phone)) {
        return sendError(res, 'A valid phone number is required');
      }
      const client = db();
      const user = await client.user.findUnique({
        where: { phoneNumber: canonicalizePhoneNumber(phone) },
        select: { id: true },
      });
      if (!user) return res.status(200).json({ transfers: [] });

      const transactions = await client.transaction.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
        take: SIM_TRANSFER_LIMIT,
        select: {
          id: true, amount: true, asset: true, status: true, txHash: true,
          explorerUrl: true, createdAt: true, updatedAt: true,
        },
      });
      return res.status(200).json({ transfers: transactions.map(serializeTransfer) });
    } catch (error) {
      next(error);
    }
  };

  return { handleMessage, handleVoice, listMessages, listTransfers };
};

module.exports = createSimController;
