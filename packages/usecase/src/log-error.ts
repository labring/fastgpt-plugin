import {
  isExpectedClientErrorChain,
  normalizeToError,
  serializeError
} from '@domain/value-objects/error.vo';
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

function logWithExpectedSeverity(
  logger: UsecaseLogger,
  message: string,
  failure: unknown,
  payload: Record<string, unknown>
): void {
  const isExpectedClientFailure = isResultFailure(failure)
    ? isExpectedClientErrorChain(failure.error, failure.code)
    : isExpectedClientErrorChain(failure);

  if (isExpectedClientFailure) {
    logger.warn(message, payload);
    return;
  }

  logger.error(message, payload);
}

/**
 * Log a failure nested under `context.error` at `warn` for expected 4xx failures and `error` otherwise.
 */
export function logUsecaseNestedError(
  logger: UsecaseLogger,
  message: string,
  failure: unknown,
  context: Record<string, unknown> = {}
): void {
  const redactedContext = redactForLog(context) as Record<string, unknown>;
  const error = isResultFailure(failure)
    ? toUsecaseErrorLog(failure)
    : redactForLog(serializeError(normalizeToError(failure), { includeStack: true }));

  logWithExpectedSeverity(logger, message, failure, {
    ...redactedContext,
    error
  });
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
  logWithExpectedSeverity(logger, message, failure, toUsecaseErrorLog(failure, context));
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
