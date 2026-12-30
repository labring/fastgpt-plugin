import { z } from 'zod';

export const GATEWAY_WS_PROTOCOL = 'gw.ws.v2' as const;
export const LEGACY_GATEWAY_WS_PROTOCOL = 'connection-gateway.ws.v1' as const;

export const GATEWAY_FORWARDED_HEADER = 'x-gw-forwarded';
export const GATEWAY_TARGET_NODE_HEADER = 'x-gw-target-node';
export const GATEWAY_EVENT_ID_HEADER = 'x-gw-event-id';
export const GATEWAY_SIGNATURE_HEADER = 'x-gw-signature';
export const GATEWAY_TIMESTAMP_HEADER = 'x-gw-timestamp';

export const GatewayRoleSchema = z.enum(['inbound', 'outbound']);
export type GatewayRole = z.infer<typeof GatewayRoleSchema>;

export const GatewayNamespaceSchema = z.string().min(1).max(64);
export type GatewayNamespace = z.infer<typeof GatewayNamespaceSchema>;

export const GatewayConnIdSchema = z.string().min(1).max(128);
export type GatewayConnId = z.infer<typeof GatewayConnIdSchema>;

export const GatewayStreamIdSchema = z.string().min(1).max(128);
export type GatewayStreamId = z.infer<typeof GatewayStreamIdSchema>;

export const GatewayConnectTokenClaimsSchema = z.object({
  connId: GatewayConnIdSchema,
  namespace: GatewayNamespaceSchema,
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  maxFrameBytes: z.number().int().positive().optional(),
  nonce: z.string().min(1).optional()
});
export type GatewayConnectTokenClaims = z.infer<typeof GatewayConnectTokenClaimsSchema>;

const GatewayWsProtocolLiteralSchema = z.literal(GATEWAY_WS_PROTOCOL);

export const GatewayWsAuthMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('auth'),
  requestId: z.string().min(1),
  token: z.string().min(1)
});
export type GatewayWsAuthMessage = z.infer<typeof GatewayWsAuthMessageSchema>;

export const GatewayWsHeartbeatMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('heartbeat'),
  ts: z.number().int().positive()
});
export type GatewayWsHeartbeatMessage = z.infer<typeof GatewayWsHeartbeatMessageSchema>;

export const GatewayWsFrameMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('frame'),
  frameId: z.string().min(1).optional(),
  payload: z.unknown()
});
export type GatewayWsFrameMessage = z.infer<typeof GatewayWsFrameMessageSchema>;

export const GatewayWsFrameAckMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('frame.ack'),
  frameId: z.string().min(1),
  ok: z.boolean(),
  message: z.string().optional()
});
export type GatewayWsFrameAckMessage = z.infer<typeof GatewayWsFrameAckMessageSchema>;

export const GatewayWsStreamOpenMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('stream.open'),
  streamId: GatewayStreamIdSchema,
  payload: z.unknown()
});
export type GatewayWsStreamOpenMessage = z.infer<typeof GatewayWsStreamOpenMessageSchema>;

export const GatewayWsStreamDataMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('stream.data'),
  streamId: GatewayStreamIdSchema,
  payload: z.unknown()
});
export type GatewayWsStreamDataMessage = z.infer<typeof GatewayWsStreamDataMessageSchema>;

export const GatewayWsStreamEndMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('stream.end'),
  streamId: GatewayStreamIdSchema,
  payload: z.unknown().optional()
});
export type GatewayWsStreamEndMessage = z.infer<typeof GatewayWsStreamEndMessageSchema>;

export const GatewayWsStreamErrorMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('stream.error'),
  streamId: GatewayStreamIdSchema,
  code: z.string().min(1).optional(),
  message: z.string().min(1)
});
export type GatewayWsStreamErrorMessage = z.infer<typeof GatewayWsStreamErrorMessageSchema>;

export const GatewayWsStreamCancelMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('stream.cancel'),
  streamId: GatewayStreamIdSchema,
  reason: z.string().optional()
});
export type GatewayWsStreamCancelMessage = z.infer<typeof GatewayWsStreamCancelMessageSchema>;

export const GatewayWsAuthedMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('authed'),
  requestId: z.string().min(1),
  connId: GatewayConnIdSchema,
  namespace: GatewayNamespaceSchema,
  nodeId: z.string().min(1),
  heartbeatIntervalMs: z.number().int().positive()
});
export type GatewayWsAuthedMessage = z.infer<typeof GatewayWsAuthedMessageSchema>;

export const GatewayWsErrorMessageSchema = z.object({
  protocol: GatewayWsProtocolLiteralSchema,
  type: z.literal('error'),
  requestId: z.string().min(1).optional(),
  code: z.string().min(1),
  message: z.string().min(1)
});
export type GatewayWsErrorMessage = z.infer<typeof GatewayWsErrorMessageSchema>;

export const GatewayWsClientMessageSchema = z.discriminatedUnion('type', [
  GatewayWsAuthMessageSchema,
  GatewayWsHeartbeatMessageSchema,
  GatewayWsFrameMessageSchema,
  GatewayWsStreamDataMessageSchema,
  GatewayWsStreamEndMessageSchema,
  GatewayWsStreamErrorMessageSchema
]);
export type GatewayWsClientMessage = z.infer<typeof GatewayWsClientMessageSchema>;

export const GatewayWsServerMessageSchema = z.discriminatedUnion('type', [
  GatewayWsAuthedMessageSchema,
  GatewayWsHeartbeatMessageSchema,
  GatewayWsFrameMessageSchema,
  GatewayWsFrameAckMessageSchema,
  GatewayWsStreamOpenMessageSchema,
  GatewayWsStreamCancelMessageSchema,
  GatewayWsErrorMessageSchema
]);
export type GatewayWsServerMessage = z.infer<typeof GatewayWsServerMessageSchema>;

