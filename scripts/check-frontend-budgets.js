#!/usr/bin/env node
/**
 * check-frontend-budgets.js
 *
 * Reads the built dist/ outputs for each app and asserts them against the
 * budgets in scripts/bundle-budgets.config.json.
 *
 * Exit 0 = all budgets pass.
 * Exit 1 = one or more budgets breached — CI should treat this as a failure.
 *
 * When GITHUB_STEP_SUMMARY is set (GitHub Actions), the same results are
 * appended to it as a Markdown table.
 *
 * Usage:  node scripts/check-frontend-budgets.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CONFIG_PATH = path.join(__dirname, 'bundle-budgets.config.json');
const ROOT = path.join(__dirname, '..');

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'];

// ── helpers ──────────────────────────────────────────────────────────────────

function gzipSize(filePath) {
  const raw = fs.readFileSync(filePath);
  return zlib.gzipSync(raw).length;
}

function brotliSize(filePath) {
  const raw = fs.readFileSync(filePath);
  return zlib.brotliCompressSync(raw).length;
}

function rawSize(filePath) {
  return fs.statSync(filePath).size;
}

function sizeKb(bytes) {
  return +(bytes / 1024).toFixed(2);
}

function walk(dir, ext) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full, ext);
    if (entry.isFile() && entry.name.endsWith(ext)) return [full];
    return [];
  });
}

// href of every <link rel="preload" as="font"> in the built index.html.
function preloadedFonts(html) {
  return [...html.matchAll(/<link\b[^>]*>/gi)]
    .map(([tag]) => tag)
    .filter((tag) => /\brel=["']preload["']/i.test(tag) && /\bas=["']font["']/i.test(tag))
    .map((tag) => tag.match(/\bhref=["']([^"']+)["']/i)?.[1])
    .filter(Boolean);
}

// ── checks ───────────────────────────────────────────────────────────────────

/**
 * Checks one app's dist folder against its budgets.
 * Returns one result per check: { label, file, actualKb, limitKb, pass, note }.
 * `file` is null for totals; `actualKb` is null when the file is missing.
 */
