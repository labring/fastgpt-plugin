import type { GatewayProtocolErrorCode } from '@fastgpt-plugin/connection-gateway-protocol';

/**
 * Connection Gateway 统一带 HTTP 状态码与协议错误码的运行时异常。
 */
export class GatewayError extends Error {
  constructor(
    readonly code: GatewayProtocolErrorCode,
    readonly httpStatus: number,
    message: string,
    readonly data?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export function isGatewayError(error: unknown): error is GatewayError {
  return error instanceof GatewayError;
}

export function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
