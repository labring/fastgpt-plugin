import { AlertTriangle, Cpu, ShieldCheck } from 'lucide-react';

import { formatDurationMs, formatTimestamp } from '../format';
import type { CoworkerdNodeSummary } from '../types';

type NodesViewProps = {
  nodes: CoworkerdNodeSummary[];
};

export function NodesView({ nodes }: NodesViewProps) {
  if (nodes.length === 0) {
    return (
      <div className="card">
        <div className="empty-state">控制面未返回节点列表（/v1/nodes 为空）</div>
      </div>
    );
  }

  return (
    <>
      {nodes.map((node) => {
        const isDraining = node.drain?.draining || node.state === 'draining';
        const badgeClass = !node.reachable ? 'err' : isDraining ? 'warn' : 'ok';
        const cfg = node.configuration;
        const processes = node.processes ?? [];
        const suspects = node.suspects;

        return (
          <div className="card" key={node.nodeId}>
            <div className="card-header">
              <div>
                <h2 className="card-title mono">
                  <span className={`dot ${badgeClass}`} />
                  {node.nodeId}
                  <span className={`badge ${badgeClass}`}>
                    {!node.reachable ? 'unreachable' : isDraining ? 'draining' : (node.state ?? 'ready')}
                  </span>
                </h2>
                <div className="card-sub mono">
                  coworkerd {node.version?.server ?? '—'}
                  {node.address ? ` · ${node.address}` : ''}
                  {` · 摘要年龄 ${formatDurationMs(node.summaryAgeMs)}`}
                  {node.lastHeartbeatAgeMs != null
                    ? ` · 心跳 ${formatDurationMs(node.lastHeartbeatAgeMs)}`
                    : ''}
                </div>
              </div>

              <div className="toolbar">
                <span className="badge mono">
                  <Cpu size={12} />
                  默认上限 {cfg?.cpuLimitMs ?? '—'} ms / {cfg?.memoryLimitMiB ?? '—'} MiB
                </span>
                <span className={`badge ${node.sandbox?.active ? 'ok' : ''}`}>
                  <ShieldCheck size={12} />
                  Sandbox: {node.sandbox?.mode ?? '—'}
                  {node.sandbox?.active ? ' (active)' : ''}
                </span>
              </div>
            </div>

            {node.problem && (
              <div className="alert err" style={{ marginBottom: 12 }}>
                <AlertTriangle size={15} />
                <span className="mono">{node.problem}</span>
              </div>
            )}

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Process ID</th>
                    <th>类别</th>
                    <th>状态</th>
                    <th>PID</th>
                    <th>Generation</th>
                    <th>轮转次数</th>
                  </tr>
                </thead>
                <tbody>
                  {processes.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="empty-state">
                        无进程上报信息
                      </td>
                    </tr>
                  ) : (
                    processes.map((proc) => (
                      <tr key={proc.processId}>
                        <td className="mono">
                          <strong>{proc.processId}</strong>
                        </td>
                        <td>
                          <span
                            className={`badge ${proc.processClass === 'quarantine' ? 'warn' : 'accent'}`}
                          >
                            {proc.processClass ?? 'ordinary'}
                          </span>
                        </td>
                        <td>
                          <span
                            className={`badge ${proc.state === 'ready' || proc.state === 'running' ? 'ok' : 'warn'}`}
                          >
                            {proc.state ?? '—'}
                          </span>
                        </td>
                        <td className="mono">{proc.pid ?? '—'}</td>
                        <td className="mono">{proc.generation ?? '—'}</td>
                        <td className="mono">{proc.rotationCount ?? 0}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div style={{ marginTop: 12, fontSize: 12 }}>
              <strong>隔离可疑租户 (Suspects)：</strong>{' '}
              {suspects === null ? (
                <span className="badge warn">读取失败 (unavailable)</span>
              ) : !suspects || suspects.length === 0 ? (
                <span className="card-sub">无</span>
              ) : (
                <div className="toolbar" style={{ marginTop: 6 }}>
                  {suspects.map((s, idx) => (
                    <span className="badge warn mono" key={`${s.tenant}-${idx}`}>
                      {s.tenant}
                      {s.workerId ? `/${s.workerId}` : ''} · 截止 {formatTimestamp(s.expiresAtUnixMs)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}
