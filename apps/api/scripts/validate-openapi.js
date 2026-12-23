'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Canonical mount prefixes for routers in `apps/api/src/routes/*.js` as wired in `apps/api/src/app.js`.
 */
const DEFAULT_ROUTER_MOUNTS = {
  'wellKnown.routes.js': [''],
  'health.routes.js': [''],
  'federation.routes.js': ['/federation'],
  'webhook.routes.js': ['/webhook'],
  'auth.routes.js': ['/api/auth'],
  'sep24.routes.js': ['/api/sep24'],
  'receipt.routes.js': ['/api/receipts'],
  'wallet.routes.js': ['/api/wallet'],
  'admin.routes.js': ['/api/admin'],
  'retention.routes.js': ['/api/admin/retention'],
  'sim.routes.js': ['/api/sim'],
};

/**
 * Converts an Express mount prefix + route pattern (e.g. `/api/wallet` + `/:phone/balance`)
 * into canonical OpenAPI path template syntax (`/api/wallet/{phone}/balance`).
 */
const normalizeExpressRoute = (prefix, routePath) => {
  const joined = `${String(prefix || '').replace(/\/+$/, '')}/${String(routePath || '').replace(/^\/+/, '')}`.replace(/\/+$/, '');
  const withLeadingSlash = joined ? (joined.startsWith('/') ? joined : `/${joined}`) : '/';
  return withLeadingSlash.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
};

/**
 * Statically extracts registered public (non-`requireAdmin`) Express routes from `routesDir`.
 */
const extractPublicExpressRoutes = (
  routesDir = path.join(__dirname, '../src/routes'),
  routerMounts = DEFAULT_ROUTER_MOUNTS
) => {
  if (!fs.existsSync(routesDir)) {
    return [];
  }

  const publicRoutes = [];
  const files = fs.readdirSync(routesDir).filter((file) => file.endsWith('.js')).sort();
  const routeRegex = /router\.(get|post|put|patch|delete)\s*\(\s*['"]([^'"]+)['"]([\s\S]*?)\);/gm;

  for (const file of files) {
    const fullPath = path.join(routesDir, file);
    const source = fs.readFileSync(fullPath, 'utf8');
    const routerRequiresAdmin = /router\.use\s*\([^)]*requireAdmin/.test(source);
    const prefixes = routerMounts[file] || [`/api/${file.replace(/\.routes\.js$|\.js$/, '')}`];

    routeRegex.lastIndex = 0;
    let match;
    while ((match = routeRegex.exec(source)) !== null) {
      const method = match[1].toLowerCase();
      const subPath = match[2];
      const handlerArgs = match[3] || '';
      const isAdminProtected = routerRequiresAdmin || /\brequireAdmin\b/.test(handlerArgs);

      if (isAdminProtected) {
        continue;
      }

      for (const prefix of prefixes) {
        publicRoutes.push({
          file,
          method,
          openApiPath: normalizeExpressRoute(prefix, subPath),
        });
      }
    }
  }

  return publicRoutes;
};

/**
 * Validates the OpenAPI specification for SendAm REST API (#161, #1211),
 * including drift detection against public Express routes in `apps/api/src/routes/*.js`.
 */
const validateOpenApiSpec = (
  specPath = path.join(__dirname, '../openapi.json'),
  options = {}
) => {
  const {
    routesDir = path.join(__dirname, '../src/routes'),
    routerMounts = DEFAULT_ROUTER_MOUNTS,
    checkDrift = true,
    warnOnly = false,
  } = options;

  if (!fs.existsSync(specPath)) {
    throw new Error(`OpenAPI spec file not found at ${specPath}`);
  }

  const content = fs.readFileSync(specPath, 'utf8');
  let spec;
  try {
    spec = JSON.parse(content);
  } catch (err) {
    throw new Error(`OpenAPI spec is not valid JSON: ${err.message}`);
  }

  const errors = [];
  const warnings = [];
  const undocumentedRoutes = [];

  if (!spec.openapi || !spec.openapi.startsWith('3.')) {
    errors.push('Missing or unsupported openapi version (expected 3.x)');
  }

  if (!spec.info || !spec.info.title || !spec.info.version) {
    errors.push('Missing required info fields (title, version)');
  }

  if (!spec.paths || typeof spec.paths !== 'object' || Object.keys(spec.paths).length === 0) {
    errors.push('Missing or empty paths object');
  }

  const schemaNames = new Set(Object.keys(spec.components?.schemas || {}));

  // Validate path items
  for (const [pathUrl, pathItem] of Object.entries(spec.paths || {})) {
    if (!pathUrl.startsWith('/')) {
      errors.push(`Invalid path route format: ${pathUrl}`);
    }

    for (const [method, operation] of Object.entries(pathItem)) {
      if (['get', 'post', 'put', 'patch', 'delete'].includes(method.toLowerCase())) {
        if (!operation.responses || Object.keys(operation.responses).length === 0) {
          errors.push(`Missing responses for ${method.toUpperCase()} ${pathUrl}`);
        }

        // Validate $ref references in operations
        const strOp = JSON.stringify(operation);
        const refs = strOp.match(/"\$ref"\s*:\s*"#\/components\/schemas\/([^"]+)"/g) || [];
        for (const ref of refs) {
          const match = ref.match(/#\/components\/schemas\/([^"]+)/);
          if (match && !schemaNames.has(match[1])) {
            errors.push(`Unresolved schema reference ${match[1]} in ${method.toUpperCase()} ${pathUrl}`);
          }
        }
      }
    }
  }

  // Verify registered public Express routes against OpenAPI paths (#1211)
  if (checkDrift && spec.paths && typeof spec.paths === 'object') {
    const publicRoutes = extractPublicExpressRoutes(routesDir, routerMounts);
    for (const route of publicRoutes) {
      const pathEntry = spec.paths[route.openApiPath];
      const documentedOp = pathEntry && pathEntry[route.method];
      if (!documentedOp) {
        const msg = `Undocumented public Express route: ${route.method.toUpperCase()} ${route.openApiPath} (defined in ${route.file})`;
        undocumentedRoutes.push(route);
        if (warnOnly) {
          warnings.push(msg);
        } else {
          errors.push(msg);
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    undocumentedRoutes,
    pathsCount: Object.keys(spec.paths || {}).length,
    schemasCount: schemaNames.size,
  };
};

const run = (argv = process.argv.slice(2)) => {
  const warnOnly = argv.includes('--warn-only');
  try {
    const result = validateOpenApiSpec(undefined, { warnOnly });
    if (result.warnings.length > 0) {
      console.warn('OpenAPI Drift Warnings:');
      for (const warn of result.warnings) console.warn(`  - ${warn}`);
    }
    if (!result.valid) {
      console.error('OpenAPI Validation Failed:');
      for (const err of result.errors) console.error(`  - ${err}`);
      process.exitCode = 1;
    } else {
      console.log(`✔ OpenAPI 3.0 specification valid! (${result.pathsCount} paths, ${result.schemasCount} schemas documented)`);
    }
  } catch (err) {
    console.error('OpenAPI Validation Error:', err.message);
    process.exitCode = 1;
  }
};

if (require.main === module) run();

module.exports = {
  DEFAULT_ROUTER_MOUNTS,
  normalizeExpressRoute,
  extractPublicExpressRoutes,
  validateOpenApiSpec,
};
