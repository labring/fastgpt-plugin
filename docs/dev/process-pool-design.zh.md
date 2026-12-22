# FastGPT-Plugin 进程池设计文档

语言：[简体中文](./process-pool-design.zh.md) | [English](./process-pool-design.md)

进程池是插件的默认运行时，参考了 k8s 的 service - pod 设计，实现了进程的生命周期管理的自动调度。

当前实现位于 `packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool`，对外以 `LocalPoolPluginRuntimeManager` 实现 `PluginRuntimeManagerPort`。Server 通过 `apps/server/src/deps.ts` 装配该 runtime manager，再由 tool/plugin usecase 间接调用。

## 设计目标

- **低延迟**：通过 `minPods` 预热插件进程，减少首次调用冷启动。
- **隔离性**：每个插件版本拥有独立的 `PluginService`、Pod 池、队列和指标。
- **弹性调度**：没有空闲 Pod 时按需扩容，到达上限后进入有界队列。
- **故障恢复**：处理启动失败、启动超时、请求超时、进程崩溃和配置变更。
- **资源保护**：通过单插件 `maxPods` 和全局 `maxTotalPods` 控制进程总量。
- **可观测性**：提供 `/api/runtime/metrics` 单节点快照，并可通过 OpenTelemetry 上报生产指标。

## 核心概念

### Manager

`LocalPoolPluginRuntimeManager` 是本地进程池运行时的全局管理器，生命周期跟随 server 进程。

职责：

- 注册、注销插件运行时。
- 按 `pluginId/version/etag` 定位插件服务。
- 读取和保存插件级运行时配置。
- 维护跨插件的全局 Pod 配额。
- 监听 Redis version key，实现多节点配置和插件包变更后的本地缓存刷新。
- 汇总所有 service 的 runtime metrics。

runtime id 格式：

```text
# system 来源共享池
localPool@{pluginId}@{version}@{etag}

# 非 system 来源按租户 teamId 物理分池（后缀拼接，保持指标属性位次不变）
localPool@{pluginId}@{version}@{etag}@{teamId}
```

多租户分池与控制面脱敏规则：

- `source === 'system'`（或未指定）的插件共享全局进程池 `localPool@{pluginId}@{version}@{etag}`。
- 非 `system` 来源插件强制按 `teamId` 物理分池（`localPool@{pluginId}@{version}@{etag}@{teamId}`），未提供有效 `teamId` 时直接 fail-closed 返回 `plugin.runtime.tenant_required`，绝不回退到共享池。
- 租户分池按需懒创建且强制 `minPods = 0`；当空闲回收使其 `pods = 0`、`pending = 0` 且队列为空时，自动从 `LocalPoolPluginRuntimeManager` 中回收销毁，避免长尾租户泄漏 `PluginService` 与定时器。
- 进入 `localPool` 子进程前，控制面会从 `payload.systemVar` 中剥离 `invokeToken` 与 `teamId`（保留 `app`、`chat`、`time`、`usageId`），避免敏感控制面字段透传到插件业务代码。

### Service

`PluginService` 对应一个插件运行时实例，类似 k8s Service。

职责：

- 持有一个插件入口文件路径。
- 管理该插件的 `PodFleet`、`RequestQueue` 和 `ServiceStats`。
- 执行请求调度、队列消费、配置热更新、滚动替换和优雅关闭。
- 绑定 `invocationId` 与宿主侧 `InvokePort`，支持插件进程反向调用宿主能力。

### Pod

`PluginPod` 对应一个真实子进程，类似 k8s Pod。

职责：

- 通过 `child_process.fork()` 启动插件入口文件。
- 使用 Node.js IPC channel 与插件进程通信。
- 执行 `host.request`，等待普通结果或流式结果。
- 管理执行超时、请求计数、并发数和进程退出事件。

Pod 启动时会设置：

```text
RUNTIME_MODE=localPool
```

插件进程发送 `client.ready` 后，Pod 才从 `pending` 进入可调度状态。

### Fleet

`PodFleet` 管理单个 service 的 Pod 集合。

内部容量由三类状态共同决定：

- `pods`：已经启动并纳入调度的 Pod。
- `pendingPods`：正在启动、尚未 ready 的 Pod，提前占用容量，防止并发冷启动冲破 `maxPods`。
- `retiringPods`：准备退役的 Pod，不再接新请求，空闲后销毁。

### Queue

`RequestQueue` 是单个 service 的有界优先级队列。

规则：

- `maxQueueSize` 限制等待队列长度。
- `queueTimeout` 限制等待阶段耗时。
- `priority` 越高越靠前。
- 相同 `priority` 保持 FIFO。

