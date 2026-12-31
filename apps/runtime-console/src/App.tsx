import {
  Activity,
  AlertTriangle,
  BarChart3,
  Lock,
  LogOut,
  Moon,
  RefreshCw,
  Server,
  Sun,
  Users
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { NodesView } from './components/NodesView';
import { OverviewView } from './components/OverviewView';
import { TenantsView } from './components/TenantsView';
import { UsageView } from './components/UsageView';
import { consoleApi, ConsoleApiError, getSavedConsoleToken, saveConsoleToken } from './api';
import type {
  CoworkerdNodeSummary,
  CoworkerdStatusResponse,
  CoworkerdTenantRecord,
  CoworkerdUsageResponse,
  PublicConsoleInfo
} from './types';

type NavTab = 'overview' | 'nodes' | 'tenants' | 'usage';

type ToastItem = {
  id: number;
  kind: 'ok' | 'err';
  text: string;
};

const TAB_LABELS: Record<NavTab, string> = {
  overview: '集群总览',
  nodes: '节点与进程',
  tenants: '租户与 Worker',
  usage: '用量统计'
};

export function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return window.localStorage.getItem('runtime_console_theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  const [tab, setTab] = useState<NavTab>('overview');
  const [targetTenantId, setTargetTenantId] = useState<string | undefined>(undefined);

  const [info, setInfo] = useState<PublicConsoleInfo | null>(null);
  const [authNeeded, setAuthNeeded] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [authError, setAuthError] = useState('');

  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [globalError, setGlobalError] = useState('');

  const [status, setStatus] = useState<CoworkerdStatusResponse | null>(null);
  const [nodes, setNodes] = useState<CoworkerdNodeSummary[]>([]);
  const [tenants, setTenants] = useState<CoworkerdTenantRecord[]>([]);
  const [usage24h, setUsage24h] = useState<CoworkerdUsageResponse | null>(null);

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(0);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem('runtime_console_theme', theme);
    } catch {
      // Ignore
    }
  }, [theme]);

  const notify = useCallback((kind: 'ok' | 'err', text: string) => {
    const id = ++toastSeq.current;
    setToasts((prev) => [...prev, { id, kind, text }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 4500);
  }, []);

  const refreshCore = useCallback(async (consoleInfo: PublicConsoleInfo) => {
    setLoading(true);
    setGlobalError('');
    try {
      const now = Date.now();
      const [statusRes, nodesRes, tenantsRes, usageRes] = await Promise.allSettled([
        consoleInfo.coworkerdConfigured ? consoleApi.getStatus() : Promise.resolve(null),
        consoleInfo.coworkerdConfigured ? consoleApi.getNodes() : Promise.resolve(null),
        consoleInfo.coworkerdConfigured ? consoleApi.listTenants() : Promise.resolve(null),
        consoleInfo.coworkerdConfigured
          ? consoleApi.getUsage({ from: now - 24 * 3_600_000, to: now })
          : Promise.resolve(null)
      ]);

      const rejected = [statusRes, nodesRes, tenantsRes].find(
        (r): r is PromiseRejectedResult => r.status === 'rejected'
      );
      if (rejected && rejected.reason instanceof ConsoleApiError && rejected.reason.status === 401) {
        setAuthNeeded(true);
        setAuthError('访问口令无效或已过期，请重新输入');
        return;
      }

      if (statusRes.status === 'fulfilled' && statusRes.value) setStatus(statusRes.value);
      if (nodesRes.status === 'fulfilled' && nodesRes.value) setNodes(nodesRes.value.nodes ?? []);
      if (tenantsRes.status === 'fulfilled' && tenantsRes.value) {
        setTenants(tenantsRes.value.tenants ?? []);
      }
      if (usageRes.status === 'fulfilled' && usageRes.value) setUsage24h(usageRes.value);

      if (statusRes.status === 'rejected') {
        const msg =
          statusRes.reason instanceof Error ? statusRes.reason.message : '无法连接 Coworkerd 控制面';
        setGlobalError(msg);
      }

      setAuthNeeded(false);
      setLastUpdated(new Date());
    } finally {
      setLoading(false);
    }
  }, []);

  const boot = useCallback(async () => {
    try {
      const nextInfo = await consoleApi.getInfo();
      setInfo(nextInfo);
      if (nextInfo.authRequired && !getSavedConsoleToken()) {
        setAuthNeeded(true);
        return;
      }
      await refreshCore(nextInfo);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : '初始化控制台失败');
    }
  }, [refreshCore]);

  useEffect(() => {
    void boot();
  }, [boot]);

  useEffect(() => {
    if (!autoRefresh || !info || authNeeded) return;
    const timer = window.setInterval(() => {
      void refreshCore(info);
    }, info.pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [autoRefresh, info, authNeeded, refreshCore]);

  const handleLogin = async () => {
    setAuthError('');
    saveConsoleToken(tokenInput);
    if (info) {
      await refreshCore(info);
    }
  };

  const handleLogout = () => {
    saveConsoleToken('');
    setTokenInput('');
    setAuthNeeded(true);
  };

  const handleNavigate = (nextTab: 'nodes' | 'tenants' | 'usage', tenantId?: string) => {
    if (tenantId) {
      setTargetTenantId(tenantId);
    }
    setTab(nextTab);
  };

  const handleConsumeInitialTenant = useCallback(() => {
    setTargetTenantId(undefined);
  }, []);

  if (authNeeded) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <div className="brand" style={{ padding: 0 }}>
            <div className="brand-mark">CW</div>
            <div>
              <div className="brand-title">Coworkerd Console</div>
              <div className="brand-sub">受口令保护的 Coworkerd 集群控制面管理台</div>
            </div>
          </div>

          {authError && (
            <div className="alert err">
              <AlertTriangle size={15} />
              <span>{authError}</span>
            </div>
          )}

          <div className="field">
            <label>控制台访问口令 (CONSOLE_AUTH_TOKEN)</label>
            <input
              className="input mono"
              type="password"
              autoFocus
              placeholder="输入访问口令"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && tokenInput.trim()) void handleLogin();
              }}
            />
          </div>

          <button
            className="btn primary"
            disabled={!tokenInput.trim() || loading}
            onClick={() => void handleLogin()}
          >
            <Lock size={13} />
            {loading ? '验证中...' : '进入控制台'}
          </button>
        </div>
      </div>
    );
  }

  const effectiveNodes = nodes.length ? nodes : (status?.nodes ?? []);
  const healthyCount = effectiveNodes.filter((n) => n.reachable && !n.drain?.draining).length;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">CW</div>
          <div>
            <div className="brand-title">Coworkerd Console</div>
            <div className="brand-sub">Control Plane UI</div>
          </div>
        </div>

        <nav className="nav-list">
          <button
            className={`nav-item ${tab === 'overview' ? 'active' : ''}`}
            onClick={() => setTab('overview')}
          >
            <span className="nav-item-left">
              <Activity size={15} />
              集群总览
            </span>
          </button>
          <button
            className={`nav-item ${tab === 'nodes' ? 'active' : ''}`}
            onClick={() => setTab('nodes')}
          >
            <span className="nav-item-left">
              <Server size={15} />
              节点与进程
            </span>
            <span className="badge mono">
              {healthyCount}/{effectiveNodes.length}
            </span>
          </button>
          <button
            className={`nav-item ${tab === 'tenants' ? 'active' : ''}`}
            onClick={() => setTab('tenants')}
          >
            <span className="nav-item-left">
              <Users size={15} />
              租户与 Worker
            </span>
            <span className="badge mono">{tenants.length}</span>
          </button>
          <button
            className={`nav-item ${tab === 'usage' ? 'active' : ''}`}
            onClick={() => setTab('usage')}
          >
            <span className="nav-item-left">
              <BarChart3 size={15} />
              用量统计
            </span>
          </button>
        </nav>

        <div className="sidebar-footer">
          <div className="endpoint-pill" title={info?.coworkerdDisplayUrl || '未配置'}>
            <span className={`dot ${info?.coworkerdConfigured && !globalError ? 'ok' : 'err'}`} />
            <span className="mono">{info?.coworkerdDisplayUrl || 'Coworkerd 未配置'}</span>
          </div>
          {info?.readOnly && <span className="badge warn">只读模式 (READ_ONLY)</span>}
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-title">
            <h1>{TAB_LABELS[tab]}</h1>
            {lastUpdated && (
              <span className="card-sub mono">
                更新于 {lastUpdated.toLocaleTimeString('zh-CN', { hour12: false })}
              </span>
            )}
          </div>

          <div className="topbar-actions">
            <label
              className="card-sub"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}
            >
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
              />
              自动刷新
            </label>
            <button
              className="btn sm"
              disabled={loading || !info}
              onClick={() => info && void refreshCore(info)}
            >
              <RefreshCw size={12} />
              刷新
            </button>
            <button
              className="btn sm"
              title="切换深色/浅色主题"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            >
              {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
            </button>
            {info?.authRequired && (
              <button className="btn sm" title="退出登录" onClick={handleLogout}>
                <LogOut size={13} />
              </button>
            )}
          </div>
        </header>

        <main className="content">
          {info && !info.coworkerdConfigured && (
            <div className="alert warn">
              <AlertTriangle size={16} />
              <div>
                <strong>Coworkerd 控制面尚未配置：</strong>请在控制台服务环境变量中设置{' '}
                <code className="mono">COWORKERD_API_SERVER_URL</code> 与{' '}
                <code className="mono">COWORKERD_ADMIN_CREDENTIAL</code>（或{' '}
                <code className="mono">COWORKERD_MANAGEMENT_TOKEN</code>）。
              </div>
            </div>
          )}

          {globalError && (
            <div className="alert err">
              <AlertTriangle size={16} />
              <span className="mono">{globalError}</span>
            </div>
          )}

          {tab === 'overview' && (
            <OverviewView
              status={status}
              nodes={nodes}
              tenants={tenants}
              usage24h={usage24h}
              onNavigate={handleNavigate}
            />
          )}

          {tab === 'nodes' && <NodesView nodes={effectiveNodes} />}

          {tab === 'tenants' && (
            <TenantsView
              tenants={tenants}
              readOnly={Boolean(info?.readOnly)}
              initialTenantId={targetTenantId}
              onConsumeInitialTenant={handleConsumeInitialTenant}
              onRefreshTenants={() => info && void refreshCore(info)}
              onNotify={notify}
            />
          )}

          {tab === 'usage' && <UsageView tenants={tenants} />}
        </main>
      </div>

      {toasts.length > 0 && (
        <div className="toast-stack">
          {toasts.map((t) => (
            <div className={`toast ${t.kind}`} key={t.id}>
              <span>{t.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
