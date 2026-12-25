import { sql } from 'kysely';
import { createConnection, createPool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DbConfigurationError, DbTransactionTimeoutError } from '../errors';

import { DEFAULT_OCEANBASE_TRX_TIMEOUT_MS, OceanBaseClient } from './client';
import {
  isOceanBaseTableNotFoundError,
  isOceanBaseUniqueConflictError,
  sqlOceanBaseBinary,
  sqlOceanBaseBinaryEq,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin
} from './helpers';
import {
  computeOceanBaseMigrationChecksum,
  inspectOceanBaseMigrations,
  OCEANBASE_MIGRATION_LOCK_TABLE_NAME,
  OCEANBASE_MIGRATIONS_TABLE_NAME,
  type OceanBaseDdlMigration,
  OceanBaseMigrationError,
  runOceanBaseMigrations
} from './migrations';
import {
  createOceanBaseTestHarness,
  type OceanBaseTestHarness,
  resolveOceanBaseTestUri,
  withDatabaseNameInUri
} from './testing';

const oceanBaseTestUri = resolveOceanBaseTestUri();
const describeOceanBase = oceanBaseTestUri !== undefined ? describe : describe.skip;

type ProbeDb = {
  probe_items: {
    id: string;
    val: string;
    payload: string;
    note?: string | null;
  };
  [OCEANBASE_MIGRATIONS_TABLE_NAME]: {
    id: string;
    checksum: string;
    description: string;
    applied_at: Date;
  };
  [OCEANBASE_MIGRATION_LOCK_TABLE_NAME]: {
    lock_key: string;
    owner_token: string;
    acquired_at: Date;
    expires_at: Date;
  };
};

