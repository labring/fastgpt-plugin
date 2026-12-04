---
name: fastgpt-sdk-factory
description: Use when creating, reviewing, or modifying FastGPT Tool Plugins with the @fastgpt-plugin/sdk-factory TypeScript SDK, including defineTool, defineToolSet, createToolHandler, localized descriptions, schema metadata, secretSchema, ctx.invoke host calls, and streaming tool responses.
---

# FastGPT SDK Factory

Use this skill when working on a FastGPT Tool Plugin that imports `@fastgpt-plugin/sdk-factory` or the local `sdk/factory` package.

## Core Pattern

Plugin entry files default-export the instance returned by `defineTool()` or `defineToolSet()`.

```ts
import {
  createToolHandler,
  defineInputSchema,
  defineOutputSchema,
  defineTool,
  type SecretSchemaMetaType
} from '@fastgpt-plugin/sdk-factory';
import z from 'zod';

const handler = createToolHandler({
  inputSchema: defineInputSchema({
    text: {
      type: z.string(),
      title: { en: 'Text', 'zh-CN': '文本' },
      isToolParam: true
    }
  }),
  outputSchema: defineOutputSchema({
    result: {
      type: z.string(),
      title: { en: 'Result', 'zh-CN': '结果' }
    }
  }),
  handler: async (input) => ({
    result: input.text.toUpperCase()
  })
});

export default defineTool({
  manifest: {
    pluginId: 'uppercase',
    version: '1.0.0',
    name: {
      en: 'Uppercase',
      'zh-CN': '转大写'
    },
    description: {
      en: 'Convert text to uppercase',
      'zh-CN': '将文本转换为大写'
    },
    versionDescription: {
      en: 'Initial version',
      'zh-CN': '初始版本'
    },
    tags: ['tools']
  },
  handler
});
```

## Schema Helpers

Use `defineInputSchema()`, `defineOutputSchema()`, and `defineSecretSchema()` to build ordinary Zod object schemas from field descriptors. Each descriptor's `type` is a Zod schema instance and its required `title` includes `en` and `'zh-CN'` (`'zh-Hant'` is optional). Optional `description` is localized UI and tool-description text. Input descriptors additionally accept optional boolean `isToolParam`, including `false`; output descriptors accept neither option. Secret descriptors require boolean `isSecret` and do not support `isToolParam`. On legacy input-schema properties, `toolDescription` infers `isToolParam: true` only when `isToolParam` is absent; an explicit value takes precedence. It does not override `description`, and FastGPT does not use it as display text.

```ts
const inputSchema = defineInputSchema({
  query: {
    type: z.string(),
    title: { en: 'Query', 'zh-CN': '查询' },
    description: { en: 'Text to search for', 'zh-CN': '用于检索的文本' },
    isToolParam: true
  },
  limit: {
    type: z.number().int().optional(),
    title: { en: 'Limit', 'zh-CN': '数量上限' },
    isToolParam: false
  }
});

const outputSchema = defineOutputSchema({
  results: {
    type: z.array(defineOutputSchema({
      label: {
        type: z.string(),
        title: { en: 'Label', 'zh-CN': '标签' }
      }
    })),
    title: { en: 'Results', 'zh-CN': '结果' }
  }
});

const secretSchema = defineSecretSchema({
  apiKey: {
    type: z.string().min(1),
    title: { en: 'API Key', 'zh-CN': 'API 密钥' },
    placeholder: { en: 'Enter an API key', 'zh-CN': '输入 API 密钥' },
    isSecret: true
  }
});
```

The helpers add English plain compatibility strings and full `'x-i18n'` values, preserve other existing `.meta()` metadata, and return schema copies without mutating source schemas. Their results work with `createToolHandler`; Zod's default object behavior strips unknown keys, and `.strict()` is an optional author choice. Direct `.meta()` remains available for advanced low-level metadata.

Use the exported `Model` schema constant (`z.string().meta({ format: 'modelId' })`) as the `type` of a single model input field when a tool calls FastGPT models via `ctx.invoke.createModelClient()`. Set `isToolParam: false` so FastGPT renders a model selector in Workflow and Agent configurations and prevents Agents from generating or overriding the model ID at runtime. Do not declare arrays of models for dynamic selection.

## Handler Rules

