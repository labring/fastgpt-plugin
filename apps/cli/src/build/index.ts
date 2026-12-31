import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { logger } from '@fastgpt-plugin/cli/helpers';
import { build as tsdownBuild } from 'tsdown';
import z from 'zod';

import type { PluginTypeType } from '@domain/entities/plugin-base.entity';
import { isValidPluginServerVersionRange } from '@domain/value-objects/plugin/plugin-engines.vo';
import {
  ExternalDatasetManifestSchema,
  ModerationManifestSchema,
  type PluginManifestType,
  ToolManifestSchema,
  type ToolManifestType
} from '@domain/value-objects/plugin/plugin-manifest.vo';

import { findReadmeFiles, resolveReadmeFilePath } from '../helpers/readme-files';

const SDK_FACTORY_PACKAGE = '@fastgpt-plugin/sdk-factory';

export interface PluginBuildOptions {
  entry: string;
  output: string;
  minify: boolean;
  format: 'esm' | 'cjs';
}

export interface PluginBuildResult {
  entryDir: string;
  outputDir: string;
  files: string[];
}

type PackableToolHandler = {
  inputSchema: z.ZodType<any>;
  outputSchema: z.ZodType<any>;
};

type PackableToolChild = {
  id: string;
  description: ToolManifestType['description'];
  name: ToolManifestType['name'];
  icon?: string;
  toolDescription?: string;
};

type PackablePluginExport = {
  getPluginType(): PluginTypeType;
  getUserToolManifest(): Record<string, unknown>;
  getUserModerationManifest(): Record<string, unknown>;
  getUserExternalDatasetManifest(): Record<string, unknown>;
  getSecretSchema(): z.ZodType<any>;
  getInputSchema(): z.ZodType<any>;
  getSupportedEvents(): string[];
  getToolHandler(childId?: string): PackableToolHandler | undefined;
  getChildManifests(): PackableToolChild[];
};

type BuildPlan = {
  manifest: PluginManifestType;
  logoFiles: Array<{
    fileName: string;
    sourcePath: string;
  }>;
};

/**
 * 核心构建逻辑：给定入口目录和输出目录，完成一次工具构建。
 *
 * 输出：
 *   dist/index.js
 *   dist/manifest.json
 *   dist/logo.* / dist/<childId>.logo.*
 *   dist/README.md（可选）
 *   dist/assets/**（可选）
 */
export async function buildPluginPackage(options: PluginBuildOptions): Promise<PluginBuildResult> {
  const entryDir = path.resolve(options.entry);
  const outputDir = path.resolve(options.output);
  const indexPath = path.join(entryDir, 'index.ts');
  const tempDir = path.join(entryDir, '.build-temp');

  await assertPathExists(entryDir, `入口目录不存在: ${entryDir}`);
  await assertPathExists(indexPath, `找不到 index.ts 文件: ${indexPath}`);

  const readmeFiles = await findReadmeFiles(entryDir);

  const tStart = Date.now();
  let tCopy = 0;
  let tBuild = 0;
  let tAssemble = 0;

  try {
    await resetDir(tempDir);

    const tCopyStart = Date.now();
    await copySourceFiles(entryDir, tempDir);
    tCopy = Date.now() - tCopyStart;

    await resetDir(outputDir);

    const tempIndexPath = path.join(tempDir, 'index.ts');
    const tBuildStart = Date.now();
    await tsdownBuild({
      config: false,
      deps: {
        alwaysBundle: (id) => !isSdkFactoryImport(id),
        neverBundle: [SDK_FACTORY_PACKAGE, `${SDK_FACTORY_PACKAGE}/*`]
      },
      entry: { index: tempIndexPath },
      outDir: outputDir,
      format: [options.format],
      clean: true,
      minify: options.minify,
      nodeProtocol: true,
      platform: 'node',
      target: 'node22',
      dts: false,
      treeshake: true,
      // noExternal: ['*'],
      outExtensions: () => ({ dts: '.d.ts', js: '.js' }),
      outputOptions: {
        codeSplitting: false
      }
    });
    tBuild = Date.now() - tBuildStart;

    const tAssembleStart = Date.now();
    const indexJsPath = path.join(outputDir, 'index.js');
    const toolExport = await loadPackablePlugin(indexJsPath);
    const plan = await createBuildPlan(entryDir, toolExport);
    await fs.writeFile(
      path.join(outputDir, 'manifest.json'),
      JSON.stringify(plan.manifest, null, 2),
      'utf-8'
    );
    await copyLogoFiles(outputDir, plan.logoFiles);
    await copyOptionalStaticFiles(entryDir, outputDir, readmeFiles);
    tAssemble = Date.now() - tAssembleStart;

    const files = await collectRelativeFiles(outputDir);
    const tTotal = Date.now() - tStart;

    logger.info(
      [
        '构建阶段耗时统计：',
        `• 源码复制:      ${formatDuration(tCopy)}`,
        `• tsdown 构建:   ${formatDuration(tBuild)}`,
        `• 产物组装:      ${formatDuration(tAssemble)}`,
        `• 总耗时:        ${formatDuration(tTotal)}`
      ].join('\n')
    );

    return {
      entryDir,
      outputDir,
      files
    };
  } finally {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // noop
    }
  }
}

