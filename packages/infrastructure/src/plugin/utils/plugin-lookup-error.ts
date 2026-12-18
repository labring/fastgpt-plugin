import { createError, isExpectedClientError } from '@domain/value-objects/error.vo';
import type { I18nStringType } from '@domain/value-objects/i18n-string.vo';
import { failureResult, type Result, type ResultFailure } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

/**
 * Preserve expected 4xx classification on detail lookup failures while keeping unexpected errors at 5xx.
 */
export function wrapPluginDetailError(
  detailErr: ResultFailure,
  reason: I18nStringType
): Result<never> {
  if (isExpectedClientError(detailErr.error)) {
    return failureResult(
      createError(detailErr.error.code, {
        message: reason.en,
        reason,
        cause: detailErr.error
      })
    );
  }

  return failureResult(reason, detailErr);
}

/**
 * Wrap plugin lookup failures before execution without masking unexpected repo/gateway errors as 404.
 */
export function wrapPluginLookupError(
  lookupErr: ResultFailure,
  data: Record<string, unknown>
): Result<never> {
  const code = isExpectedClientError(lookupErr.error)
    ? ErrorCode.pluginRuntimePluginNotFound
    : ErrorCode.operationFailed;

  return failureResult(
    createError(code, {
      message: 'Failed to get plugin by plugin id',
      reason: {
        en: 'Failed to get plugin by plugin id',
        'zh-CN': '获取插件失败'
      },
      cause: lookupErr.error,
      data
    })
  );
}
