const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { t, catalog, SUPPORTED_LOCALES } = require('../src/i18n/messages');
const { formatDateByLocale, formatAmountByLocale, getTimeZoneForPhone } = require('../src/i18n/formatters');

test('t returns correct translations and replaces template params', () => {
  assert.equal(t('opt_out_success', {}, 'en').includes('unsubscribed'), true);
  assert.equal(t('opt_out_success', {}, 'fr').includes('d\u00e9sabonn\u00e9'), true);
  assert.equal(t('opt_out_success', {}, 'es').includes('dado de baja'), true);

  assert.equal(
    t('lang_updated', { language: 'Fran\u00e7ais' }, 'fr'),
    'Langue mise \u00e0 jour en Fran\u00e7ais.'
  );

  // Fallback test
  assert.equal(t('non_existent_key', {}, 'fr'), 'non_existent_key');
});

test('lang_unsupported message lists supported languages in each locale', () => {
  const supportedList = 'English, Fran\u00e7ais, Espa\u00f1ol';
  
  assert.equal(
    t('lang_unsupported', { languages: supportedList }, 'en'),
    'Unsupported language. Supported languages: English, Fran\u00e7ais, Espa\u00f1ol.'
  );
  
  assert.equal(
    t('lang_unsupported', { languages: supportedList }, 'fr'),
    'Langue non prise en charge. Langues prises en charge : English, Fran\u00e7ais, Espa\u00f1ol.'
  );
  
  assert.equal(
    t('lang_unsupported', { languages: supportedList }, 'es'),
    'Idioma no compatible. Idiomas admitidos: English, Fran\u00e7ais, Espa\u00f1ol.'
  );
});

test('SUPPORTED_LOCALES contains en, fr, es', () => {
  assert.deepEqual(SUPPORTED_LOCALES, ['en', 'fr', 'es']);
});

test('formatAmountByLocale formats currency and crypto without altering monetary precision', () => {
  assert.equal(formatAmountByLocale('1000.50', 'USD', 'en'), '$1,000.50');
  assert.equal(formatAmountByLocale('1000.50', 'USD', 'fr'), '1\u202f000,50\u00a0$US'); // French USD formatting
  assert.equal(formatAmountByLocale('1000.50', 'USDC', 'en'), '1,000.50 USDC');
  assert.equal(formatAmountByLocale('500', 'XLM', 'es'), '500 XLM');
});

test('formatDateByLocale produces localized date string', () => {
  const date = new Date('2026-08-26T12:00:00Z');
  const enFormatted = formatDateByLocale(date, 'en');
  const frFormatted = formatDateByLocale(date, 'fr');
  assert.equal(typeof enFormatted, 'string');
  assert.equal(typeof frFormatted, 'string');
});

test('getTimeZoneForPhone maps corridor countries and falls back to UTC', () => {
  assert.equal(getTimeZoneForPhone('+2348012345678'), 'Africa/Lagos');
  assert.equal(getTimeZoneForPhone('+233201234567'), 'Africa/Accra');
  assert.equal(getTimeZoneForPhone('+254712345678'), 'Africa/Nairobi');
  assert.equal(getTimeZoneForPhone('+12025550123'), 'UTC');
  assert.equal(getTimeZoneForPhone(undefined), 'UTC');
});

// #1316: deposit and SEP-24 anchor status alerts.

const BACKGROUND_ALERT_KEYS = [
  'deposit_received',
  'deposit_value_hint',
  'deposit_unrecognized_issuer',
  'sep24_action_deposit',
  'sep24_action_withdrawal',
  'sep24_ref',
  'sep24_detail',
  'sep24_link',
  'sep24_stellar_tx',
  'sep24_pending_user_transfer_start',
  'sep24_pending_user_transfer_complete',
  'sep24_pending_trust',
  'sep24_pending_user',
  'sep24_pending_external',
  'sep24_pending_anchor',
  'sep24_pending_stellar',
  'sep24_completed',
  'sep24_refunded',
  'sep24_expired',
  'sep24_error',
  'sep24_no_market',
  'sep24_too_small',
  'sep24_too_large',
];

