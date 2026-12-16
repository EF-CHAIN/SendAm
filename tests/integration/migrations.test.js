const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, describe } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { Client } = require('pg');
const { lintMigrationSql, lintMigrationsDir } = require('../../scripts/run-migrations');

const deploy = promisify(execFile);
const runner = path.resolve(__dirname, '../../scripts/run-migrations.js');
const migrationLock = 1022001;

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL;

describe('Migration Rollback Safety Linter (#1213)', () => {
  test('all committed Prisma migrations in apps/api/prisma/migrations/ pass --lint-only', async () => {
    const result = lintMigrationsDir();
    assert.equal(
      result.valid,
      true,
      `Expected 0 lint issues across committed migrations, got: ${JSON.stringify(result.issues)}`
    );
    assert.ok(result.checkedCount >= 30);

    const { stdout } = await deploy(process.execPath, [runner, '--lint-only']);
    assert.match(stdout, /Migration safety linter passed/);
  });

  test('flags unannotated DROP TABLE, DROP COLUMN, TRUNCATE, and unindexed existing-table FOREIGN KEY locks', () => {
    const dropTable = lintMigrationSql('DROP TABLE "LegacyLedger";', '001_drop_table.sql');
    assert.equal(dropTable.valid, false);
    assert.equal(dropTable.issues[0].rule, 'no-drop-table');

    const dropCol = lintMigrationSql('ALTER TABLE "User" DROP COLUMN "legacyPhone";', '002_drop_col.sql');
    assert.equal(dropCol.valid, false);
    assert.equal(dropCol.issues[0].rule, 'no-drop-column');

    const truncateTbl = lintMigrationSql('TRUNCATE TABLE "SimMessage";', '003_truncate.sql');
    assert.equal(truncateTbl.valid, false);
    assert.equal(truncateTbl.issues[0].rule, 'no-truncate');

    const unindexedFk = lintMigrationSql(
      'ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id");',
      '004_unindexed_fk.sql'
    );
    assert.equal(unindexedFk.valid, false);
    assert.equal(unindexedFk.issues[0].rule, 'no-unindexed-foreign-key-lock');
  });

  test('allows indexed or NOT VALID foreign keys and statements annotated with -- allow-destructive', async () => {
    const indexedFk = lintMigrationSql(
      [
        'CREATE INDEX "Transaction_partnerId_idx" ON "Transaction"("partnerId");',
        'ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id");',
      ].join('\n'),
      '005_indexed_fk.sql'
    );
    assert.equal(indexedFk.valid, true);

    const notValidFk = lintMigrationSql(
      'ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id") NOT VALID;',
      '006_not_valid_fk.sql'
    );
    assert.equal(notValidFk.valid, true);

    const allowedDestructive = lintMigrationSql(
      [
        '-- allow-destructive: verified column retirement after dual-write phase',
        'ALTER TABLE "User" DROP COLUMN "deprecatedField";',
      ].join('\n'),
      '007_allowed_drop.sql'
    );
    assert.equal(allowedDestructive.valid, true);

    // CLI integration test against temporary migrations directory
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendam-mig-lint-'));
    try {
      const badMigDir = path.join(tmpDir, '20261216000000_bad_drop');
      fs.mkdirSync(badMigDir, { recursive: true });
      fs.writeFileSync(path.join(badMigDir, 'migration.sql'), 'DROP TABLE "User";\n', 'utf8');

      await assert.rejects(
        () => deploy(process.execPath, [runner, '--lint-only', '--migrations-dir', tmpDir]),
        /no-drop-table/
      );

      fs.writeFileSync(
        path.join(badMigDir, 'migration.sql'),
        '-- allow-destructive: intentional cleanup in staging\nDROP TABLE "TempStaging";\n',
        'utf8'
      );
      const { stdout } = await deploy(process.execPath, [runner, '--lint-only', '--migrations-dir', tmpDir]);
      assert.match(stdout, /Migration safety linter passed/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test('concurrent Prisma deploys wait for the shared advisory lock', {
  skip: !databaseUrl && 'Set MIGRATION_TEST_DATABASE_URL to a disposable PostgreSQL database',
  timeout: 120_000,
}, async () => {
  const database = new Client({ connectionString: databaseUrl });
  await database.connect();
  let runs = [];
  try {
    await database.query('SELECT pg_advisory_lock($1::bigint)', [migrationLock]);
    runs = Array.from({ length: 2 }, () => deploy(process.execPath, [runner], {
      env: { ...process.env, DATABASE_URL: databaseUrl, MIGRATION_DATABASE_URL: '' },
      timeout: 90000,
    }));
    const migrations = Promise.all(runs);
    const waiting = async () => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rows } = await database.query(
          `SELECT pid FROM pg_locks
           WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND classid = 0 AND objid = $1 AND objsubid = 1 AND NOT granted`,
          [migrationLock],
        );
        if (rows.length === 2) return;
        await delay(100);
      }
      assert.fail('Both deployments should wait on the database lock');
    };
    await Promise.race([
      waiting(),
      migrations.then(() => assert.fail('Migrations completed while the advisory lock was held')),
    ]);
    await database.query('SELECT pg_advisory_unlock($1::bigint)', [migrationLock]);
    await migrations;
    const { rows } = await database.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [migrationLock]);
    assert.equal(rows[0].acquired, true);
  } finally {
    await database.end();
    await Promise.allSettled(runs);
  }
});
