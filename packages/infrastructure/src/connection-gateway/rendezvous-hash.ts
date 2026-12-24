import { createHash } from 'node:crypto';

/**
 * Rendezvous Hashing (HRW)：给定 endpointId 与存活节点集合，确定性选择权重最高的归属节点。
 * 节点增删时仅迁移最小必要比例（约 1/N）的 endpoint，无需维护虚拟节点环状态。
 */
export function pickRendezvousOwner(endpointId: string, aliveNodeIds: string[]): string | null {
  if (aliveNodeIds.length === 0) {
    return null;
  }

  let bestNode: string | null = null;
  let bestScore = '';

  for (const nodeId of aliveNodeIds) {
    const score = createHash('sha256').update(`${nodeId}\0${endpointId}`).digest('hex');
    if (bestNode === null || score > bestScore || (score === bestScore && nodeId < bestNode)) {
      bestNode = nodeId;
      bestScore = score;
    }
  }

  return bestNode;
}

export function selectOwnedEndpoints(
  endpointIds: string[],
  nodeId: string,
  aliveNodeIds: string[]
): Set<string> {
  const owned = new Set<string>();
  if (!aliveNodeIds.includes(nodeId)) {
    return owned;
  }

  for (const endpointId of endpointIds) {
    if (pickRendezvousOwner(endpointId, aliveNodeIds) === nodeId) {
      owned.add(endpointId);
    }
  }

  return owned;
}