const PLUGIN_BUILD_GUARD_GLOBAL_KEY = '__FASTGPT_PLUGIN_BUILD_MODE__';
let loadPackablePluginSeq = 0;

async function loadPackablePlugin(indexJsPath: string): Promise<PackablePluginExport> {
  await assertPathExists(indexJsPath, `找不到编译产物 index.js：${indexJsPath}`);

  const store = globalThis as typeof globalThis & {
    [PLUGIN_BUILD_GUARD_GLOBAL_KEY]?: boolean;
  };
  const previousBuildGuard = store[PLUGIN_BUILD_GUARD_GLOBAL_KEY];
  store[PLUGIN_BUILD_GUARD_GLOBAL_KEY] = true;

  try {
    const moduleUrl = `${pathToFileURL(indexJsPath).href}?t=${Date.now()}-${++loadPackablePluginSeq}`;
    const mod = await import(moduleUrl);
    const plugin = mod.default;

    if (!isPackablePluginExport(plugin)) {
      throw new Error(
        'index.ts 的 default export 必须是 defineTool()/defineToolSet()/defineModeration() 返回的 factory-sdk 实例；若为旧版本 SDK 构建的产物，请升级 @fastgpt-plugin/sdk-factory 到 1.2.0+'
      );
    }

    return plugin;
  } finally {
    if (previousBuildGuard === undefined) {
      delete store[PLUGIN_BUILD_GUARD_GLOBAL_KEY];
    } else {
      store[PLUGIN_BUILD_GUARD_GLOBAL_KEY] = previousBuildGuard;
    }
  }
}