队列超时只覆盖等待 Pod 的阶段。请求被派发给 Pod 后，执行阶段由 `podTimeout` 或调用级 `options.timeout` 控制。

## 总体架构

```mermaid
flowchart TB
    subgraph Server["apps/server"]
        Route["HTTP Route / Usecase"]
        Deps["deps.ts"]
    end

    subgraph Manager["LocalPoolPluginRuntimeManager"]
        Registry["plugins Map"]
        VersionKey["Redis VersionKey"]
        ConfigRepo["PluginRuntimeConfigRepo"]
        GlobalQuota["maxTotalPods"]
    end

    subgraph ServiceA["PluginService A"]
        QueueA["RequestQueue"]
        FleetA["PodFleet"]
        StatsA["ServiceStats"]
        PodA1["PluginPod"]
        PodA2["PluginPod"]
    end

    subgraph ServiceB["PluginService B"]
        QueueB["RequestQueue"]
        FleetB["PodFleet"]
        StatsB["ServiceStats"]
        PodB1["PluginPod"]
    end

    subgraph Child["插件子进程"]
        PluginJS["plugin entry.js"]
    end

    Route --> Deps
    Deps --> Manager
    Manager --> Registry
    Manager --> VersionKey
    Manager --> ConfigRepo
    Manager --> GlobalQuota
    Manager --> ServiceA
    Manager --> ServiceB
    ServiceA --> QueueA
    ServiceA --> FleetA
    ServiceA --> StatsA
    FleetA --> PodA1
    FleetA --> PodA2
    ServiceB --> QueueB
    ServiceB --> FleetB
    ServiceB --> StatsB
    FleetB --> PodB1
    PodA1 <-->|IPC Channel| PluginJS
    PodA2 <-->|IPC Channel| PluginJS
    PodB1 <-->|IPC Channel| PluginJS
```

## 注册流程

```mermaid
sequenceDiagram
    participant UC as Usecase
    participant M as LocalPoolPluginRuntimeManager
    participant Repo as PluginRepo
    participant Cfg as ConfigRepo
    participant S as PluginService
    participant F as PodFleet
    participant P as PluginPod

    UC->>M: register(uniqueId)
    M->>Cfg: getPluginRuntimeConfig(pluginId)
    Cfg-->>M: local-pool config
    M->>M: check maxTotalPods
    M->>Repo: getPluginById(uniqueId)
    Repo-->>M: entryFilePath + plugin meta
    M->>S: new PluginService(...)
    S->>F: ensureMinPods()
    F->>P: create/start pod
    P-->>F: client.ready
    S-->>M: initialized
    M->>M: cache runtime record
    M->>M: sync version keys
```

注册会立即创建 `minPods` 个 Pod。若当前全局 Pod 数加上 `minPods` 超过 `POOL_MAX_TOTAL_PODS`，注册会失败并返回配额错误。

## 调用流程

```mermaid
sequenceDiagram
    participant Caller as ToolManager / ModerationManager / Usecase
    participant M as Manager
    participant S as PluginService
    participant F as PodFleet
    participant Q as RequestQueue
    participant P as PluginPod
    participant Child as Plugin Process

    Caller->>M: invoke(uniqueId, eventName, payload)
    M->>M: getPlugin() and refresh expired cache
    M->>S: invoke(...)
    S->>S: record request and resolve invoke options
    S->>F: selectAvailablePod()
    alt has available pod
        F-->>S: pod
        S->>P: execute request
    else can scale up
        S->>F: createPod()
        F-->>S: new pod
        S->>P: execute request
    else capacity full
        S->>Q: enqueue request
        Q-->>S: pending promise
    end
    P->>Child: host.request via IPC
    Child-->>P: result / stream / error
    P-->>S: result
    S->>S: record metrics and release pod
    S-->>M: result
    M-->>Caller: Result
```

调度优先级：

1. 选择负载最低的可用 Pod。
2. 没有可用 Pod 且未达到 `maxPods` 时，冷启动新 Pod 并立即派发。
3. 无法扩容时进入队列。
4. 队列满、等待超时或启动熔断时，请求失败。

Pod 选择规则按以下维度排序：

1. 当前活跃请求数更少。
2. 历史执行请求数更少。
3. 更久未活跃。
4. 更早创建。
5. `podId` 字典序。

## Pod 生命周期

```mermaid
stateDiagram-v2
    [*] --> pending: fork plugin process
    pending --> idle: client.ready
    pending --> failed: startup error / startup timeout
    idle --> running: invoke
    running --> idle: request completed and activeRequests = 0
    running --> running: request completed and activeRequests > 0
    running --> failed: invoke error / request timeout / process exit
    idle --> terminating: idle trim / recycle / destroy
    running --> terminating: retiring after current requests
    terminating --> [*]: process exit
    failed --> [*]: removed from fleet
```