- Define handlers with `createToolHandler({ inputSchema, outputSchema, secretSchema?, handler })`; use ordinary Zod object schemas, including those returned by the schema helpers, so TypeScript infers `input` and return types.
- Use `defineInputSchema()`, `defineOutputSchema()`, and `defineSecretSchema()` for input/output/secret field metadata. Descriptor titles require `en` and `'zh-CN'`; `description` is the localized UI and tool-description source, input-only `isToolParam` is an optional boolean, and secret-only `isSecret` is a required boolean.
- Legacy input-schema `toolDescription` is retained for compatibility and infers `isToolParam: true` only when that field is absent. New schemas should set `isToolParam` explicitly; `toolDescription` does not override `description` or serve as FastGPT display text.
- Prefer `defineSecretSchema()` for secrets. Low-level `.meta()` remains available for advanced metadata. When authoring `z.object()` schemas directly, `InputSchemaMetaType`, `OutputSchemaMetaType`, and `SecretSchemaMetaType` remain available for field metadata; set `isSecret: true` for values that must be encrypted at rest.
- Return an object that matches `outputSchema`; throw errors for failed operations.
- Add `secretSchema` when plugin configuration needs secrets such as API keys.
- Read secrets from `ctx.secrets`; the value is typed from `secretSchema`.
- Use `ctx.streamResponse({ type: 'answer', content })` to emit incremental visible output before the final response.
- Use `ctx.systemVar` only for FastGPT-provided runtime variables.

```ts
const secretSchema = defineSecretSchema({
  apiKey: {
    type: z.string().min(1),
    title: { en: 'API Key', 'zh-CN': 'API 密钥' },
    placeholder: { en: 'Enter an API key', 'zh-CN': '输入 API 密钥' },
    isSecret: true
  }
});

const handler = createToolHandler({
  inputSchema: defineInputSchema({
    query: {
      type: z.string(),
      title: { en: 'Query', 'zh-CN': '查询' },
      description: { en: 'Text to search for', 'zh-CN': '用于检索的文本' },
      isToolParam: true
    }
  }),
  outputSchema: defineOutputSchema({
    answer: {
      type: z.string(),
      title: { en: 'Answer', 'zh-CN': '答案' },
      description: { en: 'The search result', 'zh-CN': '搜索结果' }
    }
  }),
  secretSchema,
  handler: async (input, ctx) => {
    ctx.streamResponse({
      type: 'answer',
      content: `Searching: ${input.query}`
    });

    return {
      answer: `Result for ${input.query}`
    };
  }
});
```

## Manifest Rules

`manifest` must include these fields unless the surrounding package already supplies them:

- `pluginId`: stable unique plugin id.
- `version`: plugin version, usually semver.
- `name`: i18n object shaped as `{ en, 'zh-CN' }`.
- `description`: i18n object shaped as `{ en, 'zh-CN' }`.

Common optional fields:

- `versionDescription`
- `author`
- `repoUrl`
- `tutorialUrl`
- `tags`
- `permission`
- `icon`

The canonical `description` field supplies UI and tool descriptions. Legacy input-schema `toolDescription` is retained for compatibility and infers `isToolParam: true` only when `isToolParam` is absent; it does not override or backfill `description`.

Use `permission` to declare host capabilities required by the plugin. It is an array of permission strings. Declare only the minimum permissions that the plugin actually uses. When using `ctx.invoke` to call host capabilities, declare the matching permission.

Supported permissions:

- `userInfo:read`: read user information, for example through `ctx.invoke.userInfo()`.
- `teamInfo:read`: read team information.
- `model:invoke`: invoke host models via `ctx.invoke.createModelClient()` or `ctx.invoke.chatCompletion()` (pair with `Model` schema helper).
- `dataset:read`: search team datasets via `ctx.invoke.dataset.search(input)` (pair with `Datasets` schema helper `z.array(z.string()).meta({ format: 'datasetIds' })` to render the dataset selector and receive `string[]` dataset IDs).
- `file-upload:allow`: upload files, for example through `ctx.invoke.uploadFile()`.

Keep `pluginId`, child tool `id`, input field names, and output field names stable for compatibility.

## Tool Sets

Use `defineToolSet()` for one plugin with multiple child tools. Put shared metadata in the top-level `manifest`; put each child tool's `id`, `name`, `description`, optional `icon`, and `handler` in `children`.

```ts
import {
  createToolHandler,
  defineInputSchema,
  defineOutputSchema,
  defineSecretSchema,
  defineToolSet
} from '@fastgpt-plugin/sdk-factory';
import z from 'zod';

const secretSchema = defineSecretSchema({
  apiKey: {
    type: z.string().min(1),
    title: { en: 'API Key', 'zh-CN': 'API 密钥' },
    isSecret: true
  }
});

const searchHandler = createToolHandler({
  inputSchema: defineInputSchema({
    query: {
      type: z.string(),
      title: { en: 'Query', 'zh-CN': '查询' },
      isToolParam: true
    }
  }),
  outputSchema: defineOutputSchema({
    items: {
      type: z.array(z.string()),
      title: { en: 'Items', 'zh-CN': '项目' }
    }
  }),
  secretSchema,
  handler: async (input) => ({ items: [input.query] })
});

export default defineToolSet({
  secretSchema,
  manifest: {
    pluginId: 'text-tools',
    version: '1.0.0',
    name: {
      en: 'Text Tools',
      'zh-CN': '文本工具集'
    },
    description: {
      en: 'Search and summarize text',
      'zh-CN': '搜索和总结文本'
    }
  },
  children: [
    {
      id: 'search',
      name: {
        en: 'Search',
        'zh-CN': '搜索'
      },
      description: {
        en: 'Search text',
        'zh-CN': '搜索文本'
      },
      handler: searchHandler
    }
  ]
});
```

