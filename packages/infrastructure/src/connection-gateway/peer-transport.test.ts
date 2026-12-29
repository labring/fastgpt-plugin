import {
  GATEWAY_FORWARDED_HEADER,
  GATEWAY_TARGET_NODE_HEADER
} from '@fastgpt-plugin/connection-gateway-protocol';
import { describe, expect, it, vi } from 'vitest';

import type { GatewayConnectionRoute } from './cluster-state.port';
import { HttpNodePeerTransport } from './peer-transport';

const route: GatewayConnectionRoute = {
  connId: 'conn-9',
  namespace: 'plugin-debug',
  nodeId: 'pod-a',
  podAddr: 'http://100.64.1.9:3010',
  connectedAt: 1000,
  lastSeenAt: 2000,
  expiresAt: 17000
};

describe('HttpNodePeerTransport', () => {
  it('forwards close/send/stream with x-gw-forwarded and x-gw-target-node headers', async () => {
    const encoder = new TextEncoder();
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(`${JSON.stringify({ type: 'data', streamId: 's1', payload: { ok: 1 } })}\n`)
        );
        controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'end', streamId: 's1' })}\n`));
        controller.close();
      }
    });

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(streamBody, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { closed: true } }), { status: 200 }));

    const forwarded = vi.fn();
    const peer = new HttpNodePeerTransport({
      authToken: 'peer-secret',
      fetchImpl: fetchMock,
      onForwarded: forwarded
    });

    const chunks = [];
    for await (const chunk of await peer.stream(route, { streamId: 's1', payload: { x: 1 } })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([
      { type: 'data', streamId: 's1', payload: { ok: 1 } },
      { type: 'end', streamId: 's1' }
    ]);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://100.64.1.9:3010/internal/connections/conn-9/stream',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer peer-secret',
          [GATEWAY_FORWARDED_HEADER]: '1',
          [GATEWAY_TARGET_NODE_HEADER]: 'pod-a'
        })
      })
    );

    const closed = await peer.close(route, 'kicked');
    expect(closed).toEqual({ closed: true });
    expect(forwarded).toHaveBeenCalledTimes(2);
  });

  it('maps network failures to 502 GatewayError(peerForwardFailed)', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('ECONNREFUSED'));
    const peer = new HttpNodePeerTransport({
      authToken: 'peer-secret',
      fetchImpl: fetchMock,
      requestTimeoutMs: 1_000
    });

    await expect(peer.send(route, { payload: { ping: 1 } })).rejects.toMatchObject({
      httpStatus: 502,
      code: 'gateway.peer_forward_failed'
    });
  });

  it('times out hanging stream connect/headers with 502 but does not abort an established long-lived stream', async () => {
    // 1. Hanging fetch during connect/headers -> aborted by requestTimeoutMs -> 502 peerForwardFailed
    const hangingFetch = vi.fn<typeof fetch>((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('aborted')),
          { once: true }
        );
      });
    });

    const slowPeer = new HttpNodePeerTransport({
      authToken: 'peer-secret',
      fetchImpl: hangingFetch,
      requestTimeoutMs: 40
    });
    await expect(
      slowPeer.stream(route, { streamId: 's-hang', payload: {} })
    ).rejects.toMatchObject({
      httpStatus: 502,
      code: 'gateway.peer_forward_failed'
    });

    // 2. Established stream whose headers arrive immediately stays open past requestTimeoutMs
    const encoder = new TextEncoder();
    const delayedStreamFetch = vi.fn<typeof fetch>(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(
              encoder.encode(`${JSON.stringify({ type: 'end', streamId: 's-long' })}\n`)
            );
            controller.close();
          }, 80);
        }
      });
      return new Response(body, { status: 200 });
    });

    const longPeer = new HttpNodePeerTransport({
      authToken: 'peer-secret',
      fetchImpl: delayedStreamFetch,
      requestTimeoutMs: 30
    });
    const received = [];
    for await (const chunk of await longPeer.stream(route, { streamId: 's-long', payload: {} })) {
      received.push(chunk);
    }
    expect(received).toEqual([{ type: 'end', streamId: 's-long' }]);
  });
});
