import { describe, expect, it } from 'vitest';

import { createError, isExpectedClientError, RegisteredError } from '@domain/value-objects/error.vo';
import { failureResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import { wrapPluginDetailError, wrapPluginLookupError } from './plugin-lookup-error';

describe('plugin-lookup-error helpers', () => {
  const detailReason = {
    en: 'Failed to get tool detail',
    'zh-CN': '获取工具详情失败'
  };

  it('preserves expected 4xx RegisteredError code and outer reason in wrapPluginDetailError', () => {
    const inner = createError(ErrorCode.pluginRuntimePluginNotFound);
    const [, detailErr] = failureResult(inner);

    const [value, wrapped] = wrapPluginDetailError(detailErr!, detailReason);

    expect(value).toBeNull();
    expect(wrapped?.code).toBe(ErrorCode.pluginRuntimePluginNotFound);
    expect(wrapped?.reason).toEqual(detailReason);
    expect(wrapped?.error).toBeInstanceOf(RegisteredError);
    expect(isExpectedClientError(wrapped?.error)).toBe(true);
    expect(wrapped?.error.cause).toBe(inner);
  });

  it('keeps unexpected failures non-4xx in wrapPluginDetailError', () => {
    const [, detailErr] = failureResult(new Error('mongo connection timeout'));

    const [value, wrapped] = wrapPluginDetailError(detailErr!, detailReason);

    expect(value).toBeNull();
    expect(wrapped?.reason).toEqual(detailReason);
    expect(isExpectedClientError(wrapped?.error)).toBe(false);
  });

  it('maps expected 4xx lookup failures to pluginRuntimePluginNotFound in wrapPluginLookupError', () => {
    const inner = createError(ErrorCode.pluginRuntimePluginNotFound);
    const [, lookupErr] = failureResult(inner);

    const [, wrapped] = wrapPluginLookupError(lookupErr!, { pluginId: 'missing', source: 'system' });

    expect(wrapped?.code).toBe(ErrorCode.pluginRuntimePluginNotFound);
    expect(isExpectedClientError(wrapped?.error)).toBe(true);
    expect(wrapped?.data).toEqual({ pluginId: 'missing', source: 'system' });
    expect(wrapped?.error.cause).toBe(inner);
  });

  it('maps unexpected lookup failures to operationFailed in wrapPluginLookupError', () => {
    const inner = new Error('gateway unreachable');
    const [, lookupErr] = failureResult(inner);

    const [, wrapped] = wrapPluginLookupError(lookupErr!, { pluginId: 'debugTool', source: 'debug:u1' });

    expect(wrapped?.code).toBe(ErrorCode.operationFailed);
    expect(isExpectedClientError(wrapped?.error)).toBe(false);
    expect(wrapped?.data).toEqual({ pluginId: 'debugTool', source: 'debug:u1' });
    expect(wrapped?.error.cause).toBe(inner);
  });
});
