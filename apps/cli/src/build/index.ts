import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { logger } from '@fastgpt-plugin/cli/helpers';
import { build as tsdownBuild } from 'tsdown';
import z from 'zod';

import type { PluginTypeType } from '@domain/entities/plugin-base.entity';
import {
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
  getSecretSchema(): z.ZodType<any>;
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
/**
 * 将插件源码（应用 fastgptPlugin.build.alias 并内联除 SDK 外的依赖）打包为单个 index.js。
 * 供 `cli build` 与 `cli debug --runtime coworkerd` 共同复用。
 */
export async function bundlePluginIndex(options: {
  entryDir: string;
  outDir: string;
  format?: 'esm' | 'cjs';
  minify?: boolean;
  /** 可选临时源码复制目录；默认放在系统临时目录，避免污染插件源码目录。 */
  tempDir?: string;
}): Promise<{ indexPath: string; copyDurationMs: number; buildDurationMs: number }> {
  const entryDir = path.resolve(options.entryDir);
  const outDir = path.resolve(options.outDir);
  const indexEntryPath = path.join(entryDir, 'index.ts');

  await assertPathExists(entryDir, `入口目录不存在: ${entryDir}`);
  await assertPathExists(indexEntryPath, `找不到 index.ts 文件: ${indexEntryPath}`);

  const buildAlias = await loadPluginBuildAlias(entryDir);
  // Keep temp source copy inside entryDir so dependency resolution finds plugin/workspace node_modules.
  const tempDir = options.tempDir
    ? path.resolve(options.tempDir)
    : path.join(entryDir, '.build-temp');

  try {
    await resetDir(tempDir);

    const tCopyStart = Date.now();
    await copySourceFiles(entryDir, tempDir);
    const copyDurationMs = Date.now() - tCopyStart;

    await resetDir(outDir);

    const tempIndexPath = path.join(tempDir, 'index.ts');
    const tBuildStart = Date.now();
    await tsdownBuild({
      config: false,
      ...(buildAlias ? { alias: buildAlias } : {}),
      deps: {
        alwaysBundle: (id) => !isSdkFactoryImport(id),
        neverBundle: [SDK_FACTORY_PACKAGE, `${SDK_FACTORY_PACKAGE}/*`]
      },
      entry: { index: tempIndexPath },
      outDir,
      format: [options.format ?? 'esm'],
      clean: true,
      minify: options.minify ?? false,
      nodeProtocol: true,
      platform: 'node',
      target: 'node22',
      dts: false,
      treeshake: true,
      outExtensions: () => ({ dts: '.d.ts', js: '.js' }),
      outputOptions: {
        codeSplitting: false
      }
    });
    const buildDurationMs = Date.now() - tBuildStart;

    return {
      indexPath: path.join(outDir, 'index.js'),
      copyDurationMs,
      buildDurationMs
    };
  } finally {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // noop
    }
  }
}

export async function buildPluginPackage(options: PluginBuildOptions): Promise<PluginBuildResult> {
  const entryDir = path.resolve(options.entry);
  const outputDir = path.resolve(options.output);
  const indexPath = path.join(entryDir, 'index.ts');
  const tempDir = path.join(entryDir, '.build-temp');

  await assertPathExists(entryDir, `入口目录不存在: ${entryDir}`);
  await assertPathExists(indexPath, `找不到 index.ts 文件: ${indexPath}`);

  const readmeFiles = await findReadmeFiles(entryDir);

  const tStart = Date.now();
  const { indexPath: indexJsPath, copyDurationMs: tCopy, buildDurationMs: tBuild } =
    await bundlePluginIndex({
      entryDir,
      outDir: outputDir,
      format: options.format,
      minify: options.minify,
      tempDir
    });

  const tAssembleStart = Date.now();
  const toolExport = await loadPackablePlugin(indexJsPath);
  const plan = await createBuildPlan(entryDir, toolExport);
  await fs.writeFile(
    path.join(outputDir, 'manifest.json'),
    JSON.stringify(plan.manifest, null, 2),
    'utf-8'
  );
  await copyLogoFiles(outputDir, plan.logoFiles);
  await copyOptionalStaticFiles(entryDir, outputDir, readmeFiles);
  const tAssemble = Date.now() - tAssembleStart;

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
}

