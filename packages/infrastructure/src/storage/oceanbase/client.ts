import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  MysqlAdapter,
  MysqlDialect,
  MysqlIntrospector,
  type MysqlPool,
  type MysqlPoolConnection,
  MysqlQueryCompiler,
  type QueryResult,
  sql
} from 'kysely';
import { createPool, type Pool, type PoolConnection, type QueryError } from 'mysql2';

import { env } from '../../env';
import { getLogger, infra, type Logger } from '../../logger';
import {
  DbConfigurationError,
  DbTransactionOutcomeUnknownError,
  DbTransactionTimeoutError,
  hasDbErrorCode
} from '../errors';
import type { DbTransactionOptions, OceanBaseTransactionHandle } from '../types';

import { isOceanBaseCommitOutcomeUnknownError } from './helpers';

export const DEFAULT_OCEANBASE_POOL_LIMIT = 10;
export const DEFAULT_OCEANBASE_CONNECT_TIMEOUT_MS = 20_000;
export const DEFAULT_OCEANBASE_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_OCEANBASE_KEEP_ALIVE_INITIAL_DELAY_MS = 10_000;
export const DEFAULT_OCEANBASE_QUEUE_LIMIT = 0;
export const DEFAULT_OCEANBASE_QUERY_TIMEOUT_MS = 30_000;
export const DEFAULT_OCEANBASE_TRX_TIMEOUT_MS = 60_000;
const DEFAULT_OCEANBASE_CLEANUP_TIMEOUT_CAP_MS = 5_000;

export type OceanBasePoolOptions = {
  maxConnections?: number;
  maxIdle?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  keepAliveInitialDelayMs?: number;
  queueLimit?: number;
  queryTimeoutMs?: number;
  trxTimeoutMs?: number;
};

export type OceanBaseMysqlPoolOptions = {
  uri: string;
  connectionLimit: number;
  waitForConnections: true;
  enableKeepAlive: boolean;
  keepAliveInitialDelay?: number;
  connectTimeout?: number;
  idleTimeout?: number;
  maxIdle?: number;
  queueLimit?: number;
  timezone: 'Z';
  charset: 'utf8mb4';
  supportBigNumbers: true;
  bigNumberStrings: true;
};

export type OceanBaseClientOptions = OceanBasePoolOptions & {
  url?: string;
  logger?: Logger;
};

type ManagedOceanBasePool = MysqlPool & {
  acquireRawConnection: () => Promise<PoolConnection>;
  endAsync: () => Promise<void>;
};

const assertPositiveIntOption = (name: string, value: number): number => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new DbConfigurationError(
      `Invalid OceanBase ${name}: expected positive integer, received ${String(value)}`
    );
  }
  return value;
};

const assertNonNegativeIntOption = (name: string, value: number): number => {
  if (!Number.isInteger(value) || value < 0) {
    throw new DbConfigurationError(
      `Invalid OceanBase ${name}: expected non-negative integer, received ${String(value)}`
    );
  }
  return value;
};

const toPositiveTimeoutMs = (name: string, value: number): number => {
  if (!Number.isFinite(value) || value <= 0) {
    throw new DbConfigurationError(
      `Invalid OceanBase ${name}: expected positive finite number, received ${String(value)}`
    );
  }
  return Math.max(1, Math.trunc(value));
};

export const assertOceanBaseUri = (rawUrl: string | undefined): string => {
  const normalized = rawUrl?.trim() ?? '';
  if (normalized.length === 0) {
    throw new DbConfigurationError('OceanBase connection URI must be a non-empty string');
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new DbConfigurationError('OceanBase connection URI is not a valid URL');
  }
  if (parsed.protocol !== 'mysql:' && parsed.protocol !== 'mysqls:') {
    throw new DbConfigurationError(
      `OceanBase connection URI must use mysql:// or mysqls:// protocol, received "${parsed.protocol}"`
    );
  }
  return normalized;
};

/**
 * Builds mysql2 pool options with safe defaults for OceanBase:
 * - TCP KeepAlive, 20s connect timeout, 60s idle timeout, `maxIdle < connectionLimit` when > 1.
 * - Strips code-finalized query parameters from `uri` so mysql2's truthy URI merge
 *   cannot silently overwrite falsy values like `enableKeepAlive: false` or `0`.
 */
