import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const loggerMock = vi.hoisted(() => {
  const reqLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    with: vi.fn()
  };
  reqLogger.with.mockImplementation(() => reqLogger);

  const resLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    with: vi.fn()
  };
  resLogger.with.mockImplementation(() => resLogger);

  return {
    reqLogger,
    resLogger,
    getLogger: vi.fn((category: readonly string[]) => {
      if (category[0] === 'http' && category[1] === 'res') {
        return resLogger;
      }
      return reqLogger;
    })
  };
});

vi.mock('../../logger', () => ({
  getLogger: loggerMock.getLogger,
  http: {
    root: ['http'],
    req: ['http', 'req'],
    res: ['http', 'res'],
    rateLimiter: ['http', 'rate-limiter']
  },
  withContext: async (_ctx: Record<string, unknown>, fn: () => Promise<unknown>) => fn()
}));

import { loggerHonoMiddleware } from './logger';

function createTestApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('requestId' as never, 'req-1' as never);
    await next();
  });
  app.use('*', loggerHonoMiddleware);
  app.get('/ok', (c) => c.json({ ok: true }, 200));
  app.get('/not-found', (c) => c.json({ error: 'missing' }, 404));
  app.get('/bad-request', (c) => c.json({ error: 'bad' }, 400));
  app.get('/client-closed', () => new Response(null, { status: 499 }));
  app.get('/unauthorized', (c) => c.json({ error: 'unauth' }, 401));
  app.get('/forbidden', (c) => c.json({ error: 'forbidden' }, 403));
  app.get('/rate-limited', (c) => c.json({ error: 'slow down' }, 429));
  app.get('/server-error', (c) => c.json({ error: 'boom' }, 500));
  return app;
}

describe('loggerHonoMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('logs info without warn for routine 400, 404, and 499 responses', async () => {
    const app = createTestApp();

    const res404 = await app.request('/not-found');
    const res400 = await app.request('/bad-request');
    const res499 = await app.request('/client-closed');

    expect(res404.status).toBe(404);
    expect(res400.status).toBe(400);
    expect(res499.status).toBe(499);
    expect(loggerMock.resLogger.info).toHaveBeenCalledTimes(3);
    expect(loggerMock.resLogger.warn).not.toHaveBeenCalled();
    expect(loggerMock.resLogger.error).not.toHaveBeenCalled();
  });

  it.each([
    { path: '/unauthorized', status: 401 },
    { path: '/forbidden', status: 403 },
    { path: '/rate-limited', status: 429 }
  ])('logs warn for $status responses on $path', async ({ path, status }) => {
    const app = createTestApp();

    const res = await app.request(path);

    expect(res.status).toBe(status);
    expect(loggerMock.resLogger.info).toHaveBeenCalledTimes(1);
    expect(loggerMock.resLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`failed - ${status}`),
      expect.objectContaining({
        status,
        path
      })
    );
    expect(loggerMock.resLogger.error).not.toHaveBeenCalled();
  });

  it('logs error for 500 responses', async () => {
    const app = createTestApp();

    const res = await app.request('/server-error');

    expect(res.status).toBe(500);
    expect(loggerMock.resLogger.info).toHaveBeenCalledTimes(1);
    expect(loggerMock.resLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('failed - 500'),
      expect.objectContaining({
        status: 500,
        path: '/server-error'
      })
    );
    expect(loggerMock.resLogger.warn).not.toHaveBeenCalled();
  });
});
