# FastGPT 插件系统设计文档

语言：[简体中文](./design.zh.md) | [English](./design.md)

## 引言

FastGPT-Plugin v1.0.0 对插件项目进行了系统性重构，目标是让插件的安装、版本管理、运行隔离和运维配置形成统一模型。主要变化如下：

1. 抽象插件包协议，使用统一的 `.pkg` 格式管理不同类型的插件，并为后续插件类型预留扩展位。
2. 引入本地进程池运行时，将插件执行隔离在独立进程中，提升稳定性、性能和安全边界。
3. 预留 Serverless 运行时扩展位，支持后续承载用户上传的自定义插件。
4. 插件服务依赖的中间件与 FastGPT 主服务解耦，降低部署和运维耦合度。

## 术语

**插件**：独立、可复用的功能模块，包含特定业务逻辑。插件可以有不同类型，例如工具、模型预设、知识库来源等。

**插件包**：插件打包后的 `.pkg` 文件。不同类型的插件都通过插件包完成安装、更新和管理。

**工具**：一类插件，通常封装第三方服务、内部接口或本地计算逻辑，可被工作流和 Agent 调用。

**内容审查**：一类插件，把不同 provider 的内容审核服务归一化成统一结构：输出四档裁决 `pass` / `block` / `suspected` / `error` 与逐项命中（归一化标签、provider 原生标签、置信度、命中词）。是否放行由 FastGPT 决定，本层不实现决策、也不做严格度归一化。

**插件市场**：集中管理插件的平台，用户可以在其中搜索、下载和安装插件。

**运行时**：负责执行插件代码的后端实现。当前默认生产运行时是本地进程池；Connection Gateway 调试运行时用于远程调试；Serverless 运行时为预留扩展。

**Pod / 工作节点**：本地进程池中的单个插件子进程。一个插件 service 可以拥有多个 Pod，每个 Pod 可按配置并发处理多个请求。

**调试通道**：FastGPT 用户基于 `tmbId` 开启的远程调试入口。Plugin Server 生成长期 `connectionKey`，CLI 用它兑换短期 WebSocket `connectToken`，并通过 Connection Gateway 接入本地插件。

**Source**：插件来源标识。系统插件通常使用普通 source；远程调试 source 使用 `debug:tmbId:{tmbId}`，用于把插件列表、详情和调用路由到对应 Gateway session。

## FastGPT 插件系统架构图

```mermaid
flowchart TB
    subgraph Marketplace["FastGPT 插件市场"]
        Official["官方插件"]
        Community["社区插件"]
        Community --> |精选收录| Official
    end

    CommunityUser["社区用户"]
    Maintainer["官方开发者"]
    Agent["Agent"]

    CommunityUser -->|提供插件| Community
    Agent --> |提供插件| Community
    Maintainer --> |审核管理| Community
    Maintainer -->|维护插件| Official

    subgraph FastGPT["FastGPT 主服务"]
        Workflow["Workflow / Agent"]
    end

    subgraph Plugin["FastGPT Plugin 服务"]
        PluginServer["Plugin 服务"]
        DebugOverlay["DebugPluginRepoOverlay"]
        RuntimeRouter["Composite Runtime Manager"]
        subgraph ProcessPool["本地进程池"]
            PluginProcess["Plugin Pod"]
            PluginProcess2["Plugin Pod"]
            PluginProcess3["Plugin Pod"]
        end
    end

    subgraph Gateway["Connection Gateway"]
        GatewayHTTP["Internal HTTP API"]
        GatewayWS["WebSocket Debug Channel"]
    end

    LocalCLI["fastgpt-plugin dev"]

    subgraph Serverless["Serverless 运行时"]
        PluginServerless["Plugin Serverless 实例"]
        PluginServerless2["Plugin Serverless 实例"]
        PluginServerless3["Plugin Serverless 实例"]
    end

    subgraph External["外部服务"]
        Google["Google搜索API"]
        OpenAI["OpenAI API"]
    end

    Workflow -->|调用插件| Plugin
    FastGPT -->|获取插件| Marketplace

    PluginServer --> DebugOverlay
    PluginServer --> RuntimeRouter
    RuntimeRouter -->|local-pool| ProcessPool
    RuntimeRouter -->|debug source| GatewayHTTP
    LocalCLI -->|WSS bind / metadata / stream| GatewayWS
    GatewayHTTP --> GatewayWS
    RuntimeRouter -->|预留| Serverless
    PluginProcess --> Google
    PluginProcess2 --> OpenAI
```

