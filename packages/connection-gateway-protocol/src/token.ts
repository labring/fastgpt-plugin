import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  type GatewayConnectTokenClaims,
  GatewayConnectTokenClaimsSchema,
  GatewayProtocolErrorCode
} from './protocol';

const TOKEN_HEADER = {
  alg: 'HS256',
  typ: 'GWCT'
} as const;

export class GatewayTokenError extends Error {
  constructor(
    readonly code: GatewayProtocolErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'GatewayTokenError';
  }
}

export class HmacGatewayConnectToken {
  constructor(private readonly secret: string) {
    if (!secret) {
      throw new Error('Gateway connect token secret is required');
    }
  }

  sign(claims: GatewayConnectTokenClaims): string {
    const parsed = GatewayConnectTokenClaimsSchema.parse(claims);
    const header = encodeBase64Url(JSON.stringify(TOKEN_HEADER));
    const payload = encodeBase64Url(JSON.stringify(parsed));
    const signature = this.signSegments(header, payload);

    return `${header}.${payload}.${signature}`;
  }

  verify(token: string, options?: { now?: number; expectedNamespace?: string }): GatewayConnectTokenClaims {
    const segments = token.split('.');
    if (segments.length !== 3) {
      throw new GatewayTokenError(GatewayProtocolErrorCode.invalidToken, 'Malformed gateway token');
    }

    const [header, payload, signature] = segments;
    if (!header || !payload || !signature) {
      throw new GatewayTokenError(GatewayProtocolErrorCode.invalidToken, 'Malformed gateway token');
    }

    const expectedSignature = this.signSegments(header, payload);
    if (!safeEqual(signature, expectedSignature)) {
      throw new GatewayTokenError(
        GatewayProtocolErrorCode.invalidToken,
        'Invalid gateway token signature'
      );
    }

    const headerValue = parseBase64Json(header);
    if (
      !isRecord(headerValue) ||
      headerValue.alg !== TOKEN_HEADER.alg ||
      headerValue.typ !== TOKEN_HEADER.typ
    ) {
      throw new GatewayTokenError(
        GatewayProtocolErrorCode.invalidToken,
        'Invalid gateway token header'
      );
    }

    const parsed = GatewayConnectTokenClaimsSchema.safeParse(parseBase64Json(payload));
    if (!parsed.success) {
      throw new GatewayTokenError(
        GatewayProtocolErrorCode.invalidToken,
        'Invalid gateway token claims'
      );
    }

    const claims = parsed.data;
    const now = options?.now ?? Date.now();
    if (claims.expiresAt <= now) {
      throw new GatewayTokenError(
        GatewayProtocolErrorCode.tokenExpired,
        'Gateway connect token has expired'
      );
    }

    if (options?.expectedNamespace && claims.namespace !== options.expectedNamespace) {
      throw new GatewayTokenError(
        GatewayProtocolErrorCode.invalidToken,
        `Gateway token namespace mismatch: expected ${options.expectedNamespace}`
      );
    }

    return claims;
  }

  private signSegments(header: string, payload: string): string {
    return encodeBase64Url(
      createHmac('sha256', this.secret).update(`${header}.${payload}`).digest()
    );
  }
}

const WEBHOOK_SIGNATURE_PREFIX = 'sha256=';
const DEFAULT_WEBHOOK_MAX_SKEW_MS = 5 * 60_000;

/**
 * 计算 Connection Gateway 上行 Webhook 的 HMAC-SHA256 签名（格式：`sha256=<hex>`）。
 */
export function signGatewayWebhookPayload(
  secret: string,
  timestamp: number,
  rawBody: string
): string {
  if (!secret) {
    throw new Error('Gateway webhook HMAC secret is required');
  }
  const digest = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `${WEBHOOK_SIGNATURE_PREFIX}${digest}`;
}

/**
 * 校验 Connection Gateway 上行 Webhook 的时间戳窗口与 HMAC-SHA256 签名。
 */
export function verifyGatewayWebhookSignature(input: {
  secret: string;
  timestamp: string | number | undefined;
  rawBody: string;
  signature: string | undefined;
  maxSkewMs?: number;
  now?: number;
}): boolean {
  if (!input.secret || !input.signature || input.timestamp === undefined) {
    return false;
  }

  const parsedTs =
    typeof input.timestamp === 'number' ? input.timestamp : Number.parseInt(input.timestamp, 10);
  if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
    return false;
  }

  const now = input.now ?? Date.now();
  const maxSkewMs = input.maxSkewMs ?? DEFAULT_WEBHOOK_MAX_SKEW_MS;
  if (Math.abs(now - parsedTs) > maxSkewMs) {
    return false;
  }

  if (!input.signature.startsWith(WEBHOOK_SIGNATURE_PREFIX)) {
    return false;
  }

  const expected = signGatewayWebhookPayload(input.secret, parsedTs, input.rawBody);
  return safeEqual(input.signature, expected);
}

function encodeBase64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function parseBase64Json(value: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
  } catch (error) {
    throw new GatewayTokenError(
      GatewayProtocolErrorCode.invalidToken,
      'Failed to decode gateway token payload',
      { cause: error }
    );
  }
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  if (leftBuffer.byteLength !== rightBuffer.byteLength) {
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