export const buildOceanBaseMysqlPoolOptions = ({
  url,
  maxConnections = DEFAULT_OCEANBASE_POOL_LIMIT,
  maxIdle,
  connectTimeoutMs,
  idleTimeoutMs,
  keepAliveInitialDelayMs,
  queueLimit
}: {
  url: string;
} & Omit<OceanBasePoolOptions, 'queryTimeoutMs' | 'trxTimeoutMs'>): OceanBaseMysqlPoolOptions => {
  const validatedUrl = assertOceanBaseUri(url);
  const connectionLimit = assertPositiveIntOption('maxConnections', maxConnections);
  const parsedUrl = new URL(validatedUrl);
  const queryParams = parsedUrl.searchParams;

  const resolvedConnectTimeout =
    connectTimeoutMs !== undefined
      ? assertPositiveIntOption('connectTimeoutMs', connectTimeoutMs)
      : queryParams.has('connectTimeout')
        ? undefined
        : DEFAULT_OCEANBASE_CONNECT_TIMEOUT_MS;

  const resolvedIdleTimeout =
    idleTimeoutMs !== undefined
      ? assertPositiveIntOption('idleTimeoutMs', idleTimeoutMs)
      : queryParams.has('idleTimeout')
        ? undefined
        : DEFAULT_OCEANBASE_IDLE_TIMEOUT_MS;

  const resolvedMaxIdle =
    maxIdle !== undefined
      ? assertNonNegativeIntOption('maxIdle', maxIdle)
      : queryParams.has('maxIdle')
        ? undefined
        : connectionLimit > 1
          ? Math.max(1, Math.floor(connectionLimit / 2))
          : connectionLimit;

  const resolvedKeepAliveDelay =
    keepAliveInitialDelayMs !== undefined
      ? assertNonNegativeIntOption('keepAliveInitialDelayMs', keepAliveInitialDelayMs)
      : queryParams.has('keepAliveInitialDelay')
        ? undefined
        : DEFAULT_OCEANBASE_KEEP_ALIVE_INITIAL_DELAY_MS;

  const resolvedQueueLimit =
    queueLimit !== undefined
      ? assertNonNegativeIntOption('queueLimit', queueLimit)
      : queryParams.has('queueLimit')
        ? undefined
        : DEFAULT_OCEANBASE_QUEUE_LIMIT;

  const rawEnableKeepAlive = queryParams.get('enableKeepAlive')?.trim().toLowerCase();
  const enableKeepAlive = rawEnableKeepAlive !== 'false' && rawEnableKeepAlive !== '0';

  let mutated = false;
  const stripParam = (key: string): void => {
    if (parsedUrl.searchParams.has(key)) {
      parsedUrl.searchParams.delete(key);
      mutated = true;
    }
  };
  stripParam('enableKeepAlive');
  if (resolvedConnectTimeout !== undefined) stripParam('connectTimeout');
  if (resolvedIdleTimeout !== undefined) stripParam('idleTimeout');
  if (resolvedMaxIdle !== undefined) stripParam('maxIdle');
  if (resolvedKeepAliveDelay !== undefined) stripParam('keepAliveInitialDelay');
  if (resolvedQueueLimit !== undefined) stripParam('queueLimit');

  return {
    uri: mutated ? parsedUrl.toString() : validatedUrl,
    connectionLimit,
    waitForConnections: true,
    enableKeepAlive,
    ...(resolvedKeepAliveDelay !== undefined
      ? { keepAliveInitialDelay: resolvedKeepAliveDelay }
      : {}),
    ...(resolvedConnectTimeout !== undefined ? { connectTimeout: resolvedConnectTimeout } : {}),
    ...(resolvedIdleTimeout !== undefined ? { idleTimeout: resolvedIdleTimeout } : {}),
    ...(resolvedMaxIdle !== undefined ? { maxIdle: resolvedMaxIdle } : {}),
    ...(resolvedQueueLimit !== undefined ? { queueLimit: resolvedQueueLimit } : {}),
    timezone: 'Z',
    charset: 'utf8mb4',
    supportBigNumbers: true,
    bigNumberStrings: true
  };
};

/**
 * Builds OceanBase session timeout SQL (microseconds = ms * 1000).
 * Must run before `BEGIN` so the new transaction binds the updated `ob_trx_timeout`.
 */
export const buildOceanBaseSessionTimeoutsSql = ({
  queryTimeoutMs,
  trxTimeoutMs
}: {
  queryTimeoutMs: number;
  trxTimeoutMs: number;
}): string => {
  const safeQueryUs = toPositiveTimeoutMs('queryTimeoutMs', queryTimeoutMs) * 1_000;
  const safeTrxUs = toPositiveTimeoutMs('trxTimeoutMs', trxTimeoutMs) * 1_000;
  return `SET SESSION ob_query_timeout = ${safeQueryUs}, SESSION ob_trx_timeout = ${safeTrxUs}`;
};

/**
 * Initializes pooled connections with timeouts and strips `NO_BACKSLASH_ESCAPES` so mysql2's
 * text-protocol escaping stays aligned with the server parser.
 */
