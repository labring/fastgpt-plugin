# FastGPT Plugin System Design

Language: [简体中文](./design.zh.md) | [English](./design.md)

## Introduction

FastGPT-Plugin v1.0.0 systematically refactors the plugin project so plugin installation, version management, runtime isolation, and operations configuration share one model. The main changes are:

1. Abstract the plugin package protocol and use the unified `.pkg` format to manage different plugin types, with extension points reserved for future plugin types.
2. Introduce the local process-pool runtime to isolate plugin execution in separate processes, improving stability, performance, and security boundaries.
3. Reserve extension points for a Serverless runtime that can later host user-uploaded custom plugins.
4. Decouple middleware dependencies of the plugin service from the FastGPT main service, reducing deployment and operations coupling.

## Terms

**Plugin**: an independent, reusable capability module that contains specific business logic. Plugins can have different types, such as tools, model presets, and dataset sources.

**Plugin package**: the packaged `.pkg` file for a plugin. All plugin types complete installation, updates, and management through plugin packages.

**Tool**: a plugin type that usually wraps third-party services, internal APIs, or local computation and can be called by workflows and Agents.

**Moderation**: a plugin type that normalises different providers' content moderation services into one structure: a four-state verdict (`pass` / `block` / `suspected` / `error`) plus per-hit details (normalised label, provider native label, confidence, matched keywords). FastGPT decides whether to allow the content; this layer implements neither the decision nor strictness normalisation.

**Plugin Marketplace**: the centralized platform for managing plugins, where users can search, download, and install plugins.

**Runtime**: the backend implementation responsible for executing plugin code. The current default production runtime is the local process pool. The Connection Gateway debug runtime is used for remote debugging. The Serverless runtime is reserved for future extension.

**Pod / worker node**: a single plugin child process in the local process pool. One plugin service can own multiple Pods, and each Pod can process concurrent requests according to configuration.

**Debug channel**: a remote debugging entrypoint enabled by FastGPT for one `tmbId`. Plugin Server generates a long-lived `connectionKey`; CLI exchanges it for a short-lived WebSocket `connectToken` and connects local plugins through Connection Gateway.

**Source**: plugin source identifier. System plugins normally use regular sources. Remote debugging uses `debug:tmbId:{tmbId}` to route plugin listing, detail, and invocation to the corresponding Gateway session.

## FastGPT Plugin System Architecture

```mermaid
flowchart TB
    subgraph Marketplace["FastGPT Plugin Marketplace"]
        Official["Official Plugins"]
        Community["Community Plugins"]
        Community --> |Curated inclusion| Official
    end

    CommunityUser["Community User"]
    Maintainer["Official Maintainer"]
    Agent["Agent"]

    CommunityUser -->|Provides plugins| Community
    Agent --> |Provides plugins| Community
    Maintainer --> |Reviews and manages| Community
    Maintainer -->|Maintains plugins| Official

    subgraph FastGPT["FastGPT Main Service"]
        Workflow["Workflow / Agent"]
    end

    subgraph Plugin["FastGPT Plugin Service"]
        PluginServer["Plugin Service"]
        DebugOverlay["DebugPluginRepoOverlay"]
        RuntimeRouter["Composite Runtime Manager"]
        subgraph ProcessPool["Local Process Pool"]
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

    subgraph Serverless["Serverless Runtime"]
        PluginServerless["Plugin Serverless Instance"]
        PluginServerless2["Plugin Serverless Instance"]
        PluginServerless3["Plugin Serverless Instance"]
    end

    subgraph External["External Services"]
        Google["Google Search API"]
        OpenAI["OpenAI API"]
    end

    Workflow -->|Calls plugin| Plugin
    FastGPT -->|Gets plugins| Marketplace

    PluginServer --> DebugOverlay
    PluginServer --> RuntimeRouter
    RuntimeRouter -->|local-pool| ProcessPool
    RuntimeRouter -->|debug source| GatewayHTTP
    LocalCLI -->|WSS bind / metadata / stream| GatewayWS
    GatewayHTTP --> GatewayWS
    RuntimeRouter -->|reserved| Serverless
    PluginProcess --> Google
    PluginProcess2 --> OpenAI
```

## FastGPT-Plugin Service

The FastGPT-Plugin service is responsible for plugin package management, runtime registration, plugin call forwarding, and system-level configuration. The FastGPT main service calls plugins through the plugin runtime interface, and the plugin service dispatches each call to the corresponding runtime.

FastGPT-Plugin supports multiple runtimes:

1. `local-pool`: the default production runtime. Plugins run in local child process pools.
2. `connection-gateway-debug`: the remote debug runtime. It is active only under debug sources and forwards invocations to local CLI through Connection Gateway.
3. Serverless: a reserved runtime with extension points in interfaces and data structures.

