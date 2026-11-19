# FastGPT Plugin SDK Factory

Language: [简体中文](./README.md) | [English](./README.en.md)

TypeScript SDK for building FastGPT Tool Plugins. It wraps plugin metadata, input/output validation, secret configuration, runtime communication, and streaming responses behind a small API surface so tool authors can focus on business logic.

## Installation

```bash
pnpm add @fastgpt-plugin/sdk-factory zod
```

When developing inside this monorepo, use the workspace dependency directly.

## Quick Start

The plugin entry file must default-export the instance returned by `defineTool()` or `defineToolSet()`.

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
  handler: async (input) => {
    return {
      result: input.text.toUpperCase()
    };
  }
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

## API

### `createToolHandler(definition)`

Defines a tool handler and infers `input`, `output`, and `secrets` types from Zod schemas.

```ts
const handler = createToolHandler({
  inputSchema: defineInputSchema({
    query: {
      type: z.string(),
      title: { en: 'Query', 'zh-CN': '查询' },
      isToolParam: true
    }
  }),
  outputSchema: defineOutputSchema({
    answer: {
      type: z.string(),
      title: { en: 'Answer', 'zh-CN': '答案' }
    }
  }),
  secretSchema: defineSecretSchema({
    apiKey: {
      type: z.string().min(1),
      title: { en: 'API Key', 'zh-CN': 'API 密钥' },
      isSecret: true
    }
  }),
  handler: async (input, ctx) => ({
    answer: `Result for ${input.query} with ${ctx.secrets?.apiKey}`
  })
});
```

The handler context includes:

| Field | Description |
| --- | --- |
| `systemVar` | System variables injected by FastGPT. |
| `secrets` | Secret values validated by `secretSchema`. |
| `invoke` | Client for invoking host capabilities, including file upload (`uploadFile`), reverse model invocation (`createModelClient`), and user info (`userInfo`). |
| `streamResponse` | Sends streaming tool answers. |

### `defineInputSchema(fields)`, `defineOutputSchema(fields)`, and `defineSecretSchema(fields)`

These helpers accept field descriptors and return ordinary Zod objects; `type` is a Zod schema instance. Every field `title` requires `en` and `'zh-CN'`, with optional `'zh-Hant'`. Optional `description` is localized field text and the only description source. Input fields may also set optional boolean `isToolParam` (including `false`); output fields do not support it. Secret fields require boolean `isSecret` (set to `true` for values that need encrypted storage); they do not support `isToolParam`. On legacy input-schema fields, `toolDescription` is used only to infer `isToolParam: true` when `isToolParam` is absent; an explicit value takes precedence. It does not override `description`, and FastGPT does not use it as display text.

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
```

The helpers add English plain `title` and, when provided, `description` strings with complete `'x-i18n'` values. They preserve other existing `.meta()` metadata and return schema copies without mutating source schemas. Their results are ordinary Zod object schemas that work directly with `createToolHandler`. Zod's default object behavior still strips unknown keys; call `.strict()` on the returned object when strict validation is desired. Direct `.meta()` remains available for secrets and advanced metadata.

### `defineTool(options)`

Defines a single-tool plugin. `manifest` describes the plugin metadata, and `handler` contains the execution logic.

```ts
export default defineTool({
  manifest,
  handler
});
```

### `defineToolSet(options)`

Defines a tool set with multiple child tools. All child tools share the top-level `manifest`; each child tool has its own `id`, name, description, and handler.


```ts
import {
  createToolHandler,
  defineInputSchema,
  defineOutputSchema,
  defineToolSet
} from '@fastgpt-plugin/sdk-factory';
import z from 'zod';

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
  handler: async (input) => ({ items: [input.query] })
});

const summaryHandler = createToolHandler({
  inputSchema: defineInputSchema({
    content: {
      type: z.string(),
      title: { en: 'Content', 'zh-CN': '内容' },
      isToolParam: true
    }
  }),
  outputSchema: defineOutputSchema({
    summary: {
      type: z.string(),
      title: { en: 'Summary', 'zh-CN': '摘要' }
    }
  }),
  handler: async (input) => ({ summary: input.content.slice(0, 100) })
});

