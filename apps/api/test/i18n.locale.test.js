const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { t, SUPPORTED_LOCALES } = require('../src/i18n/messages');
const { formatDateByLocale, formatAmountByLocale } = require('../src/i18n/formatters');
const { t } = require('../src/i18n/messages');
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
});

test('getTimeZoneForPhone maps corridor countries and falls back to UTC', () => {
  assert.equal(getTimeZoneForPhone('+2348012345678'), 'Africa/Lagos');
  assert.equal(getTimeZoneForPhone('+233201234567'), 'Africa/Accra');
  assert.equal(getTimeZoneForPhone('+254712345678'), 'Africa/Nairobi');
  assert.equal(getTimeZoneForPhone('+12025550123'), 'UTC');
  assert.equal(getTimeZoneForPhone(undefined), 'UTC');
});

// #1316: deposit and SEP-24 anchor status alerts.
const { catalog, SUPPORTED_LOCALES } = require('../src/i18n/messages');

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
