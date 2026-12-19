const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  checkApp,
  formatLine,
  formatSummary,
  preloadedFonts,
} = require('../../../scripts/check-frontend-budgets');

const tmpRoots = [];
after(() => tmpRoots.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

// Builds a fake dist folder from { 'relative/path': Buffer | string }.
const makeDist = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'budgets-'));
  tmpRoots.push(root);
  const distPath = path.join(root, 'dist');
  fs.mkdirSync(path.join(distPath, 'assets'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(distPath, rel)), { recursive: true });
    fs.writeFileSync(path.join(distPath, rel), content);
  }
  return { root, distPath };
};

const kb = (n) => Buffer.alloc(Math.round(n * 1024), 'a');
// Random bytes barely compress, so gzip and brotli sizes stay close to raw.
const incompressibleKb = (n) => crypto.randomBytes(Math.round(n * 1024));

// Generous defaults so each test only trips the budget it sets.
const budgets = (overrides = {}) => ({
  totalJsKb: 1000,
  totalCssKb: 1000,
  maxImageKb: 1000,
  maxChunkKb: 1000,
  ...overrides,
});

const find = (results, label, file = '') => results.find((r) => r.label === label && (r.file || '').endsWith(file));

test('a chunk under, exactly at and over maxChunkKb', () => {
  const { root, distPath } = makeDist({
    'assets/under.js': kb(1.5),
    'assets/at.js': kb(2),
    'assets/over.js': kb(2.5),
  });

  const results = checkApp({ distPath, budgets: budgets({ maxChunkKb: 2 }), root });

  assert.equal(find(results, 'Chunk', 'under.js').pass, true);
  assert.equal(find(results, 'Chunk', 'at.js').pass, true, 'the limit itself is allowed');
  const over = find(results, 'Chunk', 'over.js');
  assert.equal(over.pass, false);
  assert.equal(over.actualKb, 2.5);
  assert.equal(over.limitKb, 2);
});

test('per-chunk gzip and brotli limits fail the chunk that does not compress', () => {
  const { root, distPath } = makeDist({
    'assets/text.js': kb(20),
    'assets/random.js': incompressibleKb(20),
  });

  const results = checkApp({
    distPath,
    budgets: budgets({ gzip: { maxChunkKb: 10 }, brotli: { maxChunkKb: 10 } }),
    root,
  });

  assert.equal(find(results, 'Chunk (gzip)', 'text.js').pass, true);
  assert.equal(find(results, 'Chunk (brotli)', 'text.js').pass, true);
  assert.equal(find(results, 'Chunk (gzip)', 'random.js').pass, false);
  assert.equal(find(results, 'Chunk (brotli)', 'random.js').pass, false);
});

test('brotli totals are checked for JS and CSS', () => {
  const { root, distPath } = makeDist({
    'assets/a.js': incompressibleKb(6),
    'assets/a.css': incompressibleKb(6),
  });

  const results = checkApp({ distPath, budgets: budgets({ brotli: { totalJsKb: 5, totalCssKb: 7 } }), root });

  assert.equal(find(results, 'Total JS (brotli)').pass, false);
  assert.equal(find(results, 'Total CSS (brotli)').pass, true);
});

test('gzip and brotli checks are skipped when no budget is set', () => {
  const { root, distPath } = makeDist({ 'assets/a.js': kb(1) });

  const labels = checkApp({ distPath, budgets: budgets(), root }).map((r) => r.label);

  assert.deepEqual(labels.filter((l) => /gzip|brotli/.test(l)), []);
});

test('AVIF images are measured against maxImageKb', () => {
  const { root, distPath } = makeDist({ 'img/photo.avif': kb(150) });

  const results = checkApp({ distPath, budgets: budgets({ maxImageKb: 100 }), root });

  const image = find(results, 'Image', 'photo.avif');
  assert.ok(image, 'an AVIF must not be a blind spot');
  assert.equal(image.pass, false);
});

