const { canonicalizePhoneNumber } = require('../../src/utils/validators');

// In-memory test double for simMessage.service.js. It also exposes a
// `simMessage` Prisma delegate over the same rows, so a test can let the real
// sim transport (sendTextMessage) write to what the controller reads.
const createFakeSimMessageStore = () => {
  const rows = [];
  let clock = Date.parse('2026-01-01T00:00:00.000Z');

  const insert = ({ phoneNumber, direction, text, interactive, voice }) => {
    clock += 1000;
    const row = { id: `sim_${rows.length + 1}`, phoneNumber, direction, text, interactive, voice, createdAt: new Date(clock) };
    rows.push(row);
    return row;
  };
  const forPhone = (phoneNumber) => rows
    .filter((row) => row.phoneNumber === canonicalizePhoneNumber(phoneNumber))
    .sort((a, b) => a.createdAt - b.createdAt);

  return {
    rows,
    prisma: { simMessage: { create: async ({ data }) => insert(data) } },
    appendMessage: async (message) => insert({
      ...message,
      phoneNumber: canonicalizePhoneNumber(message.phoneNumber),
    }),
    listMessages: async (phoneNumber) => forPhone(phoneNumber),
    listMessagesSince: async (phoneNumber, since) =>
      forPhone(phoneNumber).filter((row) => row.createdAt > new Date(since)),
  };
};

module.exports = createFakeSimMessageStore;
