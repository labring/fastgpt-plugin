import { type Kysely } from 'kysely';
import { describe, expect, it, vi } from 'vitest';

import { DbConfigurationError, hasDbErrorCode, isDbUniqueConflictError } from '../errors';

import {
  assertOceanBaseUri,
  buildOceanBaseMysqlPoolOptions,
  buildOceanBaseSessionInitSql,
  buildOceanBaseSessionTimeoutsSql,
  hasNoBackslashEscapesMode,
  OceanBaseClient
} from './client';
import {
  assertOceanBaseIdentifier,
  isOceanBaseCommitOutcomeUnknownError,
  isOceanBaseTableNotFoundError,
  isOceanBaseUniqueConflictError,
  sqlOceanBaseJson
} from './helpers';
import {
  computeOceanBaseMigrationChecksum,
  type OceanBaseDdlMigration,
  OceanBaseMigrationError,
  runOceanBaseMigrations,
  validateOceanBaseMigrations
} from './migrations';
import { buildIsolatedOceanBaseDatabaseName, resolveOceanBaseTestUri, withDatabaseNameInUri } from './testing';

describe('OceanBase URI and pool options', () => {
  it('validates mysql and mysqls URIs and rejects invalid schemes', () => {
    expect(assertOceanBaseUri('mysql://u:p@127.0.0.1:2881/db')).toBe(
      'mysql://u:p@127.0.0.1:2881/db'
    );
    expect(assertOceanBaseUri('  mysqls://u:p@127.0.0.1:2881/db  ')).toBe(
      'mysqls://u:p@127.0.0.1:2881/db'
    );

    expect(() => assertOceanBaseUri('')).toThrowError(DbConfigurationError);
    expect(() => assertOceanBaseUri('not-a-url')).toThrowError(
      'OceanBase connection URI is not a valid URL'
    );
    expect(() => assertOceanBaseUri('postgres://u:p@127.0.0.1:5432/db')).toThrowError(
      'must use mysql:// or mysqls:// protocol'
    );
  });

  it('builds safe pool defaults and strips code-finalized URI query params', () => {
    const opts = buildOceanBaseMysqlPoolOptions({
      url: 'mysql://u:p@127.0.0.1:2881/db?enableKeepAlive=0&maxIdle=5&connectTimeout=999&ssl=true',
      maxConnections: 10,
      maxIdle: 0,
      connectTimeoutMs: 5000
    });

    expect(opts.connectionLimit).toBe(10);
    expect(opts.maxIdle).toBe(0);
    expect(opts.enableKeepAlive).toBe(false);
    expect(opts.connectTimeout).toBe(5000);
    expect(opts.idleTimeout).toBe(60_000);
    expect(opts.keepAliveInitialDelay).toBe(10_000);
    expect(opts.queueLimit).toBe(0);
    expect(opts.timezone).toBe('Z');
    expect(opts.charset).toBe('utf8mb4');
    expect(opts.supportBigNumbers).toBe(true);
    expect(opts.bigNumberStrings).toBe(true);

    const parsedUri = new URL(opts.uri);
    expect(parsedUri.searchParams.has('enableKeepAlive')).toBe(false);
    expect(parsedUri.searchParams.has('maxIdle')).toBe(false);
    expect(parsedUri.searchParams.has('connectTimeout')).toBe(false);
    expect(parsedUri.searchParams.get('ssl')).toBe('true');
  });

  it('sets maxIdle strictly lower than connectionLimit when connectionLimit > 1', () => {
    const opts = buildOceanBaseMysqlPoolOptions({
      url: 'mysql://u:p@127.0.0.1:2881/db',
      maxConnections: 8
    });
    expect(opts.maxIdle).toBe(4);

    const singleOpts = buildOceanBaseMysqlPoolOptions({
      url: 'mysql://u:p@127.0.0.1:2881/db',
      maxConnections: 1
    });
    expect(singleOpts.maxIdle).toBe(1);
  });

  it('rejects non-positive pool limits', () => {
    expect(() =>
      buildOceanBaseMysqlPoolOptions({
        url: 'mysql://u:p@127.0.0.1:2881/db',
        maxConnections: 0
      })
    ).toThrowError('Invalid OceanBase maxConnections');
    expect(() =>
      buildOceanBaseMysqlPoolOptions({
        url: 'mysql://u:p@127.0.0.1:2881/db',
        maxIdle: -1
      })
    ).toThrowError('Invalid OceanBase maxIdle');
  });

  it('builds session timeout and sql_mode init SQL cleanly', () => {
    expect(
      buildOceanBaseSessionTimeoutsSql({ queryTimeoutMs: 1200, trxTimeoutMs: 5000 })
    ).toBe('SET SESSION ob_query_timeout = 1200000, SESSION ob_trx_timeout = 5000000');

    const initSql = buildOceanBaseSessionInitSql({ queryTimeoutMs: 1000, trxTimeoutMs: 2000 });
    expect(initSql).toContain('ob_query_timeout = 1000000');
    expect(initSql).toContain('ob_trx_timeout = 2000000');
    expect(initSql).toContain('NO_BACKSLASH_ESCAPES');

    expect(hasNoBackslashEscapesMode('STRICT_ALL_TABLES,NO_BACKSLASH_ESCAPES')).toBe(true);
    expect(hasNoBackslashEscapesMode('STRICT_ALL_TABLES,no_backslash_escapes')).toBe(true);
    expect(hasNoBackslashEscapesMode('STRICT_ALL_TABLES,NO_ZERO_IN_DATE')).toBe(false);
  });

  it('fails closed on closed OceanBaseClient operations', async () => {
    const client = new OceanBaseClient({ url: 'mysql://u:p@127.0.0.1:2881/db' });
    await client.close();
    await client.close(); // idempotent

    expect(() => client.getDb()).toThrowError('OceanBase client is closing or has been closed');
    await expect(client.init()).rejects.toThrowError(
      'OceanBase client is closing or has been closed'
    );
    await expect(client.sessionRun(async () => 'ok')).rejects.toThrowError(
      'OceanBase client is closing or has been closed'
    );
  });
});

