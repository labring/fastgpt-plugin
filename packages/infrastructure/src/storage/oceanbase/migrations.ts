import { createHash, randomUUID } from 'node:crypto';

import { type Kysely, sql } from 'kysely';
import { z } from 'zod';

import { getLogger, infra, type Logger } from '../../logger';
import { DbError } from '../errors';

import { isOceanBaseTableNotFoundError, isOceanBaseUniqueConflictError } from './helpers';

export const OCEANBASE_MIGRATIONS_TABLE_NAME = '_fg_plugin_migrations';
export const OCEANBASE_MIGRATION_LOCK_TABLE_NAME = '_fg_plugin_migration_locks';
export const DEFAULT_OCEANBASE_MIGRATION_LOCK_KEY = 'default';

/** Idempotent DDL for the plugin migration ledger (`utf8mb4_bin`, `fg_` prefixed index <= 63 bytes). */
export const OCEANBASE_MIGRATIONS_LEDGER_DDL = `CREATE TABLE IF NOT EXISTS \`${OCEANBASE_MIGRATIONS_TABLE_NAME}\` (
  \`id\` VARCHAR(128) NOT NULL,
  \`checksum\` CHAR(64) NOT NULL,
  \`description\` VARCHAR(255) NOT NULL DEFAULT '',
  \`applied_at\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`fg_pmig_applied_at\` (\`applied_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/** Idempotent DDL for the DB-backed atomic migration lease lock table. */
export const OCEANBASE_MIGRATION_LOCKS_DDL = `CREATE TABLE IF NOT EXISTS \`${OCEANBASE_MIGRATION_LOCK_TABLE_NAME}\` (
  \`lock_key\` VARCHAR(128) NOT NULL,
  \`owner_token\` VARCHAR(64) NOT NULL,
  \`acquired_at\` DATETIME(3) NOT NULL,
  \`expires_at\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`lock_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

export type OceanBaseDdlMigration = {
  /** Strictly ascending migration id (recommended: `YYYYMMDD_NNNN_<slug>`). */
  readonly id: string;
  /** Short human-readable summary stored in the ledger (<= 255 chars). */
  readonly description: string;
  /** Idempotent forward DDL statements. */
  readonly up: readonly string[];
};

export type OceanBaseMigrationErrorReason =
  | 'invalid_migration'
  | 'checksum_mismatch'
  | 'lease_unavailable'
  | 'lease_lost'
  | 'execution_failed';

export class OceanBaseMigrationError extends DbError {
  readonly reason: OceanBaseMigrationErrorReason;
  readonly migrationId?: string;

  constructor({
    message,
    reason,
    migrationId,
    cause
  }: {
    message: string;
    reason: OceanBaseMigrationErrorReason;
    migrationId?: string;
    cause?: unknown;
  }) {
    super({ message, code: 'DB_OPERATION_FAILED', cause });
    this.reason = reason;
    this.migrationId = migrationId;
  }
}

const PersistedDateSchema = z
  .union([z.date(), z.string().min(1)])
  .transform((value, ctx) => {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid persisted migration timestamp'
      });
      return z.NEVER;
    }
    return date;
  });

const OceanBaseMigrationLedgerRowSchema = z.object({
  id: z.string().min(1),
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
  description: z.string(),
  applied_at: PersistedDateSchema
});

export type OceanBaseMigrationLedgerRow = z.infer<typeof OceanBaseMigrationLedgerRowSchema>;

type MigrationLockRow = {
  lock_key: string;
  owner_token: string;
  acquired_at: Date;
  expires_at: Date;
};

type MigrationsDatabase = {
  [OCEANBASE_MIGRATIONS_TABLE_NAME]: OceanBaseMigrationLedgerRow;
  [OCEANBASE_MIGRATION_LOCK_TABLE_NAME]: MigrationLockRow;
};

export type OceanBaseMigrationLockContext = {
  assertValid: () => void;
};

