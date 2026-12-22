import { AlertTriangle, BarChart3, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { ConsoleApiError, consoleApi } from '../api';
import { formatBytes, formatCount, formatCpuMs, tenantIdOf, toNumber } from '../format';
import type { CoworkerdTenantRecord, CoworkerdUsageResponse, CoworkerdUsageRow } from '../types';

type UsageMetricKey = 'requests' | 'cpuMs' | 'egressBytes' | 'logLines' | 'isolateMs';

const RANGE_OPTIONS = [
  { label: '近 6 小时', hours: 6 },
  { label: '近 24 小时', hours: 24 },
  { label: '近 72 小时', hours: 72 },
  { label: '近 7 天', hours: 168 }
];

const METRIC_META: Record<
  UsageMetricKey,
  { label: string; format: (v: number) => string; color: string }
> = {
  requests: { label: '请求数', format: (v) => formatCount(v), color: '#38bdf8' },
  cpuMs: { label: 'CPU 时间', format: (v) => formatCpuMs(v), color: '#818cf8' },
  egressBytes: { label: '出网流量', format: (v) => formatBytes(v), color: '#34d399' },
  logLines: { label: '日志行数', format: (v) => formatCount(v), color: '#fbbf24' },
  isolateMs: {
    label: 'Isolate 秒',
    format: (v) => `${(v / 1000).toFixed(1)} s`,
    color: '#f472b6'
  }
};

type UsageViewProps = {
  tenants: CoworkerdTenantRecord[];
};

export function UsageView({ tenants }: UsageViewProps) {
  const [selectedTenant, setSelectedTenant] = useState<string>('');
  const [hours, setHours] = useState<number>(24);
  const [metric, setMetric] = useState<UsageMetricKey>('requests');
  const [data, setData] = useState<CoworkerdUsageResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>('');

  const loadUsage = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const to = Date.now();
      const from = to - hours * 3_600_000;
      const res = await consoleApi.getUsage({
        tenantId: selectedTenant || undefined,
        from,
        to
      });
      setData(res);
    } catch (err) {
      if (err instanceof ConsoleApiError && err.code === 'USAGE_TENANT_REQUIRED') {
        setError('当前集群单小时租户数超出全局汇总上限（USAGE_TENANT_REQUIRED），请先选择具体租户查询。');
      } else {
        setError(err instanceof Error ? err.message : '加载用量失败');
      }
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [hours, selectedTenant]);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  // Aggregate rows by hour for chart display (all-tenant queries may have multiple rows per hour)
  const chartBuckets = useMemo(() => {
    const map = new Map<string, { hour: string; value: number; incomplete: boolean }>();
    for (const row of data?.rows ?? []) {
      const prev = map.get(row.hour) ?? { hour: row.hour, value: 0, incomplete: false };
      if (row.unavailable || row.complete === false) {
        prev.incomplete = true;
      }
      prev.value += toNumber(row[metric]);
      map.set(row.hour, prev);
    }
    return [...map.values()].sort((a, b) => a.hour.localeCompare(b.hour));
  }, [data, metric]);

  const maxValue = Math.max(1, ...chartBuckets.map((b) => b.value));
  const total = data?.total;
  const rows: CoworkerdUsageRow[] = data?.rows ?? [];

  return (
    <>
      <div className="card">
        <div className="toolbar">
          <select
            className="select mono"
            value={selectedTenant}
            onChange={(e) => setSelectedTenant(e.target.value)}
          >
            <option value="">全部租户 (/v1/usage)</option>
            {tenants.map((t) => {
              const id = tenantIdOf(t);
              return (
                <option key={id} value={id}>
                  {id}
                </option>
              );
            })}
          </select>

          <div className="toolbar">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.hours}
                className={`btn sm ${hours === opt.hours ? 'primary' : ''}`}
                onClick={() => setHours(opt.hours)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="spacer" />

          <button className="btn sm" onClick={() => void loadUsage()} disabled={loading}>
            <RefreshCw size={13} />
            刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="alert err">
          <AlertTriangle size={15} />
          <span>{error}</span>
        </div>
      )}

      {total && (
        <div className="kpi-grid">
          <div className="kpi-card">
            <div className="kpi-label">
              <span>总请求数</span>
              {total.unavailable ? (
                <span className="badge err">unavailable</span>
              ) : total.complete === false ? (
                <span className="badge warn">incomplete</span>
              ) : (
                <span className="badge ok">complete</span>
              )}
            </div>
            <div className="kpi-value mono">
              {total.unavailable ? '—' : formatCount(total.requests)}
            </div>
            <div className="kpi-meta">统计节点数: {total.nodes ?? data?.nodes?.length ?? 0}</div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">总 CPU 时间</div>
            <div className="kpi-value mono">
              {total.unavailable ? '—' : formatCpuMs(total.cpuMs)}
            </div>
            <div className="kpi-meta mono">
              Isolate {(toNumber(total.isolateMs) / 1000).toFixed(1)} s
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">总出网流量 (Egress)</div>
            <div className="kpi-value mono">
              {total.unavailable ? '—' : formatBytes(total.egressBytes)}
            </div>
            <div className="kpi-meta">节点计费出网字节</div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">日志行数</div>
            <div className="kpi-value mono">
              {total.unavailable ? '—' : formatCount(total.logLines)}
            </div>
            <div className="kpi-meta">小时记录条数: {rows.length}</div>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <h2 className="card-title">
            <BarChart3 size={15} />
            小时趋势 · {METRIC_META[metric].label}
          </h2>
          <div className="toolbar">
            {(Object.keys(METRIC_META) as UsageMetricKey[]).map((key) => (
              <button
                key={key}
                className={`btn sm ${metric === key ? 'primary' : ''}`}
                onClick={() => setMetric(key)}
              >
                {METRIC_META[key].label}
              </button>
            ))}
          </div>
        </div>

        {chartBuckets.length === 0 ? (
          <div className="empty-state">{loading ? '加载中...' : '所选时间范围内无用量记录'}</div>
        ) : (
          <div className="chart-wrap">
            <svg
              viewBox={`0 0 ${Math.max(640, chartBuckets.length * 36)} 210`}
              style={{ width: '100%', minWidth: Math.min(640, chartBuckets.length * 36), height: 210 }}
            >
              {chartBuckets.map((bucket, index) => {
                const slotWidth = Math.max(640, chartBuckets.length * 36) / chartBuckets.length;
                const barWidth = Math.max(10, Math.min(28, slotWidth - 8));
                const barHeight = Math.max(2, (bucket.value / maxValue) * 145);
                const x = index * slotWidth + (slotWidth - barWidth) / 2;
                const y = 165 - barHeight;
                const shortLabel = bucket.hour.slice(5, 16).replace('T', ' ');
                const showLabel =
                  chartBuckets.length <= 16 || index % Math.ceil(chartBuckets.length / 12) === 0;
                return (
                  <g key={bucket.hour}>
                    <rect
                      x={x}
                      y={y}
                      width={barWidth}
                      height={barHeight}
                      rx={3}
                      fill={bucket.incomplete ? '#fbbf24' : METRIC_META[metric].color}
                      opacity={0.9}
                    >
                      <title>{`${bucket.hour}: ${METRIC_META[metric].format(bucket.value)}${bucket.incomplete ? ' (incomplete)' : ''}`}</title>
                    </rect>
                    {showLabel && (
                      <text
                        x={x + barWidth / 2}
                        y={192}
                        textAnchor="middle"
                        fontSize="10"
                        fill="var(--text-muted)"
                        fontFamily="var(--font-mono)"
                      >
                        {shortLabel}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-header">
          <h2 className="card-title">小时明细 ({rows.length})</h2>
        </div>
        {rows.length === 0 ? (
          <div className="empty-state">无小时明细</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>UTC 小时</th>
                  {!selectedTenant && <th>租户</th>}
                  <th>完整性</th>
                  <th>请求数</th>
                  <th>CPU</th>
                  <th>出网流量</th>
                  <th>日志行</th>
                  <th>Isolate 秒</th>
                </tr>
              </thead>
              <tbody>
                {[...rows].reverse().map((row, idx) => (
                  <tr key={`${row.hour}-${row.tenant ?? 'single'}-${idx}`}>
                    <td className="mono">{row.hour}</td>
                    {!selectedTenant && <td className="mono">{row.tenant ?? '—'}</td>}
                    <td>
                      {row.unavailable ? (
                        <span className="badge err">unavailable</span>
                      ) : row.complete === false ? (
                        <span className="badge warn">incomplete</span>
                      ) : (
                        <span className="badge ok">complete</span>
                      )}
                    </td>
                    <td className="mono">{row.unavailable ? '—' : formatCount(row.requests)}</td>
                    <td className="mono">{row.unavailable ? '—' : formatCpuMs(row.cpuMs)}</td>
                    <td className="mono">{row.unavailable ? '—' : formatBytes(row.egressBytes)}</td>
                    <td className="mono">{row.unavailable ? '—' : formatCount(row.logLines)}</td>
                    <td className="mono">
                      {row.unavailable ? '—' : `${(toNumber(row.isolateMs) / 1000).toFixed(1)} s`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
