import {
  type GatewayResourceLimits,
  GatewayResourceLimitsSchema,
  type GatewayRole,
  HmacGatewayConnectToken
} from '@fastgpt-plugin/connection-gateway-protocol';

import type { ClusterStatePort } from '@infrastructure/connection-gateway/cluster-state.port';
import { InboundPoolManager } from '@infrastructure/connection-gateway/inbound-pool';
import { InMemoryClusterState } from '@infrastructure/connection-gateway/memory-cluster-state';
import { InMemoryConnectionGatewayMetrics } from '@infrastructure/connection-gateway/metrics';
import { MockOutboundDriver } from '@infrastructure/connection-gateway/mock-outbound.driver';
import type { OutboundDriver } from '@infrastructure/connection-gateway/outbound-driver.port';
import {
  InMemoryOutboundEndpointStore,
  type OutboundEndpointStorePort,
  RedisOutboundEndpointStore
} from '@infrastructure/connection-gateway/outbound-endpoint.store';
import { OutboundPoolManager } from '@infrastructure/connection-gateway/outbound-pool';
import { OutboundShardScheduler } from '@infrastructure/connection-gateway/outbound-scheduler';
import { HttpNodePeerTransport } from '@infrastructure/connection-gateway/peer-transport';
import {
  createGatewayRedisClient,
  RedisClusterState
} from '@infrastructure/connection-gateway/redis-cluster-state';
import { ConnectionGatewayResourceLimiter } from '@infrastructure/connection-gateway/resource-limiter';
import { WebSocketConnectionGatewayTransport } from '@infrastructure/connection-gateway/transports/websocket-transport';
import { UplinkSinkRegistry } from '@infrastructure/connection-gateway/uplink-sink.registry';
import { gatewayEnv } from '@infrastructure/env';
import { getLogger, root } from '@infrastructure/logger';
import { getServiceInstanceId, registerConnectionGatewayGaugeSource } from '@infrastructure/metrics';

import { mountOutboundRoutes } from './outbound.routes';
import { resolveGatewayInternalUrl } from './pod-address';

export type MakeConnectionGatewayDepsOverrides = {
  nodeId?: string;
  podAddr?: string;
  roles?: GatewayRole[];
  authToken?: string;
  jwtSecret?: string;
  clusterState?: ClusterStatePort;
  outboundEndpointStore?: OutboundEndpointStorePort;
  outboundDrivers?: OutboundDriver[];
  uplinkSinks?: UplinkSinkRegistry;
  wsPath?: string;
  heartbeatIntervalMs?: number;
  nodeHeartbeatTtlMs?: number;
  leaseTtlMs?: number;
  outboundReconcileIntervalMs?: number;
  limits?: Partial<GatewayResourceLimits>;
};

