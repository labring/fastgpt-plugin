import { inspect } from 'node:util';

import { serve, type ServerType } from '@hono/node-server';

import { gatewayEnv } from '@infrastructure/env';
import { configureLogger, destroyLogger, getLogger, root } from '@infrastructure/logger';
import { configureMetrics, destroyMetrics } from '@infrastructure/metrics';
import { configureProxy } from '@infrastructure/utils/proxy';
import { getErrText } from '@shared/utils/err';

import { makeConnectionGatewayDeps } from './src/deps';
import { createConnectionGatewayApp } from './src/routes';

const logger = getLogger(root);

let httpServer: ServerType | null = null;
let wsServer: ServerType | null = null;
let shuttingDown = false;
let deps: ReturnType<typeof makeConnectionGatewayDeps> | null = null;

async function prepare(activeDeps: ReturnType<typeof makeConnectionGatewayDeps>) {
  configureProxy(gatewayEnv);
  await activeDeps.startClusterHeartbeat();
}

function startCloseServer(server: ServerType | null): Promise<void> {
  if (!server) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
    if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
  });
}

function shutdown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  void (async () => {
    let exitCode = 0;

    try {
      // 1. 立刻停止接受新 WS/HTTP 连接（不阻塞等待现有连接，避免与活跃 WS 死锁）。
      const wsClosePromise = startCloseServer(wsServer);
      const httpClosePromise = startCloseServer(httpServer);
      // 2. 在 Redis 与 UplinkSink 仍可用时断开活跃连接、投递 inbound.disconnected 并清理路由与心跳。
      await deps?.drainConnections();
      // 3. 等待 HTTP/WS 服务彻底关闭后，再释放 Redis/UplinkSink/OTel 等底层资源。
      await wsClosePromise;
      await httpClosePromise;
      await deps?.closeInfra();
      await destroyMetrics();
    } catch (error) {
      exitCode = 1;
      logger.error('Failed to shutdown connection gateway cleanly', { error });
    } finally {
      await destroyLogger();
      process.exit(exitCode);
    }
  })();
}

async function main() {
  await configureLogger(gatewayEnv);
  await configureMetrics(gatewayEnv);
  deps = makeConnectionGatewayDeps();
  const app = createConnectionGatewayApp(deps);

  try {
    await prepare(deps);
  } catch (error) {
    const errorMessage = getErrText(error, 'Unknown connection gateway startup error');

    console.error(inspect(error, { depth: null }));
    console.info(`Failed startup connection gateway: ${errorMessage}`);
    shutdown();
    return;
  }

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  httpServer = serve(
    {
      fetch: app.fetch,
      port: gatewayEnv.CONNECTION_GATEWAY_PORT
    },
    (info) => {
      logger.info(
        `Connection Gateway HTTP server listening at http://0.0.0.0:${info.port} (nodeId=${deps?.nodeId}, podAddr=${deps?.podAddr}, roles=${deps?.roles.join(',')})`
      );
    }
  );

  if (deps.websocketTransport) {
    wsServer = serve(
      {
        fetch: () => new Response('Not Found', { status: 404 }),
        port: gatewayEnv.CONNECTION_GATEWAY_WS_PORT
      },
      (info) => {
        logger.info(
          `Connection Gateway WebSocket server listening at ws://0.0.0.0:${info.port}${gatewayEnv.CONNECTION_GATEWAY_WS_PATH}`
        );
      }
    );
    wsServer.on('upgrade', (request, socket, head) => {
      deps?.websocketTransport?.handleUpgrade(request, socket, head);
    });
  } else {
    logger.info('Connection Gateway inbound WebSocket server disabled by CONNECTION_GATEWAY_ROLES');
  }
}

if (import.meta.main) {
  await main();
}
