export type PublicConsoleInfo = {
  coworkerdConfigured: boolean;
  coworkerdDisplayUrl: string;
  readOnly: boolean;
  authRequired: boolean;
  pollIntervalMs: number;
};

export type CoworkerdChangePosition = {
  writer: string;
  sequence: string;
};

export type CoworkerdProcessSummary = {
  processId: string;
  processClass?: string;
  state?: string;
  pid?: number;
  generation?: number;
  rotationCount?: number;
};

export type CoworkerdSuspect = {
  tenant: string;
  workerId?: string;
  expiresAtUnixMs?: number;
};

export type CoworkerdNodeSummary = {
  nodeId: string;
  state?: string;
  reachable?: boolean;
  address?: string;
  problem?: string;
  summaryAgeMs?: number | null;
  lastHeartbeatAgeMs?: number | null;
  version?: {
    server?: string;
    source?: string;
  };
  drain?: {
    draining?: boolean;
  };
  configuration?: {
    count?: number;
    quarantineProcesses?: number;
    cpuLimitMs?: number;
    memoryLimitMiB?: number;
  };
  sandbox?: {
    mode?: string;
    active?: boolean;
  };
  deployment?: {
    progress?: {
      tenants?: number;
      workers?: number;
      [key: string]: unknown;
    };
  };
  processes?: CoworkerdProcessSummary[];
  suspects?: CoworkerdSuspect[] | null;
  [key: string]: unknown;
};

export type CoworkerdStatusResponse = {
  apiserver?: {
    version?: { server?: string; source?: string } | string;
    instance?: string;
    startedAt?: string;
    startedAtUnixMs?: number;
    storageEndpoint?: string;
    pathRouting?: boolean;
  };
  caller?: {
    admin?: boolean;
    scope?: string;
    tenant?: string;
  };
  storage?: {
    client?: Record<string, unknown>;
    lastCounterError?: string;
  };
  nodes?: CoworkerdNodeSummary[];
};

export type CoworkerdNodesResponse = {
  nodes: CoworkerdNodeSummary[];
};

export type CoworkerdUsageCounters = {
  complete?: boolean;
  unavailable?: boolean;
  requests?: number | string;
  cpuMs?: number | string;
  egressBytes?: number | string;
  logLines?: number | string;
  isolateMs?: number | string;
  nodes?: number;
  nodeRows?: number;
};

export type CoworkerdUsageRow = CoworkerdUsageCounters & {
  hour: string;
  tenant?: string;
};

export type CoworkerdUsageResponse = {
  from: number;
  to: number;
  nodes?: string[];
  rows: CoworkerdUsageRow[];
  total: CoworkerdUsageCounters;
};

export type CoworkerdOutboundPolicy = {
  worker?: string;
  entrypoint?: string;
  params?: Record<string, unknown>;
  attached?: boolean;
};

export type CoworkerdTenantLimits = {
  cpuMs?: number | null;
  memoryMiB?: number | null;
  subrequests?: number | null;
  d1Queries?: number | null;
};

export type CoworkerdTenantRecord = {
  id?: string;
  name?: string;
  note?: string;
  status?: string;
  createdAtUnixMs?: number;
  updatedAtUnixMs?: number;
  hostnames?: string[];
  quotas?: Record<string, number | string>;
  defaultLimits?: CoworkerdTenantLimits;
  outbound?: CoworkerdOutboundPolicy | null;
  egress?: {
    privateNetwork?: boolean;
  };
  deletion?: unknown;
};

export type CoworkerdTenantDetailResponse = {
  tenant: CoworkerdTenantRecord;
  counts?: {
    workers?: number;
    versions?: number;
    secrets?: number;
  };
  usageLast24h?: CoworkerdUsageCounters;
};

export type CoworkerdTenantListResponse = {
  tenants: CoworkerdTenantRecord[];
  cursor?: string;
  truncated?: boolean;
};

export type CoworkerdWorkerVersion = {
  versionId: string;
  uploadedRevision?: string;
  contentHash?: string;
  secrets?: string[];
  problem?: string;
};

export type CoworkerdWorkerRoute = {
  host: string;
  pathPrefix: string;
  effective?: boolean;
};

export type CoworkerdWorkerLimits = {
  cpuMs?: number | null;
  memoryMiB?: number | null;
};

export type CoworkerdWorkerRecord = {
  workerId: string;
  activeVersion: string | null;
  valid: boolean;
  reason?: string;
  limits?: CoworkerdWorkerLimits;
  versions?: CoworkerdWorkerVersion[];
  routes?: CoworkerdWorkerRoute[];
  secrets?: string[];
};

export type CoworkerdWorkersResponse = {
  workers: CoworkerdWorkerRecord[];
};

export type CoworkerdSecretMetadata = {
  name: string;
  bytes?: number;
  setAtUnixMs?: number;
  problem?: string;
};

export type CoworkerdSecretsResponse = {
  secrets: CoworkerdSecretMetadata[];
};

export type CoworkerdCredential = {
  keyId: string;
  scope: string;
  createdAtUnixMs?: number;
  expiresAtUnixMs?: number;
  revokedAtUnixMs?: number;
  description?: string;
};

export type CoworkerdCredentialsResponse = {
  tenant?: string;
  credentials: CoworkerdCredential[];
  cursor?: string;
};

export type CoworkerdCredentialCreateResponse = {
  keyId: string;
  credential: string;
  expiresAtUnixMs?: number;
};

export type CoworkerdLogLine = {
  atUnixMs?: number;
  nodeId?: string;
  level?: string;
  versionId?: string;
  message?: string;
  truncated?: boolean;
  messageBytes?: number;
  dropped?: number;
  tenant?: string;
  linesPerSecond?: number;
};

export type CoworkerdLogNodeStatus = {
  nodeId: string;
  reachable: boolean;
  problem?: string;
};

export type CoworkerdLogsResponse = {
  nodes?: CoworkerdLogNodeStatus[];
  lines: CoworkerdLogLine[];
};

export type CoworkerdDeploymentStatus = {
  confirmed: number;
  unconfirmed: number;
  complete: boolean;
  confirmedNodes?: string[];
  unconfirmedNodes?: string[];
};

export type CoworkerdMutationResponse = {
  revision?: string;
  change?: CoworkerdChangePosition | null;
  unchanged?: boolean;
};
