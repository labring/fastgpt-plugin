import {
  AlertTriangle,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  X
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { consoleApi } from '../api';
import {
  formatBytes,
  formatCount,
  formatCpuMs,
  formatTimestamp,
  normalizeWorkerId,
  shortHash,
  tenantIdOf
} from '../format';
import type {
  CoworkerdCredential,
  CoworkerdTenantDetailResponse,
  CoworkerdTenantRecord,
  CoworkerdWorkerRecord
} from '../types';

import { WorkerDrawer } from './WorkerDrawer';

type TenantsViewProps = {
  tenants: CoworkerdTenantRecord[];
  readOnly: boolean;
  initialTenantId?: string;
  onConsumeInitialTenant?: () => void;
  onRefreshTenants: () => void;
  onNotify: (kind: 'ok' | 'err', text: string) => void;
};

type TenantSubTab = 'workers' | 'policy' | 'credentials' | 'danger';

export function TenantsView({
  tenants,
  readOnly,
  initialTenantId,
  onConsumeInitialTenant,
  onRefreshTenants,
  onNotify
}: TenantsViewProps) {
  const [tenantSearch, setTenantSearch] = useState('');
  const [selectedTenantId, setSelectedTenantId] = useState<string>(initialTenantId ?? '');
  const [subTab, setSubTab] = useState<TenantSubTab>('workers');

  const [detail, setDetail] = useState<CoworkerdTenantDetailResponse | null>(null);
  const [workers, setWorkers] = useState<CoworkerdWorkerRecord[]>([]);
  const [credentials, setCredentials] = useState<CoworkerdCredential[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Workers filters
  const [workerSearch, setWorkerSearch] = useState('');
  const [hideTombstones, setHideTombstones] = useState(true);
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);

  // Create Tenant modal
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newTenantId, setNewTenantId] = useState('');
  const [newTenantNote, setNewTenantNote] = useState('');
  const [creatingTenant, setCreatingTenant] = useState(false);

  // Policy edit state
  const [hostnamesText, setHostnamesText] = useState('');
  const [defaultCpuMs, setDefaultCpuMs] = useState('');
  const [defaultMemoryMiB, setDefaultMemoryMiB] = useState('');
  const [privateNetwork, setPrivateNetwork] = useState(false);
  const [outboundWorker, setOutboundWorker] = useState('');
  const [outboundEntrypoint, setOutboundEntrypoint] = useState('');
  const [outboundParamsText, setOutboundParamsText] = useState('{}');
  const [savingPolicy, setSavingPolicy] = useState(false);

  // Credentials state
  const [credDesc, setCredDesc] = useState('');
  const [credExpireDays, setCredExpireDays] = useState('30');
  const [issuingCred, setIssuingCred] = useState(false);
  const [issuedToken, setIssuedToken] = useState<{ keyId: string; credential: string } | null>(null);

  // Delete Tenant confirmation
  const [deleteTenantConfirm, setDeleteTenantConfirm] = useState('');
  const [deletingTenant, setDeletingTenant] = useState(false);

  useEffect(() => {
    if (initialTenantId) {
      setSelectedTenantId(initialTenantId);
      onConsumeInitialTenant?.();
    }
  }, [initialTenantId, onConsumeInitialTenant]);

  useEffect(() => {
    if (!selectedTenantId && tenants.length > 0) {
      const preferred =
        tenants.find((t) => tenantIdOf(t) === 'system') ??
        tenants.find((t) => tenantIdOf(t) !== 'default') ??
        tenants[0];
      if (preferred) setSelectedTenantId(tenantIdOf(preferred));
    }
  }, [selectedTenantId, tenants]);

  const loadSelectedTenant = useCallback(async () => {
    if (!selectedTenantId) return;
    setLoading(true);
    setError('');
    try {
      const [detailRes, workersRes, credsRes] = await Promise.all([
        consoleApi.getTenant(selectedTenantId),
        consoleApi.listWorkers(selectedTenantId).catch(() => ({ workers: [] })),
        selectedTenantId === 'default'
          ? Promise.resolve({ credentials: [] })
          : consoleApi.listCredentials(selectedTenantId).catch(() => ({ credentials: [] }))
      ]);
      setDetail(detailRes);
      setWorkers(workersRes.workers ?? []);
      setCredentials(credsRes.credentials ?? []);

      const t = detailRes.tenant;
      setHostnamesText((t.hostnames ?? []).join(', '));
      setDefaultCpuMs(t.defaultLimits?.cpuMs != null ? String(t.defaultLimits.cpuMs) : '');
      setDefaultMemoryMiB(
        t.defaultLimits?.memoryMiB != null ? String(t.defaultLimits.memoryMiB) : ''
      );
      setPrivateNetwork(Boolean(t.egress?.privateNetwork));
      setOutboundWorker(t.outbound?.worker ?? '');
      setOutboundEntrypoint(t.outbound?.entrypoint ?? '');
      setOutboundParamsText(
        t.outbound?.params ? JSON.stringify(t.outbound.params, null, 2) : '{}'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载租户详情失败');
    } finally {
      setLoading(false);
    }
  }, [selectedTenantId]);

  useEffect(() => {
    setIssuedToken(null);
    setDeleteTenantConfirm('');
    void loadSelectedTenant();
  }, [loadSelectedTenant]);

  const filteredTenants = useMemo(() => {
    const kw = tenantSearch.trim().toLowerCase();
    return tenants.filter((t) => {
      const id = tenantIdOf(t).toLowerCase();
      const note = (t.note ?? '').toLowerCase();
      return !kw || id.includes(kw) || note.includes(kw);
    });
  }, [tenants, tenantSearch]);

  const tombstoneCount = useMemo(
    () => workers.filter((w) => !w.activeVersion && !(w.versions?.length ?? 0)).length,
    [workers]
  );

  const filteredWorkers = useMemo(() => {
    const kw = workerSearch.trim().toLowerCase();
    return workers.filter((w) => {
      const isTombstone = !w.activeVersion && !(w.versions?.length ?? 0);
      if (hideTombstones && isTombstone) return false;
      if (!kw) return true;
      const hay = `${w.workerId} ${w.activeVersion ?? ''}`.toLowerCase();
      return hay.includes(kw);
    });
  }, [workers, hideTombstones, workerSearch]);

  const handleCreateTenant = async () => {
    setCreatingTenant(true);
    try {
      const body: Record<string, unknown> = {};
      if (newTenantId.trim()) body.id = newTenantId.trim();
      if (newTenantNote.trim()) body.note = newTenantNote.trim();
      const res = await consoleApi.createTenant(body);
      const createdId = tenantIdOf(res.tenant);
      onNotify('ok', `已创建租户 ${createdId}`);
      setShowCreateModal(false);
      setNewTenantId('');
      setNewTenantNote('');
      onRefreshTenants();
      if (createdId) setSelectedTenantId(createdId);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '创建租户失败');
    } finally {
      setCreatingTenant(false);
    }
  };

  const handleSavePolicy = async () => {
    if (!selectedTenantId) return;
    setSavingPolicy(true);
    try {
      const body: Record<string, unknown> = {
        hostnames: hostnamesText
          .split(/[,\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
        egress: { privateNetwork }
      };

      const defaultLimits: Record<string, number> = {};
      if (defaultCpuMs.trim()) defaultLimits.cpuMs = Number.parseInt(defaultCpuMs.trim(), 10);
      if (defaultMemoryMiB.trim()) {
        defaultLimits.memoryMiB = Number.parseInt(defaultMemoryMiB.trim(), 10);
      }
      if (Object.keys(defaultLimits).length > 0) {
        body.defaultLimits = defaultLimits;
      }

      if (outboundWorker.trim()) {
        let parsedParams: Record<string, unknown> = {};
        if (outboundParamsText.trim()) {
          parsedParams = JSON.parse(outboundParamsText) as Record<string, unknown>;
          if (!parsedParams || typeof parsedParams !== 'object' || Array.isArray(parsedParams)) {
            throw new Error('Outbound params 必须是 JSON 对象');
          }
        }
        body.outbound = {
          worker: outboundWorker.trim(),
          ...(outboundEntrypoint.trim() ? { entrypoint: outboundEntrypoint.trim() } : {}),
          params: parsedParams
        };
      } else {
        body.outbound = null;
      }

      await consoleApi.updateTenant(selectedTenantId, body);
      onNotify('ok', `已更新租户 ${selectedTenantId} 配置`);
      await loadSelectedTenant();
      onRefreshTenants();
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '保存租户策略失败');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleIssueCredential = async () => {
    if (!selectedTenantId) return;
    setIssuingCred(true);
    try {
      const days = Number.parseInt(credExpireDays.trim(), 10);
      const body: { description?: string; expiresAtUnixMs?: number } = {};
      if (credDesc.trim()) body.description = credDesc.trim();
      if (Number.isFinite(days) && days > 0) {
        body.expiresAtUnixMs = Date.now() + days * 86_400_000;
      }
      const res = await consoleApi.createCredential(selectedTenantId, body);
      setIssuedToken({ keyId: res.keyId, credential: res.credential });
      setCredDesc('');
      onNotify('ok', `已签发凭证 ${res.keyId}（仅显示一次）`);
      await loadSelectedTenant();
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '签发凭证失败');
    } finally {
      setIssuingCred(false);
    }
  };

  const handleRevokeCredential = async (keyId: string) => {
    if (!selectedTenantId) return;
    try {
      await consoleApi.revokeCredential(selectedTenantId, keyId);
      onNotify('ok', `已吊销凭证 ${keyId}`);
      await loadSelectedTenant();
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '吊销凭证失败');
    }
  };

  const handleDeleteTenant = async () => {
    if (!selectedTenantId || deleteTenantConfirm.trim() !== selectedTenantId) return;
    setDeletingTenant(true);
    try {
      await consoleApi.deleteTenant(selectedTenantId);
      onNotify('ok', `租户 ${selectedTenantId} 已删除`);
      setDeleteTenantConfirm('');
      onRefreshTenants();
      setSelectedTenantId('');
      setDetail(null);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '删除租户失败');
    } finally {
      setDeletingTenant(false);
    }
  };

  const isSystemDefault = selectedTenantId === 'default';

  return (
    <div className="split-layout">
      <div className="card" style={{ padding: 12 }}>
        <div className="toolbar" style={{ marginBottom: 10 }}>
          <div style={{ position: 'relative', flex: 1 }}>
            <input
              className="input"
              style={{ width: '100%' }}
              placeholder="筛选租户..."
              value={tenantSearch}
              onChange={(e) => setTenantSearch(e.target.value)}
            />
          </div>
          {!readOnly && (
            <button
              className="btn sm primary"
              title="新建租户"
              onClick={() => setShowCreateModal(true)}
            >
              <Plus size={13} />
            </button>
          )}
        </div>

        <div className="tenant-list">
          {filteredTenants.length === 0 ? (
            <div className="empty-state">无匹配租户</div>
          ) : (
            filteredTenants.map((t) => {
              const id = tenantIdOf(t);
              const status = t.status ?? 'active';
              return (
                <button
                  key={id}
                  className={`tenant-row ${selectedTenantId === id ? 'active' : ''}`}
                  onClick={() => setSelectedTenantId(id)}
                >
                  <div style={{ minWidth: 0 }}>
                    <div
                      className="mono"
                      style={{
                        fontWeight: 600,
                        fontSize: 13,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {id}
                    </div>
                    {t.note && (
                      <div className="card-sub" style={{ fontSize: 11 }}>
                        {t.note}
                      </div>
                    )}
                  </div>
                  <span className={`badge ${status === 'active' ? 'ok' : 'warn'}`}>{status}</span>
                </button>
              );
            })
          )}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
        {!selectedTenantId ? (
          <div className="card">
            <div className="empty-state">请从左侧选择一个租户查看详情</div>
          </div>
        ) : (
          <>
            <div className="card">
              <div className="card-header" style={{ marginBottom: 10 }}>
                <div>
                  <h2 className="card-title mono">
                    {selectedTenantId}
                    <span
                      className={`badge ${(detail?.tenant?.status ?? 'active') === 'active' ? 'ok' : 'warn'}`}
                    >
                      {detail?.tenant?.status ?? 'active'}
                    </span>
                    {detail?.tenant?.egress?.privateNetwork && (
                      <span className="badge warn">privateNetwork: on</span>
                    )}
                  </h2>
                  <div className="card-sub mono">
                    创建于 {formatTimestamp(detail?.tenant?.createdAtUnixMs)} · Workers:{' '}
                    {detail?.counts?.workers ?? workers.length} · Versions:{' '}
                    {detail?.counts?.versions ?? '—'} · Secrets: {detail?.counts?.secrets ?? '—'}
                    {detail?.usageLast24h && !detail.usageLast24h.unavailable
                      ? ` · 24h: ${formatCount(detail.usageLast24h.requests)} req / ${formatCpuMs(detail.usageLast24h.cpuMs)} / ${formatBytes(detail.usageLast24h.egressBytes)}`
                      : ''}
                  </div>
                </div>
                <button
                  className="btn sm"
                  onClick={() => void loadSelectedTenant()}
                  disabled={loading}
                >
                  <RefreshCw size={12} />
                  刷新
                </button>
              </div>

              <div className="tabs" style={{ marginBottom: 0 }}>
                <button
                  className={`tab-btn ${subTab === 'workers' ? 'active' : ''}`}
                  onClick={() => setSubTab('workers')}
                >
                  Workers ({workers.length})
                </button>
                <button
                  className={`tab-btn ${subTab === 'policy' ? 'active' : ''}`}
                  onClick={() => setSubTab('policy')}
                >
                  <Shield size={12} style={{ marginRight: 5, verticalAlign: -1 }} />
                  策略与配额
                </button>
                <button
                  className={`tab-btn ${subTab === 'credentials' ? 'active' : ''}`}
                  onClick={() => setSubTab('credentials')}
                >
                  <KeyRound size={12} style={{ marginRight: 5, verticalAlign: -1 }} />
                  凭证 ({credentials.length})
                </button>
                {!readOnly && !isSystemDefault && (
                  <button
                    className={`tab-btn ${subTab === 'danger' ? 'active' : ''}`}
                    onClick={() => setSubTab('danger')}
                  >
                    危险操作
                  </button>
                )}
              </div>
            </div>

            {error && (
              <div className="alert err">
                <AlertTriangle size={15} />
                <span>{error}</span>
              </div>
            )}

            {subTab === 'workers' && (
              <div className="card">
                <div className="toolbar" style={{ marginBottom: 12 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 220 }}>
                    <Search size={14} color="var(--text-muted)" />
                    <input
                      className="input"
                      style={{ width: '100%' }}
                      placeholder="按 Worker ID 或版本搜索..."
                      value={workerSearch}
                      onChange={(e) => setWorkerSearch(e.target.value)}
                    />
                  </div>
                  <label className="card-sub" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={hideTombstones}
                      onChange={(e) => setHideTombstones(e.target.checked)}
                    />
                    隐藏已删除占位 ({tombstoneCount})
                  </label>
                </div>

                {filteredWorkers.length === 0 ? (
                  <div className="empty-state">
                    {loading ? '加载中...' : '当前租户下无匹配 Worker'}
                  </div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Worker ID</th>
                          <th>状态</th>
                          <th>激活版本</th>
                          <th>Limits</th>
                          <th>路由</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredWorkers.map((w) => {
                          const displayWorkerId = normalizeWorkerId(selectedTenantId, w.workerId);
                          const isTombstone = !w.activeVersion && !(w.versions?.length ?? 0);
                          return (
                            <tr
                              key={displayWorkerId}
                              className="clickable"
                              onClick={() => setSelectedWorkerId(displayWorkerId)}
                            >
                              <td className="mono">{shortHash(displayWorkerId, 36)}</td>
                              <td>
                                {isTombstone ? (
                                  <span className="badge">tombstone</span>
                                ) : w.activeVersion && w.valid ? (
                                  <span className="badge ok">serving</span>
                                ) : (
                                  <span className="badge warn">
                                    {w.activeVersion ? 'invalid' : 'stopped'}
                                  </span>
                                )}
                              </td>
                              <td className="mono">{shortHash(w.activeVersion, 18)}</td>
                              <td className="mono" style={{ fontSize: 12 }}>
                                {w.limits?.cpuMs ?? '—'} ms / {w.limits?.memoryMiB ?? '—'} MiB
                              </td>
                              <td className="mono" style={{ fontSize: 12 }}>
                                {w.routes?.length
                                  ? `${w.routes[0].host}${w.routes[0].pathPrefix}${w.routes.length > 1 ? ` (+${w.routes.length - 1})` : ''}`
                                  : '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {subTab === 'policy' && detail && (
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {isSystemDefault && (
                  <div className="alert warn">
                    <AlertTriangle size={15} />
                    <span>系统保留租户 default 仅支持只读查看。</span>
                  </div>
                )}

                <div className="form-grid">
                  <div className="field">
                    <label>默认 CPU 上限 (defaultLimits.cpuMs)</label>
                    <input
                      className="input mono"
                      type="number"
                      placeholder="跟随节点默认"
                      disabled={readOnly || isSystemDefault}
                      value={defaultCpuMs}
                      onChange={(e) => setDefaultCpuMs(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>默认内存上限 (defaultLimits.memoryMiB)</label>
                    <input
                      className="input mono"
                      type="number"
                      placeholder="跟随节点默认"
                      disabled={readOnly || isSystemDefault}
                      value={defaultMemoryMiB}
                      onChange={(e) => setDefaultMemoryMiB(e.target.value)}
                    />
                  </div>
                </div>

                <div className="field">
                  <label>绑定域名 (hostnames，逗号或换行分隔)</label>
                  <input
                    className="input mono"
                    placeholder="例如 app.example.com"
                    disabled={readOnly || isSystemDefault}
                    value={hostnamesText}
                    onChange={(e) => setHostnamesText(e.target.value)}
                  />
                </div>

                <div className="field">
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={privateNetwork}
                      disabled={readOnly || isSystemDefault}
                      onChange={(e) => setPrivateNetwork(e.target.checked)}
                    />
                    允许访问私有网络 (egress.privateNetwork)
                  </label>
                </div>

                <div className="form-grid">
                  <div className="field">
                    <label>Outbound 策略 Worker (tenant/worker，留空则解绑)</label>
                    <input
                      className="input mono"
                      placeholder="例如 platform/egress-policy"
                      disabled={readOnly || isSystemDefault}
                      value={outboundWorker}
                      onChange={(e) => setOutboundWorker(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Outbound Entrypoint (可选)</label>
                    <input
                      className="input mono"
                      placeholder="默认 default export"
                      disabled={readOnly || isSystemDefault}
                      value={outboundEntrypoint}
                      onChange={(e) => setOutboundEntrypoint(e.target.value)}
                    />
                  </div>
                </div>

                {outboundWorker.trim() && (
                  <div className="field">
                    <label>Outbound Params (JSON 对象)</label>
                    <textarea
                      className="textarea mono"
                      rows={4}
                      disabled={readOnly || isSystemDefault}
                      value={outboundParamsText}
                      onChange={(e) => setOutboundParamsText(e.target.value)}
                    />
                  </div>
                )}

                {!readOnly && !isSystemDefault && (
                  <div className="toolbar">
                    <button
                      className="btn primary"
                      disabled={savingPolicy}
                      onClick={() => void handleSavePolicy()}
                    >
                      {savingPolicy ? '保存中...' : '保存租户策略'}
                    </button>
                  </div>
                )}

                <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                  <h3 className="card-title" style={{ marginBottom: 8 }}>
                    当前配额 (Quotas)
                  </h3>
                  <div className="form-grid">
                    {Object.entries(detail.tenant.quotas ?? {}).map(([k, v]) => (
                      <div key={k} className="endpoint-pill mono" style={{ justifyContent: 'space-between' }}>
                        <span style={{ color: 'var(--text-muted)' }}>{k}</span>
                        <strong>{String(v)}</strong>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {subTab === 'credentials' && (
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {issuedToken && (
                  <div className="alert ok" style={{ flexDirection: 'column', gap: 8 }}>
                    <div>
                      <strong>新凭证已签发 ({issuedToken.keyId}) — 仅展示一次，请立即保存：</strong>
                    </div>
                    <div className="toolbar" style={{ width: '100%' }}>
                      <code
                        className="mono"
                        style={{
                          flex: 1,
                          wordBreak: 'break-all',
                          padding: '6px 8px',
                          background: 'var(--bg)',
                          borderRadius: 4
                        }}
                      >
                        {issuedToken.credential}
                      </code>
                      <button
                        className="btn sm"
                        onClick={() => {
                          void navigator.clipboard.writeText(issuedToken.credential);
                          onNotify('ok', '已复制到剪贴板');
                        }}
                      >
                        <Copy size={12} />
                        复制
                      </button>
                    </div>
                  </div>
                )}

                {!readOnly && !isSystemDefault && (
                  <div className="toolbar">
                    <input
                      className="input"
                      style={{ flex: 1, minWidth: 180 }}
                      placeholder="凭证备注 (description)"
                      value={credDesc}
                      onChange={(e) => setCredDesc(e.target.value)}
                    />
                    <input
                      className="input mono"
                      style={{ width: 120 }}
                      type="number"
                      min={0}
                      placeholder="有效天数 (0=永不过期)"
                      value={credExpireDays}
                      onChange={(e) => setCredExpireDays(e.target.value)}
                    />
                    <button
                      className="btn primary"
                      disabled={issuingCred}
                      onClick={() => void handleIssueCredential()}
                    >
                      <Plus size={13} />
                      {issuingCred ? '签发中...' : '签发租户凭证'}
                    </button>
                  </div>
                )}

                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Key ID</th>
                        <th>备注</th>
                        <th>创建时间</th>
                        <th>状态 / 过期时间</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {credentials.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="empty-state">
                            无已签发凭证
                          </td>
                        </tr>
                      ) : (
                        credentials.map((c) => {
                          const revoked = Boolean(c.revokedAtUnixMs);
                          return (
                            <tr key={c.keyId}>
                              <td className="mono">{c.keyId}</td>
                              <td>{c.description ?? '—'}</td>
                              <td className="mono">{formatTimestamp(c.createdAtUnixMs)}</td>
                              <td className="mono">
                                {revoked ? (
                                  <span className="badge err">
                                    已吊销 ({formatTimestamp(c.revokedAtUnixMs)})
                                  </span>
                                ) : c.expiresAtUnixMs ? (
                                  formatTimestamp(c.expiresAtUnixMs)
                                ) : (
                                  <span className="badge ok">永不过期</span>
                                )}
                              </td>
                              <td>
                                {!revoked && !readOnly && (
                                  <button
                                    className="btn sm danger"
                                    onClick={() => void handleRevokeCredential(c.keyId)}
                                  >
                                    吊销
                                  </button>
                                )}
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

            {subTab === 'danger' && !readOnly && !isSystemDefault && (
              <div className="card" style={{ borderColor: 'rgba(248, 113, 113, 0.45)' }}>
                <div className="card-header">
                  <div>
                    <h3 className="card-title" style={{ color: 'var(--err)' }}>
                      永久删除租户 {selectedTenantId}
                    </h3>
                    <div className="card-sub">
                      Coworkerd v0.7 会立即停止该租户服务并清理全部 Worker、Secrets、Namespaces 与凭证，且该租户 ID 将被永久保留不可再次创建。
                    </div>
                  </div>
                </div>
                <div className="toolbar">
                  <input
                    className="input mono"
                    style={{ flex: 1, minWidth: 220 }}
                    placeholder={`请输入 "${selectedTenantId}" 确认删除`}
                    value={deleteTenantConfirm}
                    onChange={(e) => setDeleteTenantConfirm(e.target.value)}
                  />
                  <button
                    className="btn danger"
                    disabled={deletingTenant || deleteTenantConfirm.trim() !== selectedTenantId}
                    onClick={() => void handleDeleteTenant()}
                  >
                    <Trash2 size={13} />
                    {deletingTenant ? '删除中...' : '永久删除租户'}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {selectedWorkerId && selectedTenantId && (
        <WorkerDrawer
          tenantId={selectedTenantId}
          workerId={selectedWorkerId}
          readOnly={readOnly}
          onClose={() => setSelectedWorkerId(null)}
          onMutated={() => void loadSelectedTenant()}
          onNotify={onNotify}
        />
      )}

      {showCreateModal && (
        <div className="modal-backdrop" onClick={() => setShowCreateModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="card-header" style={{ marginBottom: 0 }}>
              <h3 className="card-title">新建租户 (POST /v1/tenants)</h3>
              <button className="btn sm" onClick={() => setShowCreateModal(false)}>
                <X size={14} />
              </button>
            </div>
            <div className="field">
              <label>租户 ID（1~63 位小写字母、数字和连字符；留空则由服务端自动生成）</label>
              <input
                className="input mono"
                placeholder="例如 team-acme"
                value={newTenantId}
                onChange={(e) => setNewTenantId(e.target.value)}
              />
            </div>
            <div className="field">
              <label>备注 (note，可选)</label>
              <input
                className="input"
                placeholder="描述该租户用途"
                value={newTenantNote}
                onChange={(e) => setNewTenantNote(e.target.value)}
              />
            </div>
            <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setShowCreateModal(false)}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={creatingTenant}
                onClick={() => void handleCreateTenant()}
              >
                {creatingTenant ? '创建中...' : '创建'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
