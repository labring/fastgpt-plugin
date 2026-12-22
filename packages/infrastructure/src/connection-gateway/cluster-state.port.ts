import type {
  GatewayConnId,
  GatewayNamespace,
  GatewayRole
} from '@fastgpt-plugin/connection-gateway-protocol';

export type GatewayNodeInfo = {
  nodeId: string;
  podAddr: string;
  roles: GatewayRole[];
  startedAt: number;
  updatedAt: number;
  expiresAt: number;
};

export type GatewayConnectionRoute = {
  connId: GatewayConnId;
  namespace: GatewayNamespace;
  nodeId: string;
  podAddr: string;
  connectedAt: number;
  lastSeenAt: number;
  expiresAt: number;
};

/**
 * 集群轻状态协调接口：承载节点心跳、连接路由与分布式租约。
 * 默认提供 Redis（多副本生产）与 Memory（单副本/单测）两种实现。
 */
export interface ClusterStatePort {
  upsertNodeHeartbeat(
    node: Omit<GatewayNodeInfo, 'updatedAt' | 'expiresAt'>,
    ttlMs: number,
    now?: number
  ): Promise<void>;
  listAliveNodes(role?: GatewayRole, now?: number): Promise<GatewayNodeInfo[]>;
  removeNode(nodeId: string): Promise<void>;

  setConnectionRoute(route: GatewayConnectionRoute, ttlMs: number): Promise<void>;
  getConnectionRoute(connId: GatewayConnId, now?: number): Promise<GatewayConnectionRoute | null>;
  renewConnectionRoute(
    connId: GatewayConnId,
    nodeId: string,
    ttlMs: number,
    now?: number
  ): Promise<boolean>;
  deleteConnectionRoute(connId: GatewayConnId, expectedNodeId?: string): Promise<boolean>;

  acquireLease(
    resourceKey: string,
    ownerNodeId: string,
    ttlMs: number,
    now?: number
  ): Promise<boolean>;
  renewLease(
    resourceKey: string,
    ownerNodeId: string,
    ttlMs: number,
    now?: number
  ): Promise<boolean>;
  releaseLease(resourceKey: string, ownerNodeId: string): Promise<boolean>;
  getLeaseOwner(resourceKey: string, now?: number): Promise<string | null>;

  publishBroadcast(channel: string, message: string): Promise<void>;
  subscribeBroadcast(
    channel: string,
    handler: (message: string) => void
  ): Promise<() => Promise<void>>;

  close?(): Promise<void>;
}
