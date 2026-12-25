import {
  type CompiledQuery,
  Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  MysqlQueryCompiler,
  type QueryResult,
  sql
} from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DbConfigurationError, DbTransactionOutcomeUnknownError } from '../errors';

type QueryHandler = (
  sqlText: string,
  params: unknown[],
  callback: (err: unknown, result?: unknown) => void
) => void;

type FakeConnection = {
  _pool: unknown;
  stream: { destroyed: boolean; destroy: ReturnType<typeof vi.fn> };
  query: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn<(cb: (err?: unknown) => void) => void>>;
};

const mysqlMockState = vi.hoisted(() => ({
  createPoolImpl: null as ((options: unknown) => unknown) | null
}));

vi.mock('mysql2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('mysql2')>();
  return {
    ...actual,
    createPool: (options: unknown) => {
      if (mysqlMockState.createPoolImpl !== null) {
        return mysqlMockState.createPoolImpl(options);
      }
      return actual.createPool(options as Parameters<typeof actual.createPool>[0]);
    }
  };
});

import { OceanBaseClient } from './client';
import {
  computeOceanBaseMigrationChecksum,
  type OceanBaseDdlMigration,
  runOceanBaseMigrations
} from './migrations';
import { buildIsolatedOceanBaseDatabaseName } from './testing';

const createFakePoolHarness = ({
  resetOnRelease = false,
  sqlMode = 'STRICT_ALL_TABLES',
  onQuery,
  onReset
}: {
  resetOnRelease?: boolean;
  sqlMode?: string;
  onQuery?: QueryHandler;
  onReset?: (callback: (err?: unknown) => void) => void;
} = {}) => {
  const executedSql: string[] = [];
  const fakePool = {
    config: { resetOnRelease },
    _closed: false,
    getConnection: vi.fn((cb: (err: unknown, conn?: FakeConnection) => void) => cb(null, conn)),
    end: vi.fn((cb: (err?: unknown) => void) => {
      fakePool._closed = true;
      cb(null);
    })
  };

  const conn: FakeConnection = {
    _pool: fakePool,
    stream: {
      destroyed: false,
      destroy: vi.fn(() => {
        conn.stream.destroyed = true;
      })
    },
    release: vi.fn(),
    destroy: vi.fn(),
    reset: vi.fn((cb: (err?: unknown) => void) => {
      if (onReset !== undefined) {
        onReset(cb);
        return;
      }
      cb(null);
    }),
    query: vi.fn((sqlText: string, params: unknown[], cb: (err: unknown, result?: unknown) => void) => {
      executedSql.push(sqlText);
      if (sqlText.startsWith('SET SESSION ob_query_timeout')) {
        cb(null, { insertId: 0, affectedRows: 0, changedRows: 0 });
        return;
      }
      if (sqlText === 'SELECT @@SESSION.sql_mode AS sqlMode') {
        cb(null, [{ sqlMode }]);
        return;
      }
      if (onQuery !== undefined) {
        onQuery(sqlText, params, cb);
        return;
      }
      cb(null, []);
    })
  };

  mysqlMockState.createPoolImpl = () => fakePool;
  return { fakePool, conn, executedSql };
};

const createStubKysely = (
  execute: (compiled: CompiledQuery) => Promise<QueryResult<unknown>>
): Kysely<unknown> =>
  new Kysely<unknown>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createIntrospector: (db) => new MysqlIntrospector(db),
      createQueryCompiler: () => new MysqlQueryCompiler(),
      createDriver: () => ({
        init: async () => undefined,
        acquireConnection: async () => ({
          executeQuery: async <R>(compiled: CompiledQuery) =>
            (await execute(compiled)) as QueryResult<R>,
          streamQuery: async function* () {
            yield* [];
          }
        }),
        beginTransaction: async () => undefined,
        commitTransaction: async () => undefined,
        rollbackTransaction: async () => undefined,
        releaseConnection: async () => undefined,
        destroy: async () => undefined
      })
    }
  });

