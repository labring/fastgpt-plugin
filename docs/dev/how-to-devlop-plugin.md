# 如何开发 FastGPT 系统插件

语言：[简体中文](./how-to-devlop-plugin.md) | [English](./how-to-devlop-plugin.en.md)

## 引言

本文面向 FastGPT v4.15.0 之后的系统插件开发。新版 FastGPT Plugin 服务把系统工具、模型预设等能力统一抽象为可安装、可更新、可运行隔离的插件包，插件最终以 `.pkg` 文件交付给 FastGPT Plugin 服务。

当前已经稳定支持的插件类型是系统工具插件与内容审查插件：

- 单工具：一个插件只暴露一个工具，使用 `defineTool()` 声明。
- 工具集：一个插件暴露多个相关子工具，使用 `defineToolSet()` 声明。
- 内容审查：一个插件把某个 provider 的内容审核服务映射成 FastGPT 的统一结构，使用 `defineModeration()` 声明。

系统工具插件运行在 FastGPT Plugin 服务提供的运行时中。FastGPT 主服务通过插件服务调用工具，插件代码通过 `@fastgpt-plugin/sdk-factory` 描述输入、输出、密钥配置和执行逻辑。内容审查插件使用同一套运行时与插件包协议，但本文的端到端流程只覆盖系统工具；内容审查插件的开发规范见 `sdk/factory/skills/fastgpt-moderation-development/SKILL.md`。

## 与旧版机制的区别

1. FastGPT 和 FastGPT Plugin 的部署关系保持外置扩展模式，整体仍然是微服务架构。
2. 插件包协议从旧的内置系统工具目录升级为统一 `.pkg` 格式，便于安装、版本管理、热更新和后续扩展其他插件类型。
3. 插件运行时由服务端统一管理，当前默认运行时是 `local-pool`，每个插件版本拥有独立进程池、队列和运行时配置。
4. 插件元信息、输入输出 schema、密钥 schema 和图标资源都会进入构建产物，供 FastGPT 页面、工作流和 Agent 调用使用。

## 仓库分工

FastGPT Plugin 生态主要涉及以下仓库：

1. `fastgpt-plugin`
   本仓库，Monorepo 架构，包含 Plugin Server、SDK、CLI、调试监视器和基础设施代码。

2. `fastgpt-official-plugins`
   官方系统插件仓库，收录由 FastGPT 官方维护或审核通过的插件。官方插件需要经过更严格的代码、功能、安全和上架测试。

3. `fastgpt-community-plugins`
   社区插件仓库，用于承载社区提交的第三方插件。社区插件上架 Marketplace 时会保留来源和风险提示。

4. `fastgpt-business-plugins`
   私有插件仓库，用于闭源插件、客户定制插件和商业交付插件。

本仓库只提供开发、构建、检查、打包和服务端运行能力。具体插件源码通常放在 official、community 或 business 插件仓库中。

## 插件市场与使用边界

FastGPT Marketplace 是插件分发渠道，用于集中展示和分发官方及社区插件。当前边界如下：

- Marketplace 是 SaaS 分发服务，不提供私有化部署版本。
- 社区插件需要先提交到 Community Plugins 仓库，经基础审核后再进入 Marketplace。
- 云服务版本 FastGPT 暂未支持用户直接上传自定义插件。
- 第三方自定义插件目前主要通过自部署或商业版的管理员上传方式使用。

## 开发前信息收集

开始编码前先明确这些信息：