`CompositePluginRuntimeManager` selects the runtime. Normal system plugin invocations enter `local-pool`. Invocations with debug source context enter `ConnectionGatewayDebugRuntimeManager`. If the debug path is disconnected or the session does not exist, the call fails directly and does not fall back to the production runtime.

System plugins can be installed in two ways:

1. System-level installation: an administrator uploads a plugin or installs it from the Plugin Marketplace on the plugin management page. The plugin is visible to the whole system.
2. Team-level installation, not yet implemented: a team administrator or a member with plugin management permission uploads a plugin, and the plugin is visible only to that team.

After a plugin is installed, the service saves the plugin package file, parses plugin metadata, and registers the plugin with the runtime when it is enabled. Runtime configuration is saved per plugin. When no configuration record exists, defaults from environment variables are used.

## Moderation Plugin

`moderation` is the second runnable plugin type. A moderation plugin maps one provider's content review service onto one standard structure, so FastGPT needs no provider-specific integration. The plugin service exposes it through `GET /moderation` (plugin detail) and `POST /moderation/check` (content check). Both run through the same package, runtime, and process-pool pipeline as tools; the plugin is invoked with the `check` event instead of `run`.

The contract normalises the provider signal:

- **Verdict** is one of `pass`, `block`, `suspected`, or `error`. `suspected` and `error` are deliberately distinct: `suspected` is a judgement the provider did make (Tencent `Review`, Baidu `conclusionType=3`, NetEase `action=2`) and usually means human review, while `error` means the provider could not judge at all (HTTP error, timeout, unknown label, Baidu `conclusionType=4`) and usually means retry or fallback. A provider that cannot judge returns an `error` verdict result instead of failing the call, so callers always receive one shape.
- **Hits** carry the normalised label, the provider's own label (`providerLabel`), the provider's own confidence score, and the matched keywords. Hits are detail for callers to locate and review; the top-level `verdict` is the authoritative judgement. There is deliberately no per-hit verdict and no aggregate label or score: confidence is per label, so a framework-wide severity scale would invent a calibration the provider never supplied.
- **Scope**: this version supports synchronous text moderation only. `input.content` is the text to review; there is no `modality` field. The strict input schema rejects the legacy `modality` field rather than silently treating non-text input as text.

Whether content is allowed is FastGPT's decision; this layer reports the verdict and the hits and nothing more. **Strictness** belongs to the provider: its console-side policy identifier or score thresholds reach the plugin through the plugin's own `secretSchema`, so the framework neither normalises a review level nor rewrites the verdict against a threshold. `POST /moderation/check` is synchronous and returns `ModerationResult` directly. If asynchronous moderation is needed later, it will use a separately designed async interface rather than adding a status envelope to this synchronous contract.

## Remote Debug Design

Remote debugging lets developers run plugins locally and temporarily attach them to a FastGPT test environment. It is a debug connection layer, not a production plugin runtime.

Current flow:

1. FastGPT authenticates the current user and resolves `tmbId`.
2. FastGPT calls Plugin Server `POST /plugin/debug-sessions` to enable the debug channel.
3. Plugin Server creates source `debug:tmbId:{tmbId}` and generates a long-lived `connectionKey`. The server persists only `connectionKeyHash`; plaintext key is returned only on creation or refresh.
4. Local CLI runs `fastgpt-plugin dev` and calls `POST /plugin/debug-sessions/connection-key:exchange` with the `connectionKey`.
5. Plugin Server validates the connection key, signs a short-lived WebSocket `connectToken`, and returns `gatewayUrl`, `source`, `connectToken`, and `expiresAt`.
6. CLI connects to Connection Gateway over `gw.ws.v2` and sends `auth(connectToken)` (Gateway notifies Plugin Server via `POST /api/internal/connection-gateway/events` with `inbound.connected` so Plugin Server verifies the pending record and evicts any previous connection for the same `tmbId`), then sends a regular `plugin-debug.metadata` uplink frame (and again on hot reload).
7. Upon receiving the `inbound.frame` event, Plugin Server persists metadata in `PluginDebugConnectionStore` (Redis). When listing plugins, it checks liveness against Gateway and temporarily merges local plugins into the debug source plugin list; tool plugins also appear in the tool list.
8. When FastGPT invokes a debug plugin, Plugin Server opens a stream via Gateway `POST /internal/connections/:connId/stream` (forwarded directly between Pods via lightweight routing in multi-replica deployments). CLI executes the local plugin and streams results back.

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

Debug APIs:

