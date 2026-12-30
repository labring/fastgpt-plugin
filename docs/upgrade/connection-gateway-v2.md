# Connection Gateway v2 Upgrade Guide

Language: [简体中文](./connection-gateway-v2.zh.md) | [English](./connection-gateway-v2.md)

## Scope

This guide applies only to deployments that enable the optional **Connection Gateway** component (the system plugin remote debugging suite).

Deployments that do not run `connection-gateway` require no action.

## Architecture Changes (v1 → v2)

- **Business-agnostic dual-role connection pool**: `apps/connection-gateway` is rebuilt as a dual-role (`inbound` / `outbound`) connection pool (default `CONNECTION_GATEWAY_ROLES=inbound,outbound`).
- **No MongoDB or per-session Redis Mailbox**: Removed the MongoDB dependency and per-connection `XREAD BLOCK` loops. Redis client connections now stay constant at `O(Pods)` regardless of active connections, and Redis Stream is no longer required.
- **Lightweight routing + Pod-to-Pod direct HTTP forwarding**: Cross-Pod operations (status, `send`, `stream`, `DELETE`) look up the owner Pod's `podAddr` via `gw:conn:{connId}` and forward directly over private HTTP with zero Redis payload.
- **Debug control plane moved to `plugin-server`**: `source ↔ activeConnId` mapping, pending auth bindings, single-active eviction, and local debug plugin `metadata` caching now live in `plugin-server`, fed by Gateway callbacks at `POST /api/internal/connection-gateway/events`.
- **WebSocket protocol upgraded to `gw.ws.v2`**: Transport switched to `ws`, providing native RFC 6455 fragmentation, binary frames, frame-size limits, and `slowConsumerBufferBytes` backpressure protection.

## Breaking Changes & Prerequisites

1. **Upgrade all three components together (no mixed versions)**:
   - `apps/connection-gateway`
   - `fastgpt-plugin` (`apps/server`)
   - `@fastgpt-plugin/cli`
   - Legacy CLI clients (`connection-gateway.ws.v1`) are rejected with `gateway.unsupported_protocol`.
   - **FastGPT main service requires no code changes** (`GET /plugin/debug-sessions/:tmbId` remains compatible).
2. **New required uplink callback configuration**:
   - `connection-gateway` must set `CONNECTION_GATEWAY_UPSTREAM_SINKS` so `plugin-debug` delivers uplink events to `plugin-server`'s `POST /api/internal/connection-gateway/events` endpoint.
   - Use a private/internal URL whenever possible (same Compose network or K8s Namespace Service). Omitting `authToken` inside a sink entry reuses Gateway's `AUTH_TOKEN`.
   - Example:
     ```dotenv
     CONNECTION_GATEWAY_UPSTREAM_SINKS={"plugin-debug":{"type":"http","url":"http://fastgpt-plugin:3000/api/internal/connection-gateway/events"}}
     ```
3. **Network connectivity**:
   - Existing: `plugin-server → connection-gateway` (HTTP `/internal/*` and `/metrics`) and `CLI → connection-gateway` (public WSS).
   - New: `connection-gateway → plugin-server` (private HTTP callback to `/api/internal/connection-gateway/events`).
   - Multi-replica Gateway: Gateway Pods must be able to reach each other over private HTTP on `CONNECTION_GATEWAY_PORT` for cross-Pod forwarding. Do not expose this port or `/internal/*` publicly.
4. **Strict production secret validation**:
   - Gateway `AUTH_TOKEN` and `plugin-server` `CONNECTION_GATEWAY_AUTH_TOKEN` must match and be at least 32 random characters in production.
   - In production, both `connection-gateway` and remote-debug-enabled `plugin-server` (when `CONNECTION_GATEWAY_BASE_URL` is set) strictly enforce `JWT_SECRET` (at least 16 characters, no dev default; 32+ random characters recommended), and both sides must match.

## Environment Variable Migration

### `connection-gateway`

#### Added / Updated

| Variable | Default | Notes |
| --- | --- | --- |
| `CONNECTION_GATEWAY_UPSTREAM_SINKS` | `{}` | **Required for remote debugging.** JSON map from `namespace` (or `*`) to uplink HTTP sink config. Map `plugin-debug` to `plugin-server`'s `/api/internal/connection-gateway/events`. Omitting `authToken` reuses Gateway `AUTH_TOKEN`. |
| `CONNECTION_GATEWAY_STATE_DRIVER` | `redis` | Cluster state driver: `redis` (production multi-replica default) or `memory` (single-replica local dev without Redis). |
| `CONNECTION_GATEWAY_REDIS_PREFIX` | `gw:` | Dedicated Redis key prefix for Gateway, decoupled from business prefixes. |
| `CONNECTION_GATEWAY_ROLES` | `inbound,outbound` | Enabled roles: `inbound`, `outbound`, or `inbound,outbound`. |
| `CONNECTION_GATEWAY_INTERNAL_URL` | empty | Optional explicit private HTTP URL for this Pod (cross-Pod forwarding). Falls back to `POD_IP`, then auto-detected non-loopback IPv4 (preferring `eth0`). |
| `POD_IP` | empty | Optional K8s Downward API `status.podIP` used to resolve `podAddr`. |
| `CONNECTION_GATEWAY_HEARTBEAT_INTERVAL_MS` | `5000` | Suggested client heartbeat interval and node heartbeat interval (ms). |
| `CONNECTION_GATEWAY_NODE_HEARTBEAT_TTL_MS` | `15000` | Node heartbeat TTL (ms). |
| `CONNECTION_GATEWAY_LEASE_TTL_MS` | `15000` | Connection route and outbound distributed lease TTL (ms). |
| `CONNECTION_GATEWAY_OUTBOUND_RECONCILE_INTERVAL_MS` | `10000` | Fallback outbound shard reconciliation interval (ms). |
| `CONNECTION_GATEWAY_MAX_IN_FLIGHT_PER_CONNECTION` | `50` | Maximum concurrent in-flight streams/requests per connection. |
| `CONNECTION_GATEWAY_MAX_FRAME_BYTES` | `1048576` | Maximum WebSocket frame/message size in bytes. |
| `JWT_SECRET` | dev default | HMAC secret for inbound WS connect tokens. **Strictly enforced in production** (>= 16 chars, no default; 32+ recommended) and must match `plugin-server`. |

