import { randomUUID } from 'node:crypto';

import {
  ConnectionGatewayClient,
  HmacGatewayConnectToken
} from '@fastgpt-plugin/connection-gateway-protocol';
import type { PluginListItemDTOType } from '@interface-adapter/contracts/dto/plugin.dto';
import {
  PluginDebugSessionConnectionKeyExchangeRequestDTOSchema,
  PluginDebugSessionCreateRequestDTOSchema,
  PluginDebugSessionRevokeRequestDTOSchema
} from '@interface-adapter/contracts/dto/plugin-debug-session.dto';
import { PluginDebugSessionContract } from '@interface-adapter/contracts/route/plugin-debug-session.contract';
import z from 'zod';

import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import type { PluginDebugSessionPort } from '@domain/ports/plugin/plugin-debug-session.port';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import { CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE } from '@domain/value-objects/connection-gateway-debug.vo';
import { createError, isExpectedClientError } from '@domain/value-objects/error.vo';
import type { PluginDebugSession } from '@domain/value-objects/plugin-debug-session.vo';
import { serverEnv } from '@infrastructure/env';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import { createOpenAPIHono, createRoute, R } from '@infrastructure/hono/utils/response';
import { getLogger, mod } from '@infrastructure/logger';

export type DebugSessionRouteDeps = {
  pluginDebugSessionRepo: PluginDebugSessionPort;
  pluginDebugConnectionStore: PluginDebugConnectionPort;
  pluginRepo: PluginRepoPort;
  gatewayClient?: Pick<ConnectionGatewayClient, 'getConnection' | 'close'>;
  remoteDebugEnabled?: boolean;
  gatewayBaseUrl?: string;
  gatewayPublicUrl?: string;
  gatewayAuthToken?: string;
  jwtSecret?: string;
};

const gatewayTokenTtlMs = 5 * 60_000;

