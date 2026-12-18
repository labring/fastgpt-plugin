import { describe, expect, it } from 'vitest';

import { app } from './app';

describe('Hono API auth middleware', () => {
  it('exempts POST /api/plugin/debug-sessions/connection-key:exchange from bearer auth', async () => {
    const response = await app.request('/api/plugin/debug-sessions/connection-key:exchange', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ connectionKey: 'test-key' })
    });

    // Without routes mounted on the shared app instance, reaching 404 proves
    // bearerHonoAuthMiddleware did not reject the request with 401.
    expect(response.status).not.toBe(401);
  });

  it('still requires bearer auth for other debug session and API routes', async () => {
    const createRes = await app.request('/api/plugin/debug-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tmbId: 'tmb-1' })
    });
    const statusRes = await app.request('/api/plugin/debug-sessions/tmb-1', {
      method: 'GET'
    });
    const getExchangeRes = await app.request('/api/plugin/debug-sessions/connection-key:exchange', {
      method: 'GET'
    });

    expect(createRes.status).toBe(401);
    expect(statusRes.status).toBe(401);
    expect(getExchangeRes.status).toBe(401);
  });
});
