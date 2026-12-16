import { isExpectedClientErrorChain, serializeError } from '@domain/value-objects/error.vo';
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
  return isExpectedClientErrorChain(failure.error, failure.code);
}

/**
 * Log a pre-built usecase error payload at `warn` for expected 4xx failures and `error` otherwise.
 */
export function logUsecaseErrorEntry(
  logger: UsecaseLogger,
  message: string,
  failure: unknown,
  payload: Record<string, unknown>
): void {
  if (isResultFailure(failure) && isExpectedClientFailure(failure)) {
    logger.warn(message, payload);
    return;
  }

  logger.error(message, payload);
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
  logUsecaseErrorEntry(logger, message, failure, toUsecaseErrorLog(failure, context));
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
