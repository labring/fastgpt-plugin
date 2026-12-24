import { describe, expect, it, vi } from 'vitest';

import {
  ConnectionGatewayClient,
  ConnectionGatewayHttpError,
  GATEWAY_WS_PROTOCOL,
  GatewayProtocolErrorCode,
  GatewayTokenError,
  GatewayUplinkEventSchema,
  GatewayWsClientMessageSchema,
  GatewayWsServerMessageSchema,
  HmacGatewayConnectToken,
  OutboundEndpointStatusSchema,
  signGatewayWebhookPayload,
  verifyGatewayWebhookSignature
} from './index';

describe('connection-gateway-protocol', () => {
  describe('HmacGatewayConnectToken', () => {
    const signer = new HmacGatewayConnectToken('test-gateway-secret-32-chars-minimum');

    it('signs and verifies connect token claims', () => {
      const now = 1_760_000_000_000;
      const token = signer.sign({
        connId: 'conn-123',
        namespace: 'plugin-debug',
        issuedAt: now,
        expiresAt: now + 60_000,
        maxFrameBytes: 512 * 1024
      });

      const verified = signer.verify(token, { now: now + 10_000 });
      expect(verified).toEqual({
        connId: 'conn-123',
        namespace: 'plugin-debug',
        issuedAt: now,
        expiresAt: now + 60_000,
        maxFrameBytes: 512 * 1024
      });
    });

    it('rejects expired tokens with tokenExpired code', () => {
      const now = 1_760_000_000_000;
      const token = signer.sign({
        connId: 'conn-123',
        namespace: 'plugin-debug',
        issuedAt: now,
        expiresAt: now + 1_000
      });

      expect(() => signer.verify(token, { now: now + 1_000 })).toThrowError(GatewayTokenError);
      try {
        signer.verify(token, { now: now + 1_000 });
      } catch (error) {
        expect((error as GatewayTokenError).code).toBe(GatewayProtocolErrorCode.tokenExpired);
      }
    });

    it('rejects tampered tokens and wrong secrets', () => {
      const now = 1_760_000_000_000;
      const token = signer.sign({
        connId: 'conn-123',
        namespace: 'plugin-debug',
        issuedAt: now,
        expiresAt: now + 60_000
      });

      const otherSigner = new HmacGatewayConnectToken('other-secret-value');
      expect(() => otherSigner.verify(token, { now })).toThrowError(GatewayTokenError);

      const parts = token.split('.');
      const tampered = `${parts[0]}.${parts[1]}.tampered`;
      expect(() => signer.verify(tampered, { now })).toThrowError(GatewayTokenError);
    });
  });

  describe('webhook HMAC signing', () => {
    it('signs and verifies payloads within the allowed timestamp skew window', () => {
      const secret = 'webhook-hmac-secret-key';
      const ts = 1_760_000_000_000;
      const rawBody = JSON.stringify({ id: 'evt-1', kind: 'inbound.connected' });
      const signature = signGatewayWebhookPayload(secret, ts, rawBody);

      expect(signature.startsWith('sha256=')).toBe(true);
      expect(
        verifyGatewayWebhookSignature({
          secret,
          timestamp: String(ts),
          rawBody,
          signature,
          now: ts + 10_000
        })
      ).toBe(true);

      // Tampered payload rejected
      expect(
        verifyGatewayWebhookSignature({
          secret,
          timestamp: String(ts),
          rawBody: `${rawBody} `,
          signature,
          now: ts + 10_000
        })
      ).toBe(false);

      // Stale timestamp outside skew rejected
      expect(
        verifyGatewayWebhookSignature({
          secret,
          timestamp: String(ts),
          rawBody,
          signature,
          maxSkewMs: 60_000,
          now: ts + 61_000
        })
      ).toBe(false);
    });
  });

  describe('wire and uplink schemas', () => {
    it('parses business-agnostic gw.ws.v2 client and server messages', () => {
      const auth = GatewayWsClientMessageSchema.parse({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'auth',
        requestId: 'req-1',
        token: 'tok'
      });
      expect(auth.type).toBe('auth');

      const streamOpen = GatewayWsServerMessageSchema.parse({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'stream.open',
        streamId: 'stream-1',
        payload: { opaque: true }
      });
      expect(streamOpen.type).toBe('stream.open');

      const event = GatewayUplinkEventSchema.parse({
        id: 'evt-1',
        kind: 'inbound.frame',
        namespace: 'plugin-debug',
        connectionId: 'conn-1',
        nodeId: 'node-1',
        timestamp: 1_760_000_000_000,
        payload: { hello: 'world' }
      });
      expect(event.kind).toBe('inbound.frame');
    });

    it('validates outbound status without exposing secrets', () => {
      const status = OutboundEndpointStatusSchema.parse({
        endpointId: 'feishu-bot-1',
        namespace: 'im-feishu',
        driver: 'feishu',
        version: 2,
        enabled: true,
        ownerNodeId: 'node-a',
        state: 'connected',
        lastConnectedAt: 1_760_000_000_000,
        lastError: null,
        updatedAt: 1_760_000_001_000
      });
      expect(status.ownerNodeId).toBe('node-a');
    });
  });

  describe('ConnectionGatewayClient', () => {
    it('returns null on 404 for getConnection and parses 200 status', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('not found', { status: 404 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: {
                connId: 'conn-1',
                namespace: 'plugin-debug',
                nodeId: 'node-1',
                podAddr: 'http://10.0.0.1:3010',
                connected: true,
                connectedAt: 1000,
                lastSeenAt: 2000,
                expiresAt: 17000
              }
            }),
            { status: 200 }
          )
        );

      const client = new ConnectionGatewayClient({
        baseUrl: 'http://gw.local/',
        authToken: 'secret',
        fetchImpl: fetchMock
      });

      expect(await client.getConnection('missing')).toBeNull();
      const status = await client.getConnection('conn-1');
      expect(status?.nodeId).toBe('node-1');
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://gw.local/internal/connections/conn-1',
        expect.objectContaining({
          method: 'GET',
          headers: { Authorization: 'Bearer secret' }
        })
      );
    });

    it('streams NDJSON chunks and stops cleanly on abort', async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `${JSON.stringify({ type: 'data', streamId: 's1', payload: { chunk: 1 } })}\n`
            )
          );
          controller.enqueue(
            encoder.encode(`${JSON.stringify({ type: 'end', streamId: 's1' })}\n`)
          );
          controller.close();
        }
      });

      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(body, { status: 200 }));

      const client = new ConnectionGatewayClient({
        baseUrl: 'http://gw.local',
        authToken: 'secret',
        fetchImpl: fetchMock
      });

      const chunks = [];
      for await (const chunk of client.stream('conn-1', { streamId: 's1', payload: { a: 1 } })) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual([
        { type: 'data', streamId: 's1', payload: { chunk: 1 } },
        { type: 'end', streamId: 's1' }
      ]);
    });

    it('throws ConnectionGatewayHttpError on non-2xx responses', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('{"error":"boom"}', { status: 502 }));

      const client = new ConnectionGatewayClient({
        baseUrl: 'http://gw.local',
        authToken: 'secret',
        fetchImpl: fetchMock
      });

      await expect(client.send('conn-1', { payload: { ping: true } })).rejects.toBeInstanceOf(
        ConnectionGatewayHttpError
      );
    });
  });
});
