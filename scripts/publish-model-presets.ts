import { buildModelPresetPackages } from '../packages/infrastructure/src/model/model-preset-builder';

type MarketplaceVersionItem = {
  toolId: string;
  version: string;
  etag: string;
  type?: string;
};

const parseArg = (name: string): string | undefined => {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  return process.argv[index + 1];
};

const hasFlag = (name: string): boolean => process.argv.includes(name);

const fetchMarketplaceModelVersions = async (
  marketplaceUrl: string
): Promise<Map<string, MarketplaceVersionItem>> => {
  const url = new URL('/api/tool/versions', marketplaceUrl);
  url.searchParams.set('type', 'model');

  const response = await fetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Failed to fetch marketplace model versions (${response.status}): ${body.slice(0, 300)}`
    );
  }

  const payload = (await response.json()) as {
    code?: number;
    data?: MarketplaceVersionItem[];
    message?: string;
  };
  if (payload.code && payload.code !== 200) {
    throw new Error(`Marketplace versions API error: ${payload.message ?? payload.code}`);
  }

  const latestByToolId = new Map<string, MarketplaceVersionItem>();
  for (const item of payload.data ?? []) {
    if (!latestByToolId.has(item.toolId)) {
      latestByToolId.set(item.toolId, item);
    }
  }
  return latestByToolId;
};

const uploadPkgToMarketplace = async ({
  marketplaceUrl,
  authToken,
  fileName,
  buffer
}: {
  marketplaceUrl: string;
  authToken: string;
  fileName: string;
  buffer: Buffer;
}) => {
  const url = new URL('/api/admin/pkg/upload', marketplaceUrl);
  const formData = new FormData();
  formData.append(
    'file',
    new Blob([new Uint8Array(buffer)], { type: 'application/octet-stream' }),
    fileName
  );
  formData.append('data', JSON.stringify({}));

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authToken}`
    },
    body: formData,
    signal: AbortSignal.timeout(30000)
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Upload ${fileName} failed (${response.status}): ${text.slice(0, 500)}`);
  }

  let parsed: { code?: number; message?: string };
  try {
    parsed = JSON.parse(text) as { code?: number; message?: string };
  } catch {
    throw new Error(`Upload ${fileName} returned non-JSON response: ${text.slice(0, 300)}`);
  }

  if (parsed.code && parsed.code !== 200) {
    throw new Error(`Upload ${fileName} failed (${parsed.code}): ${parsed.message ?? 'unknown'}`);
  }
};

async function main() {
  const marketplaceUrl = (parseArg('--url') ?? process.env.MARKETPLACE_URL ?? '').trim();
  const authToken = (parseArg('--token') ?? process.env.MARKETPLACE_AUTH_TOKEN ?? '').trim();
  const version = parseArg('--version') ?? process.env.MODEL_PRESET_VERSION ?? '1.0.0';
  const dryRun = hasFlag('--dry-run');
  const force = hasFlag('--force');
  const providerArg = parseArg('--provider');
  const providers = providerArg
    ? providerArg
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined;

  if (!marketplaceUrl) {
    throw new Error('MARKETPLACE_URL (or --url) is required');
  }
  if (!dryRun && !authToken) {
    throw new Error('MARKETPLACE_AUTH_TOKEN (or --token) is required unless --dry-run is set');
  }

  const builtPackages = await buildModelPresetPackages({ version, providers });
  const existingVersions = force
    ? new Map<string, MarketplaceVersionItem>()
    : await fetchMarketplaceModelVersions(marketplaceUrl);

  const changedPackages = builtPackages.filter((pkg) => {
    const remote = existingVersions.get(pkg.pluginId);
    return !remote || remote.etag !== pkg.etag;
  });

  console.log(
    `Model presets diff: ${builtPackages.length} total, ${changedPackages.length} changed, ${builtPackages.length - changedPackages.length} unchanged`
  );

  if (changedPackages.length === 0) {
    console.log('All model preset packages are up to date.');
    return;
  }

  for (const pkg of changedPackages) {
    if (dryRun) {
      console.log(
        `[dry-run] Would upload ${pkg.fileName} (provider=${pkg.provider}, etag=${pkg.etag}, models=${pkg.modelCount})`
      );
      continue;
    }

    await uploadPkgToMarketplace({
      marketplaceUrl,
      authToken,
      fileName: pkg.fileName,
      buffer: pkg.buffer
    });
    console.log(
      `Uploaded ${pkg.fileName} (provider=${pkg.provider}, etag=${pkg.etag}, models=${pkg.modelCount})`
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
