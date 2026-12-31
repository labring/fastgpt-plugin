import {
  GATEWAY_SIGNATURE_HEADER,
  GATEWAY_TIMESTAMP_HEADER,
  type GatewayUplinkEvent,
  verifyGatewayWebhookSignature
} from '@fastgpt-plugin/connection-gateway-protocol';
import { describe, expect, it, vi } from 'vitest';

import { HttpUplinkDeliveryError, HttpUplinkSink } from './http-uplink-sink';
import type { GatewayUplinkSink } from './uplink-sink.port';
import { UplinkSinkRegistry, WILDCARD_NAMESPACE } from './uplink-sink.registry';

const sampleEvent: GatewayUplinkEvent = {
  id: 'evt-123',
  kind: 'inbound.frame',
  namespace: 'plugin-debug',
  connectionId: 'conn-1',
  nodeId: 'node-1',
  timestamp: 1_760_000_000_000,
  payload: { kind: 'plugin-debug.metadata', targets: [] }
};

describe('HttpUplinkSink & UplinkSinkRegistry', () => {
  it('delivers events with Bearer auth and x-gw-event-id header', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('ok', { status: 202 }));

    const sink = new HttpUplinkSink({
      url: 'http://plugin-server:3000/api/internal/connection-gateway/events',
      authToken: 'secret-token',
      fetchImpl: fetchMock
    });

    await sink.deliver(sampleEvent);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://plugin-server:3000/api/internal/connection-gateway/events',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer secret-token',
          'Content-Type': 'application/json',
          'x-gw-event-id': 'evt-123'
        })
      })
    );
  });

  it('retries on 5xx responses and succeeds when upstream recovers', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const sink = new HttpUplinkSink({
      url: 'http://plugin-server:3000/events',
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetchImpl: fetchMock
    });

    await sink.deliver(sampleEvent);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails fast without retrying on 4xx responses', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('forbidden', { status: 403 }));

    const sink = new HttpUplinkSink({
      url: 'http://plugin-server:3000/events',
      maxRetries: 3,
      retryBaseDelayMs: 5,
      fetchImpl: fetchMock
    });

    await expect(sink.deliver(sampleEvent)).rejects.toBeInstanceOf(HttpUplinkDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes events by namespace, falls back to wildcard, and supports custom pluggable sinks', async () => {
    const customDeliver = vi.fn(async () => {});
    const wildcardDeliver = vi.fn(async () => {});

    const customSink: GatewayUplinkSink = {
      type: 'custom-queue',
      deliver: customDeliver
    };
    const wildcardSink: GatewayUplinkSink = {
      type: 'wildcard',
      deliver: wildcardDeliver
    };

    const registry = new UplinkSinkRegistry();
    registry.register('im-feishu', customSink);
    registry.register(WILDCARD_NAMESPACE, wildcardSink);

    await registry.deliver({ ...sampleEvent, namespace: 'im-feishu' });
    await registry.deliver({ ...sampleEvent, namespace: 'plugin-debug' });

    expect(customDeliver).toHaveBeenCalledTimes(1);
    expect(wildcardDeliver).toHaveBeenCalledTimes(1);
  });

  it('signs webhook requests with HMAC-SHA256 when hmacSecret is configured', async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = String(init?.body ?? '');
      return new Response('ok', { status: 202 });
    });

    const hmacSecret = 'uplink-hmac-secret-key';
    const sink = new HttpUplinkSink({
      url: 'http://plugin-server:3000/events',
      authToken: 'secret-token',
      hmacSecret,
      fetchImpl: fetchMock
    });

    await sink.deliver(sampleEvent);

    expect(
      verifyGatewayWebhookSignature({
        secret: hmacSecret,
        timestamp: capturedHeaders[GATEWAY_TIMESTAMP_HEADER],
        rawBody: capturedBody,
        signature: capturedHeaders[GATEWAY_SIGNATURE_HEADER]
      })
    ).toBe(true);
  });
});