export type OceanBaseMigrationLockRunner = {
  withLock: <T>(params: {
    key: string;
    ttlMs: number;
    renewIntervalMs: number;
    waitTimeoutMs: number;
    retryIntervalMs: number;
    signal?: AbortSignal;
    fn: (context: OceanBaseMigrationLockContext) => Promise<T>;
  }) => Promise<T>;
};

export type OceanBaseMigrationLockOptions = {
  lockKey?: string;
  lockRunner?: OceanBaseMigrationLockRunner;
  leaseTtlMs?: number;
  leaseRenewIntervalMs?: number;
  lockWaitTimeoutMs?: number;
  lockRetryIntervalMs?: number;
  signal?: AbortSignal;
};

export type RunOceanBaseMigrationsOptions = OceanBaseMigrationLockOptions & {
  db: Kysely<unknown>;
  migrations: readonly OceanBaseDdlMigration[];
  logger?: Logger;
};

export type InspectOceanBaseMigrationsOptions = {
  db: Kysely<unknown>;
  migrations: readonly OceanBaseDdlMigration[];
};

export type OceanBaseMigrationRunReport = {
  applied: string[];
  skippedApplied: string[];
  skippedUnknownFutureIds: string[];
};

export type OceanBaseMigrationInspectReport = {
  ledgerExists: boolean;
  healthy: boolean;
  upToDate: boolean;
  applied: Array<{
    id: string;
    description: string;
    checksum: string;
    appliedAt: Date;
  }>;
  pending: Array<{
    id: string;
    description: string;
    checksum: string;
  }>;
  checksumMismatches: Array<{
    id: string;
    expectedChecksum: string;
    actualChecksum: string;
    appliedAt: Date;
  }>;
  unknownFuture: Array<{
    id: string;
    checksum: string;
    appliedAt: Date;
  }>;
};

const VALID_MIGRATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VALID_LOCK_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_LOCK_RETRY_INTERVAL_MS = 500;
const MAX_DESCRIPTION_LENGTH = 255;

/** Normalizes line endings and trims outer whitespace so CRLF/LF do not cause checksum drift. */
export const normalizeOceanBaseMigrationSql = (statement: string): string =>
  statement.replaceAll('\r\n', '\n').trim();

/** Computes a 64-char lowercase SHA-256 checksum over the normalized `up` statements. */
export const computeOceanBaseMigrationChecksum = (
  migration: Pick<OceanBaseDdlMigration, 'up'>
): string => {
  const normalizedStatements = migration.up.map(normalizeOceanBaseMigrationSql);
  return createHash('sha256').update(JSON.stringify(normalizedStatements), 'utf8').digest('hex');
};

/**
 * Validates migration registry integrity:
 * - valid, unique, strictly ascending ids;
 * - description length fits `VARCHAR(255)`;
 * - non-empty `up` array with non-empty normalized SQL statements.
 */
export const validateOceanBaseMigrations = (
  migrations: readonly OceanBaseDdlMigration[]
): void => {
  const seenIds = new Set<string>();
  let previousId: string | undefined;

  for (const migration of migrations) {
    if (!VALID_MIGRATION_ID_RE.test(migration.id)) {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        message: `Invalid OceanBase DDL migration id "${migration.id}"`
      });
    }
    if (seenIds.has(migration.id)) {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        message: `Duplicate OceanBase DDL migration id "${migration.id}"`
      });
    }
    if (previousId !== undefined && migration.id <= previousId) {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        message: `OceanBase DDL migrations must be strictly sorted by id ascending ("${migration.id}" after "${previousId}")`
      });
    }
    if (migration.description.length > MAX_DESCRIPTION_LENGTH) {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        message: `OceanBase DDL migration "${migration.id}" description exceeds ${MAX_DESCRIPTION_LENGTH} characters`
      });
    }
    if (migration.up.length === 0) {
      throw new OceanBaseMigrationError({
        reason: 'invalid_migration',
        migrationId: migration.id,
        message: `OceanBase DDL migration "${migration.id}" must declare at least one up statement`
      });
    }
    for (const statement of migration.up) {
      if (normalizeOceanBaseMigrationSql(statement).length === 0) {
        throw new OceanBaseMigrationError({
          reason: 'invalid_migration',
          migrationId: migration.id,
          message: `OceanBase DDL migration "${migration.id}" contains an empty up statement`
        });
      }
    }

    seenIds.add(migration.id);
    previousId = migration.id;
  }
};