export default defineToolSet({
  manifest: {
    pluginId: 'text-tools',
    version: '1.0.0',
    name: { en: 'Text Tools', 'zh-CN': '文本工具集' },
    description: {
      en: 'Search and summarize text',
      'zh-CN': '搜索和总结文本'
    }
  },
  children: [
    {
      id: 'search',
      name: { en: 'Search', 'zh-CN': '搜索' },
      description: { en: 'Search text', 'zh-CN': '搜索文本' },
      handler: searchHandler
    },
    {
      id: 'summary',
      name: { en: 'Summary', 'zh-CN': '总结' },
      description: { en: 'Summarize text', 'zh-CN': '总结文本' },
      handler: summaryHandler
    }
  ]
});
```

## Manifest

`manifest` uses bilingual i18n fields. Common fields:

| Field | Required | Description |
| --- | --- | --- |
| `pluginId` | Yes | Unique plugin ID. |
| `version` | Yes | Plugin version. |
| `name` | Yes | Plugin name in `{ en, 'zh-CN' }` format. |
| `description` | Yes | Plugin description in `{ en, 'zh-CN' }` format. |
| `versionDescription` | No | Version description. |
| `author` | No | Author. |
| `repoUrl` | No | Repository URL. |
| `tutorialUrl` | No | Tutorial URL. |
| `tags` | No | Plugin tags. |
| `permission` | No | Plugin permission declarations (such as `file-upload:allow`, `model:invoke`, `userInfo:read`). |
| `icon` | No | Plugin icon; the build pipeline can fill it automatically. |

## Localized Schema Text and Tool Descriptions

Use schema helpers to declare UI copy for input and output fields; they generate a plain-string `title` and, when a `description` is provided, its plain-string value, together with complete `'x-i18n'` objects. Secret fields and advanced metadata can still be declared with Zod `.meta()`. The CLI build preserves the complete `'x-i18n'` object and copies its `'zh-CN'` values into compatible plain-string `title`, `description`, and `placeholder` fields. Fields in older manifests without `'x-i18n'` keep their original values.

```ts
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
  secretSchema: defineSecretSchema({
    apiKey: {
      type: z.string().min(1),
      title: { en: 'API Key', 'zh-CN': 'API 密钥' },
      placeholder: { en: 'Enter an API key', 'zh-CN': '输入 API 密钥' },
      isSecret: true
    }
  }),
  handler: async (input) => ({ answer: `Result for ${input.query}` })
});
```

Plugin and child-tool `description` is the tool-description source; schema-field `description` describes fields. On legacy input-schema fields, `toolDescription` infers `isToolParam: true` only when no explicit `isToolParam` is set, and never overrides `description`. New schemas should set `isToolParam` explicitly; the server retains the legacy field for compatibility, while FastGPT does not use it as display text.

## Secret Configuration

A single tool can declare `secretSchema` in its handler. A tool set can declare a shared `secretSchema` at the top level of `defineToolSet()`.

New input, output, and secret fields should use the schema helpers (`defineInputSchema()`, `defineOutputSchema()`, and `defineSecretSchema()`). Direct `.meta()` remains valid for advanced low-level metadata. Every `secretSchema` field must include `isSecret`; set it to `true` for values that need encrypted storage.

For directly authored `z.object()` schemas or advanced field metadata, the low-level `.meta()` path remains available with `InputSchemaMetaType`, `OutputSchemaMetaType`, and `SecretSchemaMetaType`; use the helpers for ordinary UI copy.

## Host Invocation

Use `ctx.invoke` to call FastGPT host capabilities. Always declare the matching permission in `manifest.permission`:

- `uploadFile()`: Upload a file (requires `file-upload:allow`), returning a `[result, err]` tuple.
- `createModelClient()`: Create a standard official `OpenAI` SDK client proxied through the host channel (requires `model:invoke`), supporting streaming and non-streaming `chat.completions.create()`. Pair it with the exported `Model` schema constant (`z.string().meta({ format: 'modelId' })`, recommended `isToolParam: false`) in `inputSchema`, pass the FastGPT-provided `modelId` as `model`, and let FastGPT handle team authorization and transparent billing.
- `userInfo()`: Read current user info (requires `userInfo:read`), returning a `[result, err]` tuple.

```ts
import {
  createToolHandler,
  defineInputSchema,
  defineOutputSchema,
  defineTool,
  Model
} from '@fastgpt-plugin/sdk-factory';
import z from 'zod';

const summarizeHandler = createToolHandler({
  inputSchema: defineInputSchema({
    model: {
      type: Model,
      title: { en: 'Model', 'zh-CN': '模型' },
      isToolParam: false
    },
    text: {
      type: z.string().min(1),
      title: { en: 'Text', 'zh-CN': '文本' },
      isToolParam: true
    }
  }),
  outputSchema: defineOutputSchema({
    summary: {
      type: z.string(),
      title: { en: 'Summary', 'zh-CN': '摘要' }
    }
  }),
  handler: async (input, ctx) => {
    const ai = ctx.invoke.createModelClient();
    const completion = await ai.chat.completions.create({
      model: input.model,
      messages: [{ role: 'user', content: input.text }]
    });

    return {
      summary: completion.choices[0]?.message?.content ?? ''
    };
  }
});