async function createBuildPlan(entryDir: string, plugin: PackablePluginExport): Promise<BuildPlan> {
  const rootLogoPath = await findRootLogoFile(entryDir);
  if (!rootLogoPath) {
    throw new Error(`找不到主 logo 文件，请在 ${entryDir} 下提供 logo.*`);
  }

  const rootLogoName = path.basename(rootLogoPath);
  const logoFiles = new Map<string, string>([[rootLogoName, rootLogoPath]]);
  const defaultPluginServerEngineRange = await resolveDefaultPluginServerEngineRange(entryDir);

  const buildValidatedManifest = <T extends PluginManifestType>(
    rawManifest: Record<string, unknown>,
    schema: z.ZodType<T>
  ): T => {
    const candidate = applyDefaultEngines(rawManifest, defaultPluginServerEngineRange);
    assertValidRawManifestEngines(candidate);
    return schema.parse(candidate);
  };

  const toLogoFileList = () =>
    [...logoFiles.entries()].map(([fileName, sourcePath]) => ({
      fileName,
      sourcePath
    }));

  if (plugin.getPluginType() === 'moderation') {
    const manifest = buildValidatedManifest(
      {
        ...plugin.getUserModerationManifest(),
        type: 'moderation',
        icon: rootLogoName,
        secretSchema: toManifestJsonSchema(z.toJSONSchema(plugin.getSecretSchema()))
      },
      ModerationManifestSchema
    );

    return {
      manifest,
      logoFiles: toLogoFileList()
    };
  }

  if (plugin.getPluginType() === 'externalDataset') {
    const manifest = buildValidatedManifest(
      {
        ...plugin.getUserExternalDatasetManifest(),
        type: 'externalDataset',
        icon: rootLogoName,
        secretSchema: toManifestJsonSchema(z.toJSONSchema(plugin.getSecretSchema())),
        inputSchema: toManifestJsonSchema(z.toJSONSchema(plugin.getInputSchema())),
        supportedEvents: plugin.getSupportedEvents()
      },
      ExternalDatasetManifestSchema
    );

    return {
      manifest,
      logoFiles: toLogoFileList()
    };
  }

  const userManifest = { ...plugin.getUserToolManifest() };
  delete userManifest.toolDescription;
  const secretSchema = toManifestJsonSchema(z.toJSONSchema(plugin.getSecretSchema()));

  const childManifests = plugin.getChildManifests();

  const manifestCandidate: Record<string, unknown> = {
    ...userManifest,
    type: 'tool',
    icon: rootLogoName,
    secretSchema
  };

  if (childManifests.length === 0) {
    const handler = plugin.getToolHandler();
    if (!handler) {
      throw new Error('default export 未注册任何工具 handler');
    }

    manifestCandidate.inputSchema = toManifestJsonSchema(z.toJSONSchema(handler.inputSchema));
    manifestCandidate.outputSchema = toManifestJsonSchema(z.toJSONSchema(handler.outputSchema));
  } else {
    manifestCandidate.children = await Promise.all(
      childManifests.map(async (child) => {
        const handler = plugin.getToolHandler(child.id);
        if (!handler) {
          throw new Error(`找不到子工具 handler: ${child.id}`);
        }

        const childLogoPath = (await findChildLogoFile(entryDir, child.id)) ?? rootLogoPath;
        const childLogoName = path.basename(childLogoPath);
        logoFiles.set(childLogoName, childLogoPath);

        return {
          id: child.id,
          description: child.description,
          name: child.name,
          icon: childLogoName,
          inputSchema: toManifestJsonSchema(z.toJSONSchema(handler.inputSchema)),
          outputSchema: toManifestJsonSchema(z.toJSONSchema(handler.outputSchema))
        };
      })
    );
  }

  const manifest = buildValidatedManifest(manifestCandidate, ToolManifestSchema);

  return {
    manifest,
    logoFiles: toLogoFileList()
  };
}

function resolveEsmExportTarget(target: unknown): string | undefined {
  if (typeof target === 'string') return target;
  if (!target || typeof target !== 'object') return undefined;
  const record = target as Record<string, unknown>;
  for (const key of ['import', 'node', 'default']) {
    const resolved = resolveEsmExportTarget(record[key]);
    if (resolved) return resolved;
  }
  return undefined;
}

async function resolvePackageEntryFromNodeModules(
  entryDir: string,
  packageName: string
): Promise<string | undefined> {
  const pkgSegments = packageName.split('/');
  let currentDir = path.resolve(entryDir);

  while (true) {
    const pkgDir = path.join(currentDir, 'node_modules', ...pkgSegments);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    try {
      const pkgJson = JSON.parse(await fs.readFile(pkgJsonPath, 'utf-8')) as {
        exports?: unknown;
        main?: unknown;
      };
      const exportsField = pkgJson.exports;
      const rootExport =
        exportsField && typeof exportsField === 'object' && '.' in exportsField
          ? (exportsField as Record<string, unknown>)['.']
          : exportsField;
      const target =
        resolveEsmExportTarget(rootExport) ??
        (typeof pkgJson.main === 'string' ? pkgJson.main : undefined);
      if (target) {
        return path.resolve(pkgDir, target);
      }
    } catch {
      // 当前层级未安装该包，继续向上查找
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return undefined;
    }
    currentDir = parentDir;
  }
}

