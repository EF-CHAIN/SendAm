'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const DEFAULT_SPEC_PATH = path.join(__dirname, '../openapi.json');
const DEFAULT_HANDLERS_PATH = path.join(__dirname, '../../admin/src/mocks/handlers.js');

const DEFAULT_REQUEST_FIXTURES = {
  'POST /api/admin/login': {
    body: { password: 'correct_password' },
  },
  'POST /api/admin/webauthn/step-up/challenge': {
    body: { action: 'user.deactivate' },
  },
};

/**
 * Normalizes an MSW handler path (e.g. wildcard "/api/admin/users/:id") into canonical
 * OpenAPI path template syntax ("/api/admin/users/{id}").
 */
const normalizeMswPath = (rawPath) => {
  let cleaned = String(rawPath || '').trim();
  cleaned = cleaned.replace(/^\*/, '');
  cleaned = cleaned.replace(/^https?:\/\/[^/]+/i, '');
  if (!cleaned.startsWith('/')) {
    cleaned = `/${cleaned}`;
  }
  cleaned = cleaned.replace(/\/+$/, '') || '/';
  return cleaned.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
};

/**
 * Builds a synthetic absolute URL for invoking an MSW handler in Node.
 */
const buildSampleUrl = (rawPath, baseUrl = 'http://localhost:3002') => {
  let cleaned = String(rawPath || '').trim();
  cleaned = cleaned.replace(/^\*/, baseUrl);
  if (cleaned.startsWith('/')) {
    cleaned = `${baseUrl}${cleaned}`;
  }
  return cleaned.replace(/:([A-Za-z0-9_]+)/g, (_match, paramName) => {
    if (paramName === 'resource') return 'user';
    return `sample-${paramName}`;
  });
};

/**
 * Resolves a local OpenAPI `#/components/...` `$ref` pointer.
 */
const resolveRef = (schema, spec, seen = new Set()) => {
  if (!schema || typeof schema !== 'object' || !schema.$ref) {
    return schema;
  }
  const ref = schema.$ref;
  if (seen.has(ref)) {
    return schema;
  }
  if (!ref.startsWith('#/')) {
    throw new Error(`Unsupported external $ref: ${ref}`);
  }
  seen.add(ref);
  const parts = ref.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let current = spec;
  for (const part of parts) {
    if (current == null || typeof current !== 'object' || !(part in current)) {
      throw new Error(`Unresolvable $ref: ${ref}`);
    }
    current = current[part];
  }
  return resolveRef(current, spec, seen);
};

const isValidFormat = (value, format) => {
  if (typeof value !== 'string') return true;
  if (format === 'date-time') {
    return !Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T/.test(value);
  }
  if (format === 'uri') {
    try {
      new URL(value);
      return true;
    } catch {
      return false;
    }
  }
  if (format === 'email') {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }
  return true;
};

/**
 * Validates a JSON value against an OpenAPI 3.0.3 schema object.
 * Returns an array of `{ jsonPath, message }` mismatch entries.
 */
