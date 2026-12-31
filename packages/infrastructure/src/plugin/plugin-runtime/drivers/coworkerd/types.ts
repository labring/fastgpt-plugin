import type {
  CoworkerdWorkerLimitsType
} from '@domain/entities/plugin-coworkerd.entity';

export type CoworkerdApiErrorResponse = {
  code: string;
  reason: string;
  category?: string;
  tenantId?: string;
  attemptedRevision?: string;
};

/**
 * Coworkerd v0.7.2+ per-tenant publication receipt.
 * Both writer (16 lowercase hex chars) and sequence (positive 10-digit decimal counter string,
 * 1..9999999999 in bucket format 2) must be preserved as strings and passed verbatim to
 * GET /v1/tenants/{id}/deployment.
 */
export type CoworkerdChangePosition = {
  writer: string;
  sequence: string;
};

export type CoworkerdDeploymentStatusResponse = {
  confirmed: number;
  unconfirmed: number;
  complete: boolean;
  confirmedNodes?: string[];
  unconfirmedNodes?: string[];
};

export type CoworkerdStatusResponse = {
  apiserver?: {
    version?: string;
    instance?: string;
    startedAt?: string;
  };
  caller?: {
    scope?: string;
    tenant?: string;
  };
  storage?: {
    tenantsRevision?: string | null;
    credentialsRevision?: string | null;
    lastCounterError?: string;
  };
  nodes?: {
    nodeId: string;
    state?: string;
    reachable?: boolean;
    summaryAgeMs?: number | null;
    problem?: string;
    drain?: { draining?: boolean };
    storage?: { appliedTenantsRevision?: string | null };
    deployment?: {
      progress?: Record<string, unknown>;
    };
  }[];
  [key: string]: unknown;
};

export type CoworkerdTenantOutboundPolicy = {
  worker: string;
  entrypoint?: string;
  params?: Record<string, unknown>;
};

export type CoworkerdTenantEgressPolicy = {
  privateNetwork?: boolean;
};

export type CoworkerdTenantCreateOptions = {
  note?: string;
  outbound?: CoworkerdTenantOutboundPolicy;
  egress?: CoworkerdTenantEgressPolicy;
};

export type CoworkerdTenantUpdateInput = {
  outbound?: CoworkerdTenantOutboundPolicy | null;
  egress?: CoworkerdTenantEgressPolicy;
  quotas?: Record<string, unknown>;
  defaultLimits?: Partial<CoworkerdWorkerLimitsType>;
  hostnames?: string[];
};

export type CoworkerdTenantResponse = {
  id?: string;
  name?: string;
  state?: string;
  quotas?: Record<string, unknown>;
  defaultLimits?: Partial<CoworkerdWorkerLimitsType>;
  outbound?: CoworkerdTenantOutboundPolicy | { attached?: boolean } | null;
  egress?: CoworkerdTenantEgressPolicy;
  revision?: string;
  change?: CoworkerdChangePosition | null;
  tenant?: {
    id?: string;
    name?: string;
    note?: string;
    status?: string;
    quotas?: Record<string, unknown>;
    defaultLimits?: Partial<CoworkerdWorkerLimitsType>;
    outbound?: CoworkerdTenantOutboundPolicy | { attached?: boolean } | null;
    egress?: CoworkerdTenantEgressPolicy;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type CoworkerdMutationResponse = {
  revision?: string;
  change?: CoworkerdChangePosition | null;
  unchanged?: boolean;
  [key: string]: unknown;
};

export type CoworkerdVersionUploadResponse = {
  versionId: string;
  activated?: boolean;
  active?: boolean;
  revision?: string;
  change?: CoworkerdChangePosition | null;
  record?: {
    revision?: string;
    trial?: {
      enabled?: boolean;
      atActivation?: boolean;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type CoworkerdRoute = {
  host: string;
  pathPrefix: string;
};

export type { CoworkerdPluginConfigType } from '@domain/entities/plugin-coworkerd.entity';

export type CoworkerdWorkerResponse = {
  workerId: string;
  activeVersion: string | null;
  valid: boolean;
  versions: { versionId: string; contentHash: string }[];
};
