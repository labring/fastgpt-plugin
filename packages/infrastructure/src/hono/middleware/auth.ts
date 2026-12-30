import { createHash, timingSafeEqual } from 'node:crypto';

import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';

import { serverEnv } from '../../env';

const PREFIX = 'Bearer ';

function getBearerToken(authHeader: string | undefined) {
  if (!authHeader?.startsWith(PREFIX)) {
    throw new HTTPException(401, { message: 'Unauthorized' });
  }

  return authHeader.slice(PREFIX.length);
}

/**
 * 常量时间比较令牌（先对两端做定长 SHA-256 摘要再 timingSafeEqual，消除长度与字符时序侧信道）。
 */
function safeCompareToken(actual: string, expected: string): boolean {
  const actualDigest = createHash('sha256').update(actual).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

export const createBearerHonoAuthMiddleware = (authToken: string) =>
  createMiddleware<Env>(async (c, next) => {
    if (!authToken) {
      throw new HTTPException(401, { message: 'Unauthorized' });
    }

    const token = getBearerToken(c.req.header('Authorization'));
    if (!safeCompareToken(token, authToken)) {
      throw new HTTPException(401, { message: 'Unauthorized' });
    }

    await next();
  });

export const bearerHonoAuthMiddleware = createMiddleware<Env>(async (c, next) => {
  const token = getBearerToken(c.req.header('Authorization'));
  if (!safeCompareToken(token, serverEnv.AUTH_TOKEN)) {
    throw new HTTPException(401, { message: 'Unauthorized' });
  }

  await next();
});
