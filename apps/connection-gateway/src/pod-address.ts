import os, { type NetworkInterfaceInfo } from 'node:os';

export type ResolveGatewayInternalUrlInput = {
  explicitUrl?: string;
  podIp?: string;
  port: number;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
};

/**
 * 解析当前 Gateway Pod 的内网可达 HTTP 地址（用于多副本 Pod 间直连转发）。
 * 优先级：显式 CONNECTION_GATEWAY_INTERNAL_URL → K8s POD_IP → 容器非回环 IPv4（eth0 优先）→ 127.0.0.1。
 */
export function resolveGatewayInternalUrl(input: ResolveGatewayInternalUrlInput): string {
  const explicit = input.explicitUrl?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, '');
  }

  const podIp = input.podIp?.trim();
  if (podIp) {
    return formatHttpAddress(podIp, input.port);
  }

  const detected = detectNonLoopbackIpv4(input.interfaces ?? os.networkInterfaces());
  return formatHttpAddress(detected ?? '127.0.0.1', input.port);
}

function detectNonLoopbackIpv4(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>
): string | undefined {
  const names = Object.keys(interfaces).sort((left, right) => {
    // K8s / Sealos 容器的业务网卡通常为 eth0，优先选中。
    if (left === 'eth0' && right !== 'eth0') return -1;
    if (right === 'eth0' && left !== 'eth0') return 1;
    return left.localeCompare(right);
  });

  for (const name of names) {
    const entries = interfaces[name];
    if (!entries) {
      continue;
    }

    for (const entry of entries) {
      if (!entry.internal && entry.family === 'IPv4' && entry.address) {
        return entry.address;
      }
    }
  }

  return undefined;
}

function formatHttpAddress(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}
