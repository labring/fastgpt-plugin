---
name: cli-usage
description: 使用 FastGPT plugin CLI 时启用，适用于创建插件项目（tool / tool-suite / moderation）、本地调试（debug）、远程联调（dev）、构建 dist 产物、校验构建输出、打包 .pkg 文件，以及指导用户选择对应命令和参数。
---

# FastGPT CLI 使用技能

在需要使用 FastGPT plugin CLI 完成插件创建、调试、构建、检查或打包时使用这个技能。

## 适用场景

- 想创建一个新的 FastGPT 插件项目（`tool`、`tool-suite`、`moderation`）
- 想在本地模拟运行或调试插件（`debug`）
- 想把本地插件接入 FastGPT 测试环境远程联调（`dev`）
- 想把插件源码构建成 `dist` 产物（`build`）
- 想检查 `dist` 下的构建结果是否符合约定（`check`）
- 想把构建产物打成 `.pkg`（`pack`）
- 不确定该用 `create`、`debug`、`dev`、`build`、`check` 还是 `pack`

## 常用命令

推荐两种调用方式：

```bash
npx @fastgpt-plugin/cli <command>
```

在已安装 `@fastgpt-plugin/cli` 脚本的仓库中也可以用：

```bash
pnpm fastgpt-plugin <command>
```

（若使用 pnpm 且不在已安装该包的仓库内，也可用 `pnpx @fastgpt-plugin/cli <command>`。）

### 1. 创建插件项目

创建单工具：

```bash
npx @fastgpt-plugin/cli create my-tool --type tool
```

创建工具集：

```bash
npx @fastgpt-plugin/cli create my-suite --type tool-suite
```

创建内容审查插件：

```bash
npx @fastgpt-plugin/cli create my-moderation --type moderation
```

常用参数：

- `-t, --type <type>`: 插件类型，`tool`、`tool-suite` 或 `moderation`
- `--cwd <path>`: 指定项目创建目录
- `-d, --description <desc>`: 指定插件描述
- `--dependency-mode <mode>`: 依赖版本模式，`semver`（默认，适合独立/自用/社区插件）或 `catalog`（适合定义了 catalog 的 pnpm workspace 仓库，如官方插件仓库）

说明：

- `tool` 会生成单工具模板
- `tool-suite` 会生成工具集模板
- `moderation` 会生成内容审查模板（可开箱运行关键词审查）

### 2. 本地调试（`debug`）

查看插件元信息、schema 与可调试工具列表：

```bash
npx @fastgpt-plugin/cli debug .
```

立即执行一次单工具或 `moderation` 插件调试：

```bash
npx @fastgpt-plugin/cli debug . --run --input '{"query":"hello"}' --secrets '{"apiKey":"test"}'
npx @fastgpt-plugin/cli debug . --run --input '{"content":"hello world"}'
```

调试工具集中的某个子工具：

```bash
npx @fastgpt-plugin/cli debug . --run --tool <childId> --input '{"query":"hello"}'
```

常用参数：

- `-t, --tool <childId>`: 工具集子工具 ID
- `--run`: 立即执行一次调试
- `-i, --input <json>` / `--input-file <path>`: 输入 JSON 字符串或文件路径（二选一）
- `--secrets <json>` / `--secrets-file <path>`: secrets JSON 字符串或文件路径（二选一）
- `--system-var <json>` / `--system-var-file <path>`: `systemVar` JSON 字符串或文件路径（二选一）
- `--upload-dir <path>`: 虚拟 `uploadFile` 的输出目录（默认 `<entry>/.fastgpt-plugin-debug/uploads`）
- `--lang <locale>`: 本地化调试输出语言，`en`、`zh-CN` 或 `zh-Hant`

说明：

- `debug` 一次只支持单个插件目录；多插件远程调试请使用 `dev`。
- `moderation` 插件执行后会额外打印可读的裁决摘要（`verdict`、`hitCount`、`keywords`、`hits`）。
- `debug --connect` 为旧版兼容入口，远程联调请改用 `dev`。

### 3. FastGPT 远程联调（`dev`）

将本地插件挂载到 FastGPT 测试环境的调试通道（适合验证 `model:invoke` 等真实宿主能力）：

```bash
npx @fastgpt-plugin/cli dev
npx @fastgpt-plugin/cli dev ./plugins/toolA ./plugins/toolB --watch
```

非交互模式（适合脚本和 Agent）：

```bash
npx @fastgpt-plugin/cli dev --no-interactive --connect "<debug-connect-url-or-key>"
```

常用参数：

