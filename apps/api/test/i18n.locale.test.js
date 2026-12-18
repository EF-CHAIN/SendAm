const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { t, SUPPORTED_LOCALES } = require('../src/i18n/messages');
const { formatDateByLocale, formatAmountByLocale } = require('../src/i18n/formatters');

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