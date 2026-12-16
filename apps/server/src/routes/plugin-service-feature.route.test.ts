import { describe, expect, it } from 'vitest';

import { makePluginServiceFeatureRoute } from './plugin-service-feature.route';

describe('plugin service feature route', () => {
  it('returns remote debug as disabled with default server version', async () => {
    const app = makePluginServiceFeatureRoute({
      remoteDebugEnabled: false,
      serverVersion: '1.3.2'
    });

    const response = await app.request('/plugin/features');
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toEqual({
      data: {
        remoteDebug: false,
        version: '1.3.2'
      }
    });
  });

  it('returns remote debug as enabled with injected server version', async () => {
    const app = makePluginServiceFeatureRoute({
      remoteDebugEnabled: true,
      serverVersion: '1.4.0-beta1'
    });

    const response = await app.request('/plugin/features');
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toEqual({
      data: {
        remoteDebug: true,
        version: '1.4.0-beta1'
      }
    });
  });
});
