import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { buildModelPresetPackages } from '../packages/infrastructure/src/model/model-preset-builder';

const parseArg = (name: string): string | undefined => {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  return process.argv[index + 1];
};

async function main() {
  const outDir = path.resolve(parseArg('--out') ?? 'dist/model-presets');
  const version = parseArg('--version') ?? '1.0.0';
  const providerArg = parseArg('--provider');
  const providers = providerArg
    ? providerArg
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined;

  const packages = await buildModelPresetPackages({ version, providers });
  await mkdir(outDir, { recursive: true });

  for (const pkg of packages) {
    await writeFile(path.join(outDir, pkg.fileName), pkg.buffer);
  }

  const summary = packages.map((pkg) => ({
    provider: pkg.provider,
    pluginId: pkg.pluginId,
    version: pkg.version,
    etag: pkg.etag,
    fileName: pkg.fileName,
    modelCount: pkg.modelCount,
    channelCount: pkg.channelCount,
    size: pkg.buffer.length
  }));

  await writeFile(
    path.join(outDir, 'manifest-summary.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
    'utf8'
  );

  const totalModels = summary.reduce((sum, item) => sum + item.modelCount, 0);
  console.log(
    `Built ${summary.length} model preset .pkg files (${totalModels} models) into ${outDir}`
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