| API | Description |
| --- | --- |
| `POST /plugin/debug-sessions` | Enable a `tmbId`-scoped debug channel. |
| `POST /plugin/debug-sessions/key:refresh` | Refresh the long-lived connection key and close the old Gateway connection. |
| `POST /plugin/debug-sessions/connection-key:exchange` | Exchange the long-lived key for short-lived WebSocket connection info. |
| `GET /plugin/debug-sessions/:tmbId` | Get debug channel status and mounted local plugins. |
| `POST /plugin/debug-sessions/:tmbId/revoke` | Close the current debug connection; key semantics are controlled by server-side state. |

Debug source plugin queries are handled by `DebugPluginRepoOverlay`. It splits requested sources into debug sources and regular sources. Debug sources read local plugin metadata from Plugin Server's `PluginDebugConnectionStore` after checking liveness with Gateway; regular sources continue to read from the persistent plugin repository; results are merged afterwards.

Debug invocation is handled by `ConnectionGatewayDebugRuntimeManager`. It checks that the active connection in `PluginDebugConnectionStore` is connected with `ownerAlive=true` via Gateway, then opens `/internal/connections/:connId/stream` with a `plugin-debug.run` envelope carrying the target `eventName` (`run` for tools, `check` for moderation plugins). CLI receives only a short-lived connect token and does not need `CONNECTION_GATEWAY_AUTH_TOKEN` or `JWT_SECRET`.

For Connection Gateway's dual-role connection pool architecture, `gw.ws.v2` protocol, Pod-to-Pod direct forwarding, uplink sinks, and limits, see [Connection Gateway Design](./connection-gateway-design.md). For upgrading from v1, see [Connection Gateway v2 Upgrade Guide](../upgrade/connection-gateway-v2.md).

## System-Level Plugin Management

System administrators, or root users, can manage system-level plugin status, secrets, and runtime parameters.

### Plugin Status Configuration

Plugins can have three statuses:

- Normal: the plugin is available for normal use.
- Pending offline: the plugin is marked for offline. Existing workflows continue to run, but the plugin can no longer be added to new workflows.
- Offline: the plugin cannot be used.

### System Secret Configuration

System-level plugins can configure "system secrets" that other users in the system can reuse when invoking the plugin. Secrets are hosted by the plugin service. Callers reference them through plugin configuration and never access plaintext secrets directly.

### Local Process Pool Parameters

Each runnable plugin (tool or moderation) can configure four runtime parameters.

![config](../imgs/process-pool-runtime-config.png)

- Minimum worker nodes: default `0`. If set above `0`, worker nodes are warmed up when the plugin is registered or its configuration is updated, and the service tries to maintain at least this many Pods. This fits high-IO and cold-start-sensitive plugins.
- Maximum worker nodes: default `5`. When no Pod is available and the current Pod count has not reached the limit, the scheduler scales out. CPU-heavy plugins can raise this value to use multiple cores, while also considering host memory and `POOL_MAX_TOTAL_PODS`.
- Node timeout: default `120000ms`. This is the execution timeout for one plugin call inside a Pod and can be raised for long-running plugins.
- Maximum concurrent requests per node: default `10`. This is the maximum number of concurrent requests one Pod can process. High-IO and low-CPU plugins can raise it; CPU-heavy plugins should keep it lower.

### Local Process Pool Scheduling

`local-pool` manages Pods and request queues per plugin service. After a call enters a service, scheduling proceeds as follows:

1. Prefer an existing available Pod and dispatch the request immediately.
2. If no Pod is available and `pods + pendingPods < maxPods`, create a new Pod first and dispatch the current request after startup succeeds.
3. If `maxPods` has been reached, startup backoff is active, or a Pod cannot be created temporarily, the request enters a bounded queue.
4. When a Pod is released, startup succeeds, configuration is updated, or a crash is recovered, the queue continues to drain.
5. When queue length reaches `maxQueueSize`, new requests are rejected. Requests also fail after waiting longer than `queueTimeout`.

The queue is the backpressure mechanism after capacity is exhausted. Scale-out does not depend on the queue being full. `pendingPods` count toward capacity to prevent concurrent cold starts from exceeding `maxPods`.

### Environment Variables

Environment variables provide default runtime parameters and global limits:

