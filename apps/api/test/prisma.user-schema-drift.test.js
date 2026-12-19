'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PRISMA_DIR = path.resolve(__dirname, '..', 'prisma');
const SCHEMA_PATH = path.join(PRISMA_DIR, 'schema.prisma');
const MIGRATIONS_DIR = path.join(PRISMA_DIR, 'migrations');

/**
 * Derive the set of columns expected on a quoted SQL table by replaying
 * CREATE TABLE and ALTER TABLE ADD/DROP COLUMN statements across all
 * migration SQL files in chronological order.
 */
function collectMigratedColumns(migrationsDir, tableName) {
  const entries = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const columns = new Set();
  const createRe = new RegExp(`CREATE TABLE\\s+"${tableName}"\\s*\\(([\\s\\S]*?)\\);`, 'g');
  const alterRe = new RegExp(`ALTER TABLE\\s+"${tableName}"\\s+([\\s\\S]*?);`, 'g');

  for (const dir of entries) {
    const sqlPath = path.join(migrationsDir, dir, 'migration.sql');
    if (!fs.existsSync(sqlPath)) continue;
    const sql = fs.readFileSync(sqlPath, 'utf8');

    for (const match of sql.matchAll(createRe)) {
      for (const line of match[1].split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE)\b/i.test(trimmed)) continue;
        const col = trimmed.match(/^"([^"]+)"\s+/);
        if (col) columns.add(col[1]);
      }
    }

    for (const match of sql.matchAll(alterRe)) {
      const body = match[1];
      for (const add of body.matchAll(/ADD COLUMN\s+(?:IF NOT EXISTS\s+)?"([^"]+)"/g)) {
        columns.add(add[1]);
      }
      for (const drop of body.matchAll(/DROP COLUMN\s+(?:IF EXISTS\s+)?"([^"]+)"/g)) {
        columns.delete(drop[1]);
      }
    }
  }

  return columns;
}

/**
 * Extract scalar/relation field names declared inside a Prisma model block.
 */
function parseModelFields(schemaText, modelName) {
  const match = schemaText.match(new RegExp(`model\\s+${modelName}\\s*\\{([\\s\\S]*?)\\n\\}`));
  if (!match) {
    throw new Error(`Model ${modelName} not found in schema.prisma`);
  }
  const fields = new Set();
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('@@')) continue;
    const field = trimmed.match(/^(\w+)\s+/);
    if (field) fields.add(field[1]);
  }
  return fields;
}

function findMissingUserColumns(schemaText, migrationsDir = MIGRATIONS_DIR) {
  const migrated = collectMigratedColumns(migrationsDir, 'User');
  const declared = parseModelFields(schemaText, 'User');
  return [...migrated].filter((col) => !declared.has(col)).sort();
}

test('User model in schema.prisma contains every column added by migrations (#1270)', () => {
  const schemaText = fs.readFileSync(SCHEMA_PATH, 'utf8');
  const missing = findMissingUserColumns(schemaText);
  assert.deepEqual(
    missing,
    [],
    `User columns present in migrations but missing from schema.prisma: ${missing.join(', ')}`,
  );

  // Explicitly assert the 5 restored preference/consent columns and defaults
  const userBlock = schemaText.match(/model\s+User\s*\{([\s\S]*?)\n\}/)[1];
  assert.match(userBlock, /\blastCustomerInteractionAt\s+DateTime\?/);
  assert.match(userBlock, /\bmessagingConsent\s+String\s+@default\("opted_in"\)/);
  assert.match(userBlock, /\bconsentSource\s+String\?\s+@default\("system"\)/);
  assert.match(userBlock, /\bconsentUpdatedAt\s+DateTime\?\s+@default\(now\(\)\)/);
  assert.match(userBlock, /\blocale\s+String\s+@default\("en"\)/);
});

test('User drift check fails if any of the five restored columns is removed', () => {
  const schemaText = fs.readFileSync(SCHEMA_PATH, 'utf8');
  const restored = [
    'lastCustomerInteractionAt',
    'messagingConsent',
    'consentSource',
    'consentUpdatedAt',
    'locale',
  ];

  for (const field of restored) {
    const mutated = schemaText.replace(new RegExp(`^\\s*${field}\\b.*$`, 'm'), '');
    const missing = findMissingUserColumns(mutated);
    assert.ok(
      missing.includes(field),
      `Expected drift check to flag removed User field "${field}"`,
    );
  }
});
