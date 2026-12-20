const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  normalizeExpressRoute,
  extractPublicExpressRoutes,
  validateOpenApiSpec,
} = require('../scripts/validate-openapi');

describe('OpenAPI Contract & Specification (#161, #1211)', () => {
  test('committed openapi.json is valid OpenAPI 3.0 specification and has zero route drift', () => {
    const result = validateOpenApiSpec();
    assert.equal(result.valid, true, `OpenAPI validation errors: ${result.errors.join(', ')}`);
    assert.equal(result.undocumentedRoutes.length, 0);
    assert.ok(result.pathsCount >= 10);
    assert.ok(result.schemasCount >= 5);
  });

  test('all endpoints documented in openapi.json have response schemas', () => {
    const specPath = path.join(__dirname, '../openapi.json');
    const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));

    for (const [route, methods] of Object.entries(spec.paths)) {
      for (const [method, details] of Object.entries(methods)) {
        assert.ok(details.responses, `Method ${method} on ${route} missing responses`);
        assert.ok(
          details.responses['200'] || details.responses['201'] || details.responses['503'],
          `Method ${method} on ${route} missing success/status response`
        );
      }
    }
  });

  test('ErrorEnvelope component schema has required properties', () => {
    const specPath = path.join(__dirname, '../openapi.json');
    const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    const errSchema = spec.components.schemas.ErrorEnvelope;

    assert.ok(errSchema);
    assert.equal(errSchema.type, 'object');
    assert.ok(errSchema.properties.status);
    assert.ok(errSchema.properties.error);
  });

  test('normalizeExpressRoute converts Express colon params to OpenAPI path templates', () => {
    assert.equal(normalizeExpressRoute('/api/wallet', '/:phone/balance'), '/api/wallet/{phone}/balance');
    assert.equal(normalizeExpressRoute('/webhook', '/'), '/webhook');
    assert.equal(normalizeExpressRoute('', '/.well-known/stellar.toml'), '/.well-known/stellar.toml');
  });

  test('drift detection fails (or warns in warnOnly mode) when a public Express route is missing from openapi.json', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendam-openapi-drift-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'drift.routes.js'),
        [
          "const express = require('express');",
          'const router = express.Router();',
          "router.get('/undocumented/:itemId', (_req, res) => res.json({ ok: true }));",
          "router.post('/internal-only', requireAdmin('admin.read'), (_req, res) => res.json({ ok: true }));",
          'module.exports = router;',
        ].join('\n'),
        'utf8'
      );

      const extracted = extractPublicExpressRoutes(tmpDir, { 'drift.routes.js': ['/api/drift'] });
      assert.equal(extracted.length, 1);
      assert.equal(extracted[0].method, 'get');
      assert.equal(extracted[0].openApiPath, '/api/drift/undocumented/{itemId}');

      const strictResult = validateOpenApiSpec(undefined, {
        routesDir: tmpDir,
        routerMounts: { 'drift.routes.js': ['/api/drift'] },
      });
      assert.equal(strictResult.valid, false);
      assert.equal(strictResult.undocumentedRoutes.length, 1);
      assert.match(strictResult.errors[0], /Undocumented public Express route: GET \/api\/drift\/undocumented\/\{itemId\}/);

      const warnResult = validateOpenApiSpec(undefined, {
        routesDir: tmpDir,
        routerMounts: { 'drift.routes.js': ['/api/drift'] },
        warnOnly: true,
      });
      assert.equal(warnResult.valid, true);
      assert.equal(warnResult.warnings.length, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
