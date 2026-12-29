import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { TemplateItemType } from '@domain/entities/workflow.entity';
import { TemplateItemSchema } from '@domain/entities/workflow.entity';
import { env } from '@infrastructure/env';

import {
  attachWorkflowAvatarUrls,
  initStaticWorkflowAssets,
  initWorkflowTemplates,
  workflows
} from './init';

const redisStore = new Map<string, string>();
const redisClient = {
  getClient: {
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      redisStore.set(key, value);
      return 'OK';
    })
  }
};

const s3Clients = {
  internalClient: {
    uploadObject: vi.fn(async () => undefined)
  }
};

const workflowText = 'Workflow text';

const workflowTemplateFields = {
  name: workflowText,
  intro: 'Workflow introduction',
  tags: ['advanced'],
  type: 'advanced',
  userGuide: {
    type: 'link',
    content: 'https://example.com/guide'
  },
  workflow: {
    nodes: [
      {
        nodeId: 'node-1',
        name: 'Prompt',
        intro: 'Collect a prompt',
        flowNodeType: 'chatNode',
        customNodeSetting: { mode: 'preserve' },
        inputs: [
          {
            key: 'prompt',
            label: workflowText,
            description: 'Prompt description',
            placeholder: 'Enter text',
            toolDescription: 'Prompt for the model',
            debugLabel: 'Prompt debug label',
            valueDesc: 'Prompt value',
            value: 'machine-value',
            dynamicInputSetting: { enabled: true }
          }
        ],
        outputs: [
          {
            id: 'result',
            key: 'result',
            label: 'Result',
            description: 'Generated result',
            valueDesc: 'Result value',
            valueType: 'string'
          }
        ]
      }
    ],
    edges: [],
    chatConfig: { model: 'machine-model' }
  }
} satisfies Pick<TemplateItemType, 'name' | 'intro' | 'tags' | 'type' | 'userGuide' | 'workflow'>;

describe('workflow static data', () => {
  it('accepts plain-string template text and leaves node configuration open', () => {
    const template = {
      templateId: 'sample-template',
      avatar: 'workflow-avatar',
      ...workflowTemplateFields
    };

    expect(TemplateItemSchema.parse(template)).toEqual(template);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    redisStore.clear();
    workflows.length = 0;
  });

  it('loads plain-string template data without changing machine configuration', async () => {
    const templateDirectory = await mkdtemp(path.join(tmpdir(), 'workflow-templates-'));

    try {
      const templatePath = path.join(templateDirectory, 'sample-template');
      await mkdir(templatePath);
      await writeFile(
        path.join(templatePath, 'workflow.json'),
        JSON.stringify(workflowTemplateFields)
      );
      await initWorkflowTemplates(templateDirectory);

      expect(workflows).toHaveLength(1);
      expect(workflows[0]).toEqual({
        ...workflowTemplateFields,
        templateId: 'sample-template',
        isActive: true
      });
      expect(workflows[0]?.workflow.nodes[0]?.inputs?.[0]?.value).toBe('machine-value');
      expect(workflows[0]?.workflow.chatConfig).toEqual({ model: 'machine-model' });
      const [template] = await attachWorkflowAvatarUrls(workflows, {
        getAccessUrl: async (key: string): Promise<[string, null]> => [`url:${key}`, null]
      });
      expect(template?.avatar).toBe('url:workflow/templates/sample-template/logo');
      expect(template?.workflow).toEqual(workflowTemplateFields.workflow);
    } finally {
      await rm(templateDirectory, { recursive: true, force: true });
    }
  });

  it('initializes the bundled catalog and uploads each logo only once, including empty catalogs', async () => {
    await initWorkflowTemplates();
    const initAssets = () =>
      initStaticWorkflowAssets({
        redisClient: redisClient as any,
        s3Clients: s3Clients as any
      });

    await initAssets();
    await initAssets();

    expect(redisClient.getClient.set).toHaveBeenCalledTimes(1);
    expect(s3Clients.internalClient.uploadObject).toHaveBeenCalledTimes(workflows.length);
    for (const { templateId } of workflows) {
      expect(s3Clients.internalClient.uploadObject).toHaveBeenCalledWith(
        expect.objectContaining({
          key: `${env.S3_FILE_BASE_PATH}/workflow/templates/${templateId}/logo`
        })
      );
    }
  });
});