export const makeDebugSessionRoute = (deps: DebugSessionRouteDeps) => {
  const route = createOpenAPIHono();
  const logger = getLogger(mod.plugin);
  const remoteDebugEnabled = deps.remoteDebugEnabled ?? serverEnv.REMOTE_DEBUG_ENABLED;
  const gatewayBaseUrl = deps.gatewayBaseUrl ?? serverEnv.CONNECTION_GATEWAY_BASE_URL;
  const gatewayPublicUrl = deps.gatewayPublicUrl ?? serverEnv.CONNECTION_GATEWAY_PUBLIC_URL;
  const gatewayAuthToken = deps.gatewayAuthToken ?? serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN ?? '';
  const gatewayClient =
    deps.gatewayClient ??
    (gatewayBaseUrl
      ? new ConnectionGatewayClient({
          baseUrl: gatewayBaseUrl,
          authToken: gatewayAuthToken
        })
      : undefined);
  const gatewayTokenSigner = new HmacGatewayConnectToken(deps.jwtSecret ?? serverEnv.JWT_SECRET);

  const closeActiveConnectionBySource = async (source: string, reason: string) => {
    const { previousConnId } = await deps.pluginDebugConnectionStore.clearBySource(source);
    if (previousConnId && gatewayClient) {
      await gatewayClient.close(previousConnId, reason);
    }
  };

  route.openapi(
    createRoute({
      ...PluginDebugSessionContract.Create.meta,
      request: {
        body: {
          content: {
            'application/json': {
              schema: PluginDebugSessionCreateRequestDTOSchema
            }
          }
        }
      },
      responses: {
        200: jsonResponse(PluginDebugSessionContract.Create.response[200]!),
        400: jsonResponse(PluginDebugSessionContract.Create.response[400]!)
      }
    }),
    async (c) => {
      const disabledResponse = failIfRemoteDebugDisabled(c, remoteDebugEnabled);
      if (disabledResponse) return disabledResponse;

      try {
        const body = c.req.valid('json');
        const { session, connectionKey } = await deps.pluginDebugSessionRepo.create({
          tmbId: body.tmbId
        });

        return R.success(c, toDebugChannelResponse(session, connectionKey));
      } catch (error) {
        logger.error('Create debug channel failed', { error });
        return R.fail(c, 400, error instanceof Error ? error : String(error));
      }
    }
  );

  route.openapi(
    createRoute({
      ...PluginDebugSessionContract.RefreshKey.meta,
      request: {
        body: {
          content: {
            'application/json': {
              schema: PluginDebugSessionCreateRequestDTOSchema
            }
          }
        }
      },
      responses: {
        200: jsonResponse(PluginDebugSessionContract.RefreshKey.response[200]!),
        400: jsonResponse(PluginDebugSessionContract.RefreshKey.response[400]!)
      }
    }),
    async (c) => {
      const disabledResponse = failIfRemoteDebugDisabled(c, remoteDebugEnabled);
      if (disabledResponse) return disabledResponse;

      try {
        const body = c.req.valid('json');
        const { session, connectionKey } = await deps.pluginDebugSessionRepo.refresh({
          tmbId: body.tmbId
        });

        await closeActiveConnectionBySource(session.source, 'connection_key_refreshed').catch(
          (error) => {
            logger.warn('Close refreshed debug gateway connection failed', {
              tmbId: session.tmbId,
              source: session.source,
              error
            });
          }
        );

        return R.success(c, toDebugChannelResponse(session, connectionKey));
      } catch (error) {
        logger.error('Refresh debug channel key failed', { error });
        return R.fail(c, 400, error instanceof Error ? error : String(error));
      }
    }
  );

  route.openapi(
    createRoute({
      ...PluginDebugSessionContract.ExchangeConnectionKey.meta,
      request: {
        body: {
          content: {
            'application/json': {
              schema: PluginDebugSessionConnectionKeyExchangeRequestDTOSchema
            }
          }
        }
      },
      responses: {
        200: jsonResponse(PluginDebugSessionContract.ExchangeConnectionKey.response[200]!),
        400: jsonResponse(PluginDebugSessionContract.ExchangeConnectionKey.response[400]!),
        404: jsonResponse(PluginDebugSessionContract.ExchangeConnectionKey.response[404]!),
        500: jsonResponse(PluginDebugSessionContract.ExchangeConnectionKey.response[500]!)
      }
    }),
    async (c) => {
      const disabledResponse = failIfRemoteDebugDisabled(c, remoteDebugEnabled);
      if (disabledResponse) return disabledResponse;

      try {
        const body = c.req.valid('json');
        const { session } = await deps.pluginDebugSessionRepo.exchangeConnectionKey(
          body.connectionKey
        );
        await closeActiveConnectionBySource(session.source, 'replaced_by_new_connection').catch(
          (error) => {
            logger.warn('Close existing debug gateway connection before exchange failed', {
              tmbId: session.tmbId,
              source: session.source,
              error
            });
          }
        );

        const now = Date.now();
        const expiresAt = now + gatewayTokenTtlMs;
        const connId = randomUUID();
        await deps.pluginDebugConnectionStore.registerPending({
          connId,
          tmbId: session.tmbId,
          source: session.source,
          ttlMs: gatewayTokenTtlMs,
          now
        });

        const connectToken = gatewayTokenSigner.sign({
          connId,
          namespace: CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE,
          issuedAt: now,
          expiresAt
        });

        return R.success(c, {
          gatewayUrl: gatewayPublicUrl,
          transport: 'websocket',
          source: session.source,
          connectToken,
          fastgptBaseUrl: serverEnv.FASTGPT_BASE_URL,
          expiresAt
        });
      } catch (error) {
        if (isExpectedClientError(error) && error.httpStatus === 404) {
          logger.warn('Exchange debug channel connection key failed', { error });
          return R.fail(c, 404, error);
        }

        logger.error('Exchange debug channel connection key failed', { error });
        return R.fail(c, 500, error instanceof Error ? error : String(error));
      }
    }
  );

  route.openapi(
    createRoute({
      ...PluginDebugSessionContract.Status.meta,
      responses: {
        200: jsonResponse(PluginDebugSessionContract.Status.response[200]!),
        400: jsonResponse(PluginDebugSessionContract.Status.response[400]!),
        404: jsonResponse(PluginDebugSessionContract.Status.response[404]!)
      }
    }),
    async (c) => {
      const disabledResponse = failIfRemoteDebugDisabled(c, remoteDebugEnabled);
      if (disabledResponse) return disabledResponse;

      const tmbId = requiredParam(c.req.param('tmbId'));
      const session = await deps.pluginDebugSessionRepo.get({ tmbId });
      if (!session) {
        return R.fail(c, 404, 'Debug channel not found');
      }

      const active = await deps.pluginDebugConnectionStore.getActiveBySource(session.source);
      const liveStatus =
        active && gatewayClient
          ? await gatewayClient.getConnection(active.connId).catch(() => null)
          : null;
      const ownerAlive = Boolean(liveStatus?.connected === true);
      const gatewayView: GatewayStatusCompatView | null = active
        ? {
            sessionId: active.connId,
            ownerAlive,
            // 过渡期兼容 FastGPT GetPluginDebugChannelResponseSchema，固定返回 0。
            mailboxLag: 0
          }
        : null;

      const plugins = ownerAlive ? await listDebugPlugins(deps.pluginRepo, session.source, logger) : [];

      return R.success(c, toDebugChannelStatusResponse(session, gatewayView, plugins));
    }
  );

  route.openapi(
    createRoute({
      ...PluginDebugSessionContract.Revoke.meta,
      request: {
        body: {
          content: {
            'application/json': {
              schema: PluginDebugSessionRevokeRequestDTOSchema
            }
          }
        }
      },
      responses: {
        200: jsonResponse(PluginDebugSessionContract.Revoke.response[200]!),
        400: jsonResponse(PluginDebugSessionContract.Revoke.response[400]!),
        404: jsonResponse(PluginDebugSessionContract.Revoke.response[404]!)
      }
    }),
    async (c) => {
      const disabledResponse = failIfRemoteDebugDisabled(c, remoteDebugEnabled);
      if (disabledResponse) return disabledResponse;

      const tmbId = requiredParam(c.req.param('tmbId'));
      const body = c.req.valid('json');
      if (body.tmbId !== tmbId) {
        return R.fail(c, 400, 'Debug channel tmbId mismatch');
      }

      const session = await deps.pluginDebugSessionRepo.revoke({
        tmbId
      });

      if (session) {
        await closeActiveConnectionBySource(session.source, 'session_revoked').catch((error) => {
          logger.warn('Close revoked debug gateway connection failed', {
            tmbId,
            source: session.source,
            error
          });
        });
      }

      return R.success(c, { revoked: Boolean(session) });
    }
  );

  return route;
};

