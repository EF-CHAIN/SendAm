const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '../../../scripts/check-unused-modules.js');
const {
  findUnreachable,
  entryPoints,
  compareWithAllowlist,
} = require(SCRIPT);

/** Writes a small package: { 'relative/path.js': 'contents' }. Returns its directory. */
function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unused-modules-'));
  for (const [file, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), contents);
  }
  return dir;
}

const TREE = {
  'package.json': JSON.stringify({
    scripts: {
      start: 'node src/server.js',
      'dev:worker': 'nodemon src/worker.js',
      tool: 'node scripts/tool.js && echo done',
      outside: 'node ../../scripts/elsewhere.js',
    },
  }),
  'src/server.js': "const app = require('./app');\nrequire('express');\n",
  'src/app.js': "const { a } = require('./lib/a');\nconst cfg = require('./config.json');\n",
  'src/worker.js': "require('./jobs');\n",
  'src/jobs/index.js': "module.exports = require(`./run.js`);\n",
  'src/jobs/run.js': '// require(\'../dormant/inComment\') must not count\n/* require("../dormant/inBlock") */\n',
  'src/lib/a.js': 'exports.a = 1;\n',
  'src/config.json': '{}\n',
  'scripts/tool.js': "require('../src/lib/viaScript');\n",
  'src/lib/viaScript.js': '',
  'src/dormant/inComment.js': '',
  'src/dormant/inBlock.js': '',
  'src/dormant/onlyByDormant.js': '',
  'src/dormant/root.js': "require('./onlyByDormant');\n",
  'src/dynamic.js': "const name = 'x';\nrequire('./' + name);\n",
};

test('entryPoints reads node/nodemon targets inside the package, plus extras', () => {
  const dir = fixture(TREE);
  const entries = entryPoints(dir, ['src/app.js']).map((f) => path.relative(dir, f).split(path.sep).join('/'));
  assert.deepEqual(entries, ['scripts/tool.js', 'src/app.js', 'src/server.js', 'src/worker.js']);
});

test('findUnreachable follows literal requires, index.js, JSON and template literals, and ignores comments', () => {
  const dir = fixture(TREE);
  const { unreachable } = findUnreachable({ entries: entryPoints(dir, ['src/app.js']), srcDir: path.join(dir, 'src') });
  assert.deepEqual(unreachable, [
    'dormant/inBlock.js',
    'dormant/inComment.js',
    'dormant/onlyByDormant.js',
    'dormant/root.js',
    'dynamic.js',
  ]);
});

test('a require() with a computed path is a warning, not a failure', () => {
  const dir = fixture({ ...TREE, 'src/app.js': "require('./dynamic');\n" });
  const { warnings, unreachable } = findUnreachable({ entries: [path.join(dir, 'src/app.js')], srcDir: path.join(dir, 'src') });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /computed path/);
  assert.equal(path.basename(warnings[0].file), 'dynamic.js');
  assert.ok(!unreachable.includes('dynamic.js'));
});

test('compareWithAllowlist flags new unreachable modules and stale entries', () => {
  assert.deepEqual(compareWithAllowlist(['a.js'], [{ path: 'a.js' }]), []);
  const problems = compareWithAllowlist(['a.js', 'new.js'], [{ path: 'a.js' }, { path: 'wired.js' }]);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /unreachable and not in the allowlist: new\.js/);
  assert.match(problems[1], /listed as dormant but now reachable or gone: wired\.js/);
});

test('the real API passes with its allowlist, and fails once an unimported file is added', () => {
  const run = () => execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8', stdio: 'pipe' });
  assert.match(run(), /OK: every unreachable module is listed/);

  const stray = path.resolve(__dirname, '../src/__unusedModuleCheckProbe.js');
  fs.writeFileSync(stray, 'module.exports = {};\n');
  try {
    assert.throws(run, (err) => {
      assert.equal(err.status, 1);
      assert.match(err.stderr, /unreachable and not in the allowlist: __unusedModuleCheckProbe\.js/);
      return true;
    });
  } finally {
    fs.rmSync(stray, { force: true });
  }
});

test('every allowlist entry has a path, a reason and a tracking reference', () => {
  const { modules } = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../dormant-modules.json'), 'utf8'));
  assert.ok(modules.length > 0);
  for (const entry of modules) {
    assert.equal(typeof entry.path, 'string');
    assert.ok(entry.reason && entry.reason.length > 10, `${entry.path} needs a reason`);
    assert.match(entry.tracking, /^#\d+$/, `${entry.path} needs an issue or PR`);
  }
});