const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('every deposit and SEP-24 alert key exists in en, fr and es with the same placeholders', () => {
  assert.deepEqual(SUPPORTED_LOCALES, ['en', 'fr', 'es']);
  for (const key of BACKGROUND_ALERT_KEYS) {
    const en = catalog.en[key];
    assert.equal(typeof en, 'string', `en.${key} is missing`);
    for (const locale of ['fr', 'es']) {
      const text = catalog[locale][key];
      assert.equal(typeof text, 'string', `${locale}.${key} is missing`);
      assert.ok(text.trim().length > 0, `${locale}.${key} is empty`);
      assert.deepEqual(placeholders(text), placeholders(en), `${locale}.${key} placeholders differ from en`);
    }
  }
});

test('fr and es are actually translated for the alert sentences (not copied from en)', () => {
  // Punctuation-only fragments may legitimately match English.
  const sentences = BACKGROUND_ALERT_KEYS.filter((key) => !['deposit_value_hint', 'sep24_detail'].includes(key));
  for (const key of sentences) {
    for (const locale of ['fr', 'es']) {
      assert.notEqual(catalog[locale][key], catalog.en[key], `${locale}.${key} is identical to en`);
    }
  }
});

test('every locale has exactly the keys en has', () => {
  const enKeys = Object.keys(catalog.en).sort();
  for (const locale of SUPPORTED_LOCALES) {
    assert.deepEqual(Object.keys(catalog[locale]).sort(), enKeys, `${locale} keys differ from en`);
  }
});

test('t interpolates in a single pass, so a value containing {name} is kept literally', () => {
  assert.equal(
    t('sep24_refunded', { amount: '5 USDC', action: 'deposit', ref: '', detail: ': see {ref}' }, 'en'),
    'Your 5 USDC deposit has been refunded: see {ref}.',
  );
  // A placeholder with no matching param is left as is; null/undefined become ''.
  assert.equal(t('deposit_received', { amount: '1', asset: 'XLM' }, 'en'), 'You received 1 XLM{hint}.');
  assert.equal(t('deposit_received', { amount: '1', asset: 'XLM', hint: null }, 'en'), 'You received 1 XLM.');
});

test('formatAmountByLocale accepts fiat overrides for a rounded value hint', () => {
  const hint = { minimumFractionDigits: 0, maximumFractionDigits: 0, currencyDisplay: 'narrowSymbol' };
  assert.equal(formatAmountByLocale(31000, 'NGN', 'en', hint), '₦31,000');
  assert.equal(formatAmountByLocale(250, 'GHS', 'en', hint), 'GH₵250');
  assert.equal(formatAmountByLocale(31000, 'NGN', 'fr', hint), '31 000 ₦');
  // Defaults are unchanged for existing callers.
  assert.equal(formatAmountByLocale('1000.50', 'USD', 'en'), '$1,000.50');
  // Numbers (not only strings) are accepted for crypto assets too.
  assert.equal(formatAmountByLocale(500, 'XLM', 'en'), '500 XLM');
});

test('formatAmountByLocale deterministically formats NGN, GHS, KES, XOF, USD, EUR, and USDC across en, fr, es', () => {
  const fiatCases = [
    { currency: 'NGN', en: 'NGN\u00a01,000.50', fr: '1\u202f000,50\u00a0NGN', es: '1000,50\u00a0NGN' },
    { currency: 'GHS', en: 'GHS\u00a01,000.50', fr: '1\u202f000,50\u00a0GHS', es: '1000,50\u00a0GHS' },
    { currency: 'KES', en: 'KES\u00a01,000.50', fr: '1\u202f000,50\u00a0KES', es: '1000,50\u00a0KES' },
    { currency: 'XOF', en: 'F\u202fCFA\u00a01,000.50', fr: '1\u202f000,50\u00a0F\u202fCFA', es: '1000,50\u00a0XOF' },
    { currency: 'USD', en: '$1,000.50', fr: '1\u202f000,50\u00a0$US', es: '1000,50\u00a0US$' },
    { currency: 'EUR', en: '\u20ac1,000.50', fr: '1\u202f000,50\u00a0\u20ac', es: '1000,50\u00a0\u20ac' },
  ];

  for (const { currency, en, fr, es } of fiatCases) {
    assert.equal(formatAmountByLocale('1000.50', currency, 'en'), en, `${currency} en`);
    assert.equal(formatAmountByLocale('1000.50', currency, 'fr'), fr, `${currency} fr`);
    assert.equal(formatAmountByLocale('1000.50', currency, 'es'), es, `${currency} es`);
    // Lowercase currency codes should normalize deterministically.
    assert.equal(formatAmountByLocale('1000.50', currency.toLowerCase(), 'en'), en, `${currency} lowercase en`);
  }

  // USDC across all supported locales
  assert.equal(formatAmountByLocale('1000.50', 'USDC', 'en'), '1,000.50 USDC');
  assert.equal(formatAmountByLocale('1000.50', 'USDC', 'fr'), '1\u202f000,50 USDC');
  assert.equal(formatAmountByLocale('1000.50', 'USDC', 'es'), '1000,50 USDC');
});