/** 从插件所在工程依赖的 @fastgpt-plugin/sdk-factory 读取默认服务端兼容范围 */
async function resolveDefaultPluginServerEngineRange(entryDir: string): Promise<string | undefined> {
  try {
    let sdkEntryPath: string | undefined;
    try {
      const requireFromEntry = createRequire(path.join(entryDir, 'package.json'));
      sdkEntryPath = requireFromEntry.resolve(SDK_FACTORY_PACKAGE);
    } catch {
      sdkEntryPath = await resolvePackageEntryFromNodeModules(entryDir, SDK_FACTORY_PACKAGE);
    }
    if (!sdkEntryPath) {
      return undefined;
    }
    // 运行时按目标插件目录解析其实际安装的 sdk-factory，无法使用静态 import
    const sdkMod = (await import(pathToFileURL(sdkEntryPath).href)) as {
      DEFAULT_PLUGIN_SERVER_ENGINE_RANGE?: unknown;
    };
    const range = sdkMod.DEFAULT_PLUGIN_SERVER_ENGINE_RANGE;
    return typeof range === 'string' && range.trim() ? range.trim() : undefined;
  } catch {
    return undefined;
  }
}

function applyDefaultEngines(
  rawManifest: Record<string, unknown>,
  defaultPluginServerEngineRange: string | undefined
): Record<string, unknown> {
  if (!defaultPluginServerEngineRange) {
    return rawManifest;
  }

  const existingEngines =
    rawManifest.engines && typeof rawManifest.engines === 'object'
      ? (rawManifest.engines as Record<string, unknown>)
      : undefined;

  if (typeof existingEngines?.pluginServer === 'string' && existingEngines.pluginServer.trim()) {
    return rawManifest;
  }

  return {
    ...rawManifest,
    engines: {
      ...existingEngines,
      pluginServer: defaultPluginServerEngineRange
    }
  };
}

function assertValidRawManifestEngines(rawManifest: Record<string, unknown>): void {
  const engines =
    rawManifest.engines && typeof rawManifest.engines === 'object'
      ? (rawManifest.engines as Record<string, unknown>)
      : undefined;
  const range = engines?.pluginServer;
  if (typeof range === 'string' && range.trim() && !isValidPluginServerVersionRange(range)) {
    throw new Error(`manifest.engines.pluginServer 不是有效的 SemVer 版本范围: ${range}`);
  }
}

async function copyLogoFiles(
  outputDir: string,
  logoFiles: Array<{ fileName: string; sourcePath: string }>
): Promise<void> {
  await Promise.all(
    logoFiles.map(async ({ fileName, sourcePath }) => {
      await fs.copyFile(sourcePath, path.join(outputDir, fileName));
    })
  );
}

async function copyOptionalStaticFiles(
  entryDir: string,
  outputDir: string,
  readmeFiles: string[]
): Promise<void> {
  await Promise.all(
    readmeFiles.map((fileName) =>
      fs.copyFile(
        resolveReadmeFilePath(entryDir, fileName),
        resolveReadmeFilePath(outputDir, fileName)
      )
    )
  );

  const assetsDir = path.join(entryDir, 'assets');
  if (await pathExists(assetsDir)) {
    await copyDirectory(assetsDir, path.join(outputDir, 'assets'));
  }
}

async function copySourceFiles(sourceDir: string, targetDir: string): Promise<void> {
  const files = await fs.readdir(sourceDir, { withFileTypes: true });

  for (const file of files) {
    if (file.name === 'node_modules' || file.name === 'dist' || file.name.startsWith('.build-')) {
      continue;
    }

    const sourcePath = path.join(sourceDir, file.name);
    const targetPath = path.join(targetDir, file.name);

    if (file.isDirectory()) {
      await ensureDir(targetPath);
      await copySourceFiles(sourcePath, targetPath);
    } else if (file.isFile()) {
      await fs.copyFile(sourcePath, targetPath);
    }
  }
}