说明：

- Pod ready 超时时间由 `POOL_SERVICE_POD_STARTUP_TIMEOUT`（默认 `10000ms`）控制，涵盖插件 `startup()` 钩子执行耗时。
- 所有继承 `PluginFactory` 的插件（`defineTool` / `defineToolSet` / `defineModeration`）均支持可选的 `startup()` 与 `shutdown(appState)` 生命周期钩子：`startup()` 在每个 Pod 启动时于进程内执行一次并阻塞 `client.ready`，产物以 `Readonly<TStartup>` 注入 `ctx.appState`；若 `startup()` 抛出异常，插件立即上报 `client.fail(reason: 'startup')` 并在 `localPool` 下以非 0 退出码退出，宿主侧立刻终止本次启动并纳入 3 次连续失败熔断。
- 优雅终止（`SIGTERM`）时，宿主会在 `terminationGracePeriod` 预算内优先向处于 `idle`/`running` 状态的 Pod 发送有界 `host.shutdown` RPC 触发 `shutdown(appState)`，随后发送 `SIGTERM`，超时未退出再升级为 `SIGKILL`。
- 请求执行超时由 `podTimeout` 控制，也可通过调用级 `options.timeout` 覆盖。
- 普通请求完成后立即释放 Pod。
- 流式请求返回 `StreamData` 后，Pod 会在 stream `end/error` 后释放。
- 达到 `maxRequestsPerPod` 后，Pod 会在释放时被回收，随后补齐 `minPods`。

## 扩缩容策略

扩容触发条件：

- 初始化或配置更新时，当前容量低于 `minPods`。
- 调用时没有可用 Pod，且 `totalIncludingPending < maxPods`。
- 队列中仍有请求，且 fleet 可以继续扩容。

缩容触发条件：

- Pod 空闲时间超过 `idleTimeout`。
- 当前 Pod 数大于 `minPods`。
- 配置更新后当前 Pod 数超过新的 `maxPods`。

滚动替换触发条件：

- `podTimeout` 变化。
- `maxRequestsPerPod` 变化。

`maxConcurrentRequestsPerPod` 支持热更新到已有 Pod；`podTimeout` 和 `maxRequestsPerPod` 影响 Pod 内部执行约束，需要滚动替换。

## 启动失败与熔断

Pod 启动失败分为两类：

- **启动超时**：通常表示宿主资源紧张或调度延迟。系统会按指数退避重试，退避区间由 `startupRetryBaseDelay` 和 `startupRetryMaxDelay` 控制。
- **启动错误**：通常表示插件入口、依赖或运行环境损坏。连续 3 次失败后，fleet 会设置启动熔断错误。

启动熔断后的行为：

- 仍有存量 Pod 或 pending Pod 时，继续用存量能力处理队列。
- 完全没有 Pod 时，新请求和队列请求会直接失败。
- 下次成功创建 Pod 后，会清空连续失败计数和熔断错误。

## 配置模型

### 插件级配置

| 字段 | 默认环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `minPods` | `POOL_SERVICE_MIN_PODS` | `0` | 单个插件 service 最小 Pod 数 |
| `maxPods` | `POOL_SERVICE_MAX_PODS` | `5` | 单个插件 service 最大 Pod 数 |
| `podTimeout` | `POOL_SERVICE_POD_TIMEOUT` | `120000` | 单次 Pod 执行超时时间，单位 ms |
| `maxConcurrentRequestsPerPod` | `POOL_SERVICE_MAX_CONCURRENT_REQUESTS_PER_POD` | `10` | 单个 Pod 最大并发请求数 |

约束：

- `minPods >= 0`
- `maxPods > 0`
- `minPods <= maxPods`
- `podTimeout > 0`
- `maxConcurrentRequestsPerPod > 0`

### 全局 service 配置