## FastGPT-Plugin 服务

FastGPT-Plugin 服务负责插件包管理、运行时注册、插件调用转发和系统级配置管理。FastGPT 主服务通过插件运行时接口调用插件，插件服务负责把调用分发到对应运行时。

FastGPT-Plugin 支持多种运行时：

1. `local-pool`：默认生产运行时，插件在本地子进程池中运行。
2. `connection-gateway-debug`：远程调试运行时，只在 debug source 下生效，通过 Connection Gateway 把调用转发给本地 CLI。
3. Serverless：预留运行时，保留接口和数据结构扩展位。

运行时由 `CompositePluginRuntimeManager` 统一选择。普通系统插件调用进入 `local-pool`；当调用上下文携带 debug source 时，调用进入 `ConnectionGatewayDebugRuntimeManager`。调试路径断连或 session 不存在时直接失败，不回退到生产运行时。

系统插件的安装有两种方式：

1. 系统级别安装：管理员在插件管理页面上传/从插件市场安装，全系统可见。
2. 团队级别安装（暂未实现）：团队管理员或有插件管理权限的成员可以上传，只有该团队内成员可见。

插件安装后会保存插件包文件、解析插件元信息，并在插件启用时注册到运行时。运行时配置按插件维度保存，没有配置记录时使用环境变量提供的默认值。

## 内容审查插件

`moderation` 是第二种可运行的插件类型。内容审查插件把某个 provider 的内容审核服务映射成统一结构，FastGPT 不需要为每个 provider 单独对接。插件服务通过 `GET /moderation`（插件详情）与 `POST /moderation/check`（内容审查）两个接口暴露它，二者与工具走完全相同的插件包、运行时和进程池链路；区别是调用的事件是 `check` 而不是 `run`。

契约把 provider 信号归一化：

- **裁决**取 `pass`、`block`、`suspected`、`error` 四档之一。`suspected` 与 `error` 刻意分开：`suspected` 是 provider 确实给出的判定（腾讯 `Review`、百度 `conclusionType=3`、易盾 `action=2`），通常意味着转人工复核；`error` 是 provider 完全没能给出判定（HTTP 错误、超时、未知标签、百度 `conclusionType=4`），通常意味着重试或兜底。无法判定的 provider 返回 `error` 档结果而不是让调用失败，调用方因此总是拿到同一种结构。
- **命中明细**逐项携带归一化标签、provider 原生标签（`providerLabel`）、provider 原生置信度与命中的敏感词。命中明细供调用方定位与复核，顶层 `verdict` 才是权威裁决。契约刻意不含逐项档位，也不含聚合的 label 或 score：置信度是逐标签的，框架级的统一严重度刻度只会凭空造出 provider 并未给出的标准。
- **处理范围**：本版本仅提供同步文本审查，`input.content` 是待审文本字符串，不设置 `modality` 字段。输入 schema 严格拒绝旧式 `modality` 字段，避免把非文本输入静默按文本处理。

是否放行由 FastGPT 决定，本层只报告裁决与命中明细。**严格度**属于 provider：厂商控制台的策略标识或分值阈值通过插件自己的 `secretSchema` 传入，框架既不做审查级别归一化，也不按阈值改写裁决。`POST /moderation/check` 是同步接口，直接返回 `ModerationResult`；未来若需异步审查，应另行设计异步接口，不扩展同步结果信封。

## 远程调试设计

远程调试用于让开发者在本地运行插件，并把它临时接入 FastGPT 测试环境。它是调试连接层，不是生产插件运行时。

现行流程：