## Host Invocation

Use `ctx.invoke` for host capabilities. Always declare the matching `manifest.permission` item before using a host capability:

- `ctx.invoke.uploadFile()` (requires `file-upload:allow`) and `ctx.invoke.userInfo()` (requires `userInfo:read`) return a `Result` tuple shaped as `[result, err]`; check `err` before using `result`, and throw or return the original `err` so host-side error details are preserved.
- `ctx.invoke.createModelClient()` (requires `model:invoke`) returns a standard official `OpenAI` SDK client proxied through the host runtime channel.
  - Only `chat.completions` (`POST /chat/completions`, streaming and non-streaming) is supported.
  - Pass the FastGPT `modelId` received from a `Model` (`format: 'modelId'`) input field as `model`; never hardcode or pass raw upstream model names.
  - Billing and `usageId` attribution are handled transparently by FastGPT; handlers never receive `usageId` or manage billing.
  - Streaming responses can be forwarded to users with `ctx.streamResponse({ type: 'answer' | 'fastAnswer', content })`.

```ts
import {
  createToolHandler,
  defineInputSchema,
  defineOutputSchema,
  defineTool,
  Model
} from '@fastgpt-plugin/sdk-factory';
import z from 'zod';

const modelHandler = createToolHandler({
  inputSchema: defineInputSchema({
    model: {
      type: Model,
      title: { en: 'Model', 'zh-CN': '模型' },
      isToolParam: false
    },
    prompt: {
      type: z.string().min(1),
      title: { en: 'Prompt', 'zh-CN': '提示词' },
      isToolParam: true
    }
  }),
  outputSchema: defineOutputSchema({
    answer: {
      type: z.string(),
      title: { en: 'Answer', 'zh-CN': '回答' }
    }
  }),
  handler: async (input, ctx) => {
    const ai = ctx.invoke.createModelClient();
    const stream = await ai.chat.completions.create({
      model: input.model,
      messages: [{ role: 'user', content: input.prompt }],
      stream: true
    });

    let answer = '';
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content ?? '';
      if (delta) {
        answer += delta;
        ctx.streamResponse({ type: 'answer', content: delta });
      }
    }

    return { answer };
  }
});

export default defineTool({
  manifest: {
    pluginId: 'model-helper',
    version: '1.0.0',
    name: { en: 'Model Helper', 'zh-CN': '模型助手' },
    description: { en: 'Run a FastGPT chat model', 'zh-CN': '调用 FastGPT 对话模型' },
    permission: ['model:invoke']
  },
  handler: modelHandler
});
```

File upload example:

```ts
const uploadHandler = createToolHandler({
  inputSchema: defineInputSchema({
    content: {
      type: z.string(),
      title: { en: 'Content', 'zh-CN': '内容' },
      isToolParam: true
    }
  }),
  outputSchema: defineOutputSchema({
    accessURL: {
      type: z.string(),
      title: { en: 'Access URL', 'zh-CN': '访问地址' }
    },
    fileName: {
      type: z.string(),
      title: { en: 'File Name', 'zh-CN': '文件名' }
    },
    size: {
      type: z.number(),
      title: { en: 'Size', 'zh-CN': '大小' }
    }
  }),
  handler: async (input, { invoke }) => {
    const [result, err] = await invoke.uploadFile({
      fileName: 'result.txt',
      contentType: 'text/plain',
      file: Buffer.from(input.content, 'utf-8')
    });

    if (err) {
      throw err;
    }
    if (!result) {
      throw new Error('Failed to upload file');
    }

    return {
      accessURL: result.accessURL,
      fileName: result.fileName,
      size: result.size
    };
  }
});
```

## Local Development

- In external plugins, import from `@fastgpt-plugin/sdk-factory`.
- Inside this monorepo package tests or fixtures, imports may point at `sdk/factory/src` or `../../src/index` when matching existing local patterns.
- Build the SDK with `pnpm --filter @fastgpt-plugin/sdk-factory build`.
- When changing SDK behavior, check `sdk/factory/src/index.ts`, `sdk/factory/src/tool-factory.ts`, `sdk/factory/src/invoke.client.ts`, and fixtures under `sdk/factory/test/fixtures/`.
