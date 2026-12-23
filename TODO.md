# P0

- [x] model, workflow API 接入
- [x] 反向调用获取用户信息
- [x] 反向调用上传文件实现
- [x] 插件无缝更新，rollout 更新，用户不感知更新过程
- [x] 系统工具 pkg
- [ ] WSS 基础的远程调试

# P1

- [ ] 插件 pkg 统一
  - [ ] 模型
  - [ ] workflow pkg
  - [ ] dataset-source pkg
- [ ] Serverless Runtime 支持

# P2

- [ ] 反向调用拓展
  - [ ] 获取团队信息
  - [ ] 调用模型
  - [ ] 调用知识库

### Gateway metrics monitor UI

**What:** 将 Connection Gateway `/metrics` 接入现有 debug runtime monitor。

**Why:** Gateway 会暴露 active connections、in-flight streams、stream buffer bytes、slow consumers、forwarded requests、Redis RTT、outbound endpoints；接入 UI 后多节点长连接状态更容易排查。

**Context:** PR1 只需要提供稳定 `/metrics` 和 structured logs。UI 接入可以复用现有 runtime monitor 的 requests、latency、queue、crash 展示模式，避免当前 WSS debug 闭环被前端范围拖大。

**Effort:** M
**Priority:** P2
**Depends on:** Gateway `/metrics` schema 稳定、`apps/debug-runtime-monitor` 数据模型扩展

### Outbound IM Platform Drivers

**What:** Implement concrete `OutboundDriver` adapters (Feishu WSClient, WeCom long-connection, DingTalk Stream) on top of the generic `OutboundPoolManager` + `OutboundShardScheduler`.

**Why:** Connection Gateway now provides the business-agnostic Inbound + Outbound long-connection pool base (`ClusterStatePort`, `GatewayUplinkSink`, `OutboundDriver`, Rendezvous Hashing + distributed leases). Platform drivers can be added independently without changing gateway core.

**Effort:** M
**Priority:** P2
**Depends on:** Platform SDK protocol integration, upstream FastGPT channel-service webhook receiver

# P3

### uploadFile true streaming multipart

**What:** 将 `InvokeManager.uploadFile()` 从 bounded buffer 上传升级为 true streaming multipart upload。

**Why:** 本次计划会通过 `MAX_FILE_SIZE` 和 byte counter 保护内存；true streaming multipart 可以进一步降低大文件上传内存峰值。

**Context:** 现有实现会 `Buffer.concat()`。WSS debug v0 可以先靠 20MB 上限安全运行；后续需要确认 FastGPT upload endpoint、Node fetch/FormData、multipart streaming 的兼容性。

**Effort:** M
**Priority:** P3
**Depends on:** reverse `uploadFile` v0、FastGPT upload endpoint streaming compatibility 调研

### Pluggable Queue Uplink Sinks (Redis Stream / NATS / BullMQ)

**What:** Add optional `GatewayUplinkSink` queue adapters alongside the built-in `HttpUplinkSink` when high-throughput direct-to-queue delivery is needed.

**Why:** Gateway core stays queue-agnostic (`HttpUplinkSink` works across any language/stack). Direct queue sinks can be plugged into `UplinkSinkRegistry` without touching gateway or driver code.

**Effort:** S
**Priority:** P3