1. FastGPT 基于当前用户鉴权解析 `tmbId`。
2. FastGPT 调用 Plugin Server 的 `POST /plugin/debug-sessions` 开启调试通道。
3. Plugin Server 创建 `debug:tmbId:{tmbId}` source，并生成长期 `connectionKey`。服务端只持久化 `connectionKeyHash`；明文 key 只在创建或刷新时返回。
4. 本地 CLI 运行 `fastgpt-plugin dev`，用 `connectionKey` 调用 `POST /plugin/debug-sessions/connection-key:exchange`。
5. Plugin Server 校验 connection key，签发短期 WebSocket `connectToken`，返回 `gatewayUrl`、`source`、`connectToken` 和 `expiresAt`。
6. CLI 使用 `gw.ws.v2` 协议连接 Connection Gateway，发送 `auth(connectToken)` 完成鉴权（Gateway 回调 `POST /api/internal/connection-gateway/events` 发送 `inbound.connected`，由 Plugin Server 校验 pending 记录并顶替同 `tmbId` 旧连接），随后通过普通业务帧 `plugin-debug.metadata` 上报本地插件清单（热更新同理）。
7. Plugin Server 收到 `inbound.frame` 事件后将元数据落盘到 `PluginDebugConnectionStore`（Redis）；查询插件列表时结合 Gateway 在线态校验，将本地插件临时合并进 debug source 下的插件列表，其中工具插件同时进入工具列表。
8. FastGPT 调用 debug 插件时，Plugin Server 通过 Gateway `POST /internal/connections/:connId/stream` 打开透明流（多副本时由 Gateway 按轻路由直连目标 Pod 转发），CLI 执行本地插件并流式回传结果。

```mermaid
sequenceDiagram
    participant FastGPT as FastGPT
    participant Plugin as Plugin Server
    participant Gateway as Connection Gateway
    participant CLI as fastgpt-plugin dev

    FastGPT->>Plugin: Enable debug channel with tmbId
    Plugin-->>FastGPT: source, keyId, connectionKey
    CLI->>Plugin: Exchange connectionKey
    Plugin-->>CLI: gatewayUrl, source, connectToken
    CLI->>Gateway: WSS auth (gw.ws.v2)
    Gateway->>Plugin: inbound.connected / metadata frame
    FastGPT->>Plugin: List / invoke debug plugin
    Plugin->>Gateway: /internal/connections/:connId/stream
    Gateway->>CLI: stream.open (plugin-debug.run)
    CLI-->>Gateway: stream.data / stream.end
    Gateway-->>Plugin: NDJSON stream
    Plugin-->>FastGPT: tool stream
```

调试相关 API：

| API | 说明 |
| --- | --- |
| `POST /plugin/debug-sessions` | 开启 `tmbId` 维度的调试通道。 |
| `POST /plugin/debug-sessions/key:refresh` | 刷新长期 connection key，并关闭旧 Gateway 连接。 |
| `POST /plugin/debug-sessions/connection-key:exchange` | 用长期 key 兑换短期 WebSocket 连接信息。 |
| `GET /plugin/debug-sessions/:tmbId` | 查询调试通道状态和已挂载的本地插件。 |
| `POST /plugin/debug-sessions/:tmbId/revoke` | 关闭当前调试连接，保留 key 语义由服务端状态控制。 |

调试 source 的插件查询由 `DebugPluginRepoOverlay` 处理。它会把请求中的 debug sources 与普通 sources 分桶：debug sources 从 Plugin Server 本地的 `PluginDebugConnectionStore` 读取插件 metadata 并向 Gateway 校验在线态，普通 sources 继续从持久化插件仓储读取，最后合并结果。

调试调用由 `ConnectionGatewayDebugRuntimeManager` 处理。它先通过 `PluginDebugConnectionStore` 与 Gateway 确认连接处于 connected 且 `ownerAlive=true`，随后通过 `/internal/connections/:connId/stream` 发送 `plugin-debug.run` envelope，其中携带目标 `eventName`（工具为 `run`，内容审查插件为 `check`）。CLI 只拿短期 connect token，不需要 `CONNECTION_GATEWAY_AUTH_TOKEN` 或 `JWT_SECRET`。

Connection Gateway 的双角色连接池架构、`gw.ws.v2` 协议、Pod 间直连转发、上行事件 Sink 和资源限制见 [Connection Gateway 设计文档](./connection-gateway-design.zh.md)；从旧版 v1 升级见 [Connection Gateway v2 升级指南](../upgrade/connection-gateway-v2.zh.md)。