type GatewayStatusCompatView = {
  sessionId: string;
  ownerAlive: boolean;
  mailboxLag: number;
};

function toDebugChannelResponse(session: PluginDebugSession, connectionKey?: string) {
  return {
    tmbId: session.tmbId,
    source: session.source,
    status: session.status,
    enabled: session.enabled,
    keyId: session.keyId,
    ...(connectionKey
      ? {
          connectionKey
        }
      : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt
  };
}

function toDebugChannelStatusResponse(
  session: PluginDebugSession,
  gatewayStatus: GatewayStatusCompatView | null,
  plugins: PluginListItemDTOType[]
) {
  return {
    tmbId: session.tmbId,
    source: session.source,
    status: toDebugSessionStatus(session, gatewayStatus),
    enabled: session.enabled,
    keyId: session.enabled ? session.keyId : undefined,
    plugins,
    gateway: gatewayStatus ?? undefined,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    refreshedAt: session.refreshedAt,
    revokedAt: session.revokedAt
  };
}

async function listDebugPlugins(
  pluginRepo: PluginRepoPort,
  source: string,
  logger: ReturnType<typeof getLogger>
): Promise<PluginListItemDTOType[]> {
  const [plugins, error] = await pluginRepo.list({ sources: [source] });
  if (error) {
    logger.warn('List debug channel plugins failed', { source, error });
    return [];
  }

  return plugins;
}

function failIfRemoteDebugDisabled(
  c: Parameters<typeof R.fail>[0],
  remoteDebugEnabled: boolean
): ReturnType<typeof R.fail> | null {
  if (remoteDebugEnabled) {
    return null;
  }

  return R.fail(c, 400, createError(ErrorCode.pluginRemoteDebugDisabled));
}

function requiredParam(value: string | undefined): string {
  if (!value) {
    throw new Error('Required route param is missing');
  }

  return value;
}

function toDebugSessionStatus(
  session: PluginDebugSession,
  gatewayStatus: GatewayStatusCompatView | null
) {
  if (!session.enabled || session.status === 'revoked') {
    return 'revoked';
  }

  if (gatewayStatus?.ownerAlive === true) {
    return 'connected';
  }

  if (session.status === 'disconnected') {
    return 'disconnected';
  }

  return 'enabled';
}

function jsonResponse(schema: z.ZodType) {
  return {
    description: 'JSON response',
    content: {
      'application/json': {
        schema
      }
    }
  };
}

