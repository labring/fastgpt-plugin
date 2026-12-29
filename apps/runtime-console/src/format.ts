export function toNumber(value: number | string | null | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function formatCount(value: number | string | null | undefined): string {
  const n = toNumber(value);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return Math.round(n).toLocaleString('en-US');
}

export function formatBytes(value: number | string | null | undefined): string {
  const bytes = toNumber(value);
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const scaled = bytes / 1024 ** idx;
  return `${scaled >= 100 || idx === 0 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[idx]}`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)} m`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

export function formatCpuMs(value: number | string | null | undefined): string {
  const ms = toNumber(value);
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(2)} min`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(1)} ms`;
}

export function formatTimestamp(value: number | string | null | undefined): string {
  if (value == null || value === '') return '—';
  const date = typeof value === 'number' ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

export function formatLogTime(unixMs: number | undefined): string {
  if (!unixMs) return '--:--:--.---';
  const d = new Date(unixMs);
  if (Number.isNaN(d.getTime())) return '--:--:--.---';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function formatServerVersion(
  version: { server?: string; source?: string } | string | undefined
): string {
  if (!version) return '—';
  if (typeof version === 'string') return version;
  return version.server ?? '—';
}

export function shortHash(value: string | null | undefined, len = 12): string {
  if (!value) return '—';
  return value.length > len ? `${value.slice(0, len)}…` : value;
}

export function tenantIdOf(t: { id?: string; name?: string }): string {
  return t.id ?? t.name ?? '';
}

export function normalizeWorkerId(tenantId: string, workerId: string): string {
  const prefix = `${tenantId}/`;
  return tenantId && workerId.startsWith(prefix) ? workerId.slice(prefix.length) : workerId;
}
