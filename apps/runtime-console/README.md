# @fastgpt-plugin/runtime-console

独立部署的 **Coworkerd 控制面管理控制台**（React SPA + 轻量 Node BFF 代理）。

## 架构边界

- **只对接 Coworkerd Control Plane (`/v1/*`)**：聚焦集群级全局一致视图（节点与进程池、租户与配额/Outbound 策略、Worker Limits/版本回滚、实时 SSE 日志流、小时级用量统计）。
- **不包含单副本 `localPool` 池监控**：多副本 `plugin-server` 的进程内指标统一交由 OTel → VictoriaMetrics / Grafana 汇聚，避免多 Pod 负载均衡采样跳变。
- **不嵌入 `plugin-server`**：独立进程与独立镜像部署，凭证（`COWORKERD_ADMIN_CREDENTIAL`）仅保存在 BFF 服务端环境变量中，绝不下发给浏览器。
- **安全护栏**：支持 `CONSOLE_AUTH_TOKEN` 口令门禁、`CONSOLE_READ_ONLY=true` 只读模式、删除租户二次确认（`X-Confirm-Tenant-Id`）以及 SSE 断连自动释放上游连接。

## 本地开发

```bash
cp apps/runtime-console/.env.template apps/runtime-console/.env.local
# 填写 COWORKERD_API_SERVER_URL 与 COWORKERD_ADMIN_CREDENTIAL

pnpm dev:runtime-console
```

默认监听 `http://localhost:5175`（开发模式由 Vite 中间件直接挂载同一套 BFF 代理）。

## 独立构建 Docker 镜像

在仓库根目录执行：

```bash
docker build -f apps/runtime-console/Dockerfile -t fastgpt-runtime-console:latest .
```

运行示例（建议部署在内网 / VPN / SSO 网关之后，或配置 `CONSOLE_AUTH_TOKEN`）：

```bash
docker run -d --name runtime-console \
  -p 8080:8080 \
  -e COWORKERD_API_SERVER_URL=http://coworkerd-apiserver:8940 \
  -e COWORKERD_ADMIN_CREDENTIAL=<admin-credential> \
  -e CONSOLE_AUTH_TOKEN=<console-passphrase> \
  fastgpt-runtime-console:latest
```