const PLUGIN_BUILD_GUARD_GLOBAL_KEY = '__FASTGPT_PLUGIN_BUILD_MODE__';

async function loadPackablePlugin(indexJsPath: string): Promise<PackablePluginExport> {
  await assertPathExists(indexJsPath, `找不到编译产物 index.js：${indexJsPath}`);

  const store = globalThis as typeof globalThis & {
    [PLUGIN_BUILD_GUARD_GLOBAL_KEY]?: boolean;
  };
  const previousBuildGuard = store[PLUGIN_BUILD_GUARD_GLOBAL_KEY];
  store[PLUGIN_BUILD_GUARD_GLOBAL_KEY] = true;

  try {
    const moduleUrl = `${pathToFileURL(indexJsPath).href}?t=${Date.now()}`;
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

  if (plugin.getPluginType() === 'moderation') {
    const manifestCandidate = {
      ...plugin.getUserModerationManifest(),
      type: 'moderation',
      icon: rootLogoName,
      secretSchema: toManifestJsonSchema(z.toJSONSchema(plugin.getSecretSchema()))
    };

    return {
      manifest: ModerationManifestSchema.parse(manifestCandidate),
      logoFiles: [...logoFiles.entries()].map(([fileName, sourcePath]) => ({
        fileName,
        sourcePath
      }))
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

  return {
    manifest: ToolManifestSchema.parse(manifestCandidate),
    logoFiles: [...logoFiles.entries()].map(([fileName, sourcePath]) => ({
      fileName,
      sourcePath
    }))
  };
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
const PluginPackageBuildConfigSchema = z.object({
  fastgptPlugin: z
    .object({
      build: z
        .object({
          alias: z.record(z.string().min(1), z.string().min(1)).optional()
        })
        .optional()
    })
    .optional()
});

async function loadPluginBuildAlias(
  entryDir: string
): Promise<Record<string, string> | undefined> {
  const packageJsonPath = path.join(entryDir, 'package.json');
  if (!(await pathExists(packageJsonPath))) {
    return undefined;
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf-8'));
  } catch (error) {
    throw new Error(
      `无法解析插件 package.json (${packageJsonPath}): ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const parsed = PluginPackageBuildConfigSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new Error(
      `插件 package.json 中的 fastgptPlugin.build.alias 配置无效: ${parsed.error.message}`
    );
  }

  const aliasConfig = parsed.data.fastgptPlugin?.build?.alias;
  if (!aliasConfig || Object.keys(aliasConfig).length === 0) {
    return undefined;
  }

  const resolvedAlias: Record<string, string> = {};
  for (const [specifier, target] of Object.entries(aliasConfig)) {
    if (path.isAbsolute(target)) {
      throw new Error(
        `fastgptPlugin.build.alias["${specifier}"] 不允许使用绝对路径: ${target}`
      );
    }

    if (target.startsWith('./') || target.startsWith('../')) {
      const resolvedTarget = path.resolve(entryDir, target);
      const relativeTarget = path.relative(entryDir, resolvedTarget);
      if (relativeTarget.startsWith('..') || path.isAbsolute(relativeTarget)) {
        throw new Error(
          `fastgptPlugin.build.alias["${specifier}"] 指向了插件目录之外的路径: ${target}`
        );
      }

      await assertPathExists(
        resolvedTarget,
        `fastgptPlugin.build.alias["${specifier}"] 指向的文件不存在: ${resolvedTarget}`
      );
      resolvedAlias[specifier] = resolvedTarget;
    } else {
      resolvedAlias[specifier] = target;
    }
  }

  return resolvedAlias;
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