| 信息 | 说明 |
| --- | --- |
| 插件类型 | `tool`、`tool-suite` 或 `moderation`。 |
| 插件 ID | `pluginId`，全局稳定唯一，发布后保持不变。 |
| 子工具 ID | 仅工具集需要，`children[].id` 发布后保持不变。 |
| 中英文名称 | `name.en` 和 `name.zh-CN`。 |
| 中英文描述 | `description.en` 和 `description.zh-CN`。 |
| 输入 | 每个字段的类型、约束、默认值、UI 标题和说明。 |
| 输出 | 每个字段的类型、含义和下游使用方式。 |
| 密钥 | API Key、Base URL、账号密码等，通过 `secretSchema` 描述。 |
| 外部 API | 请求方式、鉴权方式、超时、限流、错误响应和测试账号。 |
| 文件能力 | 是否需要上传文件，上传时使用 `ctx.invoke.uploadFile()` 并声明 `file-upload:allow` 权限。 |
| 模型调用 | 是否需要反向调用 FastGPT 平台模型；需要时用 `Model` 声明单个模型入参、声明 `model:invoke` 权限，并通过 `ctx.invoke.createModelClient()` 调用。 |
| 流式输出 | 是否需要向用户展示中间进度，流式输出使用 `ctx.streamResponse()`。 |
| 测试样例 | 至少包含成功路径、参数错误、鉴权失败和上游失败。 |

缺失信息可以使用合理默认值继续推进时，应在提交说明中记录假设；影响插件 ID、鉴权方式、计费或上架安全性的缺失信息需要先确认。

## 使用 Agent 开发

使用 Claude Code、Codex 或其他 Agent 工具时，可直接复制下面的提示词：

```plaintext
请根据以下 FastGPT 官方插件开发 Skill 开发插件：

https://raw.githubusercontent.com/labring/fastgpt-official-plugins/refs/heads/main/.agents/skills/develop-fastgpt-plugin/SKILL.md

执行要求：

1. 先读取并理解该 Skill 的完整内容，后续开发流程以该 Skill 为准。
2. 在开始编码前，收集插件名称、插件类型、中文/英文名称与描述、输入输出、密钥、外部 API、预期行为、错误处理和测试样例。
3. 如需求缺失，最多提出 3 个关键问题；如果可以合理默认，说明假设后继续推进。
4. 使用 `@fastgpt-plugin/cli` 创建插件骨架，并优先遵循仓库内已有插件的结构、命名、测试和构建方式。
5. 实现完成后运行必要验证，包括测试、构建、插件检查和打包；无法验证的项目需要说明原因。
6. 最终输出变更文件、验证结果、剩余假设和需要人工确认的外部 API 行为。
```

在本仓库内开发或维护 SDK/CLI 时，也可以参考本地 Skill：

- `sdk/factory/skills/fastgpt-plugin-development/SKILL.md`
- `sdk/factory/skills/fastgpt-system-tool-development/SKILL.md`
- `sdk/factory/skills/fastgpt-sdk-factory/SKILL.md`

## 手动开发流程

### 1. 准备环境

推荐环境：

- Node.js 版本满足目标插件仓库要求。
- `pnpm`，本仓库使用 `pnpm@10.33.2`。
- Git。
- GitHub CLI `gh`，用于 fork、创建仓库和提交 PR。

开发社区插件时，先 fork 并 clone 社区仓库：

```bash
gh repo fork labring/fastgpt-community-plugins --clone
cd fastgpt-community-plugins
pnpm install
```

在本仓库调试 CLI 或 SDK 时，先安装依赖并构建 CLI/SDK：

```bash
pnpm install
pnpm build:sdk-factory
pnpm build:cli
```

### 2. 创建插件骨架

单工具插件：

```bash
pnpx @fastgpt-plugin/cli create my-tool --type tool --cwd packages/tools
```

工具集插件：

```bash
pnpx @fastgpt-plugin/cli create my-tool-suite --type tool-suite --cwd packages/tools
```

也可以进入目标目录后交互式创建：

```bash
pnpx @fastgpt-plugin/cli create
```

CLI 会创建插件目录，并生成常见文件：

| 文件 | 作用 |
| --- | --- |
| `index.ts` | 插件入口，默认导出 `defineTool()`、`defineToolSet()` 或 `defineModeration()`。 |
| `package.json` | 插件依赖和 `build`、`build:dev`、`pack`、`test` 脚本。 |
| `tsconfig.json` | TypeScript 配置。 |
| `vitest.config.ts` | 测试配置。 |
| `README.md` | 插件说明。 |
| `logo.svg` | 插件主图标。 |

### 3. 实现插件