const validateValueAgainstSchema = (value, rawSchema, spec, jsonPath = '$') => {
  if (!rawSchema || typeof rawSchema !== 'object') {
    return [];
  }

  let schema;
  try {
    schema = resolveRef(rawSchema, spec);
  } catch (err) {
    return [{ jsonPath, message: err.message }];
  }

  if (value === null) {
    if (schema.nullable === true || schema.type === 'null') {
      return [];
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.some((s) => validateValueAgainstSchema(value, s, spec, jsonPath).length === 0)) {
      return [];
    }
    if (Array.isArray(schema.oneOf) && schema.oneOf.filter((s) => validateValueAgainstSchema(value, s, spec, jsonPath).length === 0).length === 1) {
      return [];
    }
    return [{ jsonPath, message: `expected ${schema.type || 'non-null value'}, received null` }];
  }

  const errors = [];

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      errors.push(...validateValueAgainstSchema(value, sub, spec, jsonPath));
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((sub) => validateValueAgainstSchema(value, sub, spec, jsonPath).length === 0);
    if (!matched) {
      errors.push({ jsonPath, message: 'value did not match any schema in anyOf' });
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((sub) => validateValueAgainstSchema(value, sub, spec, jsonPath).length === 0).length;
    if (matches !== 1) {
      errors.push({ jsonPath, message: `value matched ${matches} schemas in oneOf (expected 1)` });
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push({
      jsonPath,
      message: `expected one of [${schema.enum.map((v) => JSON.stringify(v)).join(', ')}], received ${JSON.stringify(value)}`,
    });
  }

  if (schema.type) {
    const actualType = Array.isArray(value) ? 'array' : typeof value;
    if (schema.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        errors.push({ jsonPath, message: `expected integer, received ${actualType} (${JSON.stringify(value)})` });
        return errors;
      }
    } else if (schema.type === 'number') {
      if (typeof value !== 'number' || Number.isNaN(value)) {
        errors.push({ jsonPath, message: `expected number, received ${actualType}` });
        return errors;
      }
    } else if (actualType !== schema.type) {
      errors.push({ jsonPath, message: `expected ${schema.type}, received ${actualType}` });
      return errors;
    }
  }

  if (schema.type === 'string' && schema.format && !isValidFormat(value, schema.format)) {
    errors.push({ jsonPath, message: `expected string format "${schema.format}", received ${JSON.stringify(value)}` });
  }

  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    value.forEach((item, index) => {
      errors.push(...validateValueAgainstSchema(item, schema.items, spec, `${jsonPath}[${index}]`));
    });
  }

  if ((schema.type === 'object' || schema.properties || schema.required) && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value)) {
          errors.push({ jsonPath: `${jsonPath}.${reqKey}`, message: `missing required property "${reqKey}"` });
        }
      }
    }

    if (schema.properties && typeof schema.properties === 'object') {
      for (const [propKey, propSchema] of Object.entries(schema.properties)) {
        if (propKey in value) {
          errors.push(...validateValueAgainstSchema(value[propKey], propSchema, spec, `${jsonPath}.${propKey}`));
        }
      }
    }

    if (schema.additionalProperties === false && schema.properties) {
      for (const actualKey of Object.keys(value)) {
        if (!(actualKey in schema.properties)) {
          errors.push({ jsonPath: `${jsonPath}.${actualKey}`, message: `unexpected additional property "${actualKey}"` });
        }
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const [actualKey, actualVal] of Object.entries(value)) {
        if (!schema.properties || !(actualKey in schema.properties)) {
          errors.push(...validateValueAgainstSchema(actualVal, schema.additionalProperties, spec, `${jsonPath}.${actualKey}`));
        }
      }
    }
  }

  return errors;
};

const formatMismatch = (endpointKey, status, mismatch) =>
  `[${endpointKey} -> ${status}] ${mismatch.jsonPath}: ${mismatch.message}`;

const loadHandlers = async (handlersPath) => {
  const mod = await import(pathToFileURL(handlersPath).href);
  if (!mod || !Array.isArray(mod.handlers)) {
    throw new Error(`MSW handlers module at ${handlersPath} did not export a handlers array`);
  }
  return mod.handlers;
};

/**
 * Validates MSW handlers against an OpenAPI 3.0 specification.
 */