| 字段 | 默认环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `idleTimeout` | `POOL_SERVICE_IDLE_TIMEOUT` | `60000` | Pod 空闲回收时间，单位 ms |
| `maxRequestsPerPod` | `POOL_SERVICE_MAX_REQUESTS_PER_POD` | `100` | 单个 Pod 最大处理请求数，`0` 表示不按次数回收 |
| `maxOldSpaceSizeMb` | `POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB` | `512` | 单个 Pod 进程的 V8 old space 上限，单位 MB |
| `nodeOptions` | `POOL_SERVICE_POD_NODE_OPTIONS` | — | 可选，透传给单个 Pod 进程的 `NODE_OPTIONS` 字符串 |
| `terminationGracePeriod` | `POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD` | `5000` | 从优雅关闭（`host.shutdown` + `SIGTERM`）到强制 `SIGKILL` 的总等待时间，单位 ms |
| `startupTimeoutMs` | `POOL_SERVICE_POD_STARTUP_TIMEOUT` | `10000` | 等待 Pod 完成 `startup()` 并发出 `client.ready` 的超时时间，单位 ms |
| `maxQueueSize` | `POOL_SERVICE_MAX_QUEUE_SIZE` | `500` | 单个 service 队列长度上限 |
| `queueTimeout` | `POOL_SERVICE_QUEUE_TIMEOUT` | `60000` | 队列等待超时时间，单位 ms |
| `startupRetryBaseDelay` | `POOL_SERVICE_STARTUP_RETRY_BASE_DELAY` | `1000` | 启动超时指数退避基础时间，单位 ms |
| `startupRetryMaxDelay` | `POOL_SERVICE_STARTUP_RETRY_MAX_DELAY` | `10000` | 启动超时指数退避最大时间，单位 ms |

### Manager 全局配置

| 字段 | 默认环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `maxTotalPods` | `POOL_MAX_TOTAL_PODS` | `100` | 当前 server 进程内所有插件 Pod 总上限 |
| `healthCheckInterval` | `POOL_HEALTH_CHECK_INTERVAL` | `30000` | manager 健康检查间隔，单位 ms |

## 配置更新与多节点同步

插件运行时配置保存在 `PluginRuntimeConfigRepo` 中。更新配置时，manager 会：

1. 校验新配置。
2. 写入配置仓储。
3. 更新当前节点已加载的同 `pluginId` runtime。
4. 刷新 Redis version key。

其他节点在调用插件时会检查 runtime version key 和 config version key。若本地缓存过期，节点会注销旧 service，重新注册并同步 version key。

## 替换与下线

注销插件时有两种路径：

- 普通注销：调用 `service.destroy()`，拒绝队列请求，等待存量 Pod 空闲后关闭，超时后强杀。
- 带 replacement 注销：旧 service 调用 `drainTo(replacement)`，队列请求和 active invoke session 会迁移到新 service，新请求也会转发到 replacement。

`drainTo` 用于插件版本替换，目标是在不丢弃队列请求的前提下切换到新版本。

## IPC 通信

local-pool 使用 Node.js IPC channel。宿主侧和插件侧通过 `PluginRuntimeChannelPort` 交互。

方向规则：

- Host 可以发送 `host.request`、`host.ping`、`host.shutdown`。
- Client 可以发送 `client.ready`、`client.stdio`、`client.fail`、`client.request`。
- `channel.stream` 用于流式输入输出。

调用插件时，host 发送：

```text
host.request(eventName, payload, returnStream)
```

host 的事件名按插件类型门禁（`PluginTypeEventNames`）：工具接受 `run`，内容审查插件接受 `check`。不匹配的组合会在触达 Pod 之前以 `plugin.runtime.event_not_supported` 失败。调试通道不知道挂载的插件类型，因此只校验事件名是否已知，最终门禁仍由运行时执行。

插件需要宿主能力时，client 发送：

```text
client.request(method, args)
```

宿主通过 `invocationId` 找到对应 `InvokePort`，目前支持的反向能力包括：

- `uploadFile` 需要 `file-upload:allow`。
- `userInfo` 需要 `userInfo:read`。
- `wecomCorpToken` 需要 `teamInfo:read`。

收到的 IPC envelope 会使用 `PluginChannelMessageSchema` 解析。格式无效或方向不受支持的消息会在分发前 fail closed。

## Pod 安全与资源边界

每次 fork 都使用插件目录作为 `cwd`，忽略 stdin，只传入最小环境变量，并在 Pod runtime 目录下分配私有 home/tmp 目录。显式 `execArgv` 启用 Node.js Permission Model，只授予插件入口和 runtime SDK 读取权限，只授予 Pod runtime 目录写入权限，禁止创建子进程，并设置 V8 old space 上限。仅当 `POOL_SERVICE_POD_ALLOW_NET=true` 时才添加 `--allow-net`；该变量默认关闭，生产 Node 22 镜像应保持关闭，Node 26+ 本地开发按需开启。`POOL_SERVICE_POD_NODE_OPTIONS` 属于运维信任级覆盖项，会在不做参数校验的情况下直接作为 `NODE_OPTIONS` 传给每个 Pod（默认留空，不继承宿主 `NODE_OPTIONS`）。由于 Node.js 在启用 `--permission` 时同样会生效 `NODE_OPTIONS` 中的权限放宽参数，请仅配置可信的运行时参数（例如网络或 DNS 选项）。

