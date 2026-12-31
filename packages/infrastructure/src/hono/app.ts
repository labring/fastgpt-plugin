import { Scalar } from '@scalar/hono-api-reference';
import { cors } from 'hono/cors';
import { requestId } from 'hono/request-id';
import z from 'zod';

import { onError } from './hooks/onError';
import { onNotFound } from './hooks/onNotFound';
import { bearerHonoAuthMiddleware } from './middleware/auth';
import { loggerHonoMiddleware } from './middleware/logger';
import { createOpenAPIHono, createRoute, R } from './utils/response';

export const app = createOpenAPIHono<Env>();

// #region ============= middlewares =================
app.use(
  '*',
  cors({
    origin: '*',
    allowHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    credentials: true
  })
);
app.use('*', requestId());
app.use('*', loggerHonoMiddleware);
// Routes that authenticate via their own dedicated credential (e.g. scoped debug connectionKey
// or CONNECTION_GATEWAY_AUTH_TOKEN / webhook HMAC) rather than the global server AUTH_TOKEN.
const SELF_AUTHENTICATED_API_ROUTES = new Set([
  'POST /api/plugin/debug-sessions/connection-key:exchange',
  'POST /api/internal/connection-gateway/events'
]);

app.use('/api/*', async (c, next) => {
  if (SELF_AUTHENTICATED_API_ROUTES.has(`${c.req.method} ${c.req.path}`)) {
    await next();
    return;
  }

  return bearerHonoAuthMiddleware(c, next);
});
// #endregion

// #region ============= route =================
app.doc31('/openapi.json', {
  openapi: '3.1.0',
  info: {
    title: 'FastGPT Plugin API',
    version: '1.0.0',
    license: {
      name: 'Apache 2.0',
      url: 'https://www.apache.org/licenses/LICENSE-2.0.html'
    }
  },
  security: [
    {
      bearerAuth: []
    }
  ]
});

app.get(
  '/openapi',
  Scalar({
    title: 'FastGPT Plugin API',
    url: '/openapi.json',
    defaultOpenAllTags: true,
    expandAllModelSections: true,
    expandAllResponses: true,
    favicon: '/public/favicon.ico',
    pageTitle: 'FastGPT Plugin API',
    authentication: {
      preferredSecurityScheme: 'bearerAuth',
      securitySchemes: {
        bearerAuth: {
          token: 'test'
        }
      }
    }
  })
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/health',
    description: 'Health check probe for the server',
    summary: 'Health check',
    tags: ['Health'],
    responses: {
      200: {
        description: 'OK',
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                status: z.string(),
                timestamp: z.string()
              })
            })
          }
        }
      }
    }
  }),
  (c) => {
    return R.success(c, { status: 'ok', timestamp: new Date().toISOString() });
  }
);

// #endregion

app.onError(onError);

app.notFound(onNotFound);