const parsePositiveMs = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OceanBaseMigrationError({
      reason: 'invalid_migration',
      message: `${name} must be a positive safe integer`
    });
  }
  return value;
};

const MAX_LEASE_TTL_MS = Math.floor(Number.MAX_SAFE_INTEGER / 1_000);

const parseLockOptions = ({
  lockKey = DEFAULT_OCEANBASE_MIGRATION_LOCK_KEY,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
  leaseRenewIntervalMs,
  lockWaitTimeoutMs = DEFAULT_LOCK_WAIT_TIMEOUT_MS,
  lockRetryIntervalMs = DEFAULT_LOCK_RETRY_INTERVAL_MS
}: Omit<OceanBaseMigrationLockOptions, 'lockRunner' | 'signal'>) => {
  if (!VALID_LOCK_KEY_RE.test(lockKey)) {
    throw new OceanBaseMigrationError({
      reason: 'invalid_migration',
      message: `Invalid OceanBase DDL migration lock key "${lockKey}"`
    });
  }
  const ttlMs = parsePositiveMs(leaseTtlMs, 'leaseTtlMs');
  if (ttlMs > MAX_LEASE_TTL_MS) {
    throw new OceanBaseMigrationError({
      reason: 'invalid_migration',
      message: `leaseTtlMs must not exceed ${MAX_LEASE_TTL_MS}`
    });
  }
  const renewIntervalMs = parsePositiveMs(
    leaseRenewIntervalMs ?? Math.max(1, Math.floor(ttlMs / 6)),
    'leaseRenewIntervalMs'
  );
  if (renewIntervalMs * 3 >= ttlMs) {
    throw new OceanBaseMigrationError({
      reason: 'invalid_migration',
      message: 'leaseRenewIntervalMs must be strictly smaller than one third of leaseTtlMs'
    });
  }
  const waitTimeoutMs = parsePositiveMs(lockWaitTimeoutMs, 'lockWaitTimeoutMs');
  const retryIntervalMs = parsePositiveMs(lockRetryIntervalMs, 'lockRetryIntervalMs');
  return { lockKey, ttlMs, renewIntervalMs, waitTimeoutMs, retryIntervalMs };
};