export function makeConnectionGatewayDeps(overrides: MakeConnectionGatewayDepsOverrides = {}) {
  const logger = getLogger(root);
  const roles = overrides.roles ?? gatewayEnv.CONNECTION_GATEWAY_ROLES;
  const nodeId = overrides.nodeId ?? gatewayEnv.CONNECTION_GATEWAY_NODE_ID ?? getServiceInstanceId();
  const podAddr =
    overrides.podAddr ??
    resolveGatewayInternalUrl({
      explicitUrl: gatewayEnv.CONNECTION_GATEWAY_INTERNAL_URL,
      podIp: gatewayEnv.POD_IP,
      port: gatewayEnv.CONNECTION_GATEWAY_PORT
    });
  const authToken = overrides.authToken ?? gatewayEnv.AUTH_TOKEN;
  const jwtSecret = overrides.jwtSecret ?? gatewayEnv.JWT_SECRET;
  const heartbeatIntervalMs =
    overrides.heartbeatIntervalMs ?? gatewayEnv.CONNECTION_GATEWAY_HEARTBEAT_INTERVAL_MS;
  const nodeHeartbeatTtlMs =
    overrides.nodeHeartbeatTtlMs ?? gatewayEnv.CONNECTION_GATEWAY_NODE_HEARTBEAT_TTL_MS;
  const leaseTtlMs = overrides.leaseTtlMs ?? gatewayEnv.CONNECTION_GATEWAY_LEASE_TTL_MS;
  const outboundReconcileIntervalMs =
    overrides.outboundReconcileIntervalMs ??
    gatewayEnv.CONNECTION_GATEWAY_OUTBOUND_RECONCILE_INTERVAL_MS;

  const limits = GatewayResourceLimitsSchema.parse({
    maxConnections: overrides.limits?.maxConnections ?? gatewayEnv.CONNECTION_GATEWAY_MAX_CONNECTIONS,
    maxInFlightPerConnection:
      overrides.limits?.maxInFlightPerConnection ??
      gatewayEnv.CONNECTION_GATEWAY_MAX_IN_FLIGHT_PER_CONNECTION,
    maxFrameBytes: overrides.limits?.maxFrameBytes ?? gatewayEnv.CONNECTION_GATEWAY_MAX_FRAME_BYTES,
    slowConsumerBufferBytes:
      overrides.limits?.slowConsumerBufferBytes ??
      gatewayEnv.CONNECTION_GATEWAY_SLOW_CONSUMER_BUFFER_BYTES
  });

  const metrics = new InMemoryConnectionGatewayMetrics(nodeId, roles, limits);
  const unregisterMetrics = registerConnectionGatewayGaugeSource({
    getConnectionGatewayMetrics: () => metrics.snapshot()
  });

  let rawRedis: ReturnType<typeof createGatewayRedisClient> | null = null;
  const clusterState: ClusterStatePort =
    overrides.clusterState ??
    (gatewayEnv.CONNECTION_GATEWAY_STATE_DRIVER === 'memory'
      ? new InMemoryClusterState()
      : (() => {
          rawRedis = createGatewayRedisClient(gatewayEnv.REDIS_URL, {
            onError: (error) => {
              logger.error('Connection Gateway Redis error', { error });
            }
          });
          return new RedisClusterState(rawRedis, {
            prefix: gatewayEnv.CONNECTION_GATEWAY_REDIS_PREFIX,
            onRoundTrip: (ms) => metrics.recordRedisRoundTrip(ms),
            onError: (error) => {
              logger.error('Connection Gateway Redis subscriber error', { error });
            }
          });
        })());

  const uplinkSinks =
    overrides.uplinkSinks ??
    UplinkSinkRegistry.fromConfigMap(gatewayEnv.CONNECTION_GATEWAY_UPSTREAM_SINKS, {
      defaultAuthToken: authToken
    });

  const limiter = new ConnectionGatewayResourceLimiter(limits);
  const tokenVerifier = new HmacGatewayConnectToken(jwtSecret);
  const peerTransport = new HttpNodePeerTransport({
    authToken,
    onForwarded: () => metrics.recordForwardedRequest()
  });

  const inboundEnabled = roles.includes('inbound');
  const outboundEnabled = roles.includes('outbound');

  const outboundEndpointStore: OutboundEndpointStorePort =
    overrides.outboundEndpointStore ??
    (rawRedis
      ? new RedisOutboundEndpointStore(rawRedis, gatewayEnv.CONNECTION_GATEWAY_REDIS_PREFIX)
      : new InMemoryOutboundEndpointStore());

  const outboundPool = outboundEnabled
    ? new OutboundPoolManager({
        nodeId,
        uplinkSinks,
        metrics,
        onError: (error, context) => {
          logger.warn('Connection Gateway outbound pool error', { ...context, error });
        }
      })
    : undefined;

  if (outboundPool) {
    for (const driver of overrides.outboundDrivers ?? [new MockOutboundDriver()]) {
      outboundPool.registerDriver(driver);
    }
  }

  const outboundScheduler = outboundPool
    ? new OutboundShardScheduler({
        nodeId,
        clusterState,
        endpointStore: outboundEndpointStore,
        leaseTtlMs,
        reconcileIntervalMs: outboundReconcileIntervalMs,
        onAcquire: (record) => outboundPool.acquireEndpoint(record),
        onUpdate: (record) => outboundPool.updateEndpoint(record),
        onRelease: (endpointId) => outboundPool.releaseEndpoint(endpointId),
        onError: (error, context) => {
          logger.warn('Connection Gateway outbound scheduler error', { ...context, error });
        }
      })
    : undefined;

  const inboundPool = inboundEnabled
    ? new InboundPoolManager({
        nodeId,
        podAddr,
        heartbeatIntervalMs,
        leaseTtlMs,
        tokenVerifier,
        clusterState,
        uplinkSinks,
        limiter,
        metrics,
        onError: (error, context) => {
          logger.warn('Connection Gateway inbound pool error', { ...context, error });
        }
      })
    : undefined;

  const websocketTransport = inboundPool
    ? new WebSocketConnectionGatewayTransport({
        path: overrides.wsPath ?? gatewayEnv.CONNECTION_GATEWAY_WS_PATH,
        maxFrameBytes: limits.maxFrameBytes,
        slowConsumerBufferBytes: limits.slowConsumerBufferBytes,
        limiter,
        handlers: {
          onConnection: (connection) => {
            metrics.recordConnectionOpened();
            inboundPool.handleConnection(connection);
          },
          onClose: (connection, code, reason) => {
            metrics.recordConnectionClosed();
            void inboundPool.handleDisconnect(connection, code, reason);
          },
          onMessage: (connection, raw) => inboundPool.handleRawMessage(connection, raw),
          onSlowConsumer: (connection, bufferedBytes) => {
            metrics.recordSlowConsumer();
            logger.warn('Connection Gateway slow consumer disconnected', {
              transportId: connection.id,
              bufferedBytes,
              limit: limits.slowConsumerBufferBytes
            });
          },
          onBufferBytes: (bufferedBytes) => metrics.recordStreamBufferBytes(bufferedBytes),
          onError: (connection, error) => {
            logger.warn('Connection Gateway WebSocket transport error', {
              transportId: connection?.id,
              remoteAddress: connection?.remoteAddress,
              error
            });
          }
        }
      })
    : undefined;

  const startedAt = Date.now();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const startClusterHeartbeat = async () => {
    const beat = async () => {
      await clusterState.upsertNodeHeartbeat(
        {
          nodeId,
          podAddr,
          roles,
          startedAt
        },
        nodeHeartbeatTtlMs
      );
    };

    await beat();
    inboundPool?.start();
    await outboundScheduler?.start();
    heartbeatTimer = setInterval(() => {
      void beat().catch((error) => {
        logger.warn('Connection Gateway node heartbeat failed', { nodeId, error });
      });
    }, heartbeatIntervalMs);
    if (typeof heartbeatTimer === 'object' && 'unref' in heartbeatTimer) {
      heartbeatTimer.unref();
    }
  };

  const drainConnections = async () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    // 先停止接收新 WS 升级请求，再中止出向建连与排空入向连接，防止停机窗口有新连接滑入。
    websocketTransport?.stopAccepting();
    outboundPool?.abortAll();
    await outboundScheduler?.stop();
    await outboundPool?.stop();
    await inboundPool?.shutdown();
    await websocketTransport?.stop();
    await clusterState.removeNode(nodeId).catch(() => {});
  };

  const closeInfra = async () => {
    await uplinkSinks.close().catch(() => {});
    unregisterMetrics();
    await clusterState.close?.().catch(() => {});
    if (rawRedis) {
      await rawRedis.quit().catch(() => {});
      rawRedis = null;
    }
  };

  const stop = async () => {
    await drainConnections();
    await closeInfra();
  };

  return {
    nodeId,
    podAddr,
    roles,
    inboundEnabled,
    outboundEnabled,
    authToken,
    clusterState,
    rawRedis,
    uplinkSinks,
    inboundPool,
    outboundEndpointStore,
    outboundPool,
    outboundScheduler,
    peerTransport,
    websocketTransport,
    metrics,
    limiter,
    mountExtraRoutes: (app: Parameters<typeof mountOutboundRoutes>[0]) => {
      mountOutboundRoutes(app, {
        nodeId,
        clusterState,
        outboundEndpointStore,
        outboundPool,
        peerTransport
      });
    },
    startClusterHeartbeat,
    drainConnections,
    closeInfra,
    stop
  };
}

export type ConnectionGatewayDeps = ReturnType<typeof makeConnectionGatewayDeps>;

