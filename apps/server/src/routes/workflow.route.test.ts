import { WorkflowContract } from '@interface-adapter/contracts/route/workflow.contract';
import { describe, expect, it } from 'vitest';

import { createOpenAPIHono } from '@infrastructure/hono/utils/response';

import { makeWorkflowRoute } from './workflow.route';

describe('workflow route', () => {
  it('returns an empty template list to legacy clients', async () => {
    const response = await createWorkflowApp().request('/api/workflow/list');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [] });
    expect(WorkflowContract.List.meta.path).toBe('/workflow/list');
  });

  it('documents string response fields without query parameters in OpenAPI', async () => {
    const app = createWorkflowApp();
    app.doc31('/openapi.json', {
      openapi: '3.1.0',
      info: { title: 'Workflow API', version: '1.0.0' }
    });

    const response = await app.request('/openapi.json');
    const document = await response.json();
    const listOperationPath = ['paths', '/api/workflow/list', 'get'];
    const responseSchemaPath = [
      ...listOperationPath,
      'responses',
      '200',
      'content',
      'application/json',
      'schema'
    ];

    expect(response.status).toBe(200);
    expect(document).not.toHaveProperty([...listOperationPath, 'parameters']);
    expect(document).toHaveProperty(
      [...responseSchemaPath, 'properties', 'data', 'items', 'properties', 'name', 'type'],
      'string'
    );
    expect(document).not.toHaveProperty([
      ...responseSchemaPath,
      'properties',
      'data',
      'items',
      'properties',
      'name',
      'properties',
      'en'
    ]);
  });
});

function createWorkflowApp() {
  const app = createOpenAPIHono();
  app.route('/api', makeWorkflowRoute());
  return app;
}
