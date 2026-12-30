import {
  AlertTriangle,
  CheckCircle2,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal,
  Trash2,
  X
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { consoleApi,ConsoleApiError } from '../api';
import { formatLogTime, formatTimestamp, normalizeWorkerId, shortHash } from '../format';
import type {
  CoworkerdDeploymentStatus,
  CoworkerdLogLine,
  CoworkerdLogNodeStatus,
  CoworkerdSecretMetadata,
  CoworkerdWorkerRecord
} from '../types';

type WorkerDrawerProps = {
  tenantId: string;
  workerId: string;
  readOnly: boolean;
  onClose: () => void;
  onMutated: () => void;
  onNotify: (kind: 'ok' | 'err', text: string) => void;
};

type DrawerTab = 'overview' | 'versions' | 'logs';

const MAX_LOG_BUFFER = 1500;

export function WorkerDrawer({
  tenantId,
  workerId,
  readOnly,
  onClose,
  onMutated,
  onNotify
}: WorkerDrawerProps) {
  const normalizedWorkerId = normalizeWorkerId(tenantId, workerId);
  const [tab, setTab] = useState<DrawerTab>('overview');
  const [worker, setWorker] = useState<CoworkerdWorkerRecord | null>(null);
  const [secrets, setSecrets] = useState<CoworkerdSecretMetadata[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [uncertainWarning, setUncertainWarning] = useState('');

  // Limits form
  const [cpuMsInput, setCpuMsInput] = useState('');
  const [memoryMiBInput, setMemoryMiBInput] = useState('');
  const [savingLimits, setSavingLimits] = useState(false);
  const [deployStatus, setDeployStatus] = useState<CoworkerdDeploymentStatus | null>(null);

  // Remove Worker confirmation
  const [removeConfirm, setRemoveConfirm] = useState('');
  const [removing, setRemoving] = useState(false);

  // Versions action state
  const [busyVersion, setBusyVersion] = useState('');

  // Logs state
  const [sinceMinutes, setSinceMinutes] = useState<number>(60);
  const [logLimit, setLogLimit] = useState<number>(200);
  const [levelFilter, setLevelFilter] = useState<string>('all');
  const [logKeyword, setLogKeyword] = useState('');
  const hasLoadedLogsRef = useRef(false);
  const [logLines, setLogLines] = useState<CoworkerdLogLine[]>([]);
  const [logNodes, setLogNodes] = useState<CoworkerdLogNodeStatus[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState('');
  const [following, setFollowing] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const followAbortRef = useRef<AbortController | null>(null);
  const terminalRef = useRef<HTMLDivElement | null>(null);

  const loadWorkerDetail = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [detail, secretsRes] = await Promise.all([
        consoleApi.getWorker(tenantId, normalizedWorkerId),
        consoleApi.listSecrets(tenantId, normalizedWorkerId).catch(() => ({ secrets: [] }))
      ]);
      setWorker(detail);
      setSecrets(secretsRes.secrets ?? []);
      setCpuMsInput(detail.limits?.cpuMs != null ? String(detail.limits.cpuMs) : '');
      setMemoryMiBInput(detail.limits?.memoryMiB != null ? String(detail.limits.memoryMiB) : '');
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 Worker 详情失败');
    } finally {
      setLoading(false);
    }
  }, [tenantId, normalizedWorkerId]);

  useEffect(() => {
    void loadWorkerDetail();
  }, [loadWorkerDetail]);

  const stopFollow = useCallback(() => {
    followAbortRef.current?.abort();
    followAbortRef.current = null;
    setFollowing(false);
  }, []);

  useEffect(() => {
    return () => {
      stopFollow();
    };
  }, [stopFollow]);

  const fetchSnapshotLogs = useCallback(async () => {
    stopFollow();
    setLogsLoading(true);
    setLogsError('');
    try {
      const since = sinceMinutes > 0 ? Date.now() - sinceMinutes * 60_000 : undefined;
      const res = await consoleApi.getWorkerLogs(tenantId, normalizedWorkerId, {
        since,
        limit: logLimit
      });
      setLogLines(res.lines ?? []);
      setLogNodes(res.nodes ?? []);
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : '获取日志失败');
    } finally {
      setLogsLoading(false);
    }
  }, [logLimit, sinceMinutes, stopFollow, tenantId, normalizedWorkerId]);

  const startFollowLogs = useCallback(async () => {
    stopFollow();
    setLogsError('');
    setLogLines([]);
    const controller = new AbortController();
    followAbortRef.current = controller;
    setFollowing(true);

    try {
      const since = sinceMinutes > 0 ? Date.now() - sinceMinutes * 60_000 : undefined;
      await consoleApi.streamWorkerLogs(
        tenantId,
        normalizedWorkerId,
        { since, limit: logLimit },
        {
          onNodes: (nodes) => setLogNodes(nodes),
          onLine: (line) => {
            setLogLines((prev) => {
              const next = [...prev, line];
              return next.length > MAX_LOG_BUFFER ? next.slice(next.length - MAX_LOG_BUFFER) : next;
            });
          }
        },
        controller.signal
      );
    } catch (err) {
      if (!controller.signal.aborted) {
        setLogsError(err instanceof Error ? err.message : '实时日志流断开');
      }
    } finally {
      if (followAbortRef.current === controller) {
        followAbortRef.current = null;
      }
      setFollowing(false);
    }
  }, [logLimit, sinceMinutes, stopFollow, tenantId, normalizedWorkerId]);

  useEffect(() => {
    hasLoadedLogsRef.current = false;
  }, [tenantId, normalizedWorkerId]);

  useEffect(() => {
    if (tab === 'logs' && !hasLoadedLogsRef.current && !following) {
      hasLoadedLogsRef.current = true;
      void fetchSnapshotLogs();
    }
  }, [tab, following, fetchSnapshotLogs]);

  useEffect(() => {
    if (tab !== 'logs' && following) {
      stopFollow();
    }
  }, [tab, following, stopFollow]);

  useEffect(() => {
    if (autoScroll && terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  }, [logLines, autoScroll]);

  const filteredLogs = useMemo(() => {
    const kw = logKeyword.trim().toLowerCase();
    return logLines.filter((line) => {
      const level = (line.level ?? 'log').toLowerCase();
      if (levelFilter !== 'all' && level !== levelFilter) return false;
      if (!kw) return true;
      const haystack = `${line.nodeId ?? ''} ${line.versionId ?? ''} ${line.message ?? ''}`.toLowerCase();
      return haystack.includes(kw);
    });
  }, [logLines, levelFilter, logKeyword]);

  const checkPropagation = async (change: { writer: string; sequence: string } | null | undefined) => {
    if (!change?.writer || !change?.sequence) return;
    try {
      const status = await consoleApi.getDeploymentStatus(tenantId, change.writer, change.sequence);
      setDeployStatus(status);
    } catch {
      // Non-fatal check
    }
  };

  const handleMutationError = (err: unknown, fallbackMessage: string) => {
    if (err instanceof ConsoleApiError && err.code === 'DEPLOYMENT_OUTCOME_UNKNOWN') {
      const attempted = err.detail?.attemptedRevision;
      setUncertainWarning(
        `收到 503 DEPLOYMENT_OUTCOME_UNKNOWN${attempted ? ` (attemptedRevision=${String(attempted)})` : ''}：写入可能已提交但未能确认传播，请先刷新查看当前状态，严禁自动重试。`
      );
      onNotify('err', '部署结果未知（DEPLOYMENT_OUTCOME_UNKNOWN），请刷新核对状态');
      return;
    }
    const message = err instanceof Error ? err.message : fallbackMessage;
    onNotify('err', message);
  };

  const handleSaveLimits = async () => {
    setSavingLimits(true);
    setUncertainWarning('');
    setDeployStatus(null);
    try {
      const limits: { cpuMs?: number | null; memoryMiB?: number | null } = {};
      limits.cpuMs = cpuMsInput.trim() === '' ? null : Number.parseInt(cpuMsInput.trim(), 10);
      limits.memoryMiB =
        memoryMiBInput.trim() === '' ? null : Number.parseInt(memoryMiBInput.trim(), 10);
      if (
        (limits.cpuMs !== null && (!Number.isInteger(limits.cpuMs) || limits.cpuMs <= 0)) ||
        (limits.memoryMiB !== null && (!Number.isInteger(limits.memoryMiB) || limits.memoryMiB <= 0))
      ) {
        onNotify('err', 'CPU ms 和 Memory MiB 必须为正整数，或留空以继承租户/节点默认值');
        return;
      }
      const res = await consoleApi.updateWorkerLimits(tenantId, normalizedWorkerId, limits);
      onNotify('ok', res.unchanged ? 'Limits 未变化' : '已更新 Worker Limits');
      await checkPropagation(res.change);
      await loadWorkerDetail();
      onMutated();
    } catch (err) {
      handleMutationError(err, '更新 Limits 失败');
    } finally {
      setSavingLimits(false);
    }
  };

  const handleActivateVersion = async (versionId: string) => {
    setBusyVersion(versionId);
    setUncertainWarning('');
    setDeployStatus(null);
    try {
      const res = await consoleApi.activateVersion(tenantId, normalizedWorkerId, versionId);
      onNotify('ok', res.unchanged ? `${versionId} 已是当前激活版本` : `已激活版本 ${versionId}`);
      await checkPropagation(res.change);
      await loadWorkerDetail();
      onMutated();
    } catch (err) {
      handleMutationError(err, `激活版本 ${versionId} 失败`);
    } finally {
      setBusyVersion('');
    }
  };

  const handleDeleteVersion = async (versionId: string) => {
    setBusyVersion(versionId);
    setUncertainWarning('');
    try {
      await consoleApi.deleteVersion(tenantId, normalizedWorkerId, versionId);
      onNotify('ok', `已删除历史版本 ${versionId}`);
      await loadWorkerDetail();
      onMutated();
    } catch (err) {
      handleMutationError(err, `删除版本 ${versionId} 失败`);
    } finally {
      setBusyVersion('');
    }
  };

  const handleRemoveWorker = async () => {
    if (removeConfirm.trim() !== normalizedWorkerId) return;
    setRemoving(true);
    setUncertainWarning('');
    try {
      await consoleApi.deleteWorker(tenantId, normalizedWorkerId);
      onNotify('ok', `已停止并移除 Worker ${normalizedWorkerId}`);
      setRemoveConfirm('');
      await loadWorkerDetail();
      onMutated();
    } catch (err) {
      handleMutationError(err, '移除 Worker 失败');
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div style={{ minWidth: 0 }}>
            <div className="toolbar" style={{ marginBottom: 4 }}>
              <span className="badge accent mono">{tenantId}</span>
              {worker && (
                <span className={`badge ${worker.valid && worker.activeVersion ? 'ok' : 'warn'}`}>
                  {worker.activeVersion ? (worker.valid ? 'serving' : 'invalid') : 'stopped'}
                </span>
              )}
            </div>
            <div className="mono" style={{ fontSize: 15, fontWeight: 650, wordBreak: 'break-all' }}>
              {normalizedWorkerId}
            </div>
          </div>

          <div className="toolbar">
            <button className="btn sm" onClick={() => void loadWorkerDetail()} disabled={loading}>
              <RefreshCw size={12} />
            </button>
            <button className="btn sm" onClick={onClose}>
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="drawer-body">
          <div className="tabs" style={{ marginBottom: 0 }}>
            <button
              className={`tab-btn ${tab === 'overview' ? 'active' : ''}`}
              onClick={() => setTab('overview')}
            >
              概览与 Limits
            </button>
            <button
              className={`tab-btn ${tab === 'versions' ? 'active' : ''}`}
              onClick={() => setTab('versions')}
            >
              版本 ({worker?.versions?.length ?? 0})
            </button>
            <button
              className={`tab-btn ${tab === 'logs' ? 'active' : ''}`}
              onClick={() => setTab('logs')}
            >
              <Terminal size={12} style={{ marginRight: 5, verticalAlign: -1 }} />
              实时日志
            </button>
          </div>

          {error && (
            <div className="alert err">
              <AlertTriangle size={15} />
              <span>{error}</span>
            </div>
          )}

          {uncertainWarning && (
            <div className="alert warn">
              <AlertTriangle size={15} />
              <span>{uncertainWarning}</span>
            </div>
          )}

          {deployStatus && (
            <div className={`alert ${deployStatus.complete ? 'ok' : 'warn'}`}>
              <CheckCircle2 size={15} />
              <span className="mono">
                节点传播状态: {deployStatus.confirmed} 已确认 / {deployStatus.unconfirmed} 待确认
                {deployStatus.complete ? ' (complete)' : ''}
              </span>
            </div>
          )}

          {tab === 'overview' && worker && (
            <>
              <div className="card">
                <div className="card-header">
                  <h3 className="card-title">基础信息</h3>
                </div>
                <div className="form-grid" style={{ fontSize: 12 }}>
                  <div>
                    <div className="card-sub">激活版本</div>
                    <div className="mono">{worker.activeVersion ?? 'none (tombstone / stopped)'}</div>
                  </div>
                  <div>
                    <div className="card-sub">有效性</div>
                    <div className="mono">
                      {worker.valid ? 'valid' : `invalid (${worker.reason ?? 'unknown'})`}
                    </div>
                  </div>
                </div>
              </div>

              <div className="card">
                <div className="card-header">
                  <div>
                    <h3 className="card-title">资源 Limits (PATCH /workers/{'{w}'})</h3>
                    <div className="card-sub">留空表示清除覆盖，继承租户默认或节点默认上限</div>
                  </div>
                </div>
                <div className="form-grid">
                  <div className="field">
                    <label>CPU 时间预算 (cpuMs)</label>
                    <input
                      className="input mono"
                      type="number"
                      min={1}
                      placeholder="继承默认值"
                      value={cpuMsInput}
                      disabled={readOnly || savingLimits}
                      onChange={(e) => setCpuMsInput(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>内存配额 (memoryMiB)</label>
                    <input
                      className="input mono"
                      type="number"
                      min={1}
                      placeholder="继承默认值"
                      value={memoryMiBInput}
                      disabled={readOnly || savingLimits}
                      onChange={(e) => setMemoryMiBInput(e.target.value)}
                    />
                  </div>
                </div>
                <div className="toolbar" style={{ marginTop: 12 }}>
                  <button
                    className="btn primary"
                    disabled={readOnly || savingLimits}
                    onClick={() => void handleSaveLimits()}
                  >
                    {savingLimits ? '保存中...' : '保存 Limits'}
                  </button>
                  {readOnly && <span className="card-sub">只读模式下不可修改</span>}
                </div>
              </div>

              <div className="card">
                <div className="card-header">
                  <h3 className="card-title">路由 ({worker.routes?.length ?? 0})</h3>
                </div>
                {!worker.routes?.length ? (
                  <div className="card-sub">无 HTTP 路由</div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Host</th>
                          <th>Path Prefix</th>
                          <th>状态</th>
                        </tr>
                      </thead>
                      <tbody>
                        {worker.routes.map((route, i) => (
                          <tr key={`${route.host}${route.pathPrefix}-${i}`}>
                            <td className="mono">{route.host}</td>
                            <td className="mono">{route.pathPrefix}</td>
                            <td>
                              <span className={`badge ${route.effective === false ? 'warn' : 'ok'}`}>
                                {route.effective === false ? 'inactive' : 'effective'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="card">
                <div className="card-header">
                  <h3 className="card-title">Secrets 元数据 ({secrets.length})</h3>
                  <span className="card-sub">仅展示名称与字节长度，不展示明文</span>
                </div>
                {secrets.length === 0 ? (
                  <div className="card-sub">无已配置 Secret</div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>名称</th>
                          <th>大小</th>
                          <th>设置时间</th>
                        </tr>
                      </thead>
                      <tbody>
                        {secrets.map((s) => (
                          <tr key={s.name}>
                            <td className="mono">{s.name}</td>
                            <td className="mono">{s.bytes ?? '—'} B</td>
                            <td className="mono">
                              {s.problem ? (
                                <span style={{ color: 'var(--err)' }}>{s.problem}</span>
                              ) : (
                                formatTimestamp(s.setAtUnixMs)
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {!readOnly && (
                <div className="card" style={{ borderColor: 'rgba(248, 113, 113, 0.35)' }}>
                  <div className="card-header">
                    <div>
                      <h3 className="card-title" style={{ color: 'var(--err)' }}>
                        停止 / 移除 Worker
                      </h3>
                      <div className="card-sub">
                        清除 activeVersion 和路由（保留历史版本与 Secrets）；如果已无版本与路由则释放名称配额。
                      </div>
                    </div>
                  </div>
                  <div className="toolbar">
                    <input
                      className="input mono"
                      style={{ flex: 1, minWidth: 220 }}
                      placeholder={`输入 ${normalizedWorkerId} 确认移除`}
                      value={removeConfirm}
                      onChange={(e) => setRemoveConfirm(e.target.value)}
                    />
                    <button
                      className="btn danger"
                      disabled={removing || removeConfirm.trim() !== normalizedWorkerId}
                      onClick={() => void handleRemoveWorker()}
                    >
                      <Trash2 size={13} />
                      {removing ? '移除中...' : '确认移除'}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {tab === 'versions' && worker && (
            <div className="card">
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Version ID</th>
                      <th>Revision</th>
                      <th>Package Hash</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!(worker.versions?.length ?? 0) ? (
                      <tr>
                        <td colSpan={4} className="empty-state">
                          无存储版本
                        </td>
                      </tr>
                    ) : (
                      worker.versions!.map((v) => {
                        const isActive = v.versionId === worker.activeVersion;
                        const isBusy = busyVersion === v.versionId;
                        return (
                          <tr key={v.versionId}>
                            <td className="mono">
                              <strong>{shortHash(v.versionId, 28)}</strong>{' '}
                              {isActive && <span className="badge ok">active</span>}
                              {v.problem && (
                                <div style={{ color: 'var(--err)', fontSize: 11 }}>{v.problem}</div>
                              )}
                            </td>
                            <td className="mono">{v.uploadedRevision ?? '—'}</td>
                            <td className="mono">{shortHash(v.contentHash, 14)}</td>
                            <td>
                              <div className="toolbar">
                                {!isActive && (
                                  <button
                                    className="btn sm primary"
                                    disabled={readOnly || isBusy}
                                    onClick={() => void handleActivateVersion(v.versionId)}
                                  >
                                    <RotateCcw size={11} />
                                    激活 / 回滚
                                  </button>
                                )}
                                {!isActive && (
                                  <button
                                    className="btn sm danger"
                                    disabled={readOnly || isBusy}
                                    onClick={() => void handleDeleteVersion(v.versionId)}
                                  >
                                    <Trash2 size={11} />
                                    删除
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {tab === 'logs' && (
            <>
              <div className="toolbar">
                <select
                  className="select"
                  value={sinceMinutes}
                  onChange={(e) => setSinceMinutes(Number(e.target.value))}
                >
                  <option value={10}>近 10 分钟</option>
                  <option value={60}>近 1 小时</option>
                  <option value={360}>近 6 小时</option>
                  <option value={1440}>近 24 小时</option>
                  <option value={0}>全部缓存</option>
                </select>
                <select
                  className="select"
                  value={logLimit}
                  onChange={(e) => setLogLimit(Number(e.target.value))}
                >
                  <option value={200}>200 行</option>
                  <option value={500}>500 行</option>
                  <option value={1000}>1000 行</option>
                </select>
                <select
                  className="select"
                  value={levelFilter}
                  onChange={(e) => setLevelFilter(e.target.value)}
                >
                  <option value="all">全部级别</option>
                  <option value="error">error</option>
                  <option value="warn">warn</option>
                  <option value="info">info</option>
                  <option value="log">log</option>
                </select>
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 140 }}
                  placeholder="过滤关键词..."
                  value={logKeyword}
                  onChange={(e) => setLogKeyword(e.target.value)}
                />
              </div>

              <div className="toolbar">
                <button
                  className="btn sm"
                  onClick={() => void fetchSnapshotLogs()}
                  disabled={logsLoading}
                >
                  <RefreshCw size={12} />
                  拉取快照
                </button>
                {following ? (
                  <button className="btn sm danger" onClick={stopFollow}>
                    <Square size={12} />
                    停止实时流
                  </button>
                ) : (
                  <button className="btn sm primary" onClick={() => void startFollowLogs()}>
                    <Play size={12} />
                    实时 Follow (SSE)
                  </button>
                )}
                <button className="btn sm" onClick={() => setLogLines([])}>
                  清空
                </button>
                <label className="card-sub" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={autoScroll}
                    onChange={(e) => setAutoScroll(e.target.checked)}
                  />
                  自动滚底
                </label>
                <div className="spacer" />
                {following && <span className="badge ok">SSE 连接中</span>}
                <span className="card-sub mono">{filteredLogs.length} 行</span>
              </div>

              {logNodes.some((n) => !n.reachable) && (
                <div className="alert warn">
                  <AlertTriangle size={14} />
                  <span>
                    部分节点不可达：
                    {logNodes
                      .filter((n) => !n.reachable)
                      .map((n) => `${n.nodeId} (${n.problem ?? 'unreachable'})`)
                      .join(', ')}
                  </span>
                </div>
              )}

              {logsError && (
                <div className="alert err">
                  <AlertTriangle size={14} />
                  <span>{logsError}</span>
                </div>
              )}

              <div className="log-terminal" ref={terminalRef}>
                {filteredLogs.length === 0 ? (
                  <div style={{ color: '#64748b', padding: 12 }}>
                    {logsLoading
                      ? '正在加载日志...'
                      : following
                        ? '等待新的 Worker 日志输出...'
                        : '暂无匹配日志'}
                  </div>
                ) : (
                  filteredLogs.map((line, index) => {
                    const level = (line.level ?? 'log').toLowerCase();
                    const levelClass =
                      level === 'error'
                        ? 'log-level-error'
                        : level === 'warn'
                          ? 'log-level-warn'
                          : level === 'info'
                            ? 'log-level-info'
                            : 'log-level-log';
                    return (
                      <div className="log-line" key={`${line.atUnixMs ?? 0}-${index}`}>
                        <span style={{ color: '#64748b' }}>{formatLogTime(line.atUnixMs)}</span>
                        <span style={{ color: '#94a3b8' }}>{line.nodeId ?? '—'}</span>
                        <span className={levelClass}>
                          {line.dropped !== undefined ? 'drop' : level}
                        </span>
                        <span>
                          {line.dropped !== undefined
                            ? `[dropped ${line.dropped} lines over ${line.linesPerSecond ?? '?'} lines/s]`
                            : line.message}
                          {line.truncated ? ` [truncated from ${line.messageBytes}B]` : ''}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