系统工具入口必须默认导出 SDK factory 实例：

```ts
import {
  createToolHandler,
  defineInputSchema,
  defineOutputSchema,
  defineSecretSchema,
  defineTool
} from '@fastgpt-plugin/sdk-factory';
import z from 'zod';

const secretSchema = defineSecretSchema({
  apiKey: {
    type: z.string().min(1),
    title: { en: 'API Key', 'zh-CN': 'API 密钥' },
    isSecret: true
  }
});

const handler = createToolHandler({
  inputSchema: defineInputSchema({
    query: {
      type: z.string().min(1),
      title: { en: 'Query', 'zh-CN': '查询' },
      description: { en: 'Search keyword', 'zh-CN': '搜索关键词' },
      isToolParam: true
    }
  }),
  outputSchema: defineOutputSchema({
    result: {
      type: z.string(),
      title: { en: 'Result', 'zh-CN': '结果' }
    }
  }),
  secretSchema,
  handler: async (input, ctx) => {
    return {
      result: input.query
    };
  }
});

export default defineTool({
  manifest: {
    pluginId: 'example-search',
    version: '1.0.0',
    name: {
      en: 'Example Search',
      'zh-CN': '示例搜索'
    },
    description: {
      en: 'Search example data',
      'zh-CN': '搜索示例数据'
    },
    versionDescription: {
      en: 'Initial version',
      'zh-CN': '初始版本'
    }
  },
  handler
});
```

`defineInputSchema()`、`defineOutputSchema()` 和 `defineSecretSchema()` 接收字段描述对象，并返回普通 Zod object，可直接传给 `createToolHandler()`。每个字段的 `type` 是 Zod schema 实例，`title` 必须提供 `en`、`zh-CN`，可选提供 `zh-Hant`；`description` 是可选的本地化 UI 与工具说明。输入字段还可设置可选 boolean `isToolParam`（包括 `false`）。密钥字段必须设置 boolean `isSecret`（加密存储标记为 `true`），不支持 `isToolParam`。旧输入 Schema 字段上的 `toolDescription` 仅在未显式设置 `isToolParam` 时用于推导为 `true`，显式值优先；它不会覆盖 `description`，FastGPT 也不会将其作为文案使用。helper 生成英文普通 `title` / `description` 与完整 `x-i18n`，并保留 schema 上其他 `.meta()` metadata；不会修改原 schema。`createToolHandler()` 仍使用普通 Zod object，默认会剥离未知键，需要严格校验时可自行调用 `.strict()`。

字段可以嵌套组合，也可以作为数组元素：

```ts
const outputSchema = defineOutputSchema({
  labels: {
    type: z.array(defineOutputSchema({
      label: {
        type: z.string(),
        title: { en: 'Label', 'zh-CN': '标签' }
      }
    })),
    title: { en: 'Labels', 'zh-CN': '标签列表' }
  }
});
```

核心规则：

- 输入、输出和密钥字段优先分别使用 `defineInputSchema()`、`defineOutputSchema()` 和 `defineSecretSchema()`，其字段 `type` 为 Zod schema，`title` 必填且包含 `en` 与 `zh-CN`；可选 `description` 为本地化 UI 与工具说明。输入支持可选 boolean `isToolParam`；密钥字段必须包含 boolean `isSecret`。
- 高级 metadata 可直接通过 Zod `.meta()` 设置；手写 `z.object()` 密钥时使用 `SecretSchemaMetaType`。
- 外部 API 错误需要转成可定位的错误信息，同时避免输出密钥、令牌和完整敏感响应。
- 需要调用宿主文件上传能力时，使用 `ctx.invoke.uploadFile()` 并在 `manifest.permission` 中声明 `file-upload:allow`，优先保留返回的 `err`。
- 需要反向调用 FastGPT 平台模型时，在 `manifest.permission` 中声明 `model:invoke`，在 `inputSchema` 中使用 SDK 导出的 `Model`（`format: 'modelId'`）声明单个模型入参（建议设置 `isToolParam: false`），并通过 `ctx.invoke.createModelClient()` 创建标准官方 `OpenAI` SDK 客户端调用 `chat.completions.create()`（`model` 传入 `input.model`，由平台自动鉴权与透明计费）。
- 需要向用户展示进度时，使用 `ctx.streamResponse()`。

