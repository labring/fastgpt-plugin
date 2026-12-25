export type DbErrorCode =
  | 'DB_CONFIGURATION_ERROR'
  | 'DB_UNIQUE_CONFLICT'
  | 'DB_TRANSACTION_TIMEOUT'
  | 'DB_TRANSACTION_OUTCOME_UNKNOWN'
  | 'DB_OPERATION_FAILED';

/** Base error for dual-engine storage infrastructure (MongoDB and OceanBase). */
export class DbError extends Error {
  readonly code: DbErrorCode;
  override readonly cause?: unknown;

  constructor({ message, code, cause }: { message: string; code: DbErrorCode; cause?: unknown }) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.cause = cause;
  }
}

export class DbConfigurationError extends DbError {
  constructor(message: string, cause?: unknown) {
    super({ message, code: 'DB_CONFIGURATION_ERROR', cause });
  }
}

/** Raised when a transaction exceeds its timeout budget before COMMIT is sent. */
export class DbTransactionTimeoutError extends DbError {
  readonly timeoutMs?: number;

  constructor({
    message = 'Database transaction timed out before commit',
    timeoutMs,
    cause
  }: {
    message?: string;
    timeoutMs?: number;
    cause?: unknown;
  } = {}) {
    super({ message, code: 'DB_TRANSACTION_TIMEOUT', cause });
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Raised when COMMIT outcome cannot be determined (timeout or disconnect during commit).
 * Callers must NOT blindly retry this error.
 */
export class DbTransactionOutcomeUnknownError extends DbError {
  constructor(cause?: unknown, message = 'Database transaction outcome is unknown') {
    super({ message, code: 'DB_TRANSACTION_OUTCOME_UNKNOWN', cause });
  }
}

const MAX_ERROR_CAUSE_DEPTH = 4;

const walkErrorChain = (error: unknown): object[] => {
  const nodes: object[] = [];
  const visited = new Set<object>();
  let current: unknown = error;

  for (let depth = 0; depth <= MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (current === null || current === undefined || typeof current !== 'object') {
      break;
    }
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    nodes.push(current);
    current = 'cause' in current ? current.cause : undefined;
  }

  return nodes;
};

/** Checks whether an error or its cause chain carries a matching `code` or `errno`. */
export const hasDbErrorCode = (error: unknown, expected: string | number): boolean => {
  const expectedStr = String(expected);
  for (const node of walkErrorChain(error)) {
    for (const field of ['code', 'errno'] as const) {
      if (!(field in node)) {
        continue;
      }
      const value: unknown = Reflect.get(node, field);
      if (typeof value === 'string' || typeof value === 'number') {
        if (value === expected || String(value) === expectedStr) {
          return true;
        }
      }
    }
  }
  return false;
};

/** Recognizes unique-key violations across MongoDB (`11000`) and OceanBase (`1062` / `ER_DUP_ENTRY`). */
export const isDbUniqueConflictError = (error: unknown): boolean =>
  hasDbErrorCode(error, 11000) ||
  hasDbErrorCode(error, 1062) ||
  hasDbErrorCode(error, 'ER_DUP_ENTRY');
