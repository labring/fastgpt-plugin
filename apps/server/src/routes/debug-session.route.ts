import {
  type ConnectionGatewayClient,
  type HmacGatewayConnectToken
} from '@fastgpt-plugin/connection-gateway-protocol';
import type { PluginListItemDTOType } from '@interface-adapter/contracts/dto/plugin.dto';
import {
  PluginDebugSessionConnectionKeyExchangeRequestDTOSchema,
  PluginDebugSessionCreateRequestDTOSchema,
  PluginDebugSessionRevokeRequestDTOSchema
} from '@interface-adapter/contracts/dto/plugin-debug-session.dto';
import { PluginDebugSessionContract } from '@interface-adapter/contracts/route/plugin-debug-session.contract';

import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import type { PluginDebugSessionPort } from '@domain/ports/plugin/plugin-debug-session.port';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import { createError, isExpectedClientError } from '@domain/value-objects/error.vo';
import type { PluginDebugSession } from '@domain/value-objects/plugin-debug-session.vo';
import { makeExchangeDebugConnectionKeyUC } from '@usecase/plugin/debug-session-exchange.uc';
import {
  DebugChannelStatusErrorCode,
  type GatewayStatusCompatView,
  makeGetDebugChannelStatusUC
} from '@usecase/plugin/debug-session-status.uc';
import { serverEnv } from '@infrastructure/env';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import {
  createOpenAPIHono,
  createRoute,
  jsonResponse,
  R
} from '@infrastructure/hono/utils/response';
import { getLogger, mod } from '@infrastructure/logger';

export type DebugSessionRouteDeps = {
  pluginDebugSessionRepo: PluginDebugSessionPort;
  pluginDebugConnectionStore: PluginDebugConnectionPort;
  pluginRepo: PluginRepoPort;
  gatewayClient?: Pick<ConnectionGatewayClient, 'getConnection' | 'close'>;
  gatewayTokenSigner?: Pick<HmacGatewayConnectToken, 'sign'>;
  remoteDebugEnabled?: boolean;
  gatewayPublicUrl?: string;
  debugTicketTtlMs?: number;
};

export const makeDebugSessionRoute = (deps: DebugSessionRouteDeps) => {
  const route = createOpenAPIHono();
  const logger = getLogger(mod.plugin);
  const remoteDebugEnabled = deps.remoteDebugEnabled ?? serverEnv.REMOTE_DEBUG_ENABLED;
  const gatewayPublicUrl = deps.gatewayPublicUrl ?? serverEnv.CONNECTION_GATEWAY_PUBLIC_URL;
  const debugTicketTtlMs =
    deps.debugTicketTtlMs ?? serverEnv.CONNECTION_GATEWAY_DEBUG_TICKET_TTL_MS;
  const gatewayClient = deps.gatewayClient;
  const gatewayTokenSigner = deps.gatewayTokenSigner;

  const exchangeConnectionKeyUC = makeExchangeDebugConnectionKeyUC({
    pluginDebugSessionRepo: deps.pluginDebugSessionRepo,
    pluginDebugConnectionStore: deps.pluginDebugConnectionStore,
    gatewayCloser: gatewayClient,
    gatewayTokenSigner,
    gatewayPublicUrl,
    fastgptBaseUrl: serverEnv.FASTGPT_BASE_URL,
    ticketTtlMs: debugTicketTtlMs,
    logger
  });
  const getChannelStatusUC = makeGetDebugChannelStatusUC({
    pluginDebugSessionRepo: deps.pluginDebugSessionRepo,
    pluginDebugConnectionStore: deps.pluginDebugConnectionStore,
    pluginRepo: deps.pluginRepo,
    getGatewayConnection: gatewayClient
      ? (connId, signal) => gatewayClient.getConnection(connId, signal)
      : undefined,
    logger
  });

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

      const body = c.req.valid('json');
      const [result, err] = await exchangeConnectionKeyUC({
        connectionKey: body.connectionKey
      });
      if (err) {
        if (isExpectedClientError(err.error) && err.error.httpStatus === 404) {
          logger.warn('Exchange debug channel connection key failed', { error: err.error });
          return R.fail(c, 404, err.error);
        }

        logger.error('Exchange debug channel connection key failed', { error: err.error });
        return R.fail(c, 500, err.error);
      }

      return R.success(c, result);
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
      const [result, err] = await getChannelStatusUC({ tmbId });
      if (err) {
        if (err.code === DebugChannelStatusErrorCode.notFound) {
          return R.fail(c, 404, 'Debug channel not found');
        }
        return R.fail(c, 400, err.error);
      }

      return R.success(
        c,
        toDebugChannelStatusResponse(result.session, result.gatewayView, result.plugins)
      );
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

