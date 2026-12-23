'use strict';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config/env');
const logger = require('../src/utils/logger');
const {
  normalizeName,
  soundex,
  metaphone,
  isNameMatch,
  screenName,
  screenPaymentParties,
} = require('../src/compliance/sanctionsScreening');

const originalSanctions = { ...config.compliance.sanctions };
const originalIsProd = config.isProduction;

afterEach(() => {
  Object.assign(config.compliance.sanctions, originalSanctions);
  config.isProduction = originalIsProd;
});

describe('compliance/sanctionsScreening', () => {
  test('normalizes names and detects exact and phonetic matches', () => {
    assert.equal(normalizeName('  José   Doe '), 'jose doe');
    assert.equal(soundex('Robert'), soundex('Rupert'));
    assert.equal(metaphone('Smith'), metaphone('Smyth'));
    assert.deepEqual(isNameMatch('Robert', { caption: 'Robert' }), { exact: true, phonetic: true });
    assert.equal(isNameMatch('Robert', { caption: 'Rupert' }).phonetic, true);
  });

  test('catches Unicode diacritics, extra whitespace, and hyphenated compound names', () => {
    const sdnEntity = {
      caption: 'Jose-Maria Al-Mansoor',
      properties: {
        name: ['José María Al-Mansoor'],
        alias: ['Jean-Luc Moreau', 'François Müller'],
      },
    };

    assert.equal(normalizeName('  Jóse--María   Al-Mansoor  '), 'jose maria al mansoor');
    assert.deepEqual(isNameMatch('  Jose   Maria   Al Mansoor ', sdnEntity), { exact: true, phonetic: true });
    assert.deepEqual(isNameMatch('JeanLuc Moreau', sdnEntity), { exact: true, phonetic: true });
    assert.deepEqual(isNameMatch('Francois Muller', sdnEntity), { exact: true, phonetic: true });
  });

  test('catches inverted first/last names and exact SDN alias matches', () => {
    const sdnEntity = {
      caption: 'Viktor Petrov',
      properties: {
        name: ['Viktor Petrov'],
        alias: ['Petrov, Viktor', 'Al-Hassan, Tariq', 'Abu Khalid'],
      },
    };

    // Inverted surname/given name ("Petrov, Viktor" vs "Viktor Petrov")
    assert.deepEqual(isNameMatch('Petrov, Viktor', { caption: 'Viktor Petrov' }), { exact: true, phonetic: true });
    assert.deepEqual(isNameMatch('Tariq Al-Hassan', sdnEntity), { exact: true, phonetic: true });

    // Exact SDN alias match
    assert.deepEqual(isNameMatch('Abu   Khalid', sdnEntity), { exact: true, phonetic: true });

    // Reordered phonetic variant
    assert.equal(isNameMatch('Hasan, Tarek Al', { caption: 'Tariq Al-Hassan' }).phonetic, true);
  });

  test('keeps false positives low on distinct common names sharing first names', () => {
    const sdnEntity = {
      caption: 'James Anderson',
      properties: {
        name: ['James Anderson'],
        alias: ['John Smith'],
      },
    };

    assert.deepEqual(isNameMatch('James Anthony', sdnEntity), { exact: false, phonetic: false });
    assert.deepEqual(isNameMatch('John Williams', sdnEntity), { exact: false, phonetic: false });
    assert.deepEqual(isNameMatch('Adaeze Okafor', sdnEntity), { exact: false, phonetic: false });
  });

  test('screenName returns blocked for SDN alias matches and cleared on misses with zero raw PII logged', async () => {
    config.compliance.sanctions.apiKey = 'test-sanctions-key';
    config.compliance.sanctions.baseUrl = 'https://sanctions.test';

    const loggedCalls = [];
    const origInfo = logger.info;
    const origWarn = logger.warn;
    const origError = logger.error;
    logger.info = (...args) => loggedCalls.push(JSON.stringify(args));
    logger.warn = (...args) => loggedCalls.push(JSON.stringify(args));
    logger.error = (...args) => loggedCalls.push(JSON.stringify(args));

    try {
      // 1. Exact SDN alias hit -> blocked
      const hitAxios = {
        post: async () => ({
          data: {
            responses: {
              q: {
                status: 200,
                results: [
                  {
                    caption: 'Ivan Volkov',
                    properties: {
                      alias: ['Volkov, Ivan'],
                      topics: ['sanction'],
                      datasets: ['us_ofac_sdn'],
                    },
                  },
                ],
              },
            },
          },
        }),
      };
      const blocked = await screenName('Volkov, Iván', { axiosImpl: hitAxios });
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.match.exact, true);

      // 2. Screen miss for a customer with raw PII name -> cleared & zero PII logged
      const customerName = 'Chukwudi Obinna Nwankwo';
      const missAxios = {
        post: async () => ({
          data: {
            responses: {
              q: {
                status: 200,
                results: [
                  {
                    caption: 'Completely Different Person',
                    properties: { topics: ['sanction'] },
                  },
                ],
              },
            },
          },
        }),
      };
      const cleared = await screenName(customerName, { axiosImpl: missAxios });
      assert.equal(cleared.status, 'cleared');

      const combinedLogs = loggedCalls.join('\n');
      assert.equal(combinedLogs.includes(customerName), false, 'raw customer PII must never be logged on screen misses');
      assert.equal(combinedLogs.includes('Nwankwo'), false);
    } finally {
      logger.info = origInfo;
      logger.warn = origWarn;
      logger.error = origError;
    }
  });

  test('fails closed when screening provider fails to load, returns invalid payload, or is unconfigured in production', async () => {
    // 1. Unconfigured in production -> fails closed with SANCTIONS_UNAVAILABLE
    config.isProduction = true;
    config.compliance.sanctions.apiKey = '';
    await assert.rejects(
      () => screenName('Adaeze Nwosu'),
      (err) => err.code === 'SANCTIONS_UNAVAILABLE' && err.statusCode === 503
    );

    // 2. Provider network / list load failure -> throws (fail-closed)
    config.compliance.sanctions.apiKey = 'test-sanctions-key';
    config.compliance.sanctions.baseUrl = 'https://sanctions.test';

    await assert.rejects(
      () => screenName('Adaeze Nwosu', {
        axiosImpl: { post: async () => { throw new Error('ECONNREFUSED sanctions list unavailable'); } },
      }),
      /sanctions list unavailable/
    );

    // 3. Invalid / malformed response payload -> fails closed
    await assert.rejects(
      () => screenName('Adaeze Nwosu', {
        axiosImpl: { post: async () => ({ data: { responses: { q: { status: 500, results: null } } } }) },
      }),
      /invalid screening response/
    );

    // 4. screenPaymentParties fails closed with 503 SANCTIONS_UNAVAILABLE when provider is down
    //    and does NOT log the customer's raw name
    const errorLogs = [];
    const origError = logger.error;
    logger.error = (...args) => errorLogs.push(JSON.stringify(args));
    config.compliance.sanctions.apiKey = '';
    config.isProduction = true;

    try {
      const tx = {
        user: { findUnique: async () => null },
        wallet: { findFirst: async () => null },
        kycProfile: {
          findUnique: async () => ({
            metadata: { applicant: { firstName: 'SecretFirst', lastName: 'SecretLast' } },
          }),
        },
      };
      await assert.rejects(
        () => screenPaymentParties({
          tx,
          sender: { id: 'u_sender_1' },
          destination: null,
          recipientPhoneNumber: null,
        }),
        (err) => err.code === 'SANCTIONS_NAME_REQUIRED' || err.code === 'SANCTIONS_UNAVAILABLE'
      );

      // With a known receiver too, unconfigured sanctions provider fails closed with 503
      const txWithReceiver = {
        user: { findUnique: async () => ({ id: 'u_receiver_1' }) },
        kycProfile: {
          findUnique: async () => ({
            metadata: { applicant: { firstName: 'SecretFirst', lastName: 'SecretLast' } },
          }),
        },
      };
      await assert.rejects(
        () => screenPaymentParties({
          tx: txWithReceiver,
          sender: { id: 'u_sender_1' },
          recipientPhoneNumber: '+2348012345678',
        }),
        (err) => err.code === 'SANCTIONS_UNAVAILABLE' && err.statusCode === 503
      );

      const errOutput = errorLogs.join('\n');
      assert.equal(errOutput.includes('SecretFirst'), false, 'raw customer name must never be logged');
      assert.equal(errOutput.includes('SecretLast'), false, 'raw customer surname must never be logged');
    } finally {
      logger.error = origError;
    }
  });
});
