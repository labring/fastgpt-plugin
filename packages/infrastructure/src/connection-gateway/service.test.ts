import '@infrastructure/errors/error.registry';

import { describe, expect, it } from 'vitest';

import type { ConnectionGatewayEnvelope } from '@domain/value-objects/connection-gateway.vo';

import { InMemoryConnectionGatewayMailbox } from './mailbox';
import { InMemoryConnectionGatewayMetrics } from './metrics';
import { ConnectionGatewayResourceLimiter } from './resource-limiter';
import { ConnectionGatewayService } from './service';
import { InMemoryConnectionGatewaySessionRegistry } from './session-registry';
import { HmacConnectionGatewayToken } from './token';

const now = Date.now();

function makeService(overrides: { maxSessionsPerSubject?: number } = {}) {
  const limits = {
    maxConnections: 10,
    maxSessionsPerSubject: overrides.maxSessionsPerSubject ?? 5,
    maxInFlightPerSession: 2,
    maxEnvelopeBytes: 1024,
    slowConsumerBufferBytes: 4096
  };
  const metrics = new InMemoryConnectionGatewayMetrics('node-a', limits);
  const mailbox = new InMemoryConnectionGatewayMailbox();

  return {
    token: new HmacConnectionGatewayToken('secret'),
    mailbox,
    service: new ConnectionGatewayService({
      tokenVerifier: new HmacConnectionGatewayToken('secret'),
      sessionRegistry: new InMemoryConnectionGatewaySessionRegistry(),
      mailbox,
      metrics,
      limiter: new ConnectionGatewayResourceLimiter(limits),
      options: {
        nodeId: 'node-a',
        sessionTtlMs: 60_000,
        ownerLeaseTtlMs: 15_000,
        mailboxBlockMs: 10,
        mailboxMaxLen: 100
      }
    }),
    metrics
  };
}

async function signDebugToken(
  token: HmacConnectionGatewayToken,
  overrides: {
    subject?: string;
    userId?: string;
    source?: string;
  } = {}
) {
  return token.sign({
    consumerType: 'plugin-debug',
    subject: overrides.subject ?? 'user:u1',
    sessionScope: {
      userId: overrides.userId ?? 'u1',
      source: overrides.source ?? 'debug:user:u1'
    },
    transport: 'websocket',
    capabilities: ['gateway.bind', 'invoke'],
    issuedAt: now,
    expiresAt: now + 60_000
  });
}

async function signMultiSourceDebugToken(token: HmacConnectionGatewayToken) {
  return token.sign({
    consumerType: 'plugin-debug',
    subject: 'user:u1',
    sessionScope: {
      userId: 'u1',
      source: 'debug:user:u1'
    },
    transport: 'websocket',
    capabilities: ['gateway.bind', 'invoke'],
    issuedAt: now,
    expiresAt: now + 60_000
  });
}

function makeEnvelope(sessionId: string, generation: number): ConnectionGatewayEnvelope {
  return {
    protocol: 'connection-gateway.v1',
    sessionId,
    generation,
    requestId: 'request-a',
    type: 'request',
    consumerType: 'plugin-debug',
    capability: 'invoke',
    createdAt: now,
    payload: { ok: true }
  };
}

