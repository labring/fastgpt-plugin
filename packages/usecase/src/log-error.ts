import { getErrorDefinition, RegisteredError, serializeError } from '@domain/value-objects/error.vo';
import type { ResultFailure } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';
import { redactForLog } from '@shared/utils/redact';

export function toUsecaseErrorLog(
  failure: ResultFailure,
  context: Record<string, unknown> = {}
): Record<string, unknown> {
  return redactForLog({
    ...context,
    reason: failure.reason,
    ...(failure.code !== undefined ? { code: failure.code } : {}),
    ...(failure.message !== undefined ? { message: failure.message } : {}),
    ...(failure.data !== undefined ? { data: failure.data } : {}),
    error: serializeError(failure.error, { includeStack: true })
  }) as Record<string, unknown>;
}

/**
 * Determine whether a usecase failure is an expected 4xx client/business failure
 * (e.g. missing plugin 404) rather than an internal system error.
 */
export function isExpectedClientFailure(failure: ResultFailure): boolean {
  const registered = findOutermostRegisteredError(failure.error);
  if (registered) {
    return (
      registered.httpStatus >= 400 &&
      registered.httpStatus < 500 &&
      registered.severity === 'expected'
    );
  }

  if (failure.code) {
    const def = getErrorDefinition(failure.code);
    if (def) {
      const httpStatus = def.httpStatus ?? 500;
      const severity = def.severity ?? 'expected';
      return httpStatus >= 400 && httpStatus < 500 && severity === 'expected';
    }
  }

  return false;
}

/**
 * Log usecase failures at `warn` for expected 4xx client errors and `error` for system failures.
 */
export function logUsecaseError(
  logger: UsecaseLogger,
  message: string,
  failure: ResultFailure,
  context: Record<string, unknown> = {}
): void {
  const payload = toUsecaseErrorLog(failure, context);
  if (isExpectedClientFailure(failure)) {
    logger.warn(message, payload);
    return;
  }

  logger.error(message, payload);
}

export function isResultFailure(value: unknown): value is ResultFailure {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'reason' in value &&
      'error' in value &&
      (value as { error?: unknown }).error instanceof Error
  );
}

function findOutermostRegisteredError(error: unknown): RegisteredError | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();

  for (let depth = 0; depth <= 5 && current !== undefined && current !== null; depth++) {
    if (current instanceof RegisteredError) {
      return current;
    }

    if (typeof current !== 'object' || seen.has(current)) {
      return undefined;
    }

    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }

  return undefined;
}
