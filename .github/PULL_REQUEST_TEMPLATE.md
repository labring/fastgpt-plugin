> [!IMPORTANT]
> **Model Presets Policy / 模型预设贡献规范**
>
> Built-in model presets and providers under `packages/infrastructure/src/static-data/models/**` are maintained exclusively by the FastGPT team (and will transition to officially maintained `.pkg` packages). We **do not accept** community PRs adding or modifying model presets/providers.
> - Custom or OpenAI-compatible models can be configured directly in the FastGPT console.
> - For official third-party model provider partnership/onboarding, contact `cloud-native-yang@sealos.io`.
>
> `packages/infrastructure/src/static-data/models/**` 下的内置模型预设与供应商由 FastGPT 官方团队统一维护（后续也将演进为官方维护的 `.pkg` 插件包），**暂不接受**社区提交新增或修改模型预设/供应商的 PR。
> - 如需接入自定义或 OpenAI 兼容模型，可直接在 FastGPT 管理后台配置使用；
> - 第三方模型供应商如需申请官方合作上架，请联系 `cloud-native-yang@sealos.io`。

## Summary / 变更摘要

<!-- Briefly describe what this PR changes and why. / 简述本次 PR 的改动内容与原因。 -->

## Changes / 主要改动

-

## Checklist / 提交前检查

- [ ] This PR does not add or modify files under `packages/infrastructure/src/static-data/models/` (unless authored by an official maintainer). / 本 PR 未新增或修改 `packages/infrastructure/src/static-data/models/` 下的文件（官方维护者除外）。
- [ ] Commit messages and PR title follow Conventional Commits. / 提交信息与 PR 标题符合 Conventional Commits 规范。
- [ ] Relevant tests, typecheck, and lint checks pass locally (`pnpm test`, `pnpm typecheck`, `pnpm exec eslint <changed-files>`). / 本地已通过相关测试、类型检查与 Lint。
