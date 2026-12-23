const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const injectMock = (relativeFromSrc, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const mockTransaction = {
  id: 'tx_abc123',
  txHash: 'stellar_hash_xyz',
  asset: 'XLM',
  amount: '50.0000000',
  status: 'success',
  createdAt: new Date('2026-08-26T12:00:00.000Z'),
  recipientPhoneNumber: '+2348012345678',
  destination: 'GABC123recipient',
  quoteId: 'quote_123',
  metadata: { fee: '0.5000000' },
  user: {
    phoneNumber: '+2348033334444',
  },
};

const prismaMock = {
  transaction: {
    findUnique: async ({ where }) => {
      if (where.id === 'tx_abc123') {
        return mockTransaction;
      }
      return null;
    },
  },
  notification: {
    create: async ({ data }) => ({ id: 'notif_1', ...data }),
  },
};

injectMock('common/prisma', prismaMock);

const { verifyReceipt } = require('../src/controllers/receipt.controller');
const {
  buildStandardReceipt,
  describeTransaction,
  formatChannelReceiptMessage,
  recordReceiptDeliveryEvent,
} = require('../src/services/receipt.service');

test('buildStandardReceipt formats complete financial metadata', () => {
  const receipt = buildStandardReceipt(mockTransaction, { mask: true });

  assert.equal(receipt.receiptId, 'SDA-tx_abc123');
  assert.equal(receipt.transactionHash, 'stellar_hash_xyz');
  assert.equal(receipt.asset, 'XLM');
  assert.equal(receipt.amount, '50.0000000');
  assert.equal(receipt.fee, '0.5000000');
  assert.equal(receipt.status, 'success');
  assert.equal(receipt.timestamp, '2026-08-26T12:00:00.000Z');
  assert.equal(receipt.parties.sender, '+234******4444');
  assert.equal(receipt.parties.recipient, '+234******5678');
});

test('formatChannelReceiptMessage produces standard structured message', () => {
  const receipt = buildStandardReceipt(mockTransaction, { mask: true });
  const msg = formatChannelReceiptMessage(receipt);

  assert.ok(msg.includes('✅ *Payment*'));
  assert.ok(msg.includes('*Status:* sent'));
  assert.ok(msg.includes('Receipt ID:'));
  assert.ok(msg.includes('50.00 XLM'));
  assert.ok(msg.includes('Fee:'));
  assert.ok(msg.includes('+234******5678'));
  assert.ok(msg.includes('https://send-am-web.vercel.app/receipt/SDA-tx_abc123'));
});

// #1272: every status in plain words.
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const STATUS_WORDS = [
  ['processing', '⏳', 'on its way', 'en cours'],
  ['pending', '⏳', 'on its way', 'en cours'],
  ['success', '✅', 'sent', 'envoyé'],
  ['failed', '❌', 'failed, not sent', 'échoué, non envoyé'],
  ['expired', '❌', 'expired, not sent', 'expiré, non envoyé'],
  ['cancelled', '❌', 'cancelled, not sent', 'annulé, non envoyé'],
  ['reversed', '↩️', 'refunded to your balance', 'remboursé sur votre solde'],
  ['resolved', 'ℹ️', 'closed by our team', 'clôturé par notre équipe'],
  ['escalated', 'ℹ️', 'being checked by our team', 'en cours de vérification par notre équipe'],
  ['some_new_status', 'ℹ️', 'being checked by our team', 'en cours de vérification par notre équipe'],
];

for (const [status, emoji, en, fr] of STATUS_WORDS) {
  test(`the receipt describes ${status} in en and fr`, () => {
    const receipt = buildStandardReceipt({ ...mockTransaction, status });
    for (const [locale, title, label, words] of [['en', 'Payment', 'Status:', en], ['fr', 'Paiement', 'Statut :', fr]]) {
      const lines = formatChannelReceiptMessage(receipt, { locale }).split('\n');
      assert.equal(lines[0], `${emoji} *${title}*`);
      assert.equal(lines[3], `• *${label}* ${words}`);
      assert.doesNotMatch(lines.join('\n'), ISO_TIMESTAMP);
      if (!words.startsWith(status)) assert.ok(!lines.join('\n').includes(status));
    }
  });
}

test('describeTransaction words follow the direction of the money', () => {
  const cases = [
    ['withdraw', 'success', 'Withdrawal', 'paid out'],
    ['withdrawal', 'failed', 'Withdrawal', 'failed, not paid out'],
    ['withdrawal', 'reversed', 'Withdrawal', 'refunded to your balance'],
    ['deposit', 'completed', 'Deposit', 'received'],
    ['deposit', 'refunded', 'Deposit', 'refunded'],
    ['refund', 'success', 'Refund', 'received'],
    ['refund', 'pending', 'Refund', 'on its way'],
  ];
  for (const [type, status, typeWord, statusWord] of cases) {
    assert.deepEqual(describeTransaction({ type, status }), { type: typeWord, status: statusWord });
  }
});

test('every type and status has its own catalog text in every locale', () => {
  for (const locale of ['en', 'fr', 'es']) {
    for (const type of ['send', 'refund', 'deposit', 'withdrawal']) {
      for (const [status] of STATUS_WORDS) {
        const words = describeTransaction({ type, status }, locale);
        assert.doesNotMatch(`${words.type} ${words.status}`, /tx_/);
      }
    }
  }
});

test('the receipt shows the local time, contact name and localized amounts', () => {
  const receipt = buildStandardReceipt(mockTransaction);
  const msg = formatChannelReceiptMessage(receipt, { locale: 'fr', phoneNumber: '+2348033334444', recipientLabel: 'Ada' });
  assert.match(msg, /\*Heure :\* 26 août 2026.*13:00.*UTC\+1/);
  assert.match(msg, /\*Destinataire :\* Ada/);
  assert.match(msg, /\*Montant :\* 50,00 XLM/);
  assert.match(formatChannelReceiptMessage(receipt), /\*Time:\* .*12:00\sPM UTC/);
});

test('recordReceiptDeliveryEvent logs delivery event without throwing', async () => {
  await recordReceiptDeliveryEvent({
    receiptId: 'SDA-tx_abc123',
    transactionId: 'tx_abc123',
    userId: 'user_1',
    channel: 'whatsapp',
    status: 'delivered',
    recipient: '+2348012345678',
    db: prismaMock,
  });
});

test('verifyReceipt resolves existing receipt with privacy-safe masking', async () => {
  const req = {
    params: { id: 'SDA-tx_abc123' },
  };

  let responseData = null;
  let responseStatus = null;

  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      responseStatus = this.statusCode;
      responseData = data;
      return this;
    },
  };

  await verifyReceipt(req, res, (err) => {
    if (err) assert.fail(err);
  });

  assert.equal(responseStatus, 200);
  assert.ok(responseData.success);
  assert.equal(responseData.data.receipt.receiptId, 'SDA-tx_abc123');
  assert.equal(responseData.data.receipt.transactionHash, 'stellar_hash_xyz');
  assert.equal(responseData.data.receipt.amount, '50.0000000');
  assert.equal(responseData.data.receipt.fee, '0.5000000');
  
  // Verify parties are masked correctly
  assert.equal(responseData.data.receipt.parties.sender, '+234******4444');
  assert.equal(responseData.data.receipt.parties.recipient, '+234******5678');
});

test('verifyReceipt returns 404 for unknown receipt', async () => {
  const req = {
    params: { id: 'SDA-unknown' },
  };

  let responseData = null;
  let responseStatus = null;

  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      responseStatus = this.statusCode;
      responseData = data;
      return this;
    },
  };

  await verifyReceipt(req, res, (err) => {
    if (err) assert.fail(err);
  });

  assert.equal(responseStatus, 404);
  assert.equal(responseData.success, false);
});
