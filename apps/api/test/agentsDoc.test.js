const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const AGENTS_PATH = path.join(REPO_ROOT, 'AGENTS.md');

// `npm run <script>` or `npm test`, optionally with `--workspace=<dir>` or
// `--workspace <dir>` anywhere after it (stopping at `--` or the end of the
// command). `npm test` is shorthand for `npm run test`.
const NPM_COMMAND = /\bnpm (?:run ([\w:.-]+)|(test))\b([^`\n]*)/g;
const WORKSPACE_FLAG = /--workspace(?:=|\s+)([\w./-]+)/;

function npmCommands(markdown) {
  const commands = [];
  for (const match of markdown.matchAll(NPM_COMMAND)) {
    const script = match[1] || match[2];
    const rest = match[3].split(/\s--\s/)[0];
    const workspace = WORKSPACE_FLAG.exec(rest)?.[1] || '.';
    commands.push({ script, workspace, text: match[0].trim() });
  }
  return commands;
}

function readScripts(workspace) {
  const pkgPath = path.join(REPO_ROOT, workspace, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).scripts || {};
}

// Every command whose script is not defined in the matching package.json.
function findMissingScripts(markdown) {
  return npmCommands(markdown)
    .filter(({ script, workspace }) => {
      const scripts = readScripts(workspace);
      return !scripts || !Object.prototype.hasOwnProperty.call(scripts, script);
    })
    .map(({ text, workspace }) => `${text} (no such script in ${path.join(workspace, 'package.json')})`);
}

describe('AGENTS.md', () => {
  const agents = fs.readFileSync(AGENTS_PATH, 'utf8');

  test('every npm script it names exists in the matching package.json', () => {
    assert.deepEqual(findMissingScripts(agents), []);
  });

  test('the checker sees commands for every workspace', () => {
    const workspaces = new Set(npmCommands(agents).map((c) => c.workspace));

    for (const ws of ['.', 'apps/api', 'apps/admin', 'apps/landing', 'apps/chat-sim', 'packages/shared']) {
      assert.ok(workspaces.has(ws), `no npm command found for ${ws}`);
    }
  });

  test('a renamed root script is reported', () => {
    const renamed = agents.replace('npm run check-budgets', 'npm run check-budget');

    assert.deepEqual(findMissingScripts(renamed), [
      'npm run check-budget (no such script in package.json)',
    ]);
  });

  test('a renamed workspace script is reported against that workspace', () => {
    const renamed = agents.replace(
      'npm run prisma:generate --workspace=apps/api',
      'npm run prisma:gen --workspace=apps/api',
    );

    assert.deepEqual(findMissingScripts(renamed), [
      'npm run prisma:gen --workspace=apps/api (no such script in apps/api/package.json)',
    ]);
  });

  test('npm test and arguments after -- resolve to the right script', () => {
    assert.deepEqual(
      npmCommands('`npm test --workspace=apps/chat-sim -- --ci` and `npm run a11y:report -- --strict`')
        .map(({ script, workspace }) => `${workspace}:${script}`),
      ['apps/chat-sim:test', '.:a11y:report'],
    );
  });

  test('it links the chat-sim guide, and README and CONTRIBUTING link to it', () => {
    assert.match(agents, /\]\(apps\/chat-sim\/AGENTS\.md\)/);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'apps', 'chat-sim', 'AGENTS.md')));
    for (const doc of ['README.md', 'CONTRIBUTING.md']) {
      const text = fs.readFileSync(path.join(REPO_ROOT, doc), 'utf8');
      assert.match(text, /\]\(AGENTS\.md\)/, `${doc} must link to AGENTS.md`);
    }
  });
});