- `--connect <keyOrUrl>`: FastGPT debug connection key 或 connect link
- `--watch`: 监听插件文件变化并自动重载远程调试会话
- `--reconnect` / `--no-reconnect`: 是否断线后自动重连（默认开启）
- `--reconnect-interval-ms <ms>`: 重连间隔
- `--upload-dir <path>`: 虚拟 `uploadFile` 的输出目录
- `--no-interactive`: 使用纯文本状态输出

### 4. 构建插件

```bash
npx @fastgpt-plugin/cli build --entry ./path/to/plugin --output ./dist
```

常用参数：

- `-e, --entry <path>`: 插件源码根目录（默认当前目录）
- `-o, --output <path>`: 构建输出目录（默认 `./dist`）
- `-m, --minify`: 是否压缩
- `-f, --format esm|cjs`: 输出格式（默认 `esm`）

适用时机：

- 想先拿到 `dist/index.js`、`dist/manifest.json` 等产物
- `pack` 前先单独确认构建结果

### 5. 检查构建输出

```bash
npx @fastgpt-plugin/cli check --entry ./path/to/plugin --output ./dist
```

常用参数：

- `-e, --entry <path>`: 插件源码根目录（默认当前目录）
- `-o, --output <path>`: 构建输出目录（相对 `--entry`，默认 `./dist`）

它会检查构建产物是否包含并满足约定：

- `index.js` 存在
- `manifest.json` 存在且按 `type`（`tool` 或 `moderation`）通过对应 Schema 校验
- logo 与资源引用有效

适用时机：

- 打包前做一次快速校验
- CI 中校验插件产物格式

### 6. 打包为 .pkg

```bash
npx @fastgpt-plugin/cli pack --entry ./path/to/plugin --dist ./dist --output ./out
```

常用参数：

- `-e, --entry <path>`: 插件源码根目录（默认当前目录）
- `-d, --dist <path>`: 构建产物目录（相对 `--entry`，默认 `./dist`）
- `-o, --output <path>`: `.pkg` 输出目录（默认与 `--entry` 相同）
- `-n, --name <name>`: 包名，默认取入口目录名

说明：

- `pack` 会先执行构建（`format: 'esm'`，`minify: false`），再把构建产物打成 `.pkg`
- `.pkg` 里按约定包含 `index.js`、`manifest.json`、logo、可选的 `README.md` 及其多语言变体（`README.en.md`、`README.zh-CN.md`、`README.zh-Hant.md`）和 `assets/**`

### 7. README 多语言规范

插件项目可在根目录下提供多语言说明文档。构建 (`build`) 与打包 (`pack`) 会自动校验、收集并打入所有合法的变体：

- `README.md`：默认 / 兼容旧版本文档
- `README.en.md`：英文说明
- `README.zh-CN.md`：简体中文说明
- `README.zh-Hant.md`：繁体中文说明

规范与要求：

- **命名规范**：文件名严格区分大小写，且仅支持以上标准文件名。不支持的语言代码或非规范命名（如 `README.fr.md`、`README.zh-cn.md`）会在构建与打包时报错拦截。
- **排他性**：每种语言变体最多提供一个文件，不可重复定义同一语言。
- **兼容性**：仅有 `README.md` 的旧项目完全兼容；没有任何 README 时，`check` 命令会输出警告。
- **展示与回退**：服务端会将各语言版本分别托管至 `readmeUrls`，展示端通常优先按当前用户语言展示，缺失时依次回退到简体中文、英文，最终回退到 `readmeUrl`（默认 `README.md`）。

## 选择建议

- 只想生成项目骨架：用 `create`
- 想在本地模拟运行并检查 schema / 返回值：用 `debug`
- 想连 FastGPT 测试环境验证真实宿主调用：用 `dev`
- 已有源码，想得到构建产物：用 `build`
- 已有 `dist`，想校验格式：用 `check`
- 想直接得到最终 `.pkg`：用 `pack`

## 排查建议

- 命令无法执行：确认已安装 Node.js 和 pnpm，或直接使用 `npx @fastgpt-plugin/cli`
- 参数不确定：先运行 `npx @fastgpt-plugin/cli <command> --help`
- 构建失败：检查插件入口目录是否包含 `index.ts` 与完整源码，以及依赖是否已安装
- 打包失败：先运行 `build` 和 `check`，确认 `dist` 产物（含 `index.js` 和 `manifest.json`）符合约定

## 验证

```bash
npx @fastgpt-plugin/cli --help
```

如果项目中已经配置了 `pnpm fastgpt-plugin`：

```bash
pnpm fastgpt-plugin --help
```