const validateMswHandlersAgainstOpenApi = async (options = {}) => {
  const {
    specPath = DEFAULT_SPEC_PATH,
    spec: specOverride = null,
    handlersPath = DEFAULT_HANDLERS_PATH,
    handlers: handlersOverride = null,
    requestFixtures = DEFAULT_REQUEST_FIXTURES,
    allowUndocumented = false,
    knownUndocumented = [],
    knownMismatches = [],
  } = options;

  const spec = specOverride || JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const handlers = handlersOverride || (await loadHandlers(handlersPath));

  const knownUndocSet = new Set(knownUndocumented);
  const knownMismatchSet = new Set(knownMismatches);

  const undocumentedHandlers = [];
  const mismatches = [];
  const unexpectedErrors = [];
  let matchedCount = 0;

  for (let i = 0; i < handlers.length; i += 1) {
    const handler = handlers[i];
    const method = String(handler.info?.method || '').toLowerCase();
    const rawPath = String(handler.info?.path || '');
    const openApiPath = normalizeMswPath(rawPath);
    const endpointKey = `${method.toUpperCase()} ${openApiPath}`;

    const pathEntry = spec.paths && spec.paths[openApiPath];
    const operation = pathEntry && pathEntry[method];

    if (!operation) {
      undocumentedHandlers.push(endpointKey);
      if (!allowUndocumented && !knownUndocSet.has(endpointKey)) {
        unexpectedErrors.push(`[${endpointKey}] endpoint is mocked in MSW but missing from openapi.json`);
      }
      continue;
    }

    matchedCount += 1;

    const fixture = requestFixtures[endpointKey] || {};
    const url = buildSampleUrl(rawPath);
    const requestInit = { method: method.toUpperCase() };
    if (fixture.body !== undefined && !['get', 'head'].includes(method)) {
      requestInit.headers = { 'Content-Type': 'application/json', ...(fixture.headers || {}) };
      requestInit.body = JSON.stringify(fixture.body);
    } else if (fixture.headers) {
      requestInit.headers = fixture.headers;
    }

    const request = new Request(url, requestInit);
    const result = await handler.run({ request, requestId: `contract-${i}` });
    const response = result && result.response;

    if (!response) {
      const msg = `[${endpointKey}] MSW handler returned no response for ${url}`;
      mismatches.push(msg);
      if (!knownMismatchSet.has(msg)) {
        unexpectedErrors.push(msg);
      }
      continue;
    }

    const status = String(response.status);
    const responseSpec = operation.responses && (operation.responses[status] || operation.responses.default);

    if (!responseSpec) {
      const msg = `[${endpointKey} -> ${status}] response status ${status} is not documented in openapi.json`;
      mismatches.push(msg);
      if (!knownMismatchSet.has(msg)) {
        unexpectedErrors.push(msg);
      }
      continue;
    }

    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (contentType === 'application/json') {
      const schema = responseSpec.content && responseSpec.content['application/json'] && responseSpec.content['application/json'].schema;
      if (!schema) {
        const msg = `[${endpointKey} -> ${status}] missing application/json schema in openapi.json`;
        mismatches.push(msg);
        if (!knownMismatchSet.has(msg)) {
          unexpectedErrors.push(msg);
        }
        continue;
      }

      const body = await response.json();
      const bodyErrors = validateValueAgainstSchema(body, schema, spec, '$');
      for (const err of bodyErrors) {
        const formatted = formatMismatch(endpointKey, status, err);
        mismatches.push(formatted);
        if (!knownMismatchSet.has(formatted)) {
          unexpectedErrors.push(formatted);
        }
      }
    } else if (contentType && responseSpec.content && !responseSpec.content[contentType]) {
      const msg = `[${endpointKey} -> ${status}] content-type "${contentType}" is not documented in openapi.json`;
      mismatches.push(msg);
      if (!knownMismatchSet.has(msg)) {
        unexpectedErrors.push(msg);
      }
    }
  }

  return {
    valid: unexpectedErrors.length === 0,
    checkedCount: handlers.length,
    matchedCount,
    undocumentedHandlers,
    mismatches,
    errors: unexpectedErrors,
  };
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const strict = args.includes('--strict');
  const baselinePath = path.join(__dirname, '../test/openapi-msw-baseline.json');
  const baseline = !strict && fs.existsSync(baselinePath)
    ? JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    : { knownUndocumented: [], knownMismatches: [] };

  validateMswHandlersAgainstOpenApi({
    knownUndocumented: baseline.knownUndocumented || [],
    knownMismatches: baseline.knownMismatches || [],
  })
    .then((result) => {
      console.log(
        JSON.stringify(
          {
            checkedCount: result.checkedCount,
            matchedCount: result.matchedCount,
            undocumentedCount: result.undocumentedHandlers.length,
            mismatchCount: result.mismatches.length,
            newErrorCount: result.errors.length,
            valid: result.valid,
          },
          null,
          2
        )
      );
      if (!result.valid) {
        console.error('OpenAPI <-> MSW contract drift detected:');
        for (const err of result.errors) {
          console.error(`  - ${err}`);
        }
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = {
  normalizeMswPath,
  buildSampleUrl,
  resolveRef,
  validateValueAgainstSchema,
  validateMswHandlersAgainstOpenApi,
};
