# Connection Gateway Design

Language: [简体中文](./connection-gateway-design.zh.md) | [English](./connection-gateway-design.md)

## Goal & Architectural Boundaries

Connection Gateway is FastGPT's shared **stateful long-lived connection pool infrastructure layer**, built on a strict **two-layer separation**:

- **Upper Layer: Stateless Business Control Planes** (`plugin-server`, future `FastGPT channel-service`, intranet Connector control planes)
  - Own all business semantics: user/team auth, long-lived `connectionKey`, `tmbId / source ↔ connId` mapping, single-active-connection eviction, local debug plugin `metadata` cache, business dedup, and retries.
- **Lower Layer: Business-Agnostic Connection Pool (`apps/connection-gateway`)**
  - **Opaque Payload**: only knows `connId` / `endpointId` / `nodeId` / `namespace` and raw frames; zero dependency on MongoDB or any hardcoded MQ (such as BullMQ).
  - **Split Deployment Roles (`CONNECTION_GATEWAY_ROLES`)**:
    - `inbound`: public WSS ingress pool (`fastgpt-plugin dev`, future intranet Connectors);
    - `outbound`: egress-only persistent connection pool (Feishu WSClient, WeCom, DingTalk Stream) with Rendezvous Hashing sharding and Redis distributed leases;
    - Defaults to `inbound,outbound` (all-in-one); can be split into independent Deployments at SaaS scale.
  - **Explicit Non-Goal**: does not absorb SQL wire-protocol connection poolers (Hyperdrive).

## Extension Points

1. **`ClusterStatePort`**: node heartbeats (ZSET `gw:nodes`, zero `KEYS`), lightweight connection routing (`gw:conn:{connId} -> { nodeId, podAddr }`), and distributed leases (`SET NX PX` + owner-checked Lua renew/release). Ships with `redis` (multi-replica production, independent `gw:` prefix) and `memory` (single-node / unit tests).
2. **`GatewayUplinkSink`**: unified uplink dispatcher for both Inbound and Outbound events (`connected` / `disconnected` / `frame`). Ships with `HttpUplinkSink` (Bearer Auth, `x-gw-event-id` idempotency header, bounded 5xx retries, fast-fail 4xx) with zero MQ lock-in; optional queue sinks (`redis-stream`, `bullmq`, `nats`, `kafka`) can be plugged in without touching gateway core.
3. **`OutboundDriver`**: thin platform protocol adapter. `OutboundPoolManager` guarantees `await uplinkSink.deliver(event)` succeeds before invoking platform `ack()` (at-least-once).

## Pod-to-Pod Direct Forwarding (Zero Per-Session Redis Mailbox)

- Eliminates per-session `redis.duplicate() + XREAD BLOCK` loops; Redis connection count stays `O(Pods)` regardless of external connection count.
- Directed cross-pod operations (`GET /send /stream /DELETE`) forward directly over internal HTTP (`HttpNodePeerTransport`) to the owner pod's `podAddr`, carrying `x-gw-forwarded: 1` (loop guard) and `x-gw-target-node: <nodeId>` (IP-reuse guard).
- `podAddr` resolves in order: `CONNECTION_GATEWAY_INTERNAL_URL` → `POD_IP` → auto-detected non-loopback IPv4 (`eth0` preferred), enabling zero-config multi-replica deployment on Kubernetes / Sealos (same-namespace Cilium pod-to-pod networking).

## Inbound Wire Protocol (`gw.ws.v2`)

Built on `ws` with RFC 6455 fragmented frames, text/binary frames, `maxFrameBytes`, and enforced `slowConsumerBufferBytes` backpressure eviction (close code `4003`).

- `Client → Server`: `auth(token)`, `heartbeat`, `frame(frameId?, payload)`, `stream.data`, `stream.end`, `stream.error`.
- `Server → Client`: `authed(connId, namespace, nodeId, heartbeatIntervalMs)`, `heartbeat`, `frame`, `frame.ack(frameId, ok)`, `stream.open(streamId, payload)`, `stream.cancel(streamId, reason?)`, `error`.
- Legacy `connection-gateway.ws.v1` messages are explicitly rejected with `gateway.unsupported_protocol`.

## Internal HTTP API

Authenticated with Bearer `AUTH_TOKEN`; typed client exported from `@fastgpt-plugin/connection-gateway-protocol` (`ConnectionGatewayClient`):

- `GET /health`, `GET /metrics`
- `GET /internal/connections/:connId`
- `POST /internal/connections/:connId/send`
- `POST /internal/connections/:connId/stream` (NDJSON `GatewayStreamChunk` with abort-to-`stream.cancel` propagation)
- `DELETE /internal/connections/:connId`
- `PUT / DELETE /internal/outbound/endpoints/:endpointId`, `GET /internal/outbound/endpoints/:endpointId/status` (redacting secret `config`)

## Environment Variables

See [apps/connection-gateway/.env.template](../../apps/connection-gateway/.env.template).

For upgrading from v1 to v2, including required config and environment variable changes, see [Connection Gateway v2 Upgrade Guide](../upgrade/connection-gateway-v2.md).