describe('ConnectionGatewayService', () => {
  it('creates scoped sessions and publishes opaque envelopes to the mailbox', async () => {
    const { service, token, metrics } = makeService();
    const session = await service.bindConnection({
      token: await signDebugToken(token),
      now
    });

    const result = await service.publishRequest({
      sessionId: session.id,
      envelope: makeEnvelope(session.id, session.generation)
    });

    await expect(service.getStatus(session.id)).resolves.toMatchObject({
      session: expect.objectContaining({
        id: session.id,
        subject: 'user:u1',
        status: 'connected',
        generation: 0
      }),
      ownerAlive: true,
      mailboxLag: 1
    });
    expect(result.accepted).toBe(true);
    expect(metrics.snapshot()).toMatchObject({
      activeSessions: 1,
      mailbox: { lag: 1 }
    });
  });

  it('fails closed for stale generation, missing capability, and subject session limits', async () => {
    const { service, token } = makeService({ maxSessionsPerSubject: 1 });
    const signed = await signDebugToken(token);
    const session = await service.bindConnection({
      token: signed,
      now
    });

    await expect(
      service.publishRequest({
        sessionId: session.id,
        envelope: makeEnvelope(session.id, session.generation + 1)
      })
    ).rejects.toMatchObject({
      code: 'connection_gateway.stale_generation'
    });

    await expect(
      service.publishRequest({
        sessionId: session.id,
        envelope: {
          ...makeEnvelope(session.id, session.generation),
          capability: 'admin'
        }
      })
    ).rejects.toMatchObject({
      code: 'connection_gateway.capability_denied'
    });

    await expect(
      service.bindConnection({
        token: await signDebugToken(token, {
          subject: 'user:u1',
          userId: 'u1',
          source: 'debug:user:u1:secondary'
        }),
        now
      })
    ).rejects.toMatchObject({
      code: 'connection_gateway.resource_limit_exceeded'
    });
  });

  it('streams reply envelopes for a published request', async () => {
    const { service, token } = makeService();
    const session = await service.bindConnection({
      token: await signDebugToken(token),
      now
    });
    const request = makeEnvelope(session.id, session.generation);
    const { responses } = await service.publishRequestAndWait({
      sessionId: session.id,
      envelope: request,
      timeoutMs: 1_000
    });
    const iterator = responses[Symbol.asyncIterator]();

    await service.publishResponse({
      sessionId: session.id,
      envelope: {
        ...request,
        type: 'response',
        payload: {
          kind: 'plugin-debug.accepted'
        }
      }
    });
    await service.publishResponse({
      sessionId: session.id,
      envelope: {
        ...request,
        type: 'stream',
        payload: {
          kind: 'plugin-debug.stream',
          event: 'chunk',
          data: { type: 'stream', data: { type: 'answer', content: 'hello' } }
        }
      }
    });
    await service.publishResponse({
      sessionId: session.id,
      envelope: {
        ...request,
        type: 'stream',
        payload: {
          kind: 'plugin-debug.stream',
          event: 'end'
        }
      }
    });

    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: expect.objectContaining({
        type: 'response',
        payload: expect.objectContaining({ kind: 'plugin-debug.accepted' })
      })
    });
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: expect.objectContaining({
        type: 'stream',
        payload: expect.objectContaining({ event: 'chunk' })
      })
    });
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: expect.objectContaining({
        type: 'stream',
        payload: expect.objectContaining({ event: 'end' })
      })
    });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it('finds a debug session through its channel source', async () => {
    const { service, token } = makeService();
    const session = await service.bindConnection({
      token: await signMultiSourceDebugToken(token),
      now
    });

    await expect(service.getLatestStatusBySource('debug:user:u1')).resolves.toMatchObject({
      session: expect.objectContaining({
        id: session.id
      })
    });
  });

  it('rejects a second bind while the same debug source still has an active session', async () => {
    const { service, token } = makeService();
    const signed = await signDebugToken(token);
    const session = await service.bindConnection({
      token: signed,
      now
    });

    await expect(
      service.bindConnection({
        token: signed,
        now: now + 1
      })
    ).rejects.toMatchObject({
      code: 'connection_gateway.session_already_bound',
      data: {
        source: 'debug:user:u1',
        sessionId: session.id,
        subject: 'user:u1'
      }
    });
  });

  it('binds a WSS connection with debug metadata', async () => {
    const { service, token } = makeService();
    const signed = await token.sign({
      consumerType: 'plugin-debug',
      subject: 'tmb-1',
      sessionScope: {
        userId: 'tmb-1',
        source: 'debug:tmbId:tmb-1'
      },
      transport: 'websocket',
      capabilities: ['gateway.bind', 'invoke'],
      issuedAt: now,
      expiresAt: now + 60_000
    });
    const session = await service.bindConnection({
      token: signed,
      now,
      metadata: {
        pluginDebug: {
          targets: [
            {
              source: 'debug:tmbId:tmb-1',
              pluginId: 'getTime',
              version: '1.0.0'
            }
          ]
        }
      }
    });

    await expect(
      service.getLatestStatusBySource('debug:tmbId:tmb-1')
    ).resolves.toMatchObject({
      session: expect.objectContaining({
        id: session.id,
        metadata: {
          pluginDebug: {
            targets: [
              expect.objectContaining({
                pluginId: 'getTime'
              })
            ]
          }
        }
      }),
      ownerAlive: true
    });
  });

  it('keeps closed sessions visible but fails requests closed', async () => {
    const { service, token } = makeService();
    const session = await service.bindConnection({
      token: await signDebugToken(token),
      now
    });

    await expect(service.getStatus(session.id)).resolves.toMatchObject({
      session: expect.objectContaining({
        status: 'connected'
      }),
      ownerAlive: true
    });

    await service.closeSession(session.id, 'unit_test_closed');

    await expect(service.getStatus(session.id)).resolves.toMatchObject({
      session: expect.objectContaining({
        status: 'closed'
      }),
      ownerAlive: false,
      logs: expect.arrayContaining([
        expect.objectContaining({
          message: 'Gateway session closed',
          data: {
            reason: 'unit_test_closed'
          }
        })
      ])
    });
    await expect(
      service.publishRequest({
        sessionId: session.id,
        envelope: makeEnvelope(session.id, session.generation)
      })
    ).rejects.toMatchObject({
      code: 'connection_gateway.session_owner_expired',
      data: {
        status: 'closed'
      }
    });
  });

  it('allows rebinding the same debug source after the previous session is closed', async () => {
    const { service, token } = makeService();
    const signed = await signDebugToken(token);
    const session = await service.bindConnection({
      token: signed,
      now
    });

    await service.closeSession(session.id, 'unit_test_rebind');

    await expect(
      service.bindConnection({
        token: signed,
        now: now + 1
      })
    ).resolves.toMatchObject({
      status: 'connected',
      sessionScope: {
        source: 'debug:user:u1'
      }
    });
  });

  it('denies response envelopes without the session capability', async () => {
    const { service, token } = makeService();
    const session = await service.bindConnection({
      token: await signDebugToken(token),
      now
    });

    await expect(
      service.publishResponse({
        sessionId: session.id,
        envelope: {
          ...makeEnvelope(session.id, session.generation),
          type: 'response',
          capability: 'admin',
          payload: {
            kind: 'plugin-debug.error',
            message: 'forbidden'
          }
        }
      })
    ).rejects.toMatchObject({
      code: 'connection_gateway.capability_denied'
    });
  });

  it('publishes cancel event payload via cancelRequest and ignores closed sessions', async () => {
    const { service, token } = makeService();
    const session = await service.bindConnection({
      token: await signDebugToken(token),
      now
    });
    const request = makeEnvelope(session.id, session.generation);

    await service.cancelRequest({
      sessionId: session.id,
      envelope: request,
      requestId: request.requestId!,
      payload: { kind: 'plugin-debug.cancel', reason: 'client_aborted' }
    });

    const messages = await service.readSessionRequests({
      sessionId: session.id,
      afterId: '0-0',
      blockMs: 10
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.envelope).toMatchObject({
      type: 'event',
      requestId: request.requestId,
      payload: {
        kind: 'plugin-debug.cancel',
        reason: 'client_aborted'
      }
    });

    await service.closeSession(session.id, 'done');
    await expect(
      service.cancelRequest({
        sessionId: session.id,
        envelope: request,
        requestId: request.requestId!,
        payload: { kind: 'plugin-debug.cancel', reason: 'client_aborted' }
      })
    ).resolves.toBeUndefined();
  });

  it('exits publishRequestAndWait reply iterator immediately when signal aborts', async () => {
    const { service, token } = makeService();
    const session = await service.bindConnection({
      token: await signDebugToken(token),
      now
    });
    const request = makeEnvelope(session.id, session.generation);
    const controller = new AbortController();

    const { responses } = await service.publishRequestAndWait({
      sessionId: session.id,
      envelope: request,
      timeoutMs: 10_000,
      signal: controller.signal
    });

    const iterator = responses[Symbol.asyncIterator]();
    const nextPromise = iterator.next();
    controller.abort();

    await expect(nextPromise).resolves.toMatchObject({ done: true });
  });

  it('exits reply iterator cleanly without TDZ error when signal aborts synchronously during mailbox.read', async () => {
    const controller = new AbortController();
    const { service, token, mailbox } = makeService();
    const session = await service.bindConnection({
      token: await signDebugToken(token),
      now
    });
    const request = makeEnvelope(session.id, session.generation);

    const originalRead = mailbox.read.bind(mailbox);
    mailbox.read = (input) => {
      controller.abort();
      return originalRead(input);
    };

    const { responses } = await service.publishRequestAndWait({
      sessionId: session.id,
      envelope: request,
      timeoutMs: 10_000,
      signal: controller.signal
    });

    const iterator = responses[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });
});