| Environment variable | Description |
| --- | --- |
| `PLUGIN_SERVER_VERSION` | Optional SemVer override for the plugin server version exposed via `GET /api/plugin/features` and used for `engines.pluginServer` compatibility checks; falls back to `apps/server/package.json` when unset or invalid. |
| `POOL_HEALTH_CHECK_INTERVAL` | Health check interval in milliseconds. The process pool checks registered plugin services at this interval. |
| `POOL_MAX_TOTAL_PODS` | Total limit for all plugin Pods in the current server process. This quota is checked during plugin registration and configuration updates. |
| `POOL_SERVICE_MIN_PODS` | Default minimum worker nodes for one plugin. |
| `POOL_SERVICE_MAX_PODS` | Default maximum worker nodes for one plugin. |
| `POOL_SERVICE_IDLE_TIMEOUT` | Pod idle recycle time in milliseconds. |
| `POOL_SERVICE_POD_TIMEOUT` | Execution timeout for one plugin call in milliseconds. |
| `POOL_SERVICE_MAX_CONCURRENT_REQUESTS_PER_POD` | Default maximum concurrent requests for one Pod. |
| `POOL_SERVICE_MAX_REQUESTS_PER_POD` | Maximum requests one Pod can process before replacement; this reduces memory leak risk from long-running processes. |
| `POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB` | V8 old-space limit for one Pod process, in MB. |
| `POOL_SERVICE_POD_ALLOW_NET` | Whether to add Node `--allow-net` to Pod processes. Defaults to `false`; keep it disabled for the Node 22 production Docker image, and enable it only for Node 26+ local development when a plugin needs direct network access. This is not runtime SSRF protection. |
| `POOL_SERVICE_POD_NODE_OPTIONS` | Optional `NODE_OPTIONS` string passed to each Pod process (empty by default; host `NODE_OPTIONS` is not inherited). |
| `POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD` | Time between `SIGTERM` and forced `SIGKILL`, in milliseconds. |
| `POOL_SERVICE_MAX_QUEUE_SIZE` | Maximum request queue capacity for one plugin service. New requests are rejected after this limit. |
| `POOL_SERVICE_QUEUE_TIMEOUT` | Maximum time a request can wait in queue for an available Pod, in milliseconds. |
| `POOL_SERVICE_STARTUP_RETRY_BASE_DELAY` | Base delay for exponential backoff after Pod startup timeout, in milliseconds. |
| `POOL_SERVICE_STARTUP_RETRY_MAX_DELAY` | Maximum delay for exponential backoff after Pod startup timeout, in milliseconds. |
| `CONNECTION_GATEWAY_BASE_URL` | Gateway internal HTTP base URL for Plugin Server. |
| `CONNECTION_GATEWAY_PUBLIC_URL` | WebSocket URL returned to CLI. |
| `CONNECTION_GATEWAY_AUTH_TOKEN` | Bearer token used by Plugin Server for Gateway internal API. |
| `CONNECTION_GATEWAY_DEBUG_REQUEST_TIMEOUT_MS` | Timeout while waiting for CLI responses during remote debug invocation. |

Pod startup errors are recorded and classified. Consecutive non-timeout startup failures trigger startup circuit breaking after the threshold is reached, preventing more Pods from being created. Startup timeouts are treated as resource pressure, enter exponential backoff, and retry later. For detailed scheduling, recycling, and metrics design, see [Process Pool Design](./process-pool-design.md).

### Local Runtime Security Boundary

The local-pool runtime starts each Pod with an explicit working directory, a minimal environment, isolated home and temporary directories, bounded V8 old space, and Node.js file-system permissions. IPC messages are schema-validated, and reverse host calls are authorized from plugin manifest permissions. Pod shutdown targets the whole POSIX process group and escalates from `SIGTERM` to `SIGKILL` after the configured grace period. `POOL_SERVICE_POD_NODE_OPTIONS` is an operator-trusted override forwarded directly to Pods as `NODE_OPTIONS` without flag validation (unset by default; host `NODE_OPTIONS` is not inherited). Because Node.js honors permission-relaxing flags in `NODE_OPTIONS` alongside `--permission`, only configure trusted runtime flags.

In the production image, `/app` remains root-owned and read-only to the `fastgpt` user. Runtime cache files live under the writable `LOCAL_FILE_BASE_PATH`; the image default is `/runtime/cache/fastgpt-plugin`. Cache directories use mode `0700`, and cache files use mode `0600`.

The production image uses Node 22, so `POOL_SERVICE_POD_ALLOW_NET` must remain `false`. Node 26+ local development may set it to `true` when a plugin needs direct network access, although the Node network permission flag may still emit an experimental warning. Installation URL SSRF checks only cover package downloads, not network requests made by running plugin code. Deployments using local-pool must enforce runtime SSRF protection at the process or container network boundary, such as a network namespace or transparent egress proxy that blocks loopback, link-local, private, metadata, and IPv6 ULA destinations after DNS resolution and on redirects. CPU, total memory, and process-count hard limits likewise require container or cgroup controls; the V8 heap limit only bounds managed heap.
