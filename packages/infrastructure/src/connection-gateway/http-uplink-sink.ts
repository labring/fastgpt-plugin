import {
  GATEWAY_EVENT_ID_HEADER,
  GATEWAY_SIGNATURE_HEADER,
  GATEWAY_TIMESTAMP_HEADER,
  type GatewayUplinkEvent,
  signGatewayWebhookPayload
} from '@fastgpt-plugin/connection-gateway-protocol';

import type { GatewayUplinkSink } from './uplink-sink.port';

export type HttpUplinkSinkOptions = {
  url: string;
  authToken?: string;
  hmacSecret?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
};

export class HttpUplinkDeliveryError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    message?: string
  ) {
    super(message ?? `HTTP uplink sink failed with status ${status}: ${body}`);
    this.name = 'HttpUplinkDeliveryError';
  }
}

/**
 * 通用 HTTP Webhook 上行投递器：
 * - 带幂等事件 ID（x-gw-event-id）、Bearer 鉴权及可选 HMAC-SHA256 签名（x-gw-timestamp / x-gw-signature）；
 * - 4xx 视为业务确定性拒绝不重试，5xx 与网络异常按有界指数退避重试。
 */
export class HttpUplinkSink implements GatewayUplinkSink {
  readonly type = 'http';
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpUplinkSinkOptions) {
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 100;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async deliver(event: GatewayUplinkEvent, options?: { signal?: AbortSignal }): Promise<void> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (options?.signal?.aborted) {
        throw options.signal.reason ?? new Error('Uplink delivery aborted');
      }

      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const signal = options?.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

      try {
        const rawBody = JSON.stringify(event);
        const signatureHeaders = this.options.hmacSecret
          ? (() => {
              const timestamp = Date.now();
              return {
                [GATEWAY_TIMESTAMP_HEADER]: String(timestamp),
                [GATEWAY_SIGNATURE_HEADER]: signGatewayWebhookPayload(
                  this.options.hmacSecret,
                  timestamp,
                  rawBody
                )
              };
            })()
          : {};

        const response = await this.fetchImpl(this.options.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [GATEWAY_EVENT_ID_HEADER]: event.id,
            ...(this.options.authToken ? { Authorization: `Bearer ${this.options.authToken}` } : {}),
            ...signatureHeaders
          },
          body: rawBody,
          signal
        });

        if (response.ok) {
          await response.body?.cancel().catch(() => {});
          return;
        }

        const body = await response.text().catch(() => '');
        const error = new HttpUplinkDeliveryError(response.status, body);

        // 4xx 为客户端/业务语义拒绝，立刻失败不重试。
        if (response.status >= 400 && response.status < 500) {
          throw error;
        }

        lastError = error;
      } catch (error) {
        if (error instanceof HttpUplinkDeliveryError && error.status >= 400 && error.status < 500) {
          throw error;
        }
        if (options?.signal?.aborted) {
          throw error;
        }
        lastError = error;
      }

      if (attempt < this.maxRetries) {
        await delay(this.retryBaseDelayMs * 2 ** attempt, options?.signal);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error('Aborted');
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
