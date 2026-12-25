import { randomUUID } from 'node:crypto';

import { type Kysely, sql } from 'kysely';
import { createPool } from 'mysql2/promise';

import { DbConfigurationError } from '../errors';

import { assertOceanBaseUri, OceanBaseClient } from './client';
import { assertOceanBaseIdentifier } from './helpers';

const ISOLATED_DB_PREFIX = 'fastgpt_plugin_test';
const MAX_MYSQL_DB_NAME_LENGTH = 64;

export const isOceanBaseTestRequired = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

/**
 * Resolves `FASTGPT_TEST_OCEANBASE_URI` for contract/integration tests.
 * Fails closed when `FASTGPT_TEST_REQUIRED_OCEANBASE=1` and the URI is missing,
 * preventing silent skips in required OceanBase CI runs.
 */
export const resolveOceanBaseTestUri = (env: NodeJS.ProcessEnv = process.env): string | undefined => {
  const rawUri = env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
  if (rawUri.length === 0) {
    if (isOceanBaseTestRequired(env)) {
      throw new DbConfigurationError(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    return undefined;
  }
  return assertOceanBaseUri(rawUri);
};

const getWorkerToken = (): string => {
  const raw = process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? '0';
  const cleaned = raw.replace(/[^a-zA-Z0-9]/g, '');
  return cleaned.length > 0 ? cleaned : '0';
};

/** Generates a worker-isolated OceanBase database name starting with `fastgpt_plugin_test_`. */
export const buildIsolatedOceanBaseDatabaseName = (prefix = ISOLATED_DB_PREFIX): string => {
  const normalizedPrefix = prefix
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^_+|_+$/g, '');
  const safePrefix =
    normalizedPrefix === ISOLATED_DB_PREFIX ||
    normalizedPrefix.startsWith(`${ISOLATED_DB_PREFIX}_`)
      ? normalizedPrefix
      : `${ISOLATED_DB_PREFIX}_${normalizedPrefix || 'db'}`;
  const suffix = `_w${getWorkerToken()}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const maxPrefixLen = MAX_MYSQL_DB_NAME_LENGTH - suffix.length;
  const dbName = `${safePrefix.slice(0, Math.max(ISOLATED_DB_PREFIX.length, maxPrefixLen))}${suffix}`;
  return assertOceanBaseIdentifier(dbName, 'isolated test database name');
};

export const withDatabaseNameInUri = (rawUri: string, databaseName: string): string => {
  const parsed = new URL(assertOceanBaseUri(rawUri));
  parsed.pathname = `/${assertOceanBaseIdentifier(databaseName, 'URI database name')}`;
  return parsed.toString();
};

export type OceanBaseTestHarness = {
  readonly databaseName: string;
  readonly client: OceanBaseClient;
  readonly db: Kysely<unknown>;
  clearTables: (tables?: readonly string[]) => Promise<void>;
  close: () => Promise<void>;
};

/**
 * Provisions an isolated temporary database on a real OceanBase instance for contract tests.
 * Always drops only the temporary database it created when `close()` runs (or if setup fails).
 */
export const createOceanBaseTestHarness = async ({
  uri: explicitUri,
  prefix = ISOLATED_DB_PREFIX,
  ddls = [],
  tables = [],
  maxConnections = 4
}: {
  uri?: string;
  prefix?: string;
  ddls?: readonly string[];
  tables?: readonly string[];
  maxConnections?: number;
} = {}): Promise<OceanBaseTestHarness> => {
  const baseUri = explicitUri !== undefined ? assertOceanBaseUri(explicitUri) : resolveOceanBaseTestUri();
  if (baseUri === undefined) {
    throw new DbConfigurationError(
      'FASTGPT_TEST_OCEANBASE_URI is not configured; cannot create OceanBase test harness'
    );
  }

  const databaseName = buildIsolatedOceanBaseDatabaseName(prefix);
  const adminPool = createPool({ uri: baseUri, connectionLimit: 2 });
  let client: OceanBaseClient | undefined;
  let databaseCreated = false;

  const dropDatabaseSafely = async (): Promise<void> => {
    if (!databaseCreated || !databaseName.startsWith(`${ISOLATED_DB_PREFIX}_`)) {
      return;
    }
    await adminPool.query(`DROP DATABASE IF EXISTS \`${databaseName}\``).catch(() => undefined);
  };

  try {
    await adminPool.query(
      `CREATE DATABASE IF NOT EXISTS \`${databaseName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
    );
    databaseCreated = true;

    const isolatedUri = withDatabaseNameInUri(baseUri, databaseName);
    client = new OceanBaseClient({ url: isolatedUri, maxConnections });
    await client.init();
    const db = client.getDb();

    for (const ddl of ddls) {
      await sql.raw(ddl).execute(db);
    }

    const clearTables = async (targetTables: readonly string[] = tables): Promise<void> => {
      for (const table of targetTables) {
        const safeTable = assertOceanBaseIdentifier(table, 'table name');
        await sql.raw(`DELETE FROM \`${safeTable}\``).execute(db);
      }
    };

    let closePromise: Promise<void> | undefined;
    const ownedClient = client;

    return {
      databaseName,
      client: ownedClient,
      db,
      clearTables,
      close: () => {
        if (closePromise !== undefined) {
          return closePromise;
        }
        closePromise = (async () => {
          try {
            await ownedClient.close();
          } finally {
            try {
              await dropDatabaseSafely();
            } finally {
              await adminPool.end().catch(() => undefined);
            }
          }
        })();
        return closePromise;
      }
    };
  } catch (error) {
    if (client !== undefined) {
      await client.close().catch(() => undefined);
    }
    await dropDatabaseSafely();
    await adminPool.end().catch(() => undefined);
    throw error;
  }
};