const waitAbortable = (delayMs: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('OceanBase DDL migration lock wait aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('OceanBase DDL migration lock wait aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const ensureTable = async (
  db: Kysely<MigrationsDatabase>,
  ddl: string,
  errorMessage: string
): Promise<void> => {
  try {
    await sql.raw(ddl).execute(db);
  } catch (error) {
    throw new OceanBaseMigrationError({
      reason: 'execution_failed',
      message: errorMessage,
      cause: error
    });
  }
};

const parseLedgerRow = (raw: unknown): OceanBaseMigrationLedgerRow => {
  const parsed = OceanBaseMigrationLedgerRowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new OceanBaseMigrationError({
      reason: 'execution_failed',
      message: `Corrupted row in "${OCEANBASE_MIGRATIONS_TABLE_NAME}": ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`,
      cause: parsed.error
    });
  }
  return parsed.data;
};

const readLedgerRows = async (
  db: Kysely<MigrationsDatabase>
): Promise<OceanBaseMigrationLedgerRow[]> => {
  const rawRows = await db
    .selectFrom(OCEANBASE_MIGRATIONS_TABLE_NAME)
    .select(['id', 'checksum', 'description', 'applied_at'])
    .orderBy('id', 'asc')
    .execute();

  return rawRows.map(parseLedgerRow);
};

const readLedgerRowsIfExists = async (
  db: Kysely<MigrationsDatabase>
): Promise<{ ledgerExists: boolean; rows: OceanBaseMigrationLedgerRow[] }> => {
  try {
    const rows = await readLedgerRows(db);
    return { ledgerExists: true, rows };
  } catch (error) {
    if (isOceanBaseTableNotFoundError(error)) {
      return { ledgerExists: false, rows: [] };
    }
    throw error;
  }
};

const readSingleLedgerRow = async (
  db: Kysely<MigrationsDatabase>,
  id: string
): Promise<OceanBaseMigrationLedgerRow | undefined> => {
  const raw = await db
    .selectFrom(OCEANBASE_MIGRATIONS_TABLE_NAME)
    .select(['id', 'checksum', 'description', 'applied_at'])
    .where('id', '=', id)
    .executeTakeFirst();

  return raw === undefined ? undefined : parseLedgerRow(raw);
};

const evaluateLedgerState = ({
  migrations,
  ledgerRows
}: {
  migrations: readonly OceanBaseDdlMigration[];
  ledgerRows: readonly OceanBaseMigrationLedgerRow[];
}) => {
  const ledgerById = new Map(ledgerRows.map((row) => [row.id, row]));
  const knownById = new Map(migrations.map((migration) => [migration.id, migration]));
  const checksumById = new Map<string, string>();

  const applied: OceanBaseMigrationInspectReport['applied'] = [];
  const pending: OceanBaseMigrationInspectReport['pending'] = [];
  const checksumMismatches: OceanBaseMigrationInspectReport['checksumMismatches'] = [];
  const unknownFuture: OceanBaseMigrationInspectReport['unknownFuture'] = [];

  for (const migration of migrations) {
    const expectedChecksum = computeOceanBaseMigrationChecksum(migration);
    checksumById.set(migration.id, expectedChecksum);
    const row = ledgerById.get(migration.id);

    if (row === undefined) {
      pending.push({
        id: migration.id,
        description: migration.description,
        checksum: expectedChecksum
      });
      continue;
    }

    if (row.checksum !== expectedChecksum) {
      checksumMismatches.push({
        id: migration.id,
        expectedChecksum,
        actualChecksum: row.checksum,
        appliedAt: row.applied_at
      });
      continue;
    }

    applied.push({
      id: migration.id,
      description: migration.description,
      checksum: row.checksum,
      appliedAt: row.applied_at
    });
  }

  for (const row of ledgerRows) {
    if (!knownById.has(row.id)) {
      unknownFuture.push({
        id: row.id,
        checksum: row.checksum,
        appliedAt: row.applied_at
      });
    }
  }

  return { applied, pending, checksumMismatches, unknownFuture, checksumById, ledgerById };
};

const assertNoChecksumMismatches = (
  checksumMismatches: OceanBaseMigrationInspectReport['checksumMismatches']
): void => {
  const first = checksumMismatches[0];
  if (first !== undefined) {
    throw new OceanBaseMigrationError({
      reason: 'checksum_mismatch',
      migrationId: first.id,
      message: `OceanBase DDL migration "${first.id}" checksum mismatch (expected=${first.expectedChecksum}, actual=${first.actualChecksum})`
    });
  }
};

/**
 * Default DB-backed atomic lease lock using `_fg_plugin_migration_locks`.
 * Uses database `UTC_TIMESTAMP(3)` for expiry so multiple pods do not depend on local clocks
 * or external Redis availability.
 */
const createOceanBaseTableLockRunner = (
  db: Kysely<MigrationsDatabase>,
  logger: Logger
): OceanBaseMigrationLockRunner => ({
  withLock: async ({ key, ttlMs, renewIntervalMs, waitTimeoutMs, retryIntervalMs, signal, fn }) => {
    const ownerToken = randomUUID();
    const ttlMicros = ttlMs * 1_000;
    const deadlineAt = Date.now() + waitTimeoutMs;
    let attempt = 0;
    let localExpiresAt = 0;

    const assertWaitBudget = (cause?: unknown): void => {
      if (signal?.aborted) {
        throw new OceanBaseMigrationError({
          reason: 'lease_unavailable',
          message: `Aborted while waiting for OceanBase DDL migration lock "${key}"`,
          cause: signal.reason ?? cause
        });
      }
      if (Date.now() >= deadlineAt) {
        throw new OceanBaseMigrationError({
          reason: 'lease_unavailable',
          message: `Timed out after ${waitTimeoutMs}ms waiting for OceanBase DDL migration lock "${key}"`,
          ...(cause !== undefined ? { cause } : {})
        });
      }
    };

    assertWaitBudget();
    await ensureTable(
      db,
      OCEANBASE_MIGRATION_LOCKS_DDL,
      `Failed to ensure OceanBase DDL migration lock table "${OCEANBASE_MIGRATION_LOCK_TABLE_NAME}"`
    );

    const tryAcquire = async (): Promise<boolean> => {
      const startedAt = Date.now();
      try {
        await sql`
          INSERT INTO ${sql.id(OCEANBASE_MIGRATION_LOCK_TABLE_NAME)} (\`lock_key\`, \`owner_token\`, \`acquired_at\`, \`expires_at\`)
          VALUES (${key}, ${ownerToken}, UTC_TIMESTAMP(3), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${sql.raw(String(ttlMicros))} MICROSECOND))
        `.execute(db);
        localExpiresAt = startedAt + ttlMs;
        return true;
      } catch (error) {
        if (!isOceanBaseUniqueConflictError(error)) {
          throw new OceanBaseMigrationError({
            reason: 'execution_failed',
            message: `Failed to acquire OceanBase DDL migration lock "${key}"`,
            cause: error
          });
        }
      }

      const takeoverStartedAt = Date.now();
      let takeoverResult;
      try {
        takeoverResult = await sql`
          UPDATE ${sql.id(OCEANBASE_MIGRATION_LOCK_TABLE_NAME)}
          SET \`owner_token\` = ${ownerToken},
              \`acquired_at\` = UTC_TIMESTAMP(3),
              \`expires_at\` = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${sql.raw(String(ttlMicros))} MICROSECOND)
          WHERE \`lock_key\` = ${key}
            AND \`expires_at\` <= UTC_TIMESTAMP(3)
        `.execute(db);
      } catch (takeoverError) {
        throw new OceanBaseMigrationError({
          reason: 'execution_failed',
          message: `Failed to take over expired OceanBase DDL migration lock "${key}"`,
          cause: takeoverError
        });
      }

      if ((takeoverResult.numAffectedRows ?? 0n) === 1n) {
        localExpiresAt = takeoverStartedAt + ttlMs;
        return true;
      }
      return false;
    };

    while (true) {
      assertWaitBudget();
      const acquired = await tryAcquire();
      if (acquired) {
        break;
      }

      attempt += 1;
      const remainingMs = deadlineAt - Date.now();
      const jitter = Math.floor(Math.random() * Math.min(retryIntervalMs, 250));
      const sleepMs = Math.max(1, Math.min(retryIntervalMs + jitter, remainingMs));
      if (attempt === 1) {
        logger.info(`OceanBase DDL migration lock "${key}" is held by another node; waiting`, {
          attempt,
          sleepMs
        });
      }
      try {
        await waitAbortable(sleepMs, signal);
      } catch (abortError) {
        throw new OceanBaseMigrationError({
          reason: 'lease_unavailable',
          message: `Aborted while waiting for OceanBase DDL migration lock "${key}"`,
          cause: abortError
        });
      }
    }

    let released = false;
    let leaseLostReason: Error | undefined;
    let inFlightRenew: Promise<void> | undefined;

    const assertValid = (): void => {
      if (leaseLostReason !== undefined) {
        throw new OceanBaseMigrationError({
          reason: 'lease_lost',
          message: `Lost OceanBase DDL migration lock "${key}"`,
          cause: leaseLostReason
        });
      }
      if (Date.now() >= localExpiresAt) {
        const error = new Error(`OceanBase DDL migration lock "${key}" expired locally`);
        leaseLostReason = error;
        throw new OceanBaseMigrationError({
          reason: 'lease_lost',
          message: error.message,
          cause: error
        });
      }
    };

    const renewOnce = async (): Promise<void> => {
      if (released || leaseLostReason !== undefined) {
        return;
      }
      const startedAt = Date.now();
      try {
        const result = await sql`
          UPDATE ${sql.id(OCEANBASE_MIGRATION_LOCK_TABLE_NAME)}
          SET \`expires_at\` = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${sql.raw(String(ttlMicros))} MICROSECOND)
          WHERE \`lock_key\` = ${key}
            AND \`owner_token\` = ${ownerToken}
        `.execute(db);
        if ((result.numAffectedRows ?? 0n) !== 1n) {
          leaseLostReason = new Error(
            `OceanBase DDL migration lock "${key}" ownership no longer matches current token`
          );
          return;
        }
        if (!released) {
          localExpiresAt = startedAt + ttlMs;
        }
      } catch (error) {
        leaseLostReason = error instanceof Error ? error : new Error(String(error));
      }
    };

    const renewTimer = setInterval(() => {
      if (released || inFlightRenew !== undefined) {
        return;
      }
      inFlightRenew = renewOnce().finally(() => {
        inFlightRenew = undefined;
      });
    }, renewIntervalMs);
    renewTimer.unref?.();

    try {
      assertWaitBudget();
      assertValid();
      return await fn({ assertValid });
    } finally {
      released = true;
      clearInterval(renewTimer);
      if (inFlightRenew !== undefined) {
        await inFlightRenew.catch(() => undefined);
      }
      try {
        await sql`
          DELETE FROM ${sql.id(OCEANBASE_MIGRATION_LOCK_TABLE_NAME)}
          WHERE \`lock_key\` = ${key}
            AND \`owner_token\` = ${ownerToken}
        `.execute(db);
      } catch (releaseError) {
        logger.warn(`Failed to release OceanBase DDL migration lock "${key}"`, {
          error: releaseError
        });
      }
    }
  }
});

/**
 * Runs versioned, idempotent OceanBase DDL migrations under an exclusive lease lock.
 * - Verifies SHA-256 checksums for all previously recorded known migrations.
 * - Skips unknown future migration ids recorded in the ledger (forward-compatible downgrade).
 * - Checks lock validity before ensuring the ledger, reading state, each DDL, and each ledger write.
 */
export const runOceanBaseMigrations = async ({
  db: rawDb,
  migrations,
  logger: explicitLogger,
  lockKey,
  lockRunner,
  leaseTtlMs,
  leaseRenewIntervalMs,
  lockWaitTimeoutMs,
  lockRetryIntervalMs,
  signal
}: RunOceanBaseMigrationsOptions): Promise<OceanBaseMigrationRunReport> => {
  validateOceanBaseMigrations(migrations);
  const lockOptions = parseLockOptions({
    lockKey,
    leaseTtlMs,
    leaseRenewIntervalMs,
    lockWaitTimeoutMs,
    lockRetryIntervalMs
  });
  const logger = explicitLogger ?? getLogger(infra.oceanbase);
  const db = rawDb as Kysely<MigrationsDatabase>;
  const runner = lockRunner ?? createOceanBaseTableLockRunner(db, logger);

  return runner.withLock({
    key: lockOptions.lockKey,
    ttlMs: lockOptions.ttlMs,
    renewIntervalMs: lockOptions.renewIntervalMs,
    waitTimeoutMs: lockOptions.waitTimeoutMs,
    retryIntervalMs: lockOptions.retryIntervalMs,
    signal,
    fn: async (lease) => {
      lease.assertValid();
      await ensureTable(
        db,
        OCEANBASE_MIGRATIONS_LEDGER_DDL,
        `Failed to ensure OceanBase DDL migrations ledger table "${OCEANBASE_MIGRATIONS_TABLE_NAME}"`
      );

      lease.assertValid();
      const ledgerRows = await readLedgerRows(db);
      const evaluation = evaluateLedgerState({ migrations, ledgerRows });

      const skippedUnknownFutureIds: string[] = [];
      for (const unknown of evaluation.unknownFuture) {
        skippedUnknownFutureIds.push(unknown.id);
        logger.warn('Skipping unknown future OceanBase DDL migration recorded in ledger', {
          migrationId: unknown.id
        });
      }

      assertNoChecksumMismatches(evaluation.checksumMismatches);

      const applied: string[] = [];
      const skippedApplied: string[] = [];

      for (const migration of migrations) {
        const expectedChecksum =
          evaluation.checksumById.get(migration.id) ?? computeOceanBaseMigrationChecksum(migration);
        if (evaluation.ledgerById.has(migration.id)) {
          skippedApplied.push(migration.id);
          continue;
        }

        for (const rawStatement of migration.up) {
          lease.assertValid();
          const statement = normalizeOceanBaseMigrationSql(rawStatement);
          try {
            await sql.raw(statement).execute(db);
          } catch (error) {
            throw new OceanBaseMigrationError({
              reason: 'execution_failed',
              migrationId: migration.id,
              message: `Failed to execute OceanBase DDL migration "${migration.id}"`,
              cause: error
            });
          }
        }

        lease.assertValid();
        try {
          await db
            .insertInto(OCEANBASE_MIGRATIONS_TABLE_NAME)
            .values({
              id: migration.id,
              checksum: expectedChecksum,
              description: migration.description,
              applied_at: new Date()
            })
            .execute();
          applied.push(migration.id);
        } catch (error) {
          if (!isOceanBaseUniqueConflictError(error)) {
            throw new OceanBaseMigrationError({
              reason: 'execution_failed',
              migrationId: migration.id,
              message: `Failed to record OceanBase DDL migration "${migration.id}" in ledger`,
              cause: error
            });
          }

          const concurrent = await readSingleLedgerRow(db, migration.id);
          if (concurrent === undefined) {
            throw new OceanBaseMigrationError({
              reason: 'execution_failed',
              migrationId: migration.id,
              message: `Concurrent ledger conflict for OceanBase DDL migration "${migration.id}" could not be reloaded`,
              cause: error
            });
          }
          if (concurrent.checksum === expectedChecksum) {
            skippedApplied.push(migration.id);
            continue;
          }
          throw new OceanBaseMigrationError({
            reason: 'checksum_mismatch',
            migrationId: migration.id,
            message: `Concurrent ledger conflict for OceanBase DDL migration "${migration.id}"`,
            cause: error
          });
        }

        logger.info('Applied OceanBase DDL migration', { migrationId: migration.id });
      }

      return { applied, skippedApplied, skippedUnknownFutureIds };
    }
  });
};

/**
 * Strictly read-only inspection of the migration ledger (zero DDL, zero locks).
 * Returns `ledgerExists: false` and all migrations as `pending` if the ledger table does not exist yet.
 */
export const inspectOceanBaseMigrations = async ({
  db: rawDb,
  migrations
}: InspectOceanBaseMigrationsOptions): Promise<OceanBaseMigrationInspectReport> => {
  validateOceanBaseMigrations(migrations);
  const db = rawDb as Kysely<MigrationsDatabase>;
  const { ledgerExists, rows } = await readLedgerRowsIfExists(db);
  const evaluation = evaluateLedgerState({ migrations, ledgerRows: rows });
  const healthy = evaluation.checksumMismatches.length === 0;
  const upToDate = ledgerExists && healthy && evaluation.pending.length === 0;

  return {
    ledgerExists,
    healthy,
    upToDate,
    applied: evaluation.applied,
    pending: evaluation.pending,
    checksumMismatches: evaluation.checksumMismatches,
    unknownFuture: evaluation.unknownFuture
  };
};
