#!/usr/bin/env node
/**
 * Lists the modules under apps/api/src that no API or worker entry point reaches.
 *
 * It starts from the entry points (the files apps/api/package.json scripts run, plus src/app.js),
 * follows every `require('<relative path>')`, and reports each .js file under apps/api/src that is
 * never reached. Known dormant modules are listed, each with a reason, in
 * apps/api/dormant-modules.json. The check fails (exit 1) when it finds:
 *   - an unreachable module that is not in that list, or
 *   - a listed module that is now reachable, so the list stays accurate.
 * A `require()` whose argument is not a string literal cannot be followed; it is printed as a
 * warning and does not fail the check.
 *
 * Usage: node scripts/check-unused-modules.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REQUIRE_LITERAL = /\brequire\s*\(\s*(['"`])([^'"`$]+)\1\s*\)/g;
const REQUIRE_ANY = /\brequire\s*\(/g;
// `node x.js` / `nodemon x.js` in a package.json script.
const SCRIPT_ENTRY = /\b(?:node|nodemon)\s+(?:--\S+\s+)*([^\s&|;]+\.js)\b/g;

/** Drops comments so a require() mentioned in a comment is not followed. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

/** Resolves a relative require the way Node does for .js/.json files and directories. */
function resolveRequire(fromFile, request) {
  const base = path.resolve(path.dirname(fromFile), request);
  const candidates = [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')];
  return candidates.find((file) => fs.existsSync(file) && fs.statSync(file).isFile()) || null;
}

/** Every .js file under dir, as absolute paths. */
function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/**
 * Follows requires from `entries` and returns what is reachable, the .js files under `srcDir`
 * that are not, and warnings for requires that cannot be followed.
 */
function findUnreachable({ entries, srcDir }) {
  const reachable = new Set();
  const warnings = [];
  const queue = entries.map((file) => path.resolve(file));
  while (queue.length > 0) {
    const file = queue.pop();
    if (reachable.has(file)) continue;
    reachable.add(file);
    if (!file.endsWith('.js')) continue;
    const source = stripComments(fs.readFileSync(file, 'utf8'));
    const literal = new Set();
    for (const match of source.matchAll(REQUIRE_LITERAL)) {
      literal.add(match.index);
      const request = match[2];
      if (!request.startsWith('.') && !path.isAbsolute(request)) continue; // a package
      const resolved = resolveRequire(file, request);
      if (resolved) queue.push(resolved);
      else warnings.push({ file, message: `cannot resolve require('${request}')` });
    }
    for (const match of source.matchAll(REQUIRE_ANY)) {
      if (!literal.has(match.index)) warnings.push({ file, message: 'require() with a computed path cannot be followed' });
    }
  }
  const srcRoot = path.resolve(srcDir);
  const unreachable = listJsFiles(srcRoot)
    .filter((file) => !reachable.has(file))
    .map((file) => path.relative(srcRoot, file).split(path.sep).join('/'))
    .sort();
  return { reachable, unreachable, warnings };
}

/** The entry files a package runs: `node`/`nodemon` targets of its scripts, plus extras. */
function entryPoints(packageDir, extra = []) {
  const { scripts = {} } = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  const files = new Set(extra.map((file) => path.resolve(packageDir, file)));
  for (const command of Object.values(scripts)) {
    for (const match of command.matchAll(SCRIPT_ENTRY)) {
      const file = path.resolve(packageDir, match[1]);
      // Only files inside the package: repo-level tools are not API entry points.
      if (file.startsWith(path.resolve(packageDir) + path.sep) && fs.existsSync(file)) files.add(file);
    }
  }
  return [...files].sort();
}

/**
 * Compares what is unreachable with the allowlist. Returns the problems, each a line to print;
 * an empty list means the check passes.
 */
function compareWithAllowlist(unreachable, allowlist) {
  const listed = new Set(allowlist.map((entry) => entry.path));
  const found = new Set(unreachable);
  const problems = [];
  for (const file of unreachable) {
    if (!listed.has(file)) {
      problems.push(`unreachable and not in the allowlist: ${file} (wire it, delete it, or list it with a reason)`);
    }
  }
  for (const file of listed) {
    if (!found.has(file)) {
      problems.push(`listed as dormant but now reachable or gone: ${file} (remove it from the allowlist)`);
    }
  }
  return problems;
}

function main() {
  const apiDir = path.resolve(__dirname, '../apps/api');
  const srcDir = path.join(apiDir, 'src');
  const allowlistFile = path.join(apiDir, 'dormant-modules.json');
  const entries = entryPoints(apiDir, ['src/app.js']);
  const { unreachable, warnings } = findUnreachable({ entries, srcDir });
  const { modules: allowlist } = JSON.parse(fs.readFileSync(allowlistFile, 'utf8'));

  console.log(`Entry points:\n${entries.map((file) => `  ${path.relative(apiDir, file)}`).join('\n')}`);
  for (const { file, message } of warnings) console.warn(`warning: ${path.relative(apiDir, file)}: ${message}`);
  console.log(`Unreachable modules under apps/api/src: ${unreachable.length}`);
  for (const file of unreachable) console.log(`  ${file}`);

  const problems = compareWithAllowlist(unreachable, allowlist);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`error: ${problem}`);
    console.error(`See ${path.relative(process.cwd(), allowlistFile)}.`);
    process.exitCode = 1;
    return;
  }
  console.log('OK: every unreachable module is listed in apps/api/dormant-modules.json.');
}

module.exports = { findUnreachable, entryPoints, compareWithAllowlist, stripComments };

if (require.main === module) main();