## 系统级插件管理

系统管理员（root 用户）可以在系统内管理系统级插件的状态、密钥和运行时参数。

### 插件状态配置

插件有三个状态可供配置：

- 正常：插件正常使用的状态。
- 即将下线：插件被标记为即将下线，不影响已经搭建的工作流运行，但无法再被新增到工作流中。
- 已下线：插件无法正常使用。

### 系统密钥配置

系统级插件可以配置“系统密钥”，供系统内其他用户在调用插件时复用。密钥由插件服务托管，调用方通过插件配置引用，不直接接触明文密钥。

### 本地进程池参数配置

每个可运行插件（tool 或 moderation）都可以单独配置 4 个运行参数。

![config](../imgs/process-pool-runtime-config.png)

- 最小工作节点数：默认为 `0`。如果设置为大于 `0` 的值，插件注册或配置更新时会预热工作节点，并尽量维持不少于该数量的 Pod。适合高 IO、冷启动敏感的插件。
- 最大工作节点数：默认为 `5`。当没有可用 Pod 且当前 Pod 数未达到上限时，调度器会触发扩容。高 CPU 插件可以适当调高该值以利用多核能力，同时需要结合机器内存和 `POOL_MAX_TOTAL_PODS` 控制总量。
- 节点超时时间：默认为 `120000ms`。表示单次插件调用在 Pod 内执行的超时时间，适合为长耗时插件单独调高。
- 每节点最大并发数：默认为 `10`。表示单个 Pod 同时处理的最大并发请求数。高 IO、低 CPU 插件可以适当调高，高 CPU 插件应保持较低并发。

### 本地进程池调度机制

`local-pool` 按单插件 service 维度管理 Pod 和请求队列。一次调用进入 service 后，调度顺序如下：

1. 优先选择已有可用 Pod，立即派发请求。
2. 没有可用 Pod 且 `pods + pendingPods < maxPods` 时，先创建新 Pod，启动成功后直接派发当前请求。
3. 达到 `maxPods`、处于启动退避期或暂时无法创建 Pod 时，请求进入有界队列等待。
4. Pod 释放、创建成功、配置更新或崩溃恢复时，队列会继续被消费。
5. 队列长度达到 `maxQueueSize` 后，新请求会被拒绝；请求等待超过 `queueTimeout` 后会超时失败。

因此，队列是容量耗尽后的背压机制，扩容触发不依赖队列占满。`pendingPods` 会计入容量，避免并发冷启动超过 `maxPods`。

### 环境变量配置

环境变量提供默认运行参数和全局限制：