#### Removed / Obsolete (safe to delete)

- `CONNECTION_GATEWAY_AUTH_TOKEN` (Gateway reads `AUTH_TOKEN` only)
- `CONNECTION_GATEWAY_SESSION_TTL_MS`
- `CONNECTION_GATEWAY_OWNER_LEASE_TTL_MS`
- `CONNECTION_GATEWAY_MAILBOX_*`
- `CONNECTION_GATEWAY_MAX_SESSIONS_PER_SUBJECT`
- `CONNECTION_GATEWAY_MAX_IN_FLIGHT_PER_SESSION`
- `CONNECTION_GATEWAY_MAX_ENVELOPE_BYTES`
- `CONNECTION_GATEWAY_TCP_PORT`

See [apps/connection-gateway/.env.template](../../apps/connection-gateway/.env.template) and [docker-compose.connection-gateway.yml](../../docker-compose.connection-gateway.yml) for full templates.

### `plugin-server` (`apps/server`)

| Variable | Default | Notes |
| --- | --- | --- |
| `CONNECTION_GATEWAY_BASE_URL` | unset | Gateway internal HTTP API base URL; disables remote debugging when unset. |
| `CONNECTION_GATEWAY_PUBLIC_URL` | `ws://localhost:3011/connection-gateway/v1` | Public WSS URL returned to the local CLI. |
| `CONNECTION_GATEWAY_AUTH_TOKEN` | dev fallback | Required in production when remote debugging is enabled (>= 32 chars). Must match Gateway `AUTH_TOKEN`. Used for both outbound Gateway calls and authenticating `POST /api/internal/connection-gateway/events` callbacks. |
| `JWT_SECRET` | dev default | Strictly enforced in production when remote debugging is enabled (>= 16 chars, no default; 32+ recommended). Must match Gateway. |
| `CONNECTION_GATEWAY_DEBUG_SESSION_TTL_MS` | `86400000` | Optional sliding TTL (ms) for active debug connection cache; renewed on liveness checks and invocations. |
| `CONNECTION_GATEWAY_DEBUG_TICKET_TTL_MS` | `300000` | Optional TTL (ms) for short-lived CLI `connectToken`. |
| `CONNECTION_GATEWAY_DEBUG_REQUEST_TIMEOUT_MS` | `120000` | Optional timeout (ms) waiting for streaming responses from the local debug plugin. |

See [apps/server/.env.template](../../apps/server/.env.template) for the full template.

## Upgrade Steps

1. **Prepare configuration and secrets**:
   - Confirm Gateway `AUTH_TOKEN` and `plugin-server` `CONNECTION_GATEWAY_AUTH_TOKEN` match and meet production length requirements (>= 32 chars).
   - Confirm `JWT_SECRET` matches on both sides and is a strong random secret (production >= 16 chars, 32+ recommended).
   - Add `CONNECTION_GATEWAY_UPSTREAM_SINKS`, `CONNECTION_GATEWAY_STATE_DRIVER`, `CONNECTION_GATEWAY_REDIS_PREFIX`, and `CONNECTION_GATEWAY_ROLES` (plus `CONNECTION_GATEWAY_INTERNAL_URL` or `POD_IP` as needed for multi-replica deployments) to `connection-gateway`, and remove obsolete variables.
2. **Upgrade and restart `fastgpt-plugin` (`apps/server`) first**:
   - Ensures `POST /api/internal/connection-gateway/events` is ready to receive callbacks.
3. **Upgrade and restart `connection-gateway`**:
   - **No Redis data migration is required**: legacy `connection-gateway:sessions:*` / `connection-gateway:mailbox:*` keys expire naturally, existing `connectionKey` values remain valid, and Redis Stream is no longer required.
4. **Upgrade CLI and reconnect**:
   - Developers upgrade `@fastgpt-plugin/cli` to the matching release and re-run `fastgpt-plugin dev --connect '<connectionUrl>'` to connect over `gw.ws.v2`.

## Post-Upgrade Verification

1. **Health check**: Call Gateway `GET /health` and confirm healthy status and expected `nodeId`.
2. **Metrics check**: Call `GET /metrics` with `Authorization: Bearer <AUTH_TOKEN>` and confirm `activeConnections`, `inFlightStreams`, and `outbound.*` are reported.
3. **Channel & callback check**: Enable or reuse a debug channel in FastGPT, run the upgraded `fastgpt-plugin dev`, and confirm status moves from `enabled` to `connected`.
4. **Plugin listing & invocation**: Confirm local plugins appear under `debug:tmbId:{tmbId}` and run one test invocation to verify the response comes from the local plugin.

## Rollback

No destructive Redis schema changes are made and existing `connectionKey` values stay compatible. To roll back:

1. Roll back `connection-gateway`, `fastgpt-plugin`, and `@fastgpt-plugin/cli` together to v1.
2. Restore v1 environment variables (such as `CONNECTION_GATEWAY_SESSION_TTL_MS`) and restart both services.
3. Have developers reconnect with the v1 CLI.