describeOceanBase('OceanBase real-DB foundation contract tests', () => {
  let harness: OceanBaseTestHarness;
  let createdDbName: string;

  const baseMigrations: readonly OceanBaseDdlMigration[] = [
    {
      id: '20261225_0001_create_probe_items',
      description: 'create probe_items table',
      up: [
        `CREATE TABLE IF NOT EXISTS \`probe_items\` (
          \`id\` VARCHAR(64) NOT NULL,
          \`val\` VARCHAR(255) NOT NULL,
          \`payload\` JSON NOT NULL,
          PRIMARY KEY (\`id\`)
        ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
      ]
    },
    {
      id: '20261225_0002_add_probe_note',
      description: 'add nullable note column',
      up: ['ALTER TABLE `probe_items` ADD COLUMN `note` VARCHAR(255) NULL;']
    }
  ];

  beforeAll(async () => {
    harness = await createOceanBaseTestHarness({
      uri: oceanBaseTestUri,
      prefix: 'foundation',
      maxConnections: 6
    });
    createdDbName = harness.databaseName;
  }, 60_000);

  afterAll(async () => {
    if (harness !== undefined) {
      await harness.close();
    }

    // Confirm the temporary isolated database was removed on teardown.
    if (oceanBaseTestUri !== undefined && createdDbName !== undefined) {
      const checkPool = createPool({ uri: oceanBaseTestUri, connectionLimit: 1 });
      try {
        const [rows] = await checkPool.query(
          'SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?',
          [createdDbName]
        );
        expect(rows).toEqual([]);
      } finally {
        await checkPool.end();
      }
    }
  }, 60_000);

  it('uses an isolated fastgpt_plugin_test database and passes init idempotency', async () => {
    expect(harness.databaseName).toMatch(/^fastgpt_plugin_test_foundation_/);
    await harness.client.init(); // idempotent second call

    const ping = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(harness.db);
    expect(Number(ping.rows[0]?.ok)).toBe(1);
  });

  it('reports ledgerExists=false strictly read-only before first migration run', async () => {
    const before = await inspectOceanBaseMigrations({
      db: harness.db,
      migrations: baseMigrations
    });

    expect(before.ledgerExists).toBe(false);
    expect(before.healthy).toBe(true);
    expect(before.upToDate).toBe(false);
    expect(before.applied).toEqual([]);
    expect(before.pending.map((m) => m.id)).toEqual(baseMigrations.map((m) => m.id));

    await expect(
      sql`SELECT id FROM \`_fg_plugin_migrations\` LIMIT 1`.execute(harness.db)
    ).rejects.toSatisfy(isOceanBaseTableNotFoundError);
  });

  it('runs migrations idempotently, preserves CRLF checksums, detects drift, and tolerates unknown future rows', async () => {
    const first = await runOceanBaseMigrations({
      db: harness.db,
      migrations: baseMigrations
    });
    expect(first).toEqual({
      applied: ['20261225_0001_create_probe_items', '20261225_0002_add_probe_note'],
      skippedApplied: [],
      skippedUnknownFutureIds: []
    });

    // Ensure lock row was released cleanly.
    const db = harness.client.getDb<ProbeDb>();
    const remainingLocks = await db
      .selectFrom(OCEANBASE_MIGRATION_LOCK_TABLE_NAME)
      .select('lock_key')
      .execute();
    expect(remainingLocks).toEqual([]);

    // CRLF formatting difference must not trigger checksum drift.
    const crlfVariant: readonly OceanBaseDdlMigration[] = baseMigrations.map((m) => ({
      ...m,
      up: m.up.map((stmt) => `  ${stmt.replaceAll('\n', '\r\n')}  `)
    }));
    const second = await runOceanBaseMigrations({
      db: harness.db,
      migrations: crlfVariant
    });
    expect(second).toEqual({
      applied: [],
      skippedApplied: ['20261225_0001_create_probe_items', '20261225_0002_add_probe_note'],
      skippedUnknownFutureIds: []
    });

    // Tampered SQL for an applied migration must fail closed with checksum_mismatch.
    const tampered: readonly OceanBaseDdlMigration[] = [
      baseMigrations[0]!,
      {
        ...baseMigrations[1]!,
        up: ['ALTER TABLE `probe_items` ADD COLUMN `note` VARCHAR(512) NULL;']
      }
    ];
    await expect(
      runOceanBaseMigrations({
        db: harness.db,
        migrations: tampered
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'checksum_mismatch',
      migrationId: '20261225_0002_add_probe_note'
    });

    const inspectDrifted = await inspectOceanBaseMigrations({
      db: harness.db,
      migrations: tampered
    });
    expect(inspectDrifted.healthy).toBe(false);
    expect(inspectDrifted.upToDate).toBe(false);
    expect(inspectDrifted.checksumMismatches).toHaveLength(1);

    // Unknown future migration row in ledger is tolerated and reported.
    await db
      .insertInto(OCEANBASE_MIGRATIONS_TABLE_NAME)
      .values({
        id: '20991231_9999_future_migration',
        checksum: computeOceanBaseMigrationChecksum({ up: ['SELECT 1'] }),
        description: 'future binary migration',
        applied_at: new Date()
      })
      .execute();

    const third = await runOceanBaseMigrations({
      db: harness.db,
      migrations: baseMigrations
    });
    expect(third.skippedUnknownFutureIds).toEqual(['20991231_9999_future_migration']);

    const inspectWithFuture = await inspectOceanBaseMigrations({
      db: harness.db,
      migrations: baseMigrations
    });
    expect(inspectWithFuture.healthy).toBe(true);
    expect(inspectWithFuture.upToDate).toBe(true);
    expect(inspectWithFuture.unknownFuture.map((m) => m.id)).toEqual([
      '20991231_9999_future_migration'
    ]);
  }, 60_000);

  it('enforces lock contention, atomic expired-lock takeover, and concurrent runner serialization', async () => {
    const db = harness.client.getDb<ProbeDb>();

    // Active lock held by another node blocks runner with lease_unavailable.
    await sql`
      INSERT INTO \`_fg_plugin_migration_locks\` (\`lock_key\`, \`owner_token\`, \`acquired_at\`, \`expires_at\`)
      VALUES ('contention-key', 'other-owner', UTC_TIMESTAMP(3), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 30000000 MICROSECOND))
    `.execute(db);

    await expect(
      runOceanBaseMigrations({
        db: harness.db,
        migrations: baseMigrations,
        lockKey: 'contention-key',
        lockWaitTimeoutMs: 120,
        lockRetryIntervalMs: 40
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'lease_unavailable'
    });

    const activeLockAfterBlocked = await db
      .selectFrom(OCEANBASE_MIGRATION_LOCK_TABLE_NAME)
      .select('owner_token')
      .where('lock_key', '=', 'contention-key')
      .executeTakeFirst();
    expect(activeLockAfterBlocked?.owner_token).toBe('other-owner');

    // Expired lock is atomically taken over and cleaned up.
    await sql`
      UPDATE \`_fg_plugin_migration_locks\`
      SET \`expires_at\` = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 5000000 MICROSECOND)
      WHERE \`lock_key\` = 'contention-key'
    `.execute(db);

    const takeoverReport = await runOceanBaseMigrations({
      db: harness.db,
      migrations: baseMigrations,
      lockKey: 'contention-key',
      lockWaitTimeoutMs: 5_000,
      lockRetryIntervalMs: 25
    });
    expect(takeoverReport.skippedApplied).toEqual([
      '20261225_0001_create_probe_items',
      '20261225_0002_add_probe_note'
    ]);

    const afterTakeoverLocks = await db
      .selectFrom(OCEANBASE_MIGRATION_LOCK_TABLE_NAME)
      .select('lock_key')
      .where('lock_key', '=', 'contention-key')
      .execute();
    expect(afterTakeoverLocks).toEqual([]);
  }, 60_000);

  it('serializes two concurrent migration runners on a fresh isolated database', async () => {
    const concurrentHarness = await createOceanBaseTestHarness({
      uri: oceanBaseTestUri,
      prefix: 'concurrent_mig',
      maxConnections: 4
    });
    try {
      const [reportA, reportB] = await Promise.all([
        runOceanBaseMigrations({
          db: concurrentHarness.db,
          migrations: baseMigrations,
          lockKey: 'race-key',
          leaseTtlMs: 12_000,
          leaseRenewIntervalMs: 2_000,
          lockWaitTimeoutMs: 90_000,
          lockRetryIntervalMs: 250
        }),
        runOceanBaseMigrations({
          db: concurrentHarness.db,
          migrations: baseMigrations,
          lockKey: 'race-key',
          leaseTtlMs: 12_000,
          leaseRenewIntervalMs: 2_000,
          lockWaitTimeoutMs: 90_000,
          lockRetryIntervalMs: 250
        })
      ]);
      const appliedCounts = [reportA.applied.length, reportB.applied.length].sort();
      expect(appliedCounts).toEqual([0, 2]);
      expect(reportA.skippedApplied.length + reportB.skippedApplied.length).toBe(2);
    } finally {
      await concurrentHarness.close();
    }
  }, 120_000);

  it('commits, rolls back, rejects nested transactions, detects unique conflicts, and restores overridden timeouts', async () => {
    const db = harness.client.getDb<ProbeDb>();

    // Commit path via unified runTransaction handle.
    await harness.client.runTransaction<void, ProbeDb>(async (tx) => {
      expect(tx.dialect).toBe('oceanbase');
      await tx.db
        .insertInto('probe_items')
        .values({
          id: 'tx-commit',
          val: 'committed',
          payload: sqlOceanBaseJson({ ok: true }) as unknown as string,
          note: 'n1'
        })
        .execute();
    });

    const committed = await db
      .selectFrom('probe_items')
      .select(['id', 'val'])
      .where('id', '=', 'tx-commit')
      .executeTakeFirst();
    expect(committed).toEqual({ id: 'tx-commit', val: 'committed' });

    // Unique conflict recognition on duplicate primary key.
    await expect(
      db
        .insertInto('probe_items')
        .values({
          id: 'tx-commit',
          val: 'dup',
          payload: sqlOceanBaseJson({ dup: true }) as unknown as string
        })
        .execute()
    ).rejects.toSatisfy(isOceanBaseUniqueConflictError);

    // Rollback path on thrown error.
    await expect(
      harness.client.runTransaction<void, ProbeDb>(async (tx) => {
        await tx.db
          .insertInto('probe_items')
          .values({
            id: 'tx-rollback',
            val: 'should-not-exist',
            payload: sqlOceanBaseJson({ rolledBack: true }) as unknown as string
          })
          .execute();
        throw new Error('force rollback');
      })
    ).rejects.toThrowError('force rollback');

    const rolledBack = await db
      .selectFrom('probe_items')
      .select('id')
      .where('id', '=', 'tx-rollback')
      .executeTakeFirst();
    expect(rolledBack).toBeUndefined();

    // Nested transaction is explicitly rejected.
    await expect(
      harness.client.runTransaction<void, ProbeDb>(async (tx) => {
        await tx.db.transaction().execute(async () => undefined);
      })
    ).rejects.toThrowError(DbConfigurationError);

    // Timeout override is applied inside transaction and restored to pool default in finally.
    const singleClient = new OceanBaseClient({
      url: withDatabaseNameInUri(oceanBaseTestUri!, harness.databaseName),
      maxConnections: 1
    });
    try {
      await singleClient.init();
      const inside = await singleClient.sessionRun(async (tx) => {
        const res = await sql<{ trxTimeout: number | string }>`
          SELECT @@SESSION.ob_trx_timeout AS trxTimeout
        `.execute(tx);
        return Number(res.rows[0]?.trxTimeout);
      }, { timeout: 5_000 });
      expect(inside).toBe(5_000_000);

      const after = await sql<{ trxTimeout: number | string }>`
        SELECT @@SESSION.ob_trx_timeout AS trxTimeout
      `.execute(singleClient.getDb());
      expect(Number(after.rows[0]?.trxTimeout)).toBe(DEFAULT_OCEANBASE_TRX_TIMEOUT_MS * 1_000);

      // Client-side pre-commit timeout triggers DbTransactionTimeoutError cleanly.
      await expect(
        singleClient.sessionRun(
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 250));
          },
          { timeout: 60 }
        )
      ).rejects.toThrowError(DbTransactionTimeoutError);
    } finally {
      await singleClient.close();
    }
  });

  it('preserves backslashes, JSON escapes, and trailing spaces even when NO_BACKSLASH_ESCAPES is enabled and restored in try/finally', async () => {
    const db = harness.client.getDb<ProbeDb>();
    const rawConn = await createConnection(
      withDatabaseNameInUri(oceanBaseTestUri!, harness.databaseName)
    );
    const backslashVal = 'dir\\sub\\file ';
    const backslashNoSpace = 'dir\\sub\\file';
    const jsonPayload = { path: 'a\\b\\c', quote: 'x"y' };

    try {
      const [origRows] = await rawConn.query('SELECT @@SESSION.sql_mode AS sqlMode');
      const originalSqlMode = String(
        (origRows as Array<{ sqlMode?: string }>)[0]?.sqlMode ?? ''
      );

      await rawConn.query(
        "SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')"
      );
      try {
        // Confirm byte-exact binary comparison and JSON literal encoding work inside the NO_BACKSLASH_ESCAPES session itself.
        const insertCompiled = sql`
          INSERT INTO \`probe_items\` (\`id\`, \`val\`, \`payload\`, \`note\`)
          VALUES (
            'bs-1',
            ${sqlOceanBaseUtf8Bin(backslashVal)},
            ${sqlOceanBaseJson(jsonPayload)},
            ${sqlOceanBaseBinary(backslashVal)}
          )
        `.compile(db);
        await rawConn.query(insertCompiled.sql, [...insertCompiled.parameters]);

        const matchCompiled = db
          .selectFrom('probe_items')
          .select(['id', 'val', 'payload'])
          .where(sqlOceanBaseBinaryEq('val', backslashVal))
          .compile();
        const [matchedRows] = await rawConn.query(matchCompiled.sql, [...matchCompiled.parameters]);
        const matchedExact = matchedRows as Array<{ id: string; val: string; payload: unknown }>;
        expect(matchedExact).toHaveLength(1);
        expect(matchedExact[0]?.id).toBe('bs-1');
        expect(matchedExact[0]?.val).toBe(backslashVal);
        const parsedPayload =
          typeof matchedExact[0]?.payload === 'string'
            ? JSON.parse(matchedExact[0].payload)
            : matchedExact[0]?.payload;
        expect(parsedPayload).toEqual(jsonPayload);

        const missCompiled = db
          .selectFrom('probe_items')
          .select('id')
          .where(sqlOceanBaseBinaryEq('val', backslashNoSpace))
          .compile();
        const [missedRows] = await rawConn.query(missCompiled.sql, [...missCompiled.parameters]);
        expect(missedRows).toEqual([]);
      } finally {
        await rawConn.query('SET SESSION sql_mode = ?', [originalSqlMode]);
      }

      const [restoredRows] = await rawConn.query('SELECT @@SESSION.sql_mode AS sqlMode');
      const restoredSqlMode = String(
        (restoredRows as Array<{ sqlMode?: string }>)[0]?.sqlMode ?? ''
      );
      expect(restoredSqlMode).toBe(originalSqlMode);
    } finally {
      await rawConn.end();
    }

    // Confirm OceanBaseClient keeps NO_BACKSLASH_ESCAPES stripped on pooled connections.
    const modeRes = await sql<{ sqlMode: string }>`SELECT @@SESSION.sql_mode AS sqlMode`.execute(
      harness.db
    );
    expect(String(modeRes.rows[0]?.sqlMode ?? '').toUpperCase()).not.toContain(
      'NO_BACKSLASH_ESCAPES'
    );
  });

  it('rejects a migration step cleanly when lease_lost occurs mid-run', async () => {
    let calls = 0;
    await expect(
      runOceanBaseMigrations({
        db: harness.db,
        migrations: [
          {
            id: '20261225_0099_lost_lease',
            description: 'should never execute',
            up: ['CREATE TABLE `should_never_exist` (`id` INT PRIMARY KEY)']
          }
        ],
        lockRunner: {
          withLock: async ({ fn }) =>
            fn({
              assertValid: () => {
                calls += 1;
                if (calls >= 3) {
                  throw new OceanBaseMigrationError({
                    reason: 'lease_lost',
                    message: 'lease lost before DDL'
                  });
                }
              }
            })
        }
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'lease_lost',
      message: 'lease lost before DDL'
    });

    await expect(
      sql`SELECT id FROM \`should_never_exist\` LIMIT 1`.execute(harness.db)
    ).rejects.toSatisfy(isOceanBaseTableNotFoundError);
  });
});
