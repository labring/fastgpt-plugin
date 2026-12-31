export type ConsoleConfig = {
  host: string;
  port: number;
  coworkerdApiUrl: string;
  coworkerdAdminCredential: string;
  consoleAuthToken: string;
  readOnly: boolean;
  pollIntervalMs: number;
  upstreamTimeoutMs: number;
};

export type PublicConsoleInfo = {
  coworkerdConfigured: boolean;
  coworkerdDisplayUrl: string;
  readOnly: boolean;
  authRequired: boolean;
  pollIntervalMs: number;
};

function trimEnv(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, '');
}

function maskUrlForDisplay(raw: string): string {
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return raw;
  }
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  const normalized = trimEnv(value).toLowerCase();
  if (!normalized) return defaultValue;
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function parseIntBounded(
  value: string | undefined,
  defaultValue: number,
  min: number,
  max: number
): number {
  const parsed = Number.parseInt(trimEnv(value), 10);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(max, Math.max(min, parsed));
}

export function readConsoleConfig(
  env: Record<string, string | undefined> = process.env
): ConsoleConfig {
  const coworkerdApiUrl = normalizeBaseUrl(trimEnv(env.COWORKERD_API_SERVER_URL));
  const coworkerdAdminCredential =
    trimEnv(env.COWORKERD_ADMIN_CREDENTIAL) || trimEnv(env.COWORKERD_MANAGEMENT_TOKEN);

  return {
    host: trimEnv(env.HOST) || '0.0.0.0',
    port: parseIntBounded(env.PORT, 8080, 1, 65535),
    coworkerdApiUrl,
    coworkerdAdminCredential,
    consoleAuthToken: trimEnv(env.CONSOLE_AUTH_TOKEN),
    readOnly: parseBool(env.CONSOLE_READ_ONLY, false),
    pollIntervalMs: parseIntBounded(env.CONSOLE_POLL_INTERVAL_MS, 5000, 2000, 300000),
    upstreamTimeoutMs: parseIntBounded(env.CONSOLE_UPSTREAM_TIMEOUT_MS, 15000, 1000, 120000)
  };
}

export function getPublicConsoleInfo(config: ConsoleConfig): PublicConsoleInfo {
  return {
    coworkerdConfigured: Boolean(config.coworkerdApiUrl && config.coworkerdAdminCredential),
    coworkerdDisplayUrl: maskUrlForDisplay(config.coworkerdApiUrl),
    readOnly: config.readOnly,
    authRequired: Boolean(config.consoleAuthToken),
    pollIntervalMs: config.pollIntervalMs
  };
}
