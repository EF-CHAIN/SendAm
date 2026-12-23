const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { parseRegionalIntent, parseVernacularAmount } = require('../src/voice/intentParser');

describe('Multilingual African Intent Parser (#973)', () => {
  const sample50Phrases = [
    // 1-10: Pidgin & Nigerian English Slang
    { input: 'Send two k to Emeka', expected: { action: 'SEND', amount: 2000, currency: 'NGN', recipient: 'Emeka' } },
    { input: 'dash Amina 10k', expected: { action: 'SEND', amount: 10000, currency: 'NGN', recipient: 'Amina' } },
    { input: 'transfer 5k naira give Chidi', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Chidi' } },
    { input: 'send 2.5k to Blessing', expected: { action: 'SEND', amount: 2500, currency: 'NGN', recipient: 'Blessing' } },
    { input: 'drop 50k for Mama', expected: { action: 'SEND', amount: 50000, currency: 'NGN', recipient: 'Mama' } },
    { input: 'throw 15k to Obi', expected: { action: 'SEND', amount: 15000, currency: 'NGN', recipient: 'Obi' } },
    { input: 'pay 20k naira give Ngozi', expected: { action: 'SEND', amount: 20000, currency: 'NGN', recipient: 'Ngozi' } },
    { input: 'wire 3k to Ahmed', expected: { action: 'SEND', amount: 3000, currency: 'NGN', recipient: 'Ahmed' } },
    { input: 'dash Tunde 1000 naira', expected: { action: 'SEND', amount: 1000, currency: 'NGN', recipient: 'Tunde' } },
    { input: 'send 50 quid to John', expected: { action: 'SEND', amount: 50, currency: 'GBP', recipient: 'John' } },

    // 11-20: Hausa Phrases
    { input: 'Ba Aminu dubu biyar', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Aminu' } },
    { input: 'Aika dubu biyu ga Fatima', expected: { action: 'SEND', amount: 2000, currency: 'NGN', recipient: 'Fatima' } },
    { input: 'Tura dubu goma ga Musa', expected: { action: 'SEND', amount: 10000, currency: 'NGN', recipient: 'Musa' } },
    { input: 'Ba Zainab dari biyar', expected: { action: 'SEND', amount: 500, currency: 'NGN', recipient: 'Zainab' } },
    { input: 'Aika dubu daya ga Aliyu', expected: { action: 'SEND', amount: 1000, currency: 'NGN', recipient: 'Aliyu' } },
    { input: 'Tura dubu uku ga Ibrahim', expected: { action: 'SEND', amount: 3000, currency: 'NGN', recipient: 'Ibrahim' } },
    { input: 'Ba Sani dubu hudu', expected: { action: 'SEND', amount: 4000, currency: 'NGN', recipient: 'Sani' } },
    { input: 'Aika dubu shida ga Maryam', expected: { action: 'SEND', amount: 6000, currency: 'NGN', recipient: 'Maryam' } },
    { input: 'Tura dubu bakwai ga Usman', expected: { action: 'SEND', amount: 7000, currency: 'NGN', recipient: 'Usman' } },
    { input: 'Ba Bilkisu dubu takwas', expected: { action: 'SEND', amount: 8000, currency: 'NGN', recipient: 'Bilkisu' } },

    // 21-30: Yoruba Phrases
    { input: 'Fi egberun meji ranse si Tayo', expected: { action: 'SEND', amount: 2000, currency: 'NGN', recipient: 'Tayo' } },
    { input: 'Fi 2k naira ranse si Bola', expected: { action: 'SEND', amount: 2000, currency: 'NGN', recipient: 'Bola' } },
    { input: 'Gbe 5000 naira fun Ade', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Ade' } },
    { input: 'San egberun marun fun Femi', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Femi' } },
    { input: 'Fi egberun kan ranse si Kunle', expected: { action: 'SEND', amount: 1000, currency: 'NGN', recipient: 'Kunle' } },
    { input: 'Gbe egberun meta fun Segun', expected: { action: 'SEND', amount: 3000, currency: 'NGN', recipient: 'Segun' } },
    { input: 'San 10k fun Bukola', expected: { action: 'SEND', amount: 10000, currency: 'NGN', recipient: 'Bukola' } },
    { input: 'Fi egberun mewaa ranse si Folake', expected: { action: 'SEND', amount: 10000, currency: 'NGN', recipient: 'Folake' } },
    { input: 'Gbe egberun merin fun Yemi', expected: { action: 'SEND', amount: 4000, currency: 'NGN', recipient: 'Yemi' } },
    { input: 'San egberun mefa fun Funke', expected: { action: 'SEND', amount: 6000, currency: 'NGN', recipient: 'Funke' } },

    // 31-40: Swahili Phrases
    { input: 'Tuma elfu mbili kwa Juma', expected: { action: 'SEND', amount: 2000, currency: 'KES', recipient: 'Juma' } },
    { input: 'Lipa elfu moja shillingi kwa Mwangi', expected: { action: 'SEND', amount: 1000, currency: 'KES', recipient: 'Mwangi' } },
    { input: 'Hamisha mia tano kwa Asha', expected: { action: 'SEND', amount: 500, currency: 'KES', recipient: 'Asha' } },
    { input: 'Tuma elfu tano kwa Kipchoge', expected: { action: 'SEND', amount: 5000, currency: 'KES', recipient: 'Kipchoge' } },
    { input: 'Lipa 500 bob kwa Wanjiku', expected: { action: 'SEND', amount: 500, currency: 'KES', recipient: 'Wanjiku' } },
    { input: 'Hamisha elfu kumi kwa Omondi', expected: { action: 'SEND', amount: 10000, currency: 'KES', recipient: 'Omondi' } },
    { input: 'Tuma 3000 shillings kwa Kamau', expected: { action: 'SEND', amount: 3000, currency: 'KES', recipient: 'Kamau' } },
    { input: 'Lipa elfu tatu kwa Njeri', expected: { action: 'SEND', amount: 3000, currency: 'KES', recipient: 'Njeri' } },
    { input: 'Tuma mia mbili kwa Otieno', expected: { action: 'SEND', amount: 200, currency: 'KES', recipient: 'Otieno' } },
    { input: 'Hamisha elfu nne kwa Mutua', expected: { action: 'SEND', amount: 4000, currency: 'KES', recipient: 'Mutua' } },

    // 41-50: Ghanaian English / Cedis & Crypto / USD Phrases
    { input: 'Transfer 50 cedis to Kofi', expected: { action: 'SEND', amount: 50, currency: 'GHS', recipient: 'Kofi' } },
    { input: 'Send 100 cedi give Kwame', expected: { action: 'SEND', amount: 100, currency: 'GHS', recipient: 'Kwame' } },
    { input: 'dash Ama 20 cedis', expected: { action: 'SEND', amount: 20, currency: 'GHS', recipient: 'Ama' } },
    { input: 'pay 500 ghs to Abena', expected: { action: 'SEND', amount: 500, currency: 'GHS', recipient: 'Abena' } },
    { input: 'transfer 250 cedis to Yaw', expected: { action: 'SEND', amount: 250, currency: 'GHS', recipient: 'Yaw' } },
    { input: 'Send 100 dollars to Grace', expected: { action: 'SEND', amount: 100, currency: 'USD', recipient: 'Grace' } },
    { input: 'Pay 25 bucks to Dave', expected: { action: 'SEND', amount: 25, currency: 'USD', recipient: 'Dave' } },
    { input: 'transfer 50 usdc to Alice', expected: { action: 'SEND', amount: 50, currency: 'USDC', recipient: 'Alice' } },
    { input: 'send 150 xlm to Bob', expected: { action: 'SEND', amount: 150, currency: 'XLM', recipient: 'Bob' } },
    { input: 'Dash Akosua 75 cedis', expected: { action: 'SEND', amount: 75, currency: 'GHS', recipient: 'Akosua' } },
  ];

  test('successfully parses all 50 sample regional phrases into structured JSON', () => {
    assert.equal(sample50Phrases.length, 50, 'Exactly 50 sample phrases must be evaluated');

    sample50Phrases.forEach(({ input, expected }, idx) => {
      const parsed = parseRegionalIntent(input);
      assert.ok(parsed, `Failed to parse phrase #${idx + 1}: "${input}"`);
      assert.equal(parsed.action, expected.action, `Phrase #${idx + 1} "${input}": action mismatch`);
      assert.equal(parsed.amount, expected.amount, `Phrase #${idx + 1} "${input}": amount mismatch`);
      assert.equal(parsed.currency, expected.currency, `Phrase #${idx + 1} "${input}": currency mismatch`);
      assert.equal(parsed.recipient, expected.recipient, `Phrase #${idx + 1} "${input}": recipient mismatch`);
    });
  });

  test('handles memos within regional phrases', () => {
    const withMemo = parseRegionalIntent('Send two k to Emeka with memo: groceries');
    assert.ok(withMemo);
    assert.equal(withMemo.amount, 2000);
    assert.equal(withMemo.recipient, 'Emeka');
    assert.equal(withMemo.memo, 'groceries');
  });

  test('parseVernacularAmount handles standalone numbers and slang tokens', () => {
    assert.equal(parseVernacularAmount(['2k']), 2000);
    assert.equal(parseVernacularAmount(['2.5k']), 2500);
    assert.equal(parseVernacularAmount(['50']), 50);
    assert.equal(parseVernacularAmount(['two', 'k']), 2000);
    assert.equal(parseVernacularAmount(['dubu', 'biyar']), 5000);
    assert.equal(parseVernacularAmount(['elfu', 'mbili']), 2000);
    assert.equal(parseVernacularAmount(['egberun', 'meji']), 2000);
  });
});

describe('Multilingual Currency, Slang & Edge-Case Intent Parsing (#1112)', () => {
  const multilingualEdgeCases = [
    // Nigerian Pidgin & conversational prefixes/suffixes
    { input: 'abeg send 5k to Chidi', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Chidi', language: 'english_pidgin' } },
    { input: 'abeg dash Emeka 2.5k', expected: { action: 'SEND', amount: 2500, currency: 'NGN', recipient: 'Emeka', language: 'english_pidgin' } },
    { input: 'make you send 10k give Ada', expected: { action: 'SEND', amount: 10000, currency: 'NGN', recipient: 'Ada', language: 'english_pidgin' } },
    { input: 'oya drop 2.5k for Mama', expected: { action: 'SEND', amount: 2500, currency: 'NGN', recipient: 'Mama', language: 'english_pidgin' } },
    { input: 'biko send 5k to Chidi', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Chidi', language: 'english_pidgin' } },
    { input: 'send 5k to Chidi abeg', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Chidi', language: 'english_pidgin' } },
    { input: 'please, credit Chidi 15k', expected: { action: 'SEND', amount: 15000, currency: 'NGN', recipient: 'Chidi', language: 'english_pidgin' } },
    { input: 'abeg bro, transfer 1.5k to Tunde', expected: { action: 'SEND', amount: 1500, currency: 'NGN', recipient: 'Tunde', language: 'english_pidgin' } },

    // Currency symbols & comma-formatted numbers
    { input: 'abeg send ₦5k to Chidi', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Chidi', language: 'english_pidgin' } },
    { input: 'send ₦5,000 to Ada', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Ada', language: 'english_pidgin' } },
    { input: 'pay ₦2.5k to Emeka', expected: { action: 'SEND', amount: 2500, currency: 'NGN', recipient: 'Emeka', language: 'english_pidgin' } },
    { input: 'send $20 to Alice', expected: { action: 'SEND', amount: 20, currency: 'USD', recipient: 'Alice', language: 'english_pidgin' } },
    { input: 'transfer US$25.50 to Grace', expected: { action: 'SEND', amount: 25.5, currency: 'USD', recipient: 'Grace', language: 'english_pidgin' } },
    { input: 'send €30 to Pierre', expected: { action: 'SEND', amount: 30, currency: 'EUR', recipient: 'Pierre', language: 'english_pidgin' } },
    { input: 'pay £50 to John', expected: { action: 'SEND', amount: 50, currency: 'GBP', recipient: 'John', language: 'english_pidgin' } },
    { input: 'send ₵100 to Kofi', expected: { action: 'SEND', amount: 100, currency: 'GHS', recipient: 'Kofi', language: 'english_pidgin' } },
    { input: 'transfer GH₵75 to Ama', expected: { action: 'SEND', amount: 75, currency: 'GHS', recipient: 'Ama', language: 'english_pidgin' } },
    { input: 'send 1.5m naira to Chidi', expected: { action: 'SEND', amount: 1500000, currency: 'NGN', recipient: 'Chidi', language: 'english_pidgin' } },

    // Igbo phrasing
    { input: 'Zipu 5k nye Chidi', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Chidi', language: 'igbo' } },
    { input: 'Biko zipu puku ise nye Ada', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Ada', language: 'igbo' } },
    { input: 'Ziga puku abuo nye Emeka', expected: { action: 'SEND', amount: 2000, currency: 'NGN', recipient: 'Emeka', language: 'igbo' } },
    { input: 'Nye Ngozi 3k', expected: { action: 'SEND', amount: 3000, currency: 'NGN', recipient: 'Ngozi', language: 'igbo' } },
    { input: 'Kwuo ₦2,500 nye Obi', expected: { action: 'SEND', amount: 2500, currency: 'NGN', recipient: 'Obi', language: 'igbo' } },
    { input: 'Zipu 2.5k maka Ngozi', expected: { action: 'SEND', amount: 2500, currency: 'NGN', recipient: 'Ngozi', language: 'igbo' } },

    // French phrasing
    { input: 'envoyer 20 USDC à Amadou', expected: { action: 'SEND', amount: 20, currency: 'USDC', recipient: 'Amadou', language: 'french' } },
    { input: 'envoie 5000 FCFA a Fatou', expected: { action: 'SEND', amount: 5000, currency: 'XOF', recipient: 'Fatou', language: 'french' } },
    { input: 'transférer €30 pour Jean', expected: { action: 'SEND', amount: 30, currency: 'EUR', recipient: 'Jean', language: 'french' } },
    { input: 'payer 2.5k XOF à Moussa', expected: { action: 'SEND', amount: 2500, currency: 'XOF', recipient: 'Moussa', language: 'french' } },
    { input: 'svp envoyer deux mille FCFA à Aïssatou', expected: { action: 'SEND', amount: 2000, currency: 'XOF', recipient: 'Aïssatou', language: 'french' } },
    { input: 'envoyer 50 dollars à Marie', expected: { action: 'SEND', amount: 50, currency: 'USD', recipient: 'Marie', language: 'french' } },
    { input: 'vire 100 EUR vers Paul', expected: { action: 'SEND', amount: 100, currency: 'EUR', recipient: 'Paul', language: 'french' } },

    // Yoruba, Hausa, Swahili with polite prefixes & currency symbols
    { input: 'Jowo fi ₦5k ranse si Tayo', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Tayo', language: 'yoruba' } },
    { input: 'Ba Aminu ₦2.5k', expected: { action: 'SEND', amount: 2500, currency: 'NGN', recipient: 'Aminu', language: 'hausa' } },
    { input: 'Tura 5,000 naira ga Musa', expected: { action: 'SEND', amount: 5000, currency: 'NGN', recipient: 'Musa', language: 'hausa' } },
    { input: 'Tafadhali tuma KSh 500 kwa Wanjiku', expected: { action: 'SEND', amount: 500, currency: 'KES', recipient: 'Wanjiku', language: 'swahili' } },
    { input: 'Lipa KSh500 kwa Juma', expected: { action: 'SEND', amount: 500, currency: 'KES', recipient: 'Juma', language: 'swahili' } },
  ];

  test('parses 35+ mixed multilingual, slang, and currency-symbol phrases accurately', () => {
    assert.ok(multilingualEdgeCases.length >= 25, 'Must evaluate at least 25 multilingual edge cases');

    multilingualEdgeCases.forEach(({ input, expected }, idx) => {
      const parsed = parseRegionalIntent(input);
      assert.ok(parsed, `Failed to parse case #${idx + 1}: "${input}"`);
      assert.equal(parsed.action, expected.action, `Case #${idx + 1} "${input}": action mismatch`);
      assert.equal(parsed.amount, expected.amount, `Case #${idx + 1} "${input}": amount mismatch`);
      assert.equal(parsed.currency, expected.currency, `Case #${idx + 1} "${input}": currency mismatch`);
      assert.equal(parsed.recipient, expected.recipient, `Case #${idx + 1} "${input}": recipient mismatch`);
      assert.equal(parsed.language, expected.language, `Case #${idx + 1} "${input}": language mismatch`);
    });
  });

  test('normalizes 5k and valid numeric k/m suffixes without false positives', () => {
    // Valid numeric suffixes
    assert.equal(parseVernacularAmount(['5k']), 5000);
    assert.equal(parseVernacularAmount(['5K']), 5000);
    assert.equal(parseVernacularAmount(['2.5k']), 2500);
    assert.equal(parseVernacularAmount(['0.5k']), 500);
    assert.equal(parseVernacularAmount(['1.15k']), 1150);
    assert.equal(parseVernacularAmount(['5', 'k']), 5000);
    assert.equal(parseVernacularAmount(['2.5', 'k']), 2500);
    assert.equal(parseVernacularAmount(['1.5m']), 1500000);
    assert.equal(parseVernacularAmount(['5,000']), 5000);

    // Invalid / false-positive suffixes must return null
    const falsePositives = [
      ['k'],
      ['m'],
      ['.k'],
      ['.5k'],
      ['5.k'],
      ['2.5.5k'],
      ['5kilo'],
      ['5kg'],
      ['5km'],
      ['5kobo'],
      ['5kk'],
      ['5k5'],
      ['a5k'],
      ['k5'],
      ['5ml'],
      ['5,0'],
      ['-5k'],
      ['5k', '10k'],
      ['5k', 'or', '10k'],
      ['5k', 'apples'],
    ];

    falsePositives.forEach((tokens) => {
      assert.equal(
        parseVernacularAmount(tokens),
        null,
        `Expected false-positive tokens ${JSON.stringify(tokens)} to return null`,
      );
    });
  });

  test('rejects false-positive k suffixes in full phrases with clarification intents', () => {
    const falsePositivePhrases = [
      'send 5kilo to Chidi',
      'send 5km to Chidi',
      'send 5kobo to Chidi',
      'send 5kk to Chidi',
      'send 2.5.5k to Chidi',
      'send .k to Chidi',
      'send k to Chidi',
      'abeg send 5k5 to Ada',
    ];

    falsePositivePhrases.forEach((input) => {
      const parsed = parseRegionalIntent(input);
      assert.ok(parsed, `Expected clarification intent for "${input}"`);
      assert.equal(parsed.action, 'CLARIFY', `"${input}" must return CLARIFY`);
      assert.equal(parsed.needsClarification, true);
      assert.equal(parsed.reason, 'AMBIGUOUS_AMOUNT', `"${input}" reason mismatch`);
    });
  });

  test('returns explicit clarification intents for negative and zero amounts', () => {
    const negativeCases = [
      'send -5k to Chidi',
      'abeg send -2.5k to Ada',
      'pay -$50 to John',
      'pay $-50 to John',
      'dash Emeka -1000',
      'envoyer -20 USDC à Amadou',
      'send minus 500 to Chidi',
      'Ba Aminu -5k',
      'Fi -2k ranse si Bola',
    ];

    negativeCases.forEach((input) => {
      const parsed = parseRegionalIntent(input);
      assert.ok(parsed, `Expected clarification intent for "${input}"`);
      assert.equal(parsed.action, 'CLARIFY', `"${input}" must return CLARIFY`);
      assert.equal(parsed.needsClarification, true);
      assert.equal(parsed.reason, 'NEGATIVE_AMOUNT', `"${input}" reason mismatch`);
      assert.ok(typeof parsed.message === 'string' && parsed.message.length > 0);
    });

    const zeroCases = [
      'send 0 to Chidi',
      'send 0k to Emeka',
      'pay $0 to Alice',
      'envoyer 0 USDC à Jean',
      'send zero to Chidi',
    ];

    zeroCases.forEach((input) => {
      const parsed = parseRegionalIntent(input);
      assert.ok(parsed, `Expected clarification intent for "${input}"`);
      assert.equal(parsed.action, 'CLARIFY', `"${input}" must return CLARIFY`);
      assert.equal(parsed.needsClarification, true);
      assert.equal(parsed.reason, 'ZERO_AMOUNT', `"${input}" reason mismatch`);
    });
  });

  test('returns explicit clarification intents for ambiguous amounts and conflicting currencies', () => {
    const ambiguousCases = [
      'send 5k or 10k to Chidi',
      'send 5k-10k to Chidi',
      'send 5k/10k to Chidi',
      'send around 5k to Chidi',
      'send ~5k to Chidi',
      'send maybe 2.5k to Ada',
      'send 5k to 10k to Chidi',
      'abeg send some money to Chidi',
      'send $50 naira to Chidi',
      'send ₦5k USD to Emeka',
      'envoyer 10 ou 20 USDC à Amadou',
      'send to Chidi',
    ];

    ambiguousCases.forEach((input) => {
      const parsed = parseRegionalIntent(input);
      assert.ok(parsed, `Expected clarification intent for "${input}"`);
      assert.equal(parsed.action, 'CLARIFY', `"${input}" must return CLARIFY`);
      assert.equal(parsed.needsClarification, true);
      assert.equal(parsed.reason, 'AMBIGUOUS_AMOUNT', `"${input}" reason mismatch`);
      assert.ok(typeof parsed.message === 'string' && parsed.message.length > 0);
    });
  });

  test('returns explicit clarification intent when recipient is missing (e.g. "envoyer 20 USDC")', () => {
    const frenchMissingRecipient = parseRegionalIntent('envoyer 20 USDC');
    assert.ok(frenchMissingRecipient);
    assert.equal(frenchMissingRecipient.action, 'CLARIFY');
    assert.equal(frenchMissingRecipient.needsClarification, true);
    assert.equal(frenchMissingRecipient.reason, 'MISSING_RECIPIENT');
    assert.equal(frenchMissingRecipient.amount, 20);
    assert.equal(frenchMissingRecipient.currency, 'USDC');
    assert.equal(frenchMissingRecipient.language, 'french');

    const pidginMissingRecipient = parseRegionalIntent('abeg send 5k');
    assert.ok(pidginMissingRecipient);
    assert.equal(pidginMissingRecipient.action, 'CLARIFY');
    assert.equal(pidginMissingRecipient.reason, 'MISSING_RECIPIENT');
    assert.equal(pidginMissingRecipient.amount, 5000);
    assert.equal(pidginMissingRecipient.currency, 'NGN');

    const igboMissingRecipient = parseRegionalIntent('zipu 2.5k');
    assert.ok(igboMissingRecipient);
    assert.equal(igboMissingRecipient.action, 'CLARIFY');
    assert.equal(igboMissingRecipient.reason, 'MISSING_RECIPIENT');
    assert.equal(igboMissingRecipient.amount, 2500);
    assert.equal(igboMissingRecipient.currency, 'NGN');
    assert.equal(igboMissingRecipient.language, 'igbo');
  });

  test('returns null for non-payment utterances and empty inputs', () => {
    for (const input of ['hello', 'balance', 'how are you', '', '   ', null, undefined, 42]) {
      assert.equal(parseRegionalIntent(input), null, `Expected null for non-payment input: ${String(input)}`);
    }
  });
});