function checkApp({ distPath, budgets, root = ROOT }) {
  const results = [];
  const rel = (f) => path.relative(root, f);
  const add = (label, file, actualKb, limitKb, note) => {
    results.push({ label, file, actualKb, limitKb, pass: actualKb !== null && actualKb <= limitKb, note });
  };

  if (!fs.existsSync(distPath)) {
    results.push({ label: 'dist', file: rel(distPath), actualKb: null, limitKb: null, pass: false, note: 'dist directory not found' });
    return results;
  }

  const jsFiles = walk(path.join(distPath, 'assets'), '.js');
  const cssFiles = walk(path.join(distPath, 'assets'), '.css');
  const imageFiles = IMAGE_EXTENSIONS.flatMap((ext) => walk(distPath, ext));
  const total = (files, measure) => sizeKb(files.reduce((s, f) => s + measure(f), 0));
  const indexHtmlPath = path.join(distPath, 'index.html');
  const html = fs.existsSync(indexHtmlPath) ? fs.readFileSync(indexHtmlPath, 'utf8') : '';

  add('Total JS', null, total(jsFiles, rawSize), budgets.totalJsKb);
  if (budgets.gzip?.totalJsKb) add('Total JS (gzip)', null, total(jsFiles, gzipSize), budgets.gzip.totalJsKb);
  if (budgets.brotli?.totalJsKb) add('Total JS (brotli)', null, total(jsFiles, brotliSize), budgets.brotli.totalJsKb);

  if (budgets.maxEntryChunkKb) {
    const scriptMatches = [...html.matchAll(/<script[^>]+type=["']module["'][^>]+src=["']\/?([^"']+\.js)["']/gi)];
    for (const match of scriptMatches) {
      const entryFile = path.join(distPath, match[1]);
      if (!fs.existsSync(entryFile)) continue;
      add('Entry', rel(entryFile), sizeKb(rawSize(entryFile)), budgets.maxEntryChunkKb);
    }
  }

  for (const f of jsFiles) {
    add('Chunk', rel(f), sizeKb(rawSize(f)), budgets.maxChunkKb);
    if (budgets.gzip?.maxChunkKb) add('Chunk (gzip)', rel(f), sizeKb(gzipSize(f)), budgets.gzip.maxChunkKb);
    if (budgets.brotli?.maxChunkKb) add('Chunk (brotli)', rel(f), sizeKb(brotliSize(f)), budgets.brotli.maxChunkKb);
  }

  add('Total CSS', null, total(cssFiles, rawSize), budgets.totalCssKb);
  if (budgets.gzip?.totalCssKb) add('Total CSS (gzip)', null, total(cssFiles, gzipSize), budgets.gzip.totalCssKb);
  if (budgets.brotli?.totalCssKb) add('Total CSS (brotli)', null, total(cssFiles, brotliSize), budgets.brotli.totalCssKb);

  const heroPrefix = budgets.heroImages?.pathPrefix;
  for (const f of imageFiles) {
    const kb = sizeKb(rawSize(f));
    const isHero = heroPrefix && path.relative(distPath, f).split(path.sep).join('/').startsWith(heroPrefix);
    if (isHero) add('Hero image', rel(f), kb, budgets.heroImages.maxKb);
    else add('Image', rel(f), kb, budgets.maxImageKb);
  }

  if (budgets.maxPreloadFontKb) {
    for (const href of preloadedFonts(html)) {
      const fontFile = path.join(distPath, href.replace(/^\//, ''));
      if (fs.existsSync(fontFile)) add('Font preload', rel(fontFile), sizeKb(rawSize(fontFile)), budgets.maxPreloadFontKb);
      else add('Font preload', rel(fontFile), null, budgets.maxPreloadFontKb, 'preloaded font not found in dist');
    }
  }

  return results;
}

function overKb(result) {
  return +(result.actualKb - result.limitKb).toFixed(2);
}

function formatLine(result) {
  const mark = result.pass ? '✓' : '✗';
  const label = result.label.padEnd(9);
  if (result.note) return `  ${mark} ${label} : ${result.file} — ${result.note}`;
  const kind = result.file ? 'max' : 'budget';
  const subject = result.file ? `${result.file} — ${result.actualKb} KB` : `${result.actualKb} KB`;
  return `  ${mark} ${label} : ${subject} (${kind}: ${result.limitKb} KB)` +
    (result.pass ? '' : ` ← OVER by ${overKb(result)} KB`);
}

// Markdown table for the GitHub job summary: failures first, then passes.
function formatSummary(appResults) {
  const lines = ['## Frontend bundle budgets', ''];
  for (const { appName, results } of appResults) {
    const failed = results.filter((r) => !r.pass).length;
    lines.push(`### ${appName} ${failed ? `✗ ${failed} over budget` : '✓ within budget'}`, '');
    lines.push('| Status | Check | File | Actual (KB) | Limit (KB) | Over (KB) |');
    lines.push('|---|---|---|---:|---:|---:|');
    const ordered = [...results.filter((r) => !r.pass), ...results.filter((r) => r.pass)];
    for (const r of ordered) {
      const over = !r.pass && r.actualKb !== null && r.limitKb !== null ? overKb(r) : '';
      const actual = r.actualKb === null ? r.note : r.actualKb;
      lines.push(`| ${r.pass ? '✓' : '✗'} | ${r.label} | ${r.file ? `\`${r.file}\`` : 'total'} | ${actual} | ${r.limitKb ?? ''} | ${over} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function runBudgetChecks({ config, root = ROOT }) {
  return Object.entries(config.apps).map(([appName, appConfig]) => ({
    appName,
    distDir: appConfig.distDir,
    results: checkApp({ distPath: path.join(root, appConfig.distDir), budgets: appConfig.budgets, root }),
  }));
}

// ── main ─────────────────────────────────────────────────────────────────────

function main() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const appResults = runBudgetChecks({ config });
  let failures = 0;
  const report = [];

  for (const { appName, distDir, results } of appResults) {
    report.push(`\n══ ${appName.toUpperCase()} (${distDir}) ══`);
    for (const result of results) {
      if (!result.pass) failures++;
      report.push(formatLine(result));
      if (result.label === 'dist') report.push(`    Run 'npm run build:${appName}' first.`);
    }
  }

  console.log('\n┌─────────────────────────────────────────────┐');
  console.log('│        FRONTEND BUNDLE BUDGET REPORT        │');
  console.log('└─────────────────────────────────────────────┘');
  console.log(report.join('\n'));
  console.log('');

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${formatSummary(appResults)}\n`);
  }

  if (failures > 0) {
    console.error(`✗ ${failures} budget check(s) FAILED. Fix the regressions before merging.\n`);
    process.exit(1);
  } else {
    console.log(`✓ All budget checks passed.\n`);
    process.exit(0);
  }
}

if (require.main === module) {
  main();
}

module.exports = { checkApp, runBudgetChecks, formatLine, formatSummary, preloadedFonts };