test('hero images use their own limit, other images keep maxImageKb', () => {
  const { root, distPath } = makeDist({
    'img/hero-wallpaper-600.avif': kb(20),
    'img/hero-wallpaper-1800.avif': kb(30),
    'img/logo.png': kb(30),
  });

  const results = checkApp({
    distPath,
    budgets: budgets({ maxImageKb: 100, heroImages: { pathPrefix: 'img/hero-', maxKb: 25 } }),
    root,
  });

  assert.equal(find(results, 'Hero image', 'hero-wallpaper-600.avif').pass, true);
  assert.equal(find(results, 'Hero image', 'hero-wallpaper-1800.avif').pass, false);
  assert.equal(find(results, 'Image', 'logo.png').pass, true);
  assert.equal(find(results, 'Image', 'hero-wallpaper-1800.avif'), undefined);
});

test('preloaded fonts must exist in dist and fit maxPreloadFontKb', () => {
  const html = [
    '<link rel="preload" href="/fonts/small.woff2" as="font" type="font/woff2" crossorigin />',
    '<link rel="preload" href="/fonts/big.woff2" as="font" type="font/woff2" crossorigin />',
    '<link rel="preload" href="/fonts/missing.woff2" as="font" type="font/woff2" crossorigin />',
    '<link rel="preload" href="/img/hero.avif" as="image" />',
  ].join('\n');
  const { root, distPath } = makeDist({
    'index.html': html,
    'fonts/small.woff2': kb(40),
    'fonts/big.woff2': kb(60),
  });

  const results = checkApp({ distPath, budgets: budgets({ maxPreloadFontKb: 55 }), root });
  const fonts = results.filter((r) => r.label === 'Font preload');

  assert.equal(fonts.length, 3, 'only as="font" preloads are fonts');
  assert.equal(find(results, 'Font preload', 'small.woff2').pass, true);
  assert.equal(find(results, 'Font preload', 'big.woff2').pass, false);
  const missing = find(results, 'Font preload', 'missing.woff2');
  assert.equal(missing.pass, false);
  assert.equal(missing.actualKb, null);
  assert.match(missing.note, /not found/);
});

test('preloadedFonts reads attributes in any order', () => {
  const html = '<link as="font" crossorigin href="/fonts/a.woff2" rel="preload"><link rel="stylesheet" href="/x.css">';
  assert.deepEqual(preloadedFonts(html), ['/fonts/a.woff2']);
});

test('a missing dist folder is a failure', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'budgets-'));
  tmpRoots.push(root);

  const results = checkApp({ distPath: path.join(root, 'dist'), budgets: budgets(), root });

  assert.equal(results.length, 1);
  assert.equal(results[0].pass, false);
  assert.match(results[0].note, /dist directory not found/);
});

test('a failing line names the file, actual size, limit and overage', () => {
  const line = formatLine({ label: 'Chunk', file: 'dist/assets/a.js', actualKb: 12.5, limitKb: 10, pass: false });

  assert.equal(line, '  ✗ Chunk     : dist/assets/a.js — 12.5 KB (max: 10 KB) ← OVER by 2.5 KB');
});

test('the step summary table lists failures first with their overage', () => {
  const summary = formatSummary([{
    appName: 'landing',
    results: [
      { label: 'Total JS', file: null, actualKb: 90, limitKb: 100, pass: true },
      { label: 'Chunk', file: 'dist/assets/a.js', actualKb: 12.5, limitKb: 10, pass: false },
    ],
  }]);
  const rows = summary.split('\n').filter((l) => l.startsWith('| ✓') || l.startsWith('| ✗'));

  assert.match(summary, /### landing ✗ 1 over budget/);
  assert.equal(rows[0], '| ✗ | Chunk | `dist/assets/a.js` | 12.5 | 10 | 2.5 |');
  assert.equal(rows[1], '| ✓ | Total JS | total | 90 | 100 |  |');
});
