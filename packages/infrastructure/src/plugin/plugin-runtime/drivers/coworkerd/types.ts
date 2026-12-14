import type {
  CoworkerdWorkerLimitsType
} from '@domain/entities/plugin-coworkerd.entity';

export type CoworkerdApiErrorResponse = {
  code: string;
  reason: string;
  category?: string;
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
  storage?: { tenantsRevision?: string };
  nodes?: {
    nodeId: string;
    state?: string;
    reachable?: boolean;
    summaryAgeMs?: number | null;
    drain?: { draining?: boolean };
    storage?: { appliedTenantsRevision?: string };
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
  name?: string;
  state?: string;
  quotas?: Record<string, unknown>;
  defaultLimits?: Partial<CoworkerdWorkerLimitsType>;
  outbound?: CoworkerdTenantOutboundPolicy | { attached?: boolean } | null;
  egress?: CoworkerdTenantEgressPolicy;
  revision?: string;
  tenant?: {
    name: string;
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
  [key: string]: unknown;
};

export type CoworkerdVersionUploadResponse = {
  versionId: string;
  active: boolean;
  revision?: string;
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