生产镜像中的 `/app`、`dist` 和 `node_modules` 由 root 持有。`fastgpt` 进程在 `LOCAL_FILE_BASE_PATH` 下写入插件包和 Pod scratch 数据，镜像将该路径放在 `/runtime/cache` 下。文件存储仓储使用 `0700` 创建目录，使用 `0600` 创建文件。挂载 volume 时应挂载可写父目录，并将 `LOCAL_FILE_BASE_PATH` 配置为其子目录，使初始化逻辑可以删除并重建 cache 根目录。

在 POSIX 系统中，每个 Pod 使用独立进程组。关闭时先向整个进程组发送 `SIGTERM`，等待 `terminationGracePeriod`，仍有后代进程存活时发送 `SIGKILL`。容器或 cgroup 的 PID 限制继续作为进程数量硬边界。

生产镜像使用 Node 22，Node.js Permission Model 不提供网络权限开关，因此 `POOL_SERVICE_POD_ALLOW_NET` 必须保持关闭；Node 26+ 本地开发可按需开启，但 `--allow-net` 仍可能产生实验性警告。`DISABLE_SSRF_CHECK` 与 `ALLOWED_INSTALL_HOSTS` 只保护安装下载。local-pool 的运行时 SSRF 防护属于部署前置条件，需要在插件代码下层通过 network namespace、透明 egress proxy 或等价策略强制执行，并在 DNS 解析后和重定向时校验目标地址。该边界拦截 loopback、link-local、内网、metadata 和 IPv6 ULA 地址，同时允许公网目标且不要求 hostname allowlist。

## 指标与观测

Service 级指标：

- `pods.total`
- `pods.running`
- `pods.busy`
- `pods.idle`
- `pods.pending`
- `queueLength`
- `responseTime.avg`
- `responseTime.p95`
- `responseTime.p99`
- `rps`
- `errorRate`
- `crashCount`
- `totalRequests`
- `minPods`
- `maxPods`

Manager 全局指标：

- `totalServices`
- `totalPods`
- `totalRequests`
- `services`

运行时还会记录 OpenTelemetry 指标，包括调用开始、调用完成、调用失败、Pod crash、Pod startup outcome 等。生产环境聚合方式见 `docs/dev/runtime-metrics-otel.zh.md`。

## 健康检查

Manager 会按 `POOL_HEALTH_CHECK_INTERVAL` 周期检查已注册 service：

- 当 `minPods > 0` 且 `pods.total === 0` 时记录 unhealthy 日志。
- 当 `errorRate > 0.5` 时记录错误率过高日志。

健康检查定时器使用 `unref()`，不会阻塞 Node.js 进程退出。

## 失败处理矩阵

| 场景 | 处理方式 | 对请求的影响 |
| --- | --- | --- |
| 队列满 | `RequestQueue.enqueue()` 抛出 `Queue is full` | 当前请求失败，记录 `queue_overflow` |
| 队列等待超时 | 从队列移除并 reject | 当前请求失败，记录 `queue_timeout` |
| Pod ready 超时 | kill 子进程，指数退避重试 | 请求进入队列或在无 Pod 时失败 |
| Pod 连续启动错误 | 3 次后启动熔断 | 无存量 Pod 时请求失败 |
| 请求执行超时 | kill 当前 Pod | 当前请求失败，Pod 被回收 |
| Pod 非预期退出 | 从 fleet 移除，记录 crash | 补齐 `minPods`，继续消费队列 |
| stream error | 释放 Pod，清理 invoke session | 当前流失败，记录失败指标 |
| server shutdown | reject 队列，等待 Pod 空闲关闭 | 超时后强杀 |

## 维护约定

- 修改调度逻辑时，同时检查 `RequestQueue` 超时清理和 `activeInvokeSessions` 清理。
- 修改 Pod 创建逻辑时，保持 `pendingPods` 提前占位，避免并发冷启动超过 `maxPods`。
- 修改 Pod 回收逻辑时，保持 `pods`、`pendingPods`、`retiringPods` 一致。
- 新增配置字段时，判断是否支持热更新；影响 Pod 内部约束的字段应走滚动替换。
- 新增反向宿主能力时，需要同步更新 channel event、`PluginPod.routeClientRequest()` 和权限边界。
- 新增运行时驱动时，实现 `PluginRuntimeManagerPort`，并在 `apps/server/src/deps.ts` 切换装配。