describe('OceanBaseClient sessionRun and pool lifecycle safety branches', () => {
  beforeEach(() => {
    mysqlMockState.createPoolImpl = null;
  });

  it.each([
    { label: 'errno 6225', error: Object.assign(new Error('unknown'), { errno: 6225 }) },
    { label: 'errno 4012', error: Object.assign(new Error('timeout'), { errno: 4012 }) },
    {
      label: 'PROTOCOL_CONNECTION_LOST',
      error: Object.assign(new Error('lost'), { code: 'PROTOCOL_CONNECTION_LOST' })
    }
  ])(
    'maps COMMIT $label to DbTransactionOutcomeUnknownError without ROLLBACK and destroys connection',
    async ({ error }) => {
      const { conn, executedSql } = createFakePoolHarness({
        onQuery: (sqlText, _params, cb) => {
          if (sqlText === 'BEGIN') {
            cb(null, { insertId: 0, affectedRows: 0, changedRows: 0 });
            return;
          }
          if (sqlText === 'COMMIT') {
            cb(error);
            return;
          }
          cb(null, []);
        }
      });

      const client = new OceanBaseClient({ url: 'mysql://u:p@127.0.0.1:2881/test' });
      try {
        await expect(client.sessionRun(async () => 'done')).rejects.toThrowError(
          DbTransactionOutcomeUnknownError
        );
        expect(executedSql).not.toContain('ROLLBACK');
        expect(conn.destroy).toHaveBeenCalledTimes(1);
        expect(conn.stream.destroy).toHaveBeenCalledTimes(1);
        expect(conn.release).not.toHaveBeenCalled();
      } finally {
        await client.close();
      }
    }
  );

  it('maps COMMIT client-side timeout to DbTransactionOutcomeUnknownError without ROLLBACK', async () => {
    const { conn, executedSql } = createFakePoolHarness({
      onQuery: (sqlText, _params, cb) => {
        if (sqlText === 'BEGIN') {
          cb(null, { insertId: 0, affectedRows: 0, changedRows: 0 });
          return;
        }
        if (sqlText === 'COMMIT') {
          // Never invoke cb so local commit deadline fires.
          return;
        }
        cb(null, []);
      }
    });

    const client = new OceanBaseClient({ url: 'mysql://u:p@127.0.0.1:2881/test' });
    try {
      await expect(client.sessionRun(async () => 'done', { timeout: 60 })).rejects.toThrowError(
        DbTransactionOutcomeUnknownError
      );
      expect(executedSql).not.toContain('ROLLBACK');
      expect(conn.destroy).toHaveBeenCalledTimes(1);
      expect(conn.release).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('aborts and destroys connection when callback returns with unfinished in-flight queries', async () => {
    const { conn, executedSql } = createFakePoolHarness({
      onQuery: (sqlText, _params, cb) => {
        if (sqlText === 'BEGIN') {
          cb(null, { insertId: 0, affectedRows: 0, changedRows: 0 });
          return;
        }
        if (sqlText.includes('SELECT 1')) {
          // Intentionally hang query so hasPendingWork() is true when callback finishes.
          return;
        }
        cb(null, []);
      }
    });

    const client = new OceanBaseClient({ url: 'mysql://u:p@127.0.0.1:2881/test' });
    try {
      await expect(
        client.sessionRun(async (tx) => {
          void sql`SELECT 1`.execute(tx).catch(() => undefined);
          // Let acquireConnection start the hanging query before callback resolves.
          await new Promise((resolve) => setTimeout(resolve, 10));
          return 'premature';
        })
      ).rejects.toThrowError(
        new DbConfigurationError(
          'OceanBase transaction callback completed with unfinished queries; transaction aborted'
        )
      );
      expect(executedSql).not.toContain('COMMIT');
      expect(executedSql).not.toContain('ROLLBACK');
      expect(conn.destroy).toHaveBeenCalledTimes(1);
      expect(conn.release).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('preserves original callback error and destroys connection when ROLLBACK fails', async () => {
    const { conn } = createFakePoolHarness({
      onQuery: (sqlText, _params, cb) => {
        if (sqlText === 'BEGIN') {
          cb(null, { insertId: 0, affectedRows: 0, changedRows: 0 });
          return;
        }
        if (sqlText === 'ROLLBACK') {
          cb(new Error('rollback transport error'));
          return;
        }
        cb(null, []);
      }
    });

    const client = new OceanBaseClient({ url: 'mysql://u:p@127.0.0.1:2881/test' });
    try {
      await expect(
        client.sessionRun(async () => {
          throw new Error('original callback error');
        })
      ).rejects.toThrowError('original callback error');
      expect(conn.destroy).toHaveBeenCalledTimes(1);
      expect(conn.release).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('re-initializes session after resetOnRelease, rejects persistent NO_BACKSLASH_ESCAPES, and aborts in-flight reset on close', async () => {
    let resetCallback: ((err?: unknown) => void) | undefined;
    const { conn, executedSql } = createFakePoolHarness({
      resetOnRelease: true,
      onReset: (cb) => {
        resetCallback = cb;
      },
      onQuery: (sqlText, _params, cb) => {
        if (sqlText === 'BEGIN' || sqlText === 'COMMIT') {
          cb(null, { insertId: 0, affectedRows: 0, changedRows: 0 });
          return;
        }
        cb(null, []);
      }
    });

    const client = new OceanBaseClient({ url: 'mysql://u:p@127.0.0.1:2881/test' });
    await client.sessionRun(async () => 'first');
    const firstInitCount = executedSql.filter((s) =>
      s.startsWith('SET SESSION ob_query_timeout')
    ).length;
    expect(firstInitCount).toBe(1);

    // Simulate mysql2 pool invoking wrapped connection.reset on release.
    const resetCompleted = vi.fn();
    conn.reset(resetCompleted);
    resetCallback?.(null);
    expect(resetCompleted).toHaveBeenCalledWith(null);

    await client.sessionRun(async () => 'second');
    const secondInitCount = executedSql.filter((s) =>
      s.startsWith('SET SESSION ob_query_timeout')
    ).length;
    expect(secondInitCount).toBe(2);

    // Start an in-flight reset that hangs, then close() must abort it immediately.
    const abortedReset = vi.fn();
    conn.reset(abortedReset);
    await client.close();
    expect(abortedReset).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'PROTOCOL_CONNECTION_LOST' })
    );
    expect(conn.destroy).toHaveBeenCalledTimes(1);

    // Server keeping NO_BACKSLASH_ESCAPES must fail closed and destroy connection.
    const strictHarness = createFakePoolHarness({
      sqlMode: 'STRICT_ALL_TABLES,NO_BACKSLASH_ESCAPES'
    });
    const strictClient = new OceanBaseClient({ url: 'mysql://u:p@127.0.0.1:2881/test' });
    try {
      await expect(strictClient.sessionRun(async () => 'never')).rejects.toThrowError(
        'NO_BACKSLASH_ESCAPES'
      );
      expect(strictHarness.conn.destroy).toHaveBeenCalledTimes(1);
    } finally {
      await strictClient.close();
    }
  });
});

describe('OceanBase migrations concurrency, renewal, and abort safety branches', () => {
  const migration: OceanBaseDdlMigration = {
    id: '20261225_0001_branch_probe',
    description: 'branch probe',
    up: ['CREATE TABLE probe (id INT PRIMARY KEY)']
  };
  const expectedChecksum = computeOceanBaseMigrationChecksum(migration);

  it('aborts before creating lock table when signal is already aborted', async () => {
    const executed: string[] = [];
    const db = createStubKysely(async (compiled) => {
      executed.push(compiled.sql);
      return { rows: [] };
    });
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));

    await expect(
      runOceanBaseMigrations({
        db,
        migrations: [migration],
        signal: controller.signal
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'lease_unavailable'
    });
    expect(executed).toEqual([]);
  });

  it('wraps non-unique errors during expired-lock takeover UPDATE as execution_failed', async () => {
    const db = createStubKysely(async (compiled) => {
      if (compiled.sql.includes('CREATE TABLE IF NOT EXISTS `_fg_plugin_migration_locks`')) {
        return { rows: [] };
      }
      if (compiled.sql.includes('INSERT INTO `_fg_plugin_migration_locks`')) {
        throw Object.assign(new Error('dup'), { errno: 1062, code: 'ER_DUP_ENTRY' });
      }
      if (compiled.sql.includes('UPDATE `_fg_plugin_migration_locks`')) {
        throw new Error('database unreachable');
      }
      return { rows: [] };
    });

    await expect(
      runOceanBaseMigrations({
        db,
        migrations: [migration]
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'execution_failed',
      message: expect.stringContaining('Failed to take over expired OceanBase DDL migration lock')
    });
  });

  it('surfaces lease_lost when background renewOnce detects lost lock ownership', async () => {
    let renewCalled = false;
    const db = createStubKysely(async (compiled) => {
      if (compiled.sql.includes('CREATE TABLE IF NOT EXISTS')) {
        return { rows: [] };
      }
      if (compiled.sql.includes('INSERT INTO `_fg_plugin_migration_locks`')) {
        return { rows: [], numAffectedRows: 1n };
      }
      if (compiled.sql.includes('UPDATE `_fg_plugin_migration_locks`')) {
        renewCalled = true;
        return { rows: [], numAffectedRows: 0n };
      }
      if (compiled.sql.includes('FROM `_fg_plugin_migrations`')) {
        return { rows: [] };
      }
      if (compiled.sql.includes('CREATE TABLE probe')) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { rows: [] };
      }
      if (compiled.sql.includes('DELETE FROM `_fg_plugin_migration_locks`')) {
        return { rows: [], numAffectedRows: 0n };
      }
      return { rows: [] };
    });

    await expect(
      runOceanBaseMigrations({
        db,
        migrations: [migration],
        leaseTtlMs: 300,
        leaseRenewIntervalMs: 20
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'lease_lost'
    });
    expect(renewCalled).toBe(true);
  });

  it.each([
    {
      label: 'same checksum skips idempotently',
      ledgerRow: {
        id: migration.id,
        checksum: expectedChecksum,
        description: migration.description,
        applied_at: new Date()
      },
      expected: { applied: [], skippedApplied: [migration.id], skippedUnknownFutureIds: [] }
    },
    {
      label: 'different checksum fails with checksum_mismatch',
      ledgerRow: {
        id: migration.id,
        checksum: '0'.repeat(64),
        description: migration.description,
        applied_at: new Date()
      },
      expectedError: { name: 'OceanBaseMigrationError', reason: 'checksum_mismatch' }
    },
    {
      label: 'missing row fails with execution_failed',
      ledgerRow: undefined,
      expectedError: { name: 'OceanBaseMigrationError', reason: 'execution_failed' }
    }
  ])('handles concurrent ledger INSERT 1062: $label', async ({ ledgerRow, expected, expectedError }) => {
    const db = createStubKysely(async (compiled) => {
      if (compiled.sql.includes('CREATE TABLE IF NOT EXISTS')) {
        return { rows: [] };
      }
      if (compiled.sql.includes('from `_fg_plugin_migrations`')) {
        if (compiled.sql.includes('where `id` =')) {
          return { rows: ledgerRow !== undefined ? [ledgerRow] : [] };
        }
        return { rows: [] };
      }
      if (compiled.sql.includes('CREATE TABLE probe')) {
        return { rows: [] };
      }
      if (compiled.sql.includes('insert into `_fg_plugin_migrations`')) {
        throw Object.assign(new Error('dup'), { errno: 1062, code: 'ER_DUP_ENTRY' });
      }
      return { rows: [] };
    });

    const promise = runOceanBaseMigrations({
      db,
      migrations: [migration],
      lockRunner: {
        withLock: async ({ fn }) => fn({ assertValid: () => undefined })
      }
    });

    if (expectedError !== undefined) {
      await expect(promise).rejects.toMatchObject(expectedError);
    } else {
      await expect(promise).resolves.toEqual(expected);
    }
  });
});

describe('OceanBase test harness prefix safety', () => {
  it('normalizes prefixes like fastgpt_plugin_test2 under fastgpt_plugin_test_ so teardown always drops them', () => {
    const dbName = buildIsolatedOceanBaseDatabaseName('fastgpt_plugin_test2');
    expect(dbName).toMatch(/^fastgpt_plugin_test_fastgpt_plugin_test2_w[a-z0-9]+_[0-9a-f]{10}$/);
  });
});