export const GatewayStreamChunkSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('data'),
    streamId: GatewayStreamIdSchema,
    payload: z.unknown()
  }),
  z.object({
    type: z.literal('end'),
    streamId: GatewayStreamIdSchema,
    payload: z.unknown().optional()
  }),
  z.object({
    type: z.literal('error'),
    streamId: GatewayStreamIdSchema,
    code: z.string().min(1).optional(),
    message: z.string().min(1)
  })
]);
export type GatewayStreamChunk = z.infer<typeof GatewayStreamChunkSchema>;

export const GatewayUplinkEventKindSchema = z.enum([
  'inbound.connected',
  'inbound.disconnected',
  'inbound.frame',
  'outbound.connected',
  'outbound.disconnected',
  'outbound.frame'
]);
export type GatewayUplinkEventKind = z.infer<typeof GatewayUplinkEventKindSchema>;

export const GatewayUplinkEventSchema = z.object({
  id: z.string().min(1),
  kind: GatewayUplinkEventKindSchema,
  namespace: GatewayNamespaceSchema,
  connectionId: GatewayConnIdSchema,
  nodeId: z.string().min(1),
  timestamp: z.number().int().positive(),
  payload: z.unknown().optional(),
  meta: z.record(z.string(), z.string()).optional()
});
export type GatewayUplinkEvent = z.infer<typeof GatewayUplinkEventSchema>;

export const GatewayConnectionStatusSchema = z.object({
  connId: GatewayConnIdSchema,
  namespace: GatewayNamespaceSchema,
  nodeId: z.string().min(1),
  podAddr: z.string().min(1),
  connected: z.boolean(),
  connectedAt: z.number().int().positive(),
  lastSeenAt: z.number().int().positive(),
  expiresAt: z.number().int().positive()
});
export type GatewayConnectionStatus = z.infer<typeof GatewayConnectionStatusSchema>;

export const GatewaySendFrameRequestSchema = z.object({
  frameId: z.string().min(1).optional(),
  payload: z.unknown()
});
export type GatewaySendFrameRequest = z.infer<typeof GatewaySendFrameRequestSchema>;

export const GatewayOpenStreamRequestSchema = z.object({
  streamId: GatewayStreamIdSchema.optional(),
  payload: z.unknown(),
  timeoutMs: z.number().int().positive().optional(),
  cancelReason: z.string().optional()
});
export type GatewayOpenStreamRequest = z.infer<typeof GatewayOpenStreamRequestSchema>;

export const GatewayCloseConnectionRequestSchema = z
  .object({
    reason: z.string().optional(),
    closeCode: z
      .number()
      .int()
      .refine(
        (code) =>
          code === 1000 ||
          (code >= 1001 && code <= 1003) ||
          (code >= 1007 && code <= 1014) ||
          (code >= 3000 && code <= 4999),
        { message: 'Invalid WebSocket close code' }
      )
      .optional()
  })
  .optional();
export type GatewayCloseConnectionRequest = z.infer<typeof GatewayCloseConnectionRequestSchema>;

export const GatewayResourceLimitsSchema = z.object({
  maxConnections: z.number().int().positive(),
  maxInFlightPerConnection: z.number().int().positive(),
  maxFrameBytes: z.number().int().positive(),
  slowConsumerBufferBytes: z.number().int().positive()
});
export type GatewayResourceLimits = z.infer<typeof GatewayResourceLimitsSchema>;

export const GatewayMetricsSchema = z.object({
  nodeId: z.string().min(1),
  roles: z.array(GatewayRoleSchema),
  activeConnections: z.number().int().nonnegative(),
  inFlightStreams: z.number().int().nonnegative(),
  streamBufferBytes: z.number().int().nonnegative(),
  slowConsumers: z.number().int().nonnegative(),
  forwardedRequests: z.number().int().nonnegative(),
  redisRoundTripMs: z.number().nonnegative(),
  outbound: z.object({
    ownedEndpoints: z.number().int().nonnegative(),
    connectedEndpoints: z.number().int().nonnegative(),
    failedDeliveries: z.number().int().nonnegative()
  }),
  limits: GatewayResourceLimitsSchema
});
export type GatewayMetrics = z.infer<typeof GatewayMetricsSchema>;

export const GatewayProtocolErrorCode = {
  invalidToken: 'gateway.invalid_token',
  tokenExpired: 'gateway.token_expired',
  unsupportedProtocol: 'gateway.unsupported_protocol',
  unauthenticated: 'gateway.unauthenticated',
  connectionNotFound: 'gateway.connection_not_found',
  connectionClosed: 'gateway.connection_closed',
  connectionAlreadyExists: 'gateway.connection_already_exists',
  streamTimeout: 'gateway.stream_timeout',
  resourceLimitExceeded: 'gateway.resource_limit_exceeded',
  frameTooLarge: 'gateway.frame_too_large',
  slowConsumer: 'gateway.slow_consumer',
  uplinkDeliveryFailed: 'gateway.uplink_delivery_failed',
  peerForwardFailed: 'gateway.peer_forward_failed'
} as const;
export type GatewayProtocolErrorCode =
  (typeof GatewayProtocolErrorCode)[keyof typeof GatewayProtocolErrorCode];

export const GatewayWsCloseCode = {
  normal: 1000,
  goingAway: 1001,
  protocolError: 1002,
  policyViolation: 1008,
  messageTooBig: 1009,
  replacedByNewConnection: 4001,
  revoked: 4002,
  slowConsumer: 4003,
  authFailed: 4004
} as const;