工具集使用 `defineToolSet()`，把共用信息放在顶层 `manifest` 和 `secretSchema`，每个子工具在 `children` 中声明独立 `id`、名称、描述和 handler。

### 4. 图标规范

CLI 构建时会扫描插件根目录中的图标并写入构建后的 `manifest.json`。

| 场景 | 文件名 |
| --- | --- |
| 主插件图标 | `logo.svg`、`logo.png`、`logo.jpg`、`logo.jpeg`、`logo.webp` 或 `logo.gif` |
| 工具集子工具图标 | `<childId>.logo.svg`、`<childId>.logo.png` 等 |

注意事项：

- 图标文件放在插件根目录。
- 子工具图标的 `<childId>` 与 `children[].id` 完全一致。
- 同一个图标只保留一个扩展名，避免扫描结果不明确。
- 子工具没有独立图标时，默认复用主插件图标。
- 构建后检查 `dist/manifest.json` 中的 `icon` 字段。

### 5. 本地调试

先进入插件目录安装依赖：

```bash
cd packages/tools/my-tool
pnpm install
```

查看插件和可调试工具信息：

```bash
pnpx @fastgpt-plugin/cli debug .
```

执行一次单工具调试：

```bash
pnpx @fastgpt-plugin/cli debug . --run --input '{"query":"hello"}' --secrets '{"apiKey":"test"}'
```

执行工具集中的某个子工具：

```bash
pnpx @fastgpt-plugin/cli debug . --run --tool search --input '{"query":"hello"}' --secrets '{"apiKey":"test"}'
```

输入、密钥和系统变量较大时，使用文件传入：

```bash
pnpx @fastgpt-plugin/cli debug . --run --input-file input.json --secrets-file secrets.json --system-var-file system-var.json
```

本地 debug 的边界：

- `ctx.invoke.uploadFile()` 使用本地虚拟实现，默认输出到 `.fastgpt-plugin-debug/uploads`。
- `ctx.invoke.createModelClient()` 等依赖 FastGPT 平台鉴权与计费的宿主能力不在本地模拟环境提供虚拟实现；验证模型反向调用时，请使用 `pnpx @fastgpt-plugin/cli@0.2.2-beta.1 dev` 远程联调连接支持 `model:invoke` 的 FastGPT 测试环境（无 `usageId` 的纯调试调用不产生账单，验证计费需走带用量记录的工作流/对话路径或安装插件后测试）。
- 本地 debug 不模拟生产子进程池、真实 Node.js IPC、网络环境、服务端超时和队列调度。
- 反向调用宿主能力只适合验证插件侧调用参数和错误处理。
- 上架官方插件前仍需在测试环境中手动安装插件并完成端到端测试。

### 6. 构建、检查和打包

插件目录中通常可以直接运行：

```bash
pnpm run test
pnpm run build
pnpx @fastgpt-plugin/cli check --entry . --output ./dist
pnpm run pack
```

也可以显式传入目录：

```bash
pnpx @fastgpt-plugin/cli build --entry packages/tools/my-tool --output packages/tools/my-tool/dist --minify
pnpx @fastgpt-plugin/cli check --entry packages/tools/my-tool --output packages/tools/my-tool/dist
pnpx @fastgpt-plugin/cli pack --entry packages/tools/my-tool --dist ./dist --output packages/tools/my-tool/out
```

构建产物应包含：

- `dist/index.js`
- `dist/manifest.json`
- 图标文件
- 可选的 `README.md`
- 可选的 `assets/**`

打包后会生成 `.pkg` 文件。上传、安装和上架都应使用该 `.pkg` 文件。

### 7. 验证清单

提交前至少确认：