export default defineTool({
  manifest: {
    pluginId: 'text-summarizer',
    version: '1.0.0',
    name: { en: 'Text Summarizer', 'zh-CN': '文本总结器' },
    description: { en: 'Summarize text with a FastGPT model', 'zh-CN': '使用 FastGPT 模型总结文本' },
    permission: ['model:invoke']
  },
  handler: summarizeHandler
});
```

File upload example:

```ts
const handler = createToolHandler({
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

## Moderation Plugin

`defineModeration()` builds a **content moderation** plugin: it maps a provider's moderation service onto
the FastGPT standard structure. FastGPT decides whether to allow the content; the plugin only emits a
verdict and the per-hit details.

```ts
import { defineModeration, defineModerationManifest } from '@fastgpt-plugin/sdk-factory';
import z from 'zod';

const secretSchema = z.object({
  accessKeyId: z.string().meta({ title: 'AccessKey ID', isSecret: true }),
  accessKeySecret: z.string().meta({ title: 'AccessKey Secret', isSecret: true })
});

export default defineModeration({
  manifest: defineModerationManifest({
    pluginId: 'my-moderation',
    version: '1.0.0',
    name: { en: 'My Moderation', 'zh-CN': 'My Moderation' },
    description: { en: 'Content moderation', 'zh-CN': 'Content moderation' },
    meta: {
      provider: 'baidu'
    }
  }),
  secretSchema,
  provider: {
    name: 'baidu',
    check: async (input, ctx) => {
      try {
        const flags = await callProvider(input.content, ctx.secrets);
        return {
          verdict: flags.verdict, // pass | block | suspected | error
          hits: flags.hits.map((hit) => ({
            label: 'porn',                  // normalised label
            providerLabel: hit.label,       // provider native label
            score: hit.confidence,          // provider native confidence, 0-100
            keywords: hit.words
          }))
        };
      } catch (error) {
        // provider could not decide -> error verdict result, do not throw
        return ctx.moderationError(`upstream failed: ${String(error)}`);
      }
    }
  }
});
```

### `provider.check(input, ctx)`

`ctx` exposes `secrets` (validated against `secretSchema`), `systemVar`, `invoke` (host capabilities) and
`moderationError(message)` (builds a standard error-verdict result).

| Field | Description |
| --- | --- |
| `verdict` | `pass` / `block` / `suspected` / `error`. `suspected` means the provider flags it but is not confident; `error` means the provider could **not** decide. |
| `hits[].label` | Normalised label (`porn` / `politics` / `ad` / `other`, ...). |
| `hits[].providerLabel` | Provider native label, so normalisation loses nothing. |
| `hits[].score` | Provider **native** confidence, 0-100. Omit it when the provider has none; never encode enums or booleans as numbers. |
| `hits[].keywords` | Sensitive words matched for that label. |
| `errorMessage` | Required when `verdict === 'error'`. |

`result.provider` and `result.keywords` (the union of hit keywords) are filled in by the SDK.

**Return an `error` verdict result when the provider cannot decide; never let the exception escape**: an
uncaught error is treated as a framework-level failure (a plugin bug), which is indistinguishable from
"provider temporarily unavailable".

This version supports **synchronous text moderation only**: `input.content` is the text to review, with no
`modality` field. `check` returns `ModerationResult` directly, not a `{ status, result }` envelope. If async
submission or polling is needed later, it will use a separate async interface. Strictness is owned by the
provider (console-side policy id or score thresholds) and passed through `secretSchema`; the framework does
not normalise it.

## Coworkerd Worker builds (experimental)

From a Node.js build process, import `buildWorkerBundle` from `@fastgpt-plugin/sdk-factory/bundler` and pass `entry`, `tenantId`, `workerId`, `versionId`, `compatibilityDate`, `invokeGatewayUrl`, and optional `activate`. Plugin sources keep their normal SDK imports. The builder selects portable tool definitions, injects the Worker shim, bundles dependencies into `worker.mjs`, and returns `{ code, bundle, contentHash }`.

`bundle` is a coworkerd v2 tar, not a marketplace ZIP. Upload with `application/x-tar` and the same activation setting; non-activating uploads contain no routes. The compatibility date must be supported by the target cluster. The server reuses existing CLI `.pkg` files: upload in Coworkerd mode calls `compileWorker` and persists the code; confirm/register calls `packageWorkerBundle` without recompilation. No additional CLI build flag is required. `buildWorkerBundle` remains a convenience composition of both steps. Use `bundledInput: true` with `compileWorker` for uploaded bundles: only the SDK main import may remain external; host file paths and other package imports are rejected.

The initial Web-only profile rejects Node builtins, native `.node` addons (including transitive imports), and remaining external imports. It does not enable `nodejs_compat` or claim those modules are universally unavailable in workerd. Build success is not runtime proof: dynamic globals, executed branches, limits and egress policy still need trial loading and cluster tests. Basic Trial Load and JSON/NDJSON calls have been verified against coworkerd 0.5.2; the new upload lifecycle still requires real Mongo/S3/Coworkerd integration testing. Do not embed secrets in source or build options; inject business credentials per invocation.

The archive layout follows coworkerd's [adapter](https://github.com/coworkerd/coworkerd/blob/ab72cc6bb84cdae46b3ff838803e33408db84f93/cli/adapter.mjs) and [CLI](https://github.com/coworkerd/coworkerd/blob/ab72cc6bb84cdae46b3ff838803e33408db84f93/cli/bin/cowctl.mjs).

## Build

```bash
pnpm --filter @fastgpt-plugin/sdk-factory build
```

After build, the package entry is `dist/index.js` and type declarations are emitted to `dist/index.d.ts`.