test('formatAmountByLocale formats decimal strings accurately without float rounding drift', () => {
  // IEEE 754 float64 rounds 999999999999999.99 to 1000000000000000.
  assert.equal(formatAmountByLocale('999999999999999.99', 'USD', 'en'), '$999,999,999,999,999.99');
  assert.equal(formatAmountByLocale('999999999999999.99', 'EUR', 'en'), '\u20ac999,999,999,999,999.99');
  assert.equal(formatAmountByLocale('999999999999999.99', 'NGN', 'en'), 'NGN\u00a0999,999,999,999,999.99');

  // 7-decimal Stellar precision for USDC without float64 truncation.
  assert.equal(formatAmountByLocale('1000000000000.0000001', 'USDC', 'en'), '1,000,000,000,000.0000001 USDC');
  assert.equal(formatAmountByLocale('0.0000001', 'USDC', 'en'), '0.0000001 USDC');
  assert.equal(formatAmountByLocale('12.3456', 'GHS', 'en'), 'GHS\u00a012.3456');
  assert.equal(formatAmountByLocale('12.3456', 'KES', 'en'), 'KES\u00a012.3456');
  assert.equal(formatAmountByLocale('12.3456', 'XOF', 'en'), 'F\u202fCFA\u00a012.3456');
});

test('formatAmountByLocale and formatDateByLocale gracefully fall back to en for missing or unknown locales', () => {
  const expectedUsdEn = formatAmountByLocale('1250.75', 'USD', 'en');
  const expectedNgnEn = formatAmountByLocale('50000.00', 'NGN', 'en');
  const expectedUsdcEn = formatAmountByLocale('250.50', 'USDC', 'en');

  for (const invalidLocale of [undefined, null, '', 'de', 'pt-BR', 'unknown', 'toString']) {
    assert.equal(formatAmountByLocale('1250.75', 'USD', invalidLocale), expectedUsdEn);
    assert.equal(formatAmountByLocale('50000.00', 'NGN', invalidLocale), expectedNgnEn);
    assert.equal(formatAmountByLocale('250.50', 'USDC', invalidLocale), expectedUsdcEn);
  }

  const sampleDate = new Date('2026-08-26T12:00:00Z');
  const expectedDateEn = formatDateByLocale(sampleDate, 'en');
  for (const invalidLocale of [undefined, null, '', 'de', 'unknown', 'toString']) {
    assert.equal(formatDateByLocale(sampleDate, invalidLocale), expectedDateEn);
  }
});

test('formatAmountByLocale handles invalid or non-finite inputs safely', () => {
  assert.equal(formatAmountByLocale('not-a-number', 'USD', 'en'), 'not-a-number USD');
  assert.equal(formatAmountByLocale('', 'NGN', 'en'), ' NGN');
  assert.equal(formatAmountByLocale('   ', 'EUR', 'en'), '    EUR');
  assert.equal(formatAmountByLocale(Infinity, 'USDC', 'en'), 'Infinity USDC');
  assert.equal(formatAmountByLocale(null, 'KES', 'en'), 'null KES');
});