- `index.ts` 默认导出正确。
- `manifest.pluginId`、`manifest.version`、中英文名称和描述完整。
- 工具集的 `children[].id` 稳定且没有重复。
- `inputSchema` 覆盖所有用户输入，并有必要的类型和范围约束。
- `outputSchema` 与 handler 返回值一致。
- `secretSchema` 覆盖全部密钥配置，敏感字段设置 `isSecret: true`。
- `manifest.permission` 按最小权限声明：上传文件声明 `file-upload:allow`，模型反向调用声明 `model:invoke` 并使用 `Model`（`format: 'modelId'`）定义模型入参。
- 外部 API 的成功、失败、空响应、超时和鉴权失败都有处理。
- 错误信息可定位问题，并且不会泄露密钥或敏感响应。
- `pnpm run test` 通过，或明确说明无法测试的原因。
- `build`、`check`、`pack` 通过。
- `dist/manifest.json` 中图标和 schema 符合预期。
- `.pkg` 能在测试环境中安装并完成真实调用。

## 发布流程

### 社区插件

社区仓库的 `packages/` 下通常引用第三方插件仓库。开发完成后，在插件目录创建并推送独立 GitHub 仓库：

```bash
cd packages/tools/my-tool
git init
git add .
git commit -m "feat: add my-tool plugin"
gh repo create --public --source=. --remote=origin --push
```

然后回到 `fastgpt-community-plugins` 仓库，提交 submodule 或引用更新，并向 `labring/fastgpt-community-plugins` 提 PR。

### 官方插件

官方插件需要完成：

1. 代码 review。
2. 构建、检查、测试和打包。
3. 在测试环境手动安装 `.pkg`。
4. 完整功能测试，包括外部 API、密钥配置、错误路径和并发调用。
5. 上架前安全检查，重点关注 SSRF、密钥泄露、任意文件访问、命令执行和依赖风险。

### 商业插件

商业插件发布到私有仓库，按客户交付流程管理版本、密钥、安装包和验收记录。对外部 API、客户私有地址和账号密钥的处理需要单独记录安全边界。

## 常见问题

### `tool` 和 `tool-suite` 如何选择？

单一能力使用 `tool`。多个共享鉴权、共享上游 API、业务上强相关的能力使用 `tool-suite`，例如搜索、详情、创建任务放在同一个插件中。

### 内容审查插件怎么写？

使用 `defineModeration()` 声明，开发规范见 `sdk/factory/skills/fastgpt-moderation-development/SKILL.md`。三点容易踩坑：provider 无法判定时要返回 `error` 档结果而不是抛异常；逐项命中放在 `hits`，顶层 `verdict` 才是唯一权威裁决；严格度由 provider 自己的配置项表达，框架不做归一化。本版本仅提供同步文本审查，`check` 直接返回 `ModerationResult`。

### 插件版本如何管理？

`manifest.version` 使用语义化版本。修复兼容性问题升级 patch，新增兼容功能升级 minor，修改输入输出字段、子工具 ID 或用户配置方式时升级 major，并提前评估已有工作流兼容性。

### 可以把 API Key 写在代码或环境变量里吗？

插件应通过 `secretSchema` 声明密钥，并通过 `ctx.secrets` 读取。代码仓库、测试快照、错误日志和 README 中都不应出现真实密钥。

### 本地 debug 通过后还需要测试环境验证吗？

需要。本地 debug 用于快速验证插件逻辑和 schema，测试环境验证用于确认真实安装、运行时、宿主反向调用、网络和权限行为。

### 文件名为什么是 `how-to-devlop-plugin.md`？

当前文件名保留历史拼写，避免破坏已有链接。后续可以在统一更新文档引用时迁移到 `how-to-develop-plugin.md`，并保留跳转或兼容入口。

## 参考

- [FastGPT 插件系统设计文档](./design.zh.md)
- [FastGPT Plugin 架构文档](./architecture.zh.md)
- [FastGPT Plugin SDK Factory](../../sdk/factory/README.md)
- [系统工具开发 Skill](../../sdk/factory/skills/fastgpt-system-tool-development/SKILL.md)
- [local-pool 运行时设计](./process-pool-design.zh.md)