export const buildOceanBaseSessionInitSql = ({
  queryTimeoutMs,
  trxTimeoutMs
}: {
  queryTimeoutMs: number;
  trxTimeoutMs: number;
}): string =>
  `${buildOceanBaseSessionTimeoutsSql({ queryTimeoutMs, trxTimeoutMs })}, SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', COALESCE(@@SESSION.sql_mode, ''), ','), ',NO_BACKSLASH_ESCAPES,', ','))`;

export const hasNoBackslashEscapesMode = (sqlMode: string): boolean =>
  sqlMode
    .split(',')
    .some((token) => token.trim().toUpperCase() === 'NO_BACKSLASH_ESCAPES');

const extractSqlModeValue = (result: unknown): string | undefined => {
  if (!Array.isArray(result) || result.length === 0) {
    return undefined;
  }
  const firstRow: unknown = result[0];
  if (typeof firstRow !== 'object' || firstRow === null || !('sqlMode' in firstRow)) {
    return undefined;
  }
  const rawMode: unknown = Reflect.get(firstRow, 'sqlMode');
  return typeof rawMode === 'string' ? rawMode : undefined;
};

const queryRawConnectionWithTimeout = ({
  connection,
  sqlText,
  parameters = [],
  timeoutMs,
  onTimeout
}: {
  connection: PoolConnection;
  sqlText: string;
  parameters?: readonly unknown[];
  timeoutMs: number;
  onTimeout: () => Error;
}): Promise<unknown> => {
  if (timeoutMs <= 0) {
    return Promise.reject(onTimeout());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(onTimeout());
    }, timeoutMs);
    timer.unref?.();

    try {
      connection.query(sqlText, [...parameters], (err, result) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (err) {
          reject(err);
        } else {
          resolve(result);
        }
      });
    } catch (syncError) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(syncError);
      }
    }
  });
};

const destroyRawConnectionSafely = (connection: PoolConnection): void => {
  try {
    connection.destroy();
  } catch {
    // Ignore cleanup errors when connection is already destroyed.
  }
  if ('stream' in connection) {
    const stream: unknown = Reflect.get(connection, 'stream');
    if (
      typeof stream === 'object' &&
      stream !== null &&
      'destroy' in stream &&
      typeof stream.destroy === 'function'
    ) {
      const alreadyDestroyed = 'destroyed' in stream && Reflect.get(stream, 'destroyed') === true;
      if (!alreadyDestroyed) {
        try {
          Reflect.apply(stream.destroy, stream, []);
        } catch {
          // Ignore socket destruction errors during cleanup.
        }
      }
    }
  }
};

const isPoolResetOnReleaseEnabled = (pool: Pool): boolean => {
  if (!('config' in pool)) {
    return false;
  }
  const config: unknown = Reflect.get(pool, 'config');
  return typeof config === 'object' && config !== null && 'resetOnRelease' in config
    ? Reflect.get(config, 'resetOnRelease') === true
    : false;
};

const isKyselyMysqlPoolConnection = (value: unknown): value is MysqlPoolConnection =>
  typeof value === 'object' &&
  value !== null &&
  'query' in value &&
  typeof value.query === 'function' &&
  'release' in value &&
  typeof value.release === 'function' &&
  'destroy' in value &&
  typeof value.destroy === 'function';

const isOkPacket = (
  value: unknown
): value is {
  insertId?: number | string;
  affectedRows?: number | string;
  changedRows?: number | string;
} => typeof value === 'object' && value !== null && 'insertId' in value && 'affectedRows' in value;