async function collectRelativeFiles(dir: string, baseDir: string = dir): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectRelativeFiles(fullPath, baseDir)));
      continue;
    }

    if (entry.isFile()) {
      files.push(path.relative(baseDir, fullPath));
    }
  }

  return files.sort();
}

async function findRootLogoFile(entryDir: string): Promise<string | null> {
  return findMatchingFile(entryDir, /^logo\./i);
}

async function findChildLogoFile(entryDir: string, childId: string): Promise<string | null> {
  const escapedChildId = escapeRegExp(childId);
  return findMatchingFile(entryDir, new RegExp(`^${escapedChildId}\\.logo\\.`, 'i'));
}

async function findMatchingFile(dir: string, pattern: RegExp): Promise<string | null> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const matched = entries.find((entry) => entry.isFile() && pattern.test(entry.name));
    return matched ? path.join(dir, matched.name) : null;
  } catch {
    return null;
  }
}

async function copyDirectory(sourceDir: string, targetDir: string): Promise<void> {
  await ensureDir(targetDir);
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });

  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      await copyDirectory(sourcePath, targetPath);
    } else if (entry.isFile()) {
      await fs.copyFile(sourcePath, targetPath);
    }
  }
}

function isPackablePluginExport(value: unknown): value is PackablePluginExport {
  return Boolean(value && typeof value === 'object' && 'getPluginType' in value);
}

const JSON_SCHEMA_CHILD_KEYS = [
  '$defs',
  'definitions',
  'properties',
  'patternProperties',
  'dependentSchemas'
] as const;
const JSON_SCHEMA_SINGLE_CHILD_KEYS = [
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'propertyNames',
  'items',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'contentSchema'
] as const;
const JSON_SCHEMA_ARRAY_CHILD_KEYS = ['prefixItems', 'allOf', 'anyOf', 'oneOf'] as const;
const I18N_UI_FIELDS = ['title', 'description', 'placeholder'] as const;

/** Keeps JSON Schema's standard string fields compatible with older consumers. */
export function toManifestJsonSchema(schema: unknown): unknown {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }

  const normalized = { ...(schema as Record<string, unknown>) };
  delete normalized.toolDescription;
  const localized = normalized['x-i18n'];
  if (localized !== null && typeof localized === 'object' && !Array.isArray(localized)) {
    for (const field of I18N_UI_FIELDS) {
      const fieldI18n = (localized as Record<string, unknown>)[field];
      if (
        fieldI18n !== null &&
        typeof fieldI18n === 'object' &&
        !Array.isArray(fieldI18n) &&
        typeof (fieldI18n as Record<string, unknown>).en === 'string'
      ) {
        normalized[field] = (fieldI18n as Record<string, string>).en;
      }
    }
  }

  for (const key of JSON_SCHEMA_CHILD_KEYS) {
    const schemas = normalized[key];
    if (schemas !== null && typeof schemas === 'object' && !Array.isArray(schemas)) {
      normalized[key] = Object.fromEntries(
        Object.entries(schemas).map(([name, childSchema]) => [
          name,
          toManifestJsonSchema(childSchema)
        ])
      );
    }
  }

  for (const key of JSON_SCHEMA_SINGLE_CHILD_KEYS) {
    const childSchema = normalized[key];
    if (childSchema !== null && typeof childSchema === 'object' && !Array.isArray(childSchema)) {
      normalized[key] = toManifestJsonSchema(childSchema);
    }
  }

  for (const key of JSON_SCHEMA_ARRAY_CHILD_KEYS) {
    const schemas = normalized[key];
    if (Array.isArray(schemas)) {
      normalized[key] = schemas.map(toManifestJsonSchema);
    }
  }

  return normalized;
}
function isSdkFactoryImport(id: string): boolean {
  return id === SDK_FACTORY_PACKAGE || id.startsWith(`${SDK_FACTORY_PACKAGE}/`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

async function resetDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
  await ensureDir(dir);
}

async function assertPathExists(p: string, message: string): Promise<void> {
  try {
    await fs.access(p);
  } catch {
    throw new Error(message);
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}
