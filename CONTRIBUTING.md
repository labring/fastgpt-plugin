# Contributing to FastGPT-plugin / 贡献指南

[English](#english) | [简体中文](#简体中文)

---

## English

Thank you for your interest in contributing to `labring/fastgpt-plugin`! We welcome community contributions to:

- Plugin runtime, server, CLI, and SDKs (`apps/`, `packages/`, `sdk/`)
- Bug fixes and reliability improvements
- Tests and documentation

### Model Presets Policy

> [!IMPORTANT]
> Built-in model presets and providers under `packages/infrastructure/src/static-data/models/**` are maintained **exclusively by the FastGPT team** and will transition to officially maintained `.pkg` packages.
>
> **We do not accept community pull requests adding or modifying model presets or model providers.** Any external PR touching `packages/infrastructure/src/static-data/models/**` will be closed (or asked to revert those changes if mixed with other contributions).
>
> - To use custom or OpenAI-compatible models, configure them directly in the FastGPT console.
> - For official third-party model provider partnership or onboarding, please contact `cloud-native-yang@sealos.io`.

### Submitting a Pull Request

1. Fork the repository and create a branch from the latest `main`.
2. Follow the repository architecture and coding guidelines in [dev.md](./dev.md).
3. Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles (enforced by `commitlint.config.js`), e.g., `fix(server): ...`, `feat(cli): ...`, `docs: ...`.
4. Run relevant checks locally before opening the PR:
   - `pnpm test`
   - `pnpm typecheck`
   - `pnpm lint` (or `pnpm exec eslint <changed-files>`)
5. Keep PRs focused and fill out the pull request template clearly.

---

## 简体中文

感谢你关注并参与 `labring/fastgpt-plugin` 的建设！我们欢迎社区提交以下方向的贡献：

- 插件运行时、服务端、CLI 与 SDK（`apps/`、`packages/`、`sdk/`）
- Bug 修复与稳定性改进
- 测试与文档完善

### 模型预设贡献规范

> [!IMPORTANT]
> `packages/infrastructure/src/static-data/models/**` 下的内置模型预设与模型供应商由 **FastGPT 官方团队统一维护**，后续也将演进为官方维护的 `.pkg` 插件包。
>
> **暂不接受社区直接提交新增或修改模型预设 / 模型供应商的 PR。** 外部社区 PR 若仅修改该目录，将被直接关闭；若与其他改动混合，需先撤回该目录下的变更。
>
> - 如需接入自定义或 OpenAI 兼容模型，可直接在 FastGPT 管理后台配置使用；
> - 第三方模型供应商如需申请官方合作上架，请联系 `cloud-native-yang@sealos.io`。

### 提交 Pull Request 流程

1. Fork 本仓库并基于最新 `main` 创建工作分支。
2. 遵循 [dev_zh_CN.md](./dev_zh_CN.md) 中的分层架构与开发规范。
3. 提交信息与 PR 标题需符合 [Conventional Commits](https://www.conventionalcommits.org/) 规范（由 `commitlint.config.js` 校验），例如 `fix(server): ...`、`feat(cli): ...`、`docs: ...`。
4. 提交前在本地运行相关检查：
   - `pnpm test`
   - `pnpm typecheck`
   - `pnpm lint`（或 `pnpm exec eslint <changed-files>`）
5. 保持改动范围聚焦，并按 PR 模板填写说明。
