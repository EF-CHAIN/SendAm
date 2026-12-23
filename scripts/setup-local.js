#!/usr/bin/env node
'use strict';

// One-command local setup (#1289):
//   npm install && npm run setup:local && npm run dev:api
//
// 1. Creates apps/api/.env, apps/admin/.env and apps/landing/.env from their
//    .env.example files when they do not exist (an existing file is never
//    touched), with fresh local secrets and the docker-compose DATABASE_URL
//    and REDIS_URL.
// 2. Starts Postgres and Redis with docker compose and waits for them to be
//    healthy.
// 3. Generates the Prisma client, applies migrations and seeds demo data.
//
// Safe to run again. Testnet and local databases only: it refuses to migrate
// or seed a remote database or a non-testnet network unless --allow-remote.
//
// Flags: --skip-docker (services are already running), --skip-seed,
//        --allow-remote.

const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { parseEnv, writeEnvFile, generateLocalSecrets } = require('./setup-local/envFile');

const ROOT = path.resolve(__dirname, '..');
const args = new Set(process.argv.slice(2));

const LOCAL_DATABASE_URL = 'postgresql://sendam:sendam@localhost:5432/sendam';
const LOCAL_REDIS_URL = 'redis://localhost:6379';

const log = (message) => console.log(`[setup:local] ${message}`);

function run(command, commandArgs, options = {}) {
  log(`$ ${command} ${commandArgs.join(' ')}`);
  const result = spawnSync(command, commandArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(' ')} exited with ${result.status}`);
  }
}

function writeEnvFiles() {
  const secrets = generateLocalSecrets();
  const api = writeEnvFile({
    target: path.join(ROOT, 'apps/api/.env'),
    example: path.join(ROOT, 'apps/api/.env.example'),
    overrides: {
      DATABASE_URL: LOCAL_DATABASE_URL,
      REDIS_URL: LOCAL_REDIS_URL,
      // Empty means "default", which turns the chat simulator on outside
      // production; the API tests expect it.
      ENABLE_CHAT_SIM: '',
    },
    fills: secrets,
  });
  if (api.written) {
    log('Created apps/api/.env with local secrets and the docker-compose database and Redis.');
    if (api.set.includes('ADMIN_PASSWORD')) {
      // Printed once, here only; it is stored in apps/api/.env (git-ignored).
      log(`Admin login: admin@example.com / ${secrets.ADMIN_PASSWORD}`);
    }
  } else {
    log('apps/api/.env already exists; left untouched.');
  }

  for (const app of ['admin', 'landing']) {
    const result = writeEnvFile({
      target: path.join(ROOT, `apps/${app}/.env`),
      example: path.join(ROOT, `apps/${app}/.env.example`),
    });
    log(result.written ? `Created apps/${app}/.env.` : `apps/${app}/.env already exists; left untouched.`);
  }
}

// Never migrate or seed anything but a local, testnet setup by accident.
function assertLocalTarget() {
  const env = parseEnv(fs.readFileSync(path.join(ROOT, 'apps/api/.env'), 'utf8'));
  let host = '';
  try {
    host = new URL(env.DATABASE_URL).hostname;
  } catch {
    throw new Error('apps/api/.env has no valid DATABASE_URL.');
  }
  const network = (env.STELLAR_NETWORK || 'testnet').toLowerCase();
  const local = ['localhost', '127.0.0.1', '::1', 'postgres'].includes(host);
  if ((!local || network !== 'testnet') && !args.has('--allow-remote')) {
    throw new Error(
      `Refusing to migrate and seed ${host} on STELLAR_NETWORK=${network}. `
      + 'setup:local is for the local docker-compose database on testnet; pass --allow-remote to override.',
    );
  }
}

function main() {
  writeEnvFiles();

  if (!args.has('--skip-docker')) {
    // --wait returns once every healthcheck passes.
    run('docker', ['compose', 'up', '-d', '--wait', 'postgres', 'redis']);
  }

  assertLocalTarget();
  run('npm', ['run', 'prisma:generate', '--workspace=apps/api']);
  run('npm', ['run', 'prisma:deploy', '--workspace=apps/api']);
  if (!args.has('--skip-seed')) run('npm', ['run', 'db:seed', '--workspace=apps/api']);

  log('Done. Start the API with `npm run dev:api`, then `curl http://localhost:3002/health`.');
}

try {
  main();
} catch (error) {
  console.error(`[setup:local] ${error.message}`);
  process.exit(1);
}