describe('OceanBase SQL and error helpers', () => {
  it('validates SQL identifiers and rejects injection payloads', () => {
    expect(assertOceanBaseIdentifier('s3_ttls', 'table')).toBe('s3_ttls');
    expect(assertOceanBaseIdentifier('s3_ttls.minio_key', 'column')).toBe('s3_ttls.minio_key');
    expect(() => assertOceanBaseIdentifier('t; DROP TABLE x', 'table')).toThrowError(RangeError);
    expect(() => assertOceanBaseIdentifier('`quoted`', 'table')).toThrowError(
      'must be a valid identifier'
    );
  });

  it('rejects non-JSON-serializable values in sqlOceanBaseJson', () => {
    expect(() => sqlOceanBaseJson(undefined)).toThrowError(
      'sqlOceanBaseJson value must be JSON-serializable'
    );
    expect(() => sqlOceanBaseJson(() => undefined)).toThrowError(TypeError);
  });

  it('classifies Mongo and OceanBase error codes across cause chains', () => {
    const mongoDup = { code: 11000 };
    const obDup = new Error('wrap', { cause: { errno: 1062, code: 'ER_DUP_ENTRY' } });
    const obMissing = new Error('wrap', { cause: { errno: 1146 } });
    const commitLost = { code: 'PROTOCOL_CONNECTION_LOST' };
    const commitObUnknown = { errno: 6225 };
    const commitOb4012 = { errno: 4012 };

    expect(isDbUniqueConflictError(mongoDup)).toBe(true);
    expect(isDbUniqueConflictError(obDup)).toBe(true);
    expect(isOceanBaseUniqueConflictError(obDup)).toBe(true);
    expect(isOceanBaseUniqueConflictError(mongoDup)).toBe(false);
    expect(isOceanBaseTableNotFoundError(obMissing)).toBe(true);
    expect(hasDbErrorCode(obMissing, 1146)).toBe(true);
    expect(isOceanBaseCommitOutcomeUnknownError(commitLost)).toBe(true);
    expect(isOceanBaseCommitOutcomeUnknownError(commitObUnknown)).toBe(true);
    expect(isOceanBaseCommitOutcomeUnknownError(commitOb4012)).toBe(true);
    expect(isOceanBaseCommitOutcomeUnknownError({ errno: 1213 })).toBe(false);
  });
});