| 环境变量 | 说明 |
| --- | --- |
| `PLUGIN_SERVER_VERSION` | 可选的服务端 SemVer 版本覆盖，用于 `GET /api/plugin/features` 返回及 `engines.pluginServer` 兼容性校验；未设置或非法时回退到 `apps/server/package.json` 版本号。 |
| `POOL_HEALTH_CHECK_INTERVAL` | 健康检查间隔，单位为毫秒。进程池按此间隔检查已注册插件 service。 |
| `POOL_MAX_TOTAL_PODS` | 当前 server 进程内所有插件 Pod 的总上限。插件注册和配置更新时会校验该配额。 |
| `POOL_SERVICE_MIN_PODS` | 单插件默认最小工作节点数。 |
| `POOL_SERVICE_MAX_PODS` | 单插件默认最大工作节点数。 |
| `POOL_SERVICE_IDLE_TIMEOUT` | Pod 空闲回收时间，单位为毫秒。 |
| `POOL_SERVICE_POD_TIMEOUT` | 单次插件调用执行超时时间，单位为毫秒。 |
| `POOL_SERVICE_MAX_CONCURRENT_REQUESTS_PER_POD` | 单个 Pod 默认最大并发请求数。 |
| `POOL_SERVICE_MAX_REQUESTS_PER_POD` | 单个 Pod 最大处理请求数；超过后自动替换，用于降低长期运行导致的内存泄露风险。 |
| `POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB` | 单个 Pod 进程的 V8 old space 上限，单位为 MB。 |
| `POOL_SERVICE_POD_ALLOW_NET` | 是否向 Pod 添加 Node `--allow-net`。默认 `false`；生产 Docker 使用 Node 22 时保持关闭，仅在 Node 26+ 本地开发且插件需要直接联网时设为 `true`。该开关不提供运行时 SSRF 防护。 |
| `POOL_SERVICE_POD_NODE_OPTIONS` | 可选，透传给每个 Pod 进程的 `NODE_OPTIONS` 字符串（默认留空，不继承宿主的 `NODE_OPTIONS`）。 |
| `POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD` | 从 `SIGTERM` 到强制 `SIGKILL` 的等待时间，单位为毫秒。 |
| `POOL_SERVICE_MAX_QUEUE_SIZE` | 单插件 service 请求队列最大容量；超过后拒绝新请求。 |
| `POOL_SERVICE_QUEUE_TIMEOUT` | 请求在队列中等待可用 Pod 的最长时间，单位为毫秒。 |
| `POOL_SERVICE_STARTUP_RETRY_BASE_DELAY` | Pod 启动超时后的指数退避基础延迟，单位为毫秒。 |
| `POOL_SERVICE_STARTUP_RETRY_MAX_DELAY` | Pod 启动超时后的指数退避最大延迟，单位为毫秒。 |
| `CONNECTION_GATEWAY_BASE_URL` | Plugin Server 调用 Connection Gateway internal HTTP API 的地址。 |
| `CONNECTION_GATEWAY_PUBLIC_URL` | 返回给 CLI 的 WebSocket 地址。 |
| `CONNECTION_GATEWAY_AUTH_TOKEN` | Plugin Server 调用 Gateway internal API 的 bearer token。 |
| `CONNECTION_GATEWAY_DEBUG_REQUEST_TIMEOUT_MS` | 远程调试调用等待 CLI 响应的超时时间。 |

Pod 启动错误会被记录并分类。连续非超时启动失败达到阈值后会触发启动熔断，阻止继续创建 Pod；启动超时按资源繁忙处理，会进入指数退避后重试。详细调度、回收和指标设计见 [进程池设计文档](./process-pool-design.zh.md)。

### 本地运行时安全边界

local-pool 为每个 Pod 设置明确的工作目录、最小环境变量、独立 home/tmp 目录、V8 old space 上限和 Node.js 文件系统权限。IPC 消息经过 schema 校验，插件反向调用宿主能力时按 manifest 权限授权。Pod 关闭时会终止整个 POSIX 进程组，并在宽限期结束后从 `SIGTERM` 升级为 `SIGKILL`。`POOL_SERVICE_POD_NODE_OPTIONS` 属于运维信任级覆盖项，会在不做参数校验的情况下直接作为 `NODE_OPTIONS` 传给 Pod（默认留空，不继承宿主 `NODE_OPTIONS`）。由于 Node.js 在启用 `--permission` 时同样会生效 `NODE_OPTIONS` 中的权限放宽参数，请仅配置可信的运行时参数。

生产镜像中的 `/app` 由 root 持有，`fastgpt` 用户只读访问。运行时 cache 写入独立的 `LOCAL_FILE_BASE_PATH`，镜像默认路径为 `/runtime/cache/fastgpt-plugin`。cache 目录权限为 `0700`，cache 文件权限为 `0600`。

生产镜像使用 Node 22，`POOL_SERVICE_POD_ALLOW_NET` 必须保持 `false`；Node 26+ 本地开发如果插件需要直接联网，可以设为 `true`，但该 Node 网络权限开关仍可能产生实验性警告。安装 URL 的 SSRF 校验只覆盖插件包下载，不覆盖插件运行代码发起的网络请求。使用 local-pool 的部署需要在进程或容器网络边界强制执行运行时 SSRF 防护，例如 network namespace 或透明 egress proxy；该边界应在 DNS 解析后以及重定向时拦截 loopback、link-local、内网、metadata 和 IPv6 ULA 地址。CPU、进程总数和总内存硬限制需要由容器或 cgroup 提供，V8 heap 上限只约束托管堆内存。