const createManagedOceanBasePool = ({
  poolOptions,
  defaultSessionInitSql,
  queryTimeoutMs,
  trxTimeoutMs,
  assertOpen
}: {
  poolOptions: OceanBaseMysqlPoolOptions;
  defaultSessionInitSql: string;
  queryTimeoutMs: number;
  trxTimeoutMs: number;
  assertOpen: () => void;
}): ManagedOceanBasePool => {
  assertOpen();
  const rawPool: Pool = createPool(poolOptions);
  const resetOnRelease = isPoolResetOnReleaseEnabled(rawPool);
  const resetTimeoutMs = Math.min(
    queryTimeoutMs,
    trxTimeoutMs,
    DEFAULT_OCEANBASE_CLEANUP_TIMEOUT_CAP_MS
  );
  const initializedConnections = new WeakSet<PoolConnection>();
  const resetTrackedConnections = new WeakSet<PoolConnection>();
  const abortInFlightResets = new Set<() => void>();
  let endPromise: Promise<void> | undefined;

  const createMysqlResetError = ({
    message,
    code,
    cause
  }: {
    message: string;
    code: string;
    cause?: unknown;
  }): QueryError =>
    Object.assign(new Error(message, cause !== undefined ? { cause } : undefined), {
      code,
      fatal: true
    });

  const isConnectionOwnedByPool = (connection: PoolConnection): boolean => {
    if ('_closed' in rawPool && Reflect.get(rawPool, '_closed') === true) {
      return false;
    }
    if ('_pool' in connection && Reflect.get(connection, '_pool') !== rawPool) {
      return false;
    }
    return true;
  };

  const trackConnectionReset = (connection: PoolConnection): boolean => {
    const hasResetMethod = typeof connection.reset === 'function';
    if (!hasResetMethod || resetTrackedConnections.has(connection)) {
      return hasResetMethod;
    }
    resetTrackedConnections.add(connection);
    const originalReset = connection.reset;
    const wrappedReset: PoolConnection['reset'] = (callback) => {
      initializedConnections.delete(connection);

      if (!isConnectionOwnedByPool(connection)) {
        destroyRawConnectionSafely(connection);
        return;
      }

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (err: QueryError | null, forceDestroy: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        abortInFlightResets.delete(abortOnPoolClose);
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (!isConnectionOwnedByPool(connection)) {
          destroyRawConnectionSafely(connection);
          return;
        }
        try {
          callback?.(err);
        } finally {
          if (forceDestroy || err !== null) {
            destroyRawConnectionSafely(connection);
          }
        }
      };

      const abortOnPoolClose = (): void => {
        finish(
          createMysqlResetError({
            message: 'OceanBase pool closed while resetting pooled connection',
            code: 'PROTOCOL_CONNECTION_LOST'
          }),
          true
        );
      };
      abortInFlightResets.add(abortOnPoolClose);

      timer = setTimeout(() => {
        finish(
          createMysqlResetError({
            message: `Timed out resetting OceanBase pooled connection after ${resetTimeoutMs}ms`,
            code: 'PROTOCOL_SEQUENCE_TIMEOUT'
          }),
          true
        );
      }, resetTimeoutMs);
      timer.unref?.();

      try {
        originalReset.call(connection, (err) => {
          finish(err ?? null, false);
        });
      } catch (syncError) {
        finish(
          createMysqlResetError({
            message:
              syncError instanceof Error
                ? syncError.message
                : 'Failed to initiate OceanBase pooled connection reset',
            code: 'PROTOCOL_CONNECTION_LOST',
            cause: syncError
          }),
          true
        );
      }
    };

    connection.reset = wrappedReset;
    return true;
  };

  const acquireWithSessionInit = (
    callback: (error: unknown, connection?: PoolConnection) => void
  ): void => {
    try {
      assertOpen();
    } catch (error) {
      callback(error);
      return;
    }

    rawPool.getConnection((err, connection) => {
      if (err) {
        callback(err);
        return;
      }

      const hasResetMethod = trackConnectionReset(connection);
      if (initializedConnections.has(connection) && (!resetOnRelease || hasResetMethod)) {
        callback(null, connection);
        return;
      }

      const initDeadlineAt = Date.now() + queryTimeoutMs;
      const runSessionInit = async (): Promise<void> => {
        await queryRawConnectionWithTimeout({
          connection,
          sqlText: defaultSessionInitSql,
          timeoutMs: queryTimeoutMs,
          onTimeout: () => {
            destroyRawConnectionSafely(connection);
            return new Error(
              `Timed out initializing OceanBase session timeouts and sql_mode after ${queryTimeoutMs}ms`
            );
          }
        });
        const sqlModeResult = await queryRawConnectionWithTimeout({
          connection,
          sqlText: 'SELECT @@SESSION.sql_mode AS sqlMode',
          timeoutMs: initDeadlineAt - Date.now(),
          onTimeout: () => {
            destroyRawConnectionSafely(connection);
            return new Error(
              `Timed out verifying OceanBase session sql_mode after ${queryTimeoutMs}ms`
            );
          }
        });
        const sqlMode = extractSqlModeValue(sqlModeResult);
        if (sqlMode !== undefined && hasNoBackslashEscapesMode(sqlMode)) {
          throw new DbConfigurationError(
            'OceanBase session sql_mode keeps NO_BACKSLASH_ESCAPES enabled; mysql2 text protocol requires backslash escaping'
          );
        }
      };

      void runSessionInit().then(
        () => {
          if (!resetOnRelease || hasResetMethod) {
            initializedConnections.add(connection);
          }
          callback(null, connection);
        },
        (initErr) => {
          destroyRawConnectionSafely(connection);
          callback(initErr);
        }
      );
    });
  };

  const endAsync = (): Promise<void> => {
    if (endPromise !== undefined) {
      return endPromise;
    }
    for (const abortReset of [...abortInFlightResets]) {
      abortReset();
    }
    endPromise = new Promise<void>((resolve, reject) => {
      rawPool.end((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
    return endPromise;
  };

  return {
    getConnection(callback) {
      acquireWithSessionInit((error, connection) => {
        if (error || !isKyselyMysqlPoolConnection(connection)) {
          if (!error && connection !== undefined) {
            destroyRawConnectionSafely(connection);
          }
          Reflect.apply(callback, undefined, [
            error ??
              new DbConfigurationError(
                'mysql2 connection does not implement Kysely MysqlPoolConnection'
              )
          ]);
          return;
        }
        callback(null, connection);
      });
    },
    end(callback) {
      void endAsync().then(
        () => callback(null),
        (error) => callback(error)
      );
    },
    acquireRawConnection: () =>
      new Promise<PoolConnection>((resolve, reject) => {
        acquireWithSessionInit((error, connection) => {
          if (error || connection === undefined) {
            reject(error ?? new DbConfigurationError('mysql2 pool returned no connection'));
          } else {
            resolve(connection);
          }
        });
      }),
    endAsync
  };
};

type SingleConnectionTransactionHandle<TDatabase> = {
  trx: Kysely<TDatabase>;
  hasPendingWork: () => boolean;
  close: (reason?: Error) => void;
};

/**
 * Wraps one pinned mysql2 connection as a single-transaction Kysely executor.
 * Serializes concurrent queries on the connection, rejects nested transactions,
 * and aborts pending queries/waiters cleanly when the transaction closes or times out.
 */
const createSingleConnectionTransactionKysely = <TDatabase>(
  connection: PoolConnection
): SingleConnectionTransactionHandle<TDatabase> => {
  let closedReason: Error | undefined;
  let locked = false;
  const waiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const activeCancels = new Set<(reason: Error) => void>();

  const assertTxActive = (): void => {
    if (closedReason !== undefined) {
      throw closedReason;
    }
  };

  const close = (reason?: Error): void => {
    if (closedReason !== undefined) {
      return;
    }
    const finalReason =
      reason ?? new DbConfigurationError('OceanBase transaction is no longer active');
    closedReason = finalReason;
    locked = false;

    const cancels = [...activeCancels];
    activeCancels.clear();
    for (const cancel of cancels) {
      cancel(finalReason);
    }

    const pendingWaiters = waiters.splice(0, waiters.length);
    for (const waiter of pendingWaiters) {
      waiter.reject(finalReason);
    }
  };

  const dbConnection: DatabaseConnection = {
    executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
      assertTxActive();
      const result = await new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const onCancel = (reason: Error): void => {
          if (settled) {
            return;
          }
          settled = true;
          activeCancels.delete(onCancel);
          reject(reason);
        };
        activeCancels.add(onCancel);

        try {
          connection.query(compiledQuery.sql, [...compiledQuery.parameters], (err, queryResult) => {
            if (settled) {
              return;
            }
            settled = true;
            activeCancels.delete(onCancel);
            if (err) {
              reject(err);
            } else {
              resolve(queryResult);
            }
          });
        } catch (syncError) {
          if (!settled) {
            settled = true;
            activeCancels.delete(onCancel);
            reject(syncError);
          }
        }
      });

      if (!isOkPacket(result)) {
        return {
          rows: Array.isArray(result) ? (result as R[]) : []
        };
      }
      return {
        insertId:
          result.insertId !== undefined &&
          result.insertId !== null &&
          result.insertId.toString() !== '0'
            ? BigInt(result.insertId)
            : undefined,
        numAffectedRows:
          result.affectedRows !== undefined && result.affectedRows !== null
            ? BigInt(result.affectedRows)
            : undefined,
        numChangedRows:
          result.changedRows !== undefined && result.changedRows !== null
            ? BigInt(result.changedRows)
            : undefined,
        rows: []
      };
    },
    streamQuery: async function* <R>(
      compiledQuery: CompiledQuery
    ): AsyncIterableIterator<QueryResult<R>> {
      assertTxActive();
      const stream = connection
        .query(compiledQuery.sql, [...compiledQuery.parameters])
        .stream({ objectMode: true });
      let cancelReason: Error | undefined;
      const onCancel = (reason: Error): void => {
        cancelReason = reason;
        try {
          stream.destroy(reason);
        } catch {
          // Ignore stream destroy errors when stream already ended.
        }
      };
      activeCancels.add(onCancel);
      try {
        for await (const row of stream) {
          assertTxActive();
          yield { rows: [row as R] };
        }
        if (cancelReason !== undefined) {
          throw cancelReason;
        }
      } catch (error) {
        if (cancelReason !== undefined) {
          throw cancelReason;
        }
        throw error;
      } finally {
        activeCancels.delete(onCancel);
      }
    }
  };

  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => {
      assertTxActive();
      if (locked) {
        await new Promise<void>((resolve, reject) => {
          waiters.push({ resolve, reject });
        });
        if (closedReason !== undefined) {
          locked = false;
          const remaining = waiters.splice(0, waiters.length);
          for (const waiter of remaining) {
            waiter.reject(closedReason);
          }
          throw closedReason;
        }
      }
      locked = true;
      return dbConnection;
    },
    beginTransaction: async () => {
      throw new DbConfigurationError(
        'Nested transactions are not supported on OceanBase transaction session'
      );
    },
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => {
      if (closedReason !== undefined) {
        locked = false;
        const remaining = waiters.splice(0, waiters.length);
        for (const waiter of remaining) {
          waiter.reject(closedReason);
        }
        return;
      }
      const next = waiters.shift();
      if (next !== undefined) {
        next.resolve();
      } else {
        locked = false;
      }
    },
    destroy: async () => undefined
  };

  const trx = new Kysely<TDatabase>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new MysqlIntrospector(db),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });

  const hasPendingWork = (): boolean => locked || activeCancels.size > 0 || waiters.length > 0;

  return { trx, hasPendingWork, close };
};

