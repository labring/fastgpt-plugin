import { AlertTriangle, Cpu, HardDrive, Server, Users } from 'lucide-react';

import {
  formatBytes,
  formatCount,
  formatCpuMs,
  formatDurationMs,
  formatServerVersion,
  formatTimestamp,
  tenantIdOf,
  toNumber
} from '../format';
import type {
  CoworkerdNodeSummary,
  CoworkerdStatusResponse,
  CoworkerdTenantRecord,
  CoworkerdUsageResponse
} from '../types';

type OverviewViewProps = {
  status: CoworkerdStatusResponse | null;
  nodes: CoworkerdNodeSummary[];
  tenants: CoworkerdTenantRecord[];
  usage24h: CoworkerdUsageResponse | null;
  onNavigate: (tab: 'nodes' | 'tenants' | 'usage', tenantId?: string) => void;
};

export function OverviewView({
  status,
  nodes,
  tenants,
  usage24h,
  onNavigate
}: OverviewViewProps) {
  const effectiveNodes = nodes.length ? nodes : (status?.nodes ?? []);
  const reachableNodes = effectiveNodes.filter(
    (n) => n.reachable === true && !n.drain?.draining && n.state !== 'draining'
  ).length;
  const drainingNodes = effectiveNodes.filter(
    (n) => n.drain?.draining || n.state === 'draining'
  ).length;

  const activeTenants = tenants.filter((t) => (t.status ?? 'active') === 'active').length;
  const trackedWorkers = effectiveNodes.reduce(
    (max, n) => Math.max(max, n.deployment?.progress?.workers ?? 0),
    0
  );
  const totalProcesses = effectiveNodes.reduce((sum, n) => sum + (n.processes?.length ?? 0), 0);
  const activeSuspects = effectiveNodes.reduce(
    (sum, n) => sum + (Array.isArray(n.suspects) ? n.suspects.length : 0),
    0
  );

  const apiVersion = formatServerVersion(status?.apiserver?.version);

  return (
    <>
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">
            <span>在线节点</span>
            <Server size={14} />
          </div>
          <div className="kpi-value mono">
            {reachableNodes} / {effectiveNodes.length}
          </div>
          <div className="kpi-meta">
            {drainingNodes > 0 ? `${drainingNodes} 个节点 Draining` : `apiserver ${apiVersion}`}
            {totalProcesses > 0 ? ` · ${totalProcesses} 进程` : ''}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>活跃租户 / 已追踪 Worker</span>
            <Users size={14} />
          </div>
          <div className="kpi-value mono">
            {activeTenants} / {trackedWorkers}
          </div>
          <div className="kpi-meta">
            共 {tenants.length} 个租户 · 隔离 Suspects: {activeSuspects}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>近 24h 请求 / CPU</span>
            <Cpu size={14} />
          </div>
          <div className="kpi-value mono">
            {usage24h?.total?.unavailable ? '不可用' : formatCount(usage24h?.total?.requests)}
          </div>
          <div className="kpi-meta mono">
            CPU {formatCpuMs(usage24h?.total?.cpuMs)}
            {usage24h?.total?.complete === false ? ' (部分)' : ''}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>近 24h 出网 / Isolate</span>
            <HardDrive size={14} />
          </div>
          <div className="kpi-value mono">
            {usage24h?.total?.unavailable ? '不可用' : formatBytes(usage24h?.total?.egressBytes)}
          </div>
          <div className="kpi-meta mono">
            Isolate {(toNumber(usage24h?.total?.isolateMs) / 1000).toFixed(1)} s · 日志{' '}
            {formatCount(usage24h?.total?.logLines)} 行
          </div>
        </div>
      </div>

      {status?.storage?.lastCounterError && (
        <div className="alert warn">
          <AlertTriangle size={16} />
          <div>
            <strong>控制面存储计数告警：</strong>
            <span className="mono">{status.storage.lastCounterError}</span>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">集群节点概览</h2>
            <div className="card-sub">
              Control Plane 实例: <span className="mono">{status?.apiserver?.instance ?? '—'}</span>{' '}
              · 启动时间:{' '}
              <span className="mono">
                {formatTimestamp(status?.apiserver?.startedAtUnixMs ?? status?.apiserver?.startedAt)}
              </span>
              {status?.apiserver?.storageEndpoint ? (
                <>
                  {' '}
                  · 存储: <span className="mono">{status.apiserver.storageEndpoint}</span>
                </>
              ) : null}
            </div>
          </div>
          <button className="btn sm" onClick={() => onNavigate('nodes')}>
            节点进程明细
          </button>
        </div>

        {effectiveNodes.length === 0 ? (
          <div className="empty-state">暂无已注册节点</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Node ID</th>
                  <th>状态</th>
                  <th>版本</th>
                  <th>进程池</th>
                  <th>沙箱</th>
                  <th>已加载租户 / Worker</th>
                  <th>摘要延迟</th>
                </tr>
              </thead>
              <tbody>
                {effectiveNodes.map((node) => {
                  const isDraining = node.drain?.draining || node.state === 'draining';
                  const badgeClass = !node.reachable ? 'err' : isDraining ? 'warn' : 'ok';
                  const stateLabel = !node.reachable
                    ? 'unreachable'
                    : isDraining
                      ? 'draining'
                      : (node.state ?? 'ready');
                  const procCount = node.processes?.length ?? 0;
                  return (
                    <tr key={node.nodeId} className="clickable" onClick={() => onNavigate('nodes')}>
                      <td className="mono">
                        <strong>{node.nodeId}</strong>
                        {node.problem && (
                          <div style={{ color: 'var(--err)', fontSize: 11 }}>{node.problem}</div>
                        )}
                      </td>
                      <td>
                        <span className={`badge ${badgeClass}`}>{stateLabel}</span>
                      </td>
                      <td className="mono">{node.version?.server ?? '—'}</td>
                      <td className="mono">
                        {procCount > 0
                          ? `${procCount} 进程`
                          : node.configuration
                            ? `${node.configuration.count ?? '?'} + ${node.configuration.quarantineProcesses ?? '?'}q`
                            : '—'}
                      </td>
                      <td>
                        <span className={`badge ${node.sandbox?.active ? 'ok' : ''}`}>
                          {node.sandbox?.mode ?? '—'}
                          {node.sandbox?.active ? ' (on)' : ''}
                        </span>
                      </td>
                      <td className="mono">
                        {node.deployment?.progress?.tenants ?? '—'} /{' '}
                        {node.deployment?.progress?.workers ?? '—'}
                      </td>
                      <td className="mono">{formatDurationMs(node.summaryAgeMs)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-header">
          <h2 className="card-title">租户快捷入口</h2>
          <button className="btn sm" onClick={() => onNavigate('tenants')}>
            管理全部租户
          </button>
        </div>
        {tenants.length === 0 ? (
          <div className="empty-state">暂无租户</div>
        ) : (
          <div className="toolbar">
            {tenants.slice(0, 18).map((t) => {
              const id = tenantIdOf(t);
              return (
                <button
                  key={id}
                  className="btn sm mono"
                  onClick={() => onNavigate('tenants', id)}
                >
                  <span
                    className={`dot ${(t.status ?? 'active') === 'active' ? 'ok' : 'warn'}`}
                  />
                  {id}
                </button>
              );
            })}
            {tenants.length > 18 && (
              <span className="card-sub">+{tenants.length - 18} 个更多租户</span>
            )}
          </div>
        )}
      </div>
    </>
  );
}
