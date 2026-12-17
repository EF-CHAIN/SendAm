'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { Client } = require('pg');

const workspace = path.resolve(__dirname, '../apps/api');
const defaultMigrationsDir = path.join(workspace, 'prisma/migrations');
require('dotenv').config({ path: path.join(workspace, '.env') });

const migrationLock = 1022001;
const ALLOW_ANNOTATION_RE = /--\s*allow-destructive\b/i;

/**
 * Strips SQL block and line comments (except `-- allow-destructive` markers when checking annotations).
 */
function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
}

/**
 * Statically lints a single Prisma migration SQL string for rollback-unsafe or lock-heavy DDL (#1213):
 *   - DROP TABLE
 *   - ALTER TABLE ... DROP COLUMN
 *   - TRUNCATE [TABLE]
 *   - Unindexed ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY on pre-existing columns without NOT VALID
 *
 * Any statement (or entire migration file) explicitly annotated with `-- allow-destructive` is permitted.
 */
function lintMigrationSql(sql, migrationName = 'inline.sql') {
  const issues = [];
  if (typeof sql !== 'string' || !sql.trim()) {
    return { valid: true, issues };
  }

  // File-level opt-out before first DDL statement
  const firstSemicolon = sql.indexOf(';');
  const headerChunk = firstSemicolon === -1 ? sql : sql.slice(0, firstSemicolon);
  const fileHasGlobalAllow = /^\s*(?:--[^\n]*\n|\s)*--\s*allow-destructive\b/i.test(headerChunk) &&
    !/\b(?:CREATE|ALTER|DROP|TRUNCATE)\b/i.test(headerChunk.split(/--\s*allow-destructive/i)[0]);

  if (fileHasGlobalAllow) {
    return { valid: true, issues };
  }

  const rawStatements = sql.split(';');
  const createdTables = new Set();
  const addedColumns = new Set();
  const indexedTableCols = new Set();

  // First pass: collect newly created tables, newly added columns, and indexes created in this migration
  for (const rawStmt of rawStatements) {
    const clean = stripSqlComments(rawStmt).trim();
    if (!clean) continue;

    const createTblMatch = clean.match(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?/i);
    if (createTblMatch) {
      createdTables.add(createTblMatch[1]);
    }

    const alterTblMatch = clean.match(/\bALTER\s+TABLE\s+(?:ONLY\s+)?"?([A-Za-z0-9_]+)"?/i);
    if (alterTblMatch) {
      const tbl = alterTblMatch[1];
      const addColRe = /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?/gi;
      let cm;
      while ((cm = addColRe.exec(clean)) !== null) {
        if (cm[1].toUpperCase() !== 'CONSTRAINT') {
          addedColumns.add(`${tbl}.${cm[1]}`);
        }
      }
    }

    const idxMatch = clean.match(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?[A-Za-z0-9_]+"?\s+ON\s+"?([A-Za-z0-9_]+)"?\s*\(([^)]+)\)/i);
    if (idxMatch) {
      const tbl = idxMatch[1];
      const firstCol = idxMatch[2].split(',')[0].trim().replace(/^"|"$/g, '').split(/\s+/)[0];
      if (firstCol) {
        indexedTableCols.add(`${tbl}.${firstCol}`);
      }
    }
  }

  // Second pass: flag destructive or lock-unsafe statements lacking `-- allow-destructive`
  for (const rawStmt of rawStatements) {
    const hasAllow = ALLOW_ANNOTATION_RE.test(rawStmt);
    const clean = stripSqlComments(rawStmt).trim();
    if (!clean || hasAllow) continue;

    if (/\bDROP\s+TABLE\b/i.test(clean)) {
      issues.push({
        migration: migrationName,
        rule: 'no-drop-table',
        message: 'Destructive DROP TABLE detected without `-- allow-destructive` review annotation',
      });
    }

    if (/\bALTER\s+TABLE\b[\s\S]*?\bDROP\s+COLUMN\b/i.test(clean)) {
      issues.push({
        migration: migrationName,
        rule: 'no-drop-column',
        message: 'Destructive ALTER TABLE ... DROP COLUMN detected without `-- allow-destructive` review annotation',
      });
    }

    if (/\bTRUNCATE\b/i.test(clean)) {
      issues.push({
        migration: migrationName,
        rule: 'no-truncate',
        message: 'Destructive TRUNCATE detected without `-- allow-destructive` review annotation',
      });
    }

    const fkMatch = clean.match(
      /\bALTER\s+TABLE\s+(?:ONLY\s+)?"?([A-Za-z0-9_]+)"?\s+ADD\s+CONSTRAINT\s+"?([A-Za-z0-9_]+)"?\s+FOREIGN\s+KEY\s*\(\s*"?([A-Za-z0-9_]+)"?\s*\)/i
    );
    if (fkMatch) {
      const [, tbl, constraintName, col] = fkMatch;
      const key = `${tbl}.${col}`;
      const isNotValid = /\bNOT\s+VALID\b/i.test(clean);
      const isNewTableOrCol = createdTables.has(tbl) || addedColumns.has(key);
      const isIndexed = indexedTableCols.has(key);

      if (!isNewTableOrCol && !isIndexed && !isNotValid) {
        issues.push({
          migration: migrationName,
          rule: 'no-unindexed-foreign-key-lock',
          message: `Unindexed FOREIGN KEY constraint "${constraintName}" on existing column ${key} risks table locks (add a covering index, use NOT VALID, or annotate with \`-- allow-destructive\`)`,
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}

/**
 * Lints all `migration.sql` files inside a Prisma migrations directory.
 */
function lintMigrationsDir(migrationsDir = defaultMigrationsDir) {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found at ${migrationsDir}`);
  }

  const entries = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const allIssues = [];
  let checkedCount = 0;

  for (const dirName of entries) {
    const sqlPath = path.join(migrationsDir, dirName, 'migration.sql');
    if (!fs.existsSync(sqlPath)) continue;
    checkedCount += 1;
    const sql = fs.readFileSync(sqlPath, 'utf8');
    const result = lintMigrationSql(sql, `${dirName}/migration.sql`);
    allIssues.push(...result.issues);
  }

  return {
    valid: allIssues.length === 0,
    checkedCount,
    issues: allIssues,
  };
}

async function run(argv = process.argv.slice(2)) {
  const lintOnly = argv.includes('--lint-only');
  const skipLint = argv.includes('--skip-lint');
  const dirFlagIdx = argv.indexOf('--migrations-dir');
  const targetMigrationsDir =
    dirFlagIdx !== -1 && argv[dirFlagIdx + 1]
      ? path.resolve(argv[dirFlagIdx + 1])
      : defaultMigrationsDir;

  if (lintOnly || !skipLint) {
    const lintResult = lintMigrationsDir(targetMigrationsDir);
    if (!lintResult.valid) {
      const details = lintResult.issues
        .map((i) => `  - [${i.rule}] ${i.migration}: ${i.message}`)
        .join('\n');
      throw new Error(`Migration safety lint failed (${lintResult.issues.length} issue(s)):\n${details}`);
    }
    if (lintOnly) {
      console.log(`✔ Migration safety linter passed (${lintResult.checkedCount} migration(s) verified).`);
      return;
    }
  }

  const databaseUrl = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Set DATABASE_URL or MIGRATION_DATABASE_URL to a direct PostgreSQL connection');

  const prismaPackage = require.resolve('prisma/package.json', { paths: [workspace] });
  const prismaCli = path.resolve(path.dirname(prismaPackage), require(prismaPackage).bin.prisma);
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10000, keepAlive: true });
  let child;
  let interrupted;
  const stop = (error) => {
    interrupted ??= error;
    if (child) child.kill();
    else void client.end().catch(() => {});
  };
  const onSignal = (signal) => stop(new Error(`Migration interrupted by ${signal}`));
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  client.on('error', stop);

  try {
    await client.connect();
    await client.query('SELECT pg_advisory_lock($1::bigint)', [migrationLock]);
    if (interrupted) throw interrupted;

    child = spawn(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: workspace,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'inherit',
    });
    const [code, signal] = await once(child, 'close');
    if (interrupted) throw interrupted;
    if (code !== 0) throw new Error(`Prisma migration exited with ${signal || `code ${code}`}`);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    // Closing this dedicated session releases its advisory lock on every exit path.
    await client.end();
  }
}

if (require.main === module) {
  run().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  lintMigrationSql,
  lintMigrationsDir,
  run,
};