/**
 * OceanBase (MySQL mode) runtime backed by Kysely + mysql2.
 * Mirrors `MongoClient` lifecycle semantics while keeping pool creation lazy.
 */
export class OceanBaseClient {
  public readonly dialect = 'oceanbase' as const;
  private static _instance: OceanBaseClient | undefined;
  private readonly _logger: Logger;
  private readonly _explicitUrl?: string;
  private readonly _poolConfig: Omit<OceanBasePoolOptions, 'queryTimeoutMs' | 'trxTimeoutMs'>;
  private readonly _queryTimeoutMs: number;
  private readonly _trxTimeoutMs: number;
  private _managedPool: ManagedOceanBasePool | undefined;
  private _db: Kysely<unknown> | undefined;
  private _initialized = false;
  private _closed = false;
  private _initPromise: Promise<void> | undefined;
  private _closePromise: Promise<void> | undefined;

  constructor(options: OceanBaseClientOptions = {}) {
    this._logger = options.logger ?? getLogger(infra.oceanbase);
    this._explicitUrl = options.url;
    this._queryTimeoutMs = toPositiveTimeoutMs(
      'queryTimeoutMs',
      options.queryTimeoutMs ?? DEFAULT_OCEANBASE_QUERY_TIMEOUT_MS
    );
    this._trxTimeoutMs = toPositiveTimeoutMs(
      'trxTimeoutMs',
      options.trxTimeoutMs ?? DEFAULT_OCEANBASE_TRX_TIMEOUT_MS
    );
    this._poolConfig = {
      maxConnections: options.maxConnections,
      maxIdle: options.maxIdle,
      connectTimeoutMs: options.connectTimeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      keepAliveInitialDelayMs: options.keepAliveInitialDelayMs,
      queueLimit: options.queueLimit
    };
  }

