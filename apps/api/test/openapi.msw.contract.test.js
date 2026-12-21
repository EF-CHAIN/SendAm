'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  normalizeMswPath,
  validateValueAgainstSchema,
  validateMswHandlersAgainstOpenApi,
} = require('../scripts/validate-openapi-msw');

describe('OpenAPI <-> Admin MSW Contract Tests (#1219)', () => {
  test('normalizeMswPath converts wildcard MSW paths and colon params to OpenAPI templates', () => {
    assert.equal(normalizeMswPath('*/api/admin/users/:id'), '/api/admin/users/{id}');
    assert.equal(normalizeMswPath('http://localhost:3002/api/admin/transactions/:id'), '/api/admin/transactions/{id}');
    assert.equal(normalizeMswPath('/api/admin/reveal/:resource/:id'), '/api/admin/reveal/{resource}/{id}');
  });

  test('validateValueAgainstSchema reports exact JSON path mismatches', () => {
    const spec = {
      components: {
        schemas: {
          Tx: {
            type: 'object',
            required: ['id', 'amount'],
            properties: {
              id: { type: 'string' },
              amount: { type: 'string' },
              createdAt: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    };

    const errors = validateValueAgainstSchema(
      { amount: 42, createdAt: 'not-a-date' },
      { $ref: '#/components/schemas/Tx' },
      spec,
      '$'
    );

    assert.equal(errors.length, 3);
    assert.equal(errors[0].jsonPath, '$.id');
    assert.match(errors[0].message, /missing required property "id"/);
    assert.equal(errors[1].jsonPath, '$.amount');
    assert.match(errors[1].message, /expected string, received number/);
    assert.equal(errors[2].jsonPath, '$.createdAt');
    assert.match(errors[2].message, /format "date-time"/);
  });

  test('all documented admin MSW handlers conform to openapi.json without new drift', async () => {
    const baselinePath = path.join(__dirname, 'openapi-msw-baseline.json');
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));

    const result = await validateMswHandlersAgainstOpenApi({
      knownUndocumented: baseline.knownUndocumented,
      knownMismatches: baseline.knownMismatches,
    });

    assert.equal(
      result.valid,
      true,
      `OpenAPI <-> MSW contract drift:\n${result.errors.join('\n')}`
    );
    assert.ok(result.checkedCount > 0, 'Expected at least one MSW handler to be checked');
    assert.ok(result.matchedCount >= 3, 'Expected documented admin handlers to be matched against openapi.json');
  });

  test('contract validator fails with exact endpoint path and schema mismatch on drift', async () => {
    const fakeSpec = {
      openapi: '3.0.3',
      info: { title: 'Test', version: '1.0.0' },
      paths: {
        '/api/admin/widget': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['data'],
                      properties: {
                        data: {
                          type: 'object',
                          required: ['count'],
                          properties: {
                            count: { type: 'integer' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const driftedHandlers = [
      {
        info: { method: 'GET', path: '*/api/admin/widget' },
        run: async () => ({
          response: new Response(JSON.stringify({ data: { count: 'not-an-integer' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        }),
      },
    ];

    const result = await validateMswHandlersAgainstOpenApi({
      spec: fakeSpec,
      handlers: driftedHandlers,
    });

    assert.equal(result.valid, false);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /\[GET \/api\/admin\/widget -> 200\] \$\.data\.count: expected integer/);
  });

  test('contract validator fails when a new MSW handler is missing from openapi.json', async () => {
    const fakeSpec = { openapi: '3.0.3', info: { title: 'Test', version: '1.0.0' }, paths: {} };
    const newHandlers = [
      {
        info: { method: 'POST', path: '*/api/admin/new-feature' },
        run: async () => ({ response: new Response('{}', { status: 200 }) }),
      },
    ];

    const result = await validateMswHandlersAgainstOpenApi({
      spec: fakeSpec,
      handlers: newHandlers,
    });

    assert.equal(result.valid, false);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /\[POST \/api\/admin\/new-feature\] endpoint is mocked in MSW but missing from openapi\.json/);
  });
});
