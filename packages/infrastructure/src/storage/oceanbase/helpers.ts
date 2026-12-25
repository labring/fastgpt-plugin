import { type RawBuilder, sql, type SqlBool } from 'kysely';

import { hasDbErrorCode } from '../errors';

const OCEANBASE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;

const COMMIT_NETWORK_UNKNOWN_CODES = [
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED',
  'ERR_SOCKET_CLOSED'
] as const;

export const assertOceanBaseIdentifier = (identifier: string, contextLabel: string): string => {
  const trimmed = identifier.trim();
  if (!OCEANBASE_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new RangeError(
      `OceanBase SQL ${contextLabel} must be a valid identifier ("col" or "table.col"), got "${identifier}"`
    );
  }
  return trimmed;
};

/**
 * Binds a UTF-8 string via hex bytes and converts to `utf8mb4_bin`.
 * Immune to `NO_BACKSLASH_ESCAPES` backslash doubling in mysql2 text protocol.
 */
export const sqlOceanBaseUtf8Bin = (value: string): RawBuilder<string> =>
  sql<string>`CONVERT(${Buffer.from(value, 'utf8')} USING utf8mb4) COLLATE utf8mb4_bin`;

export const sqlOceanBaseNullableUtf8Bin = (
  value: string | null | undefined
): RawBuilder<string> | null =>
  value === null || value === undefined ? null : sqlOceanBaseUtf8Bin(value);

/**
 * Binds a UTF-8 string via hex bytes and casts to `BINARY` for byte-exact comparison
 * (preserves trailing spaces, case sensitivity, and backslashes regardless of `sql_mode`).
 */
export const sqlOceanBaseBinary = (value: string): RawBuilder<Buffer> =>
  sql<Buffer>`CAST(${Buffer.from(value, 'utf8')} AS BINARY)`;

/** Byte-exact equality predicate against `CAST(col AS BINARY)`. */
export const sqlOceanBaseBinaryEq = (column: string, value: string): RawBuilder<SqlBool> => {
  const colRef = sql.ref(assertOceanBaseIdentifier(column, 'BINARY equality column'));
  return sql<SqlBool>`CAST(${colRef} AS BINARY) = ${Buffer.from(value, 'utf8')}`;
};

/**
 * Encodes a JSON text literal via UTF-8 hex bytes to avoid `NO_BACKSLASH_ESCAPES`
 * causing `ERROR 3140 Invalid JSON text`.
 */
export const sqlOceanBaseJsonLiteral = (jsonText: string): RawBuilder<string> =>
  sql<string>`CAST(CONVERT(${Buffer.from(jsonText, 'utf8')} USING utf8mb4) AS JSON)`;

/**
 * Serializes a JSON value via UTF-8 hex bytes and casts to `JSON`.
 * Throws `TypeError` for non-JSON-serializable top-level values (e.g. `undefined`).
 */
export const sqlOceanBaseJson = (value: unknown): RawBuilder<string> => {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError('sqlOceanBaseJson value must be JSON-serializable');
  }
  return sqlOceanBaseJsonLiteral(serialized);
};

export const sqlOceanBaseNullableJson = (value: unknown): RawBuilder<string> | null =>
  value === null || value === undefined ? null : sqlOceanBaseJson(value);

export const isOceanBaseTableNotFoundError = (error: unknown): boolean =>
  hasDbErrorCode(error, 'ER_NO_SUCH_TABLE') || hasDbErrorCode(error, 1146);

export const isOceanBaseUniqueConflictError = (error: unknown): boolean =>
  hasDbErrorCode(error, 1062) || hasDbErrorCode(error, 'ER_DUP_ENTRY');

/**
 * Identifies commit-stage errors where the server may already have persisted the transaction
 * (disconnects, sequence timeouts, OceanBase 6225 unknown outcome, or 4012 ambiguous timeout).
 */
export const isOceanBaseCommitOutcomeUnknownError = (error: unknown): boolean =>
  COMMIT_NETWORK_UNKNOWN_CODES.some((code) => hasDbErrorCode(error, code)) ||
  hasDbErrorCode(error, 6225) ||
  hasDbErrorCode(error, 4012);