  static getInstance(): OceanBaseClient {
    OceanBaseClient._instance ??= new OceanBaseClient();
    return OceanBaseClient._instance;
  }

  private assertOpen(): void {
    if (this._closed) {
      throw new DbConfigurationError('OceanBase client is closing or has been closed');
    }
  }

  private resolvePoolOptions(): OceanBaseMysqlPoolOptions {
    const rawUrl = this._explicitUrl ?? env.OCEANBASE_DB_URI;
    const maxConnections = this._poolConfig.maxConnections ?? env.OCEANBASE_MAX_LINK;
    return buildOceanBaseMysqlPoolOptions({
      url: assertOceanBaseUri(rawUrl),
      ...this._poolConfig,
      maxConnections
    });
  }

  private ensureManagedPool(): ManagedOceanBasePool {
    this.assertOpen();
    if (this._managedPool === undefined) {
      const poolOptions = this.resolvePoolOptions();
      const defaultSessionInitSql = buildOceanBaseSessionInitSql({
        queryTimeoutMs: this._queryTimeoutMs,
        trxTimeoutMs: this._trxTimeoutMs
      });
      this._managedPool = createManagedOceanBasePool({
        poolOptions,
        defaultSessionInitSql,
        queryTimeoutMs: this._queryTimeoutMs,
        trxTimeoutMs: this._trxTimeoutMs,
        assertOpen: () => this.assertOpen()
      });
    }
    return this._managedPool;
  }

  public getDb<TDatabase = unknown>(): Kysely<TDatabase> {
    this.assertOpen();
    if (this._db === undefined) {
      this._db = new Kysely<unknown>({
        dialect: new MysqlDialect({
          pool: async () => this.ensureManagedPool()
        })
      });
    }
    return this._db as Kysely<TDatabase>;
  }

  /**
   * Initializes the pool and verifies connectivity with `SELECT 1`.
   * Single-flight and idempotent.
   */
  public async init(): Promise<void> {
    this.assertOpen();
    if (this._initialized) {
      this._logger.warn('OceanBase already initialized');
      return;
    }
    if (this._initPromise !== undefined) {
      return this._initPromise;
    }

    this._initPromise = (async () => {
      this._logger.info('Initing OceanBase');
      const db = this.getDb();
      await sql`SELECT 1 AS ok`.execute(db);
      if (this._closed) {
        return;
      }
      this._initialized = true;
      this._logger.info('OceanBase initialized successfully');
    })().finally(() => {
      this._initPromise = undefined;
    });

    return this._initPromise;
  }