describe('OceanBase migrations validation and checksum', () => {
  it('normalizes CRLF/LF and outer whitespace before computing SHA-256', () => {
    const lfChecksum = computeOceanBaseMigrationChecksum({
      up: ['CREATE TABLE t (\n  id INT PRIMARY KEY\n);']
    });
    const crlfChecksum = computeOceanBaseMigrationChecksum({
      up: ['  CREATE TABLE t (\r\n  id INT PRIMARY KEY\r\n);  ']
    });
    const alteredChecksum = computeOceanBaseMigrationChecksum({
      up: ['CREATE TABLE t (\n  id BIGINT PRIMARY KEY\n);']
    });

    expect(lfChecksum).toMatch(/^[0-9a-f]{64}$/);
    expect(crlfChecksum).toBe(lfChecksum);
    expect(alteredChecksum).not.toBe(lfChecksum);
  });

  it('rejects duplicate, unsorted, invalid-id, overlong-description, or empty migrations', () => {
    const valid: OceanBaseDdlMigration = {
      id: '20261225_0001_init',
      description: 'init',
      up: ['CREATE TABLE a (id INT PRIMARY KEY)']
    };

    expect(() => validateOceanBaseMigrations([valid, valid])).toThrowError(
      'Duplicate OceanBase DDL migration id'
    );
    expect(() =>
      validateOceanBaseMigrations([
        { ...valid, id: '20261225_0002_second' },
        { ...valid, id: '20261225_0001_first' }
      ])
    ).toThrowError('must be strictly sorted by id ascending');
    expect(() =>
      validateOceanBaseMigrations([{ ...valid, id: 'bad id with spaces' }])
    ).toThrowError('Invalid OceanBase DDL migration id');
    expect(() =>
      validateOceanBaseMigrations([{ ...valid, description: 'x'.repeat(256) }])
    ).toThrowError('exceeds 255 characters');
    expect(() => validateOceanBaseMigrations([{ ...valid, up: [] }])).toThrowError(
      'must declare at least one up statement'
    );
    expect(() => validateOceanBaseMigrations([{ ...valid, up: ['   \r\n  '] }])).toThrowError(
      'contains an empty up statement'
    );
  });

  it('rejects invalid lock option ratios before touching the database', async () => {
    const mockDb = {} as Kysely<unknown>;
    await expect(
      runOceanBaseMigrations({
        db: mockDb,
        migrations: [],
        leaseTtlMs: 1000,
        leaseRenewIntervalMs: 400
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'invalid_migration'
    });

    await expect(
      runOceanBaseMigrations({
        db: mockDb,
        migrations: [],
        lockKey: 'bad key!'
      })
    ).rejects.toThrowError(OceanBaseMigrationError);
  });

  it('aborts migration execution when lock context reports lease_lost', async () => {
    const executeSpy = vi.fn();
    const fakeDb = {
      getExecutor: () => ({
        executeQuery: executeSpy,
        transformQuery: (node: unknown) => node,
        compileQuery: (node: unknown) => ({ sql: String(node), parameters: [], query: node }),
        provideConnection: async (fn: (conn: unknown) => Promise<unknown>) =>
          fn({ executeQuery: executeSpy })
      })
    } as unknown as Kysely<unknown>;

    await expect(
      runOceanBaseMigrations({
        db: fakeDb,
        migrations: [
          {
            id: '20261225_0001_init',
            description: 'init',
            up: ['SELECT 1']
          }
        ],
        lockRunner: {
          withLock: async ({ fn }) =>
            fn({
              assertValid: () => {
                throw new OceanBaseMigrationError({
                  reason: 'lease_lost',
                  message: 'Simulated lease loss'
                });
              }
            })
        }
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'lease_lost',
      message: 'Simulated lease loss'
    });
    expect(executeSpy).not.toHaveBeenCalled();
  });
});

describe('OceanBase test harness env resolution', () => {
  it('returns undefined when optional OB URI is missing and not required', () => {
    expect(resolveOceanBaseTestUri({})).toBeUndefined();
  });

  it('throws DbConfigurationError when FASTGPT_TEST_REQUIRED_OCEANBASE=1 and URI is missing', () => {
    expect(() =>
      resolveOceanBaseTestUri({ FASTGPT_TEST_REQUIRED_OCEANBASE: '1' })
    ).toThrowError('FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI');
  });

  it('builds isolated database names starting with fastgpt_plugin_test_ and swaps URI pathname', () => {
    const dbName = buildIsolatedOceanBaseDatabaseName('s3_ttls');
    expect(dbName).toMatch(/^fastgpt_plugin_test_s3_ttls_w[a-z0-9]+_[0-9a-f]{10}$/);
    expect(dbName.length).toBeLessThanOrEqual(64);

    const swapped = withDatabaseNameInUri('mysql://u:p@127.0.0.1:2881/default?ssl=0', dbName);
    expect(swapped).toBe(`mysql://u:p@127.0.0.1:2881/${dbName}?ssl=0`);
  });
});