  /**
   * Runs `fn` on a dedicated connection with an explicit transaction and bounded timeout.
   * Restores overridden session timeouts in `finally` and destroys the connection if restore fails.
   */
  public async sessionRun<T, TDatabase = unknown>(
    fn: (tx: Kysely<TDatabase>) => Promise<T>,
    { timeout = this._trxTimeoutMs }: { timeout?: number } = {}
  ): Promise<T> {
    this.assertOpen();
    const effectiveTrxTimeoutMs = toPositiveTimeoutMs('timeout', timeout);
    const effectiveQueryTimeoutMs = Math.min(this._queryTimeoutMs, effectiveTrxTimeoutMs);
    const needsTimeoutOverride =
      effectiveTrxTimeoutMs !== this._trxTimeoutMs ||
      effectiveQueryTimeoutMs !== this._queryTimeoutMs;
    const defaultSessionTimeoutsSql = buildOceanBaseSessionTimeoutsSql({
      queryTimeoutMs: this._queryTimeoutMs,
      trxTimeoutMs: this._trxTimeoutMs
    });

    const pool = this.ensureManagedPool();
    const connection = await pool.acquireRawConnection();

    let closeTrx: ((reason?: Error) => void) | undefined;
    let mustDestroy = false;
    let connectionDestroyed = false;
    let txBegun = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const destroyConnectionOnce = (): void => {
      mustDestroy = true;
      if (!connectionDestroyed) {
        connectionDestroyed = true;
        destroyRawConnectionSafely(connection);
      }
    };

    const deadlineAt = Date.now() + effectiveTrxTimeoutMs;
    const getRemainingBudgetMs = (): number => deadlineAt - Date.now();
    const getCleanupTimeoutMs = (): number =>
      Math.min(
        getRemainingBudgetMs(),
        this._queryTimeoutMs,
        DEFAULT_OCEANBASE_CLEANUP_TIMEOUT_CAP_MS
      );
    const createPreCommitTimeoutError = (cause?: unknown): DbTransactionTimeoutError =>
      new DbTransactionTimeoutError({
        message: `OceanBase transaction timed out after ${effectiveTrxTimeoutMs}ms before commit`,
        timeoutMs: effectiveTrxTimeoutMs,
        ...(cause !== undefined ? { cause } : {})
      });

    const runPreBeginSql = async (sqlText: string): Promise<void> => {
      const remainingMs = Math.min(getRemainingBudgetMs(), effectiveQueryTimeoutMs);
      if (remainingMs <= 0) {
        destroyConnectionOnce();
        throw createPreCommitTimeoutError();
      }
      try {
        await queryRawConnectionWithTimeout({
          connection,
          sqlText,
          timeoutMs: remainingMs,
          onTimeout: () => {
            destroyConnectionOnce();
            return createPreCommitTimeoutError();
          }
        });
      } catch (error) {
        mustDestroy = true;
        if (
          hasDbErrorCode(error, 4012) ||
          (hasDbErrorCode(error, 6002) && Date.now() >= deadlineAt)
        ) {
          throw createPreCommitTimeoutError(error);
        }
        throw error;
      }
    };

    const restoreSessionTimeouts = async (): Promise<boolean> => {
      const restoreTimeoutMs = getCleanupTimeoutMs();
      if (restoreTimeoutMs <= 0) {
        return false;
      }
      try {
        await queryRawConnectionWithTimeout({
          connection,
          sqlText: defaultSessionTimeoutsSql,
          timeoutMs: restoreTimeoutMs,
          onTimeout: () =>
            new Error(`Timed out restoring OceanBase session timeouts after ${restoreTimeoutMs}ms`)
        });
        return true;
      } catch {
        return false;
      }
    };

    try {
      if (needsTimeoutOverride) {
        await runPreBeginSql(
          buildOceanBaseSessionTimeoutsSql({
            queryTimeoutMs: effectiveQueryTimeoutMs,
            trxTimeoutMs: effectiveTrxTimeoutMs
          })
        );
      }

      await runPreBeginSql('BEGIN');
      txBegun = true;

      const remainingAfterBeginMs = getRemainingBudgetMs();
      if (remainingAfterBeginMs <= 0) {
        destroyConnectionOnce();
        throw createPreCommitTimeoutError();
      }

      let timedOutBeforeCommit = false;
      let executeCompleted = false;

      const txHandle = createSingleConnectionTransactionKysely<TDatabase>(connection);
      closeTrx = txHandle.close;

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          if (executeCompleted) {
            return;
          }
          timedOutBeforeCommit = true;
          const timeoutError = createPreCommitTimeoutError();
          destroyConnectionOnce();
          txHandle.close(timeoutError);
          reject(timeoutError);
        }, remainingAfterBeginMs);
        timer.unref?.();
      });

      let result!: T;
      try {
        const executePromise = Promise.resolve().then(() => fn(txHandle.trx));
        executePromise.catch(() => undefined);
        result = await Promise.race([executePromise, timeoutPromise]);
        executeCompleted = true;
      } catch (error) {
        const hadPendingWork = txHandle.hasPendingWork();
        txHandle.close();
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (timedOutBeforeCommit) {
          throw error;
        }

        const isPreCommitTimeout =
          hasDbErrorCode(error, 4012) || (hasDbErrorCode(error, 6002) && Date.now() >= deadlineAt);

        if (txBegun && !mustDestroy) {
          if (isPreCommitTimeout || hadPendingWork) {
            destroyConnectionOnce();
          } else {
            const rollbackTimeoutMs = getCleanupTimeoutMs();
            if (rollbackTimeoutMs <= 0) {
              destroyConnectionOnce();
            } else {
              try {
                await queryRawConnectionWithTimeout({
                  connection,
                  sqlText: 'ROLLBACK',
                  timeoutMs: rollbackTimeoutMs,
                  onTimeout: () => {
                    destroyConnectionOnce();
                    return createPreCommitTimeoutError();
                  }
                });
              } catch (rollbackError) {
                this._logger.warn('Failed to rollback OceanBase transaction', {
                  error: rollbackError
                });
                destroyConnectionOnce();
              }
            }
          }
        }

        if (isPreCommitTimeout) {
          throw createPreCommitTimeoutError(error);
        }
        throw error;
      }

      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }

      if (txHandle.hasPendingWork()) {
        const pendingWorkError = new DbConfigurationError(
          'OceanBase transaction callback completed with unfinished queries; transaction aborted'
        );
        destroyConnectionOnce();
        txHandle.close(pendingWorkError);
        throw pendingWorkError;
      }

      txHandle.close();
      const remainingBeforeCommitMs = getRemainingBudgetMs();
      if (remainingBeforeCommitMs <= 0) {
        destroyConnectionOnce();
        throw createPreCommitTimeoutError();
      }

      let commitTimedOut = false;
      try {
        await queryRawConnectionWithTimeout({
          connection,
          sqlText: 'COMMIT',
          timeoutMs: remainingBeforeCommitMs,
          onTimeout: () => {
            commitTimedOut = true;
            destroyConnectionOnce();
            return new DbTransactionOutcomeUnknownError(
              new Error(`OceanBase transaction commit timed out after ${effectiveTrxTimeoutMs}ms`)
            );
          }
        });
      } catch (commitError) {
        mustDestroy = true;
        if (commitTimedOut || isOceanBaseCommitOutcomeUnknownError(commitError)) {
          throw commitError instanceof DbTransactionOutcomeUnknownError
            ? commitError
            : new DbTransactionOutcomeUnknownError(commitError);
        }
        if (hasDbErrorCode(commitError, 6002) && Date.now() >= deadlineAt) {
          throw new DbTransactionTimeoutError({
            message: `OceanBase transaction timed out after ${effectiveTrxTimeoutMs}ms`,
            timeoutMs: effectiveTrxTimeoutMs,
            cause: commitError
          });
        }
        throw commitError;
      }

      return result;
    } finally {
      closeTrx?.();
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (mustDestroy) {
        destroyConnectionOnce();
      } else if (needsTimeoutOverride) {
        const restored = await restoreSessionTimeouts();
        if (restored) {
          connection.release();
        } else {
          destroyConnectionOnce();
        }
      } else {
        connection.release();
      }
    }
  }

  /** Executes `fn` with the unified dual-engine transaction handle. */
  public async runTransaction<T, TDatabase = unknown>(
    fn: (tx: OceanBaseTransactionHandle<TDatabase>) => Promise<T>,
    options?: DbTransactionOptions
  ): Promise<T> {
    return this.sessionRun<T, TDatabase>(
      (db) => fn({ dialect: 'oceanbase', db }),
      options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : undefined
    );
  }

  public async close(): Promise<void> {
    this._closed = true;
    if (this._closePromise !== undefined) {
      return this._closePromise;
    }
    const db = this._db;
    const pool = this._managedPool;
    this._db = undefined;
    this._managedPool = undefined;
    this._initialized = false;

    this._closePromise = (async () => {
      const results = await Promise.allSettled([
        ...(db !== undefined ? [db.destroy()] : []),
        ...(pool !== undefined ? [pool.endAsync()] : [])
      ]);
      const firstRejected = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      if (firstRejected !== undefined) {
        throw firstRejected.reason;
      }
    })();

    return this._closePromise;
  }
}
