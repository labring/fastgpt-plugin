import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createDebugModuleUrl, ensureDebugImportHooks } from '@fastgpt-plugin/cli/debug/import-hooks';
import z from 'zod';

import type { PluginTypeType } from '@domain/entities/plugin-base.entity';
import { InvokeMethodEnum } from '@domain/ports/invoke.port';
import type { PluginInvokeEventNameType } from '@domain/ports/plugin/plugin-runtime-manager.port';
import { PluginTypeEventNames } from '@domain/ports/plugin/plugin-runtime-manager.port';
import type { I18nLangType } from '@domain/value-objects/i18n-string.vo';
import { PluginStreamMessageSchema, type PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { successResult } from '@domain/value-objects/result.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { SystemVarSchema, type SystemVarType } from '@domain/value-objects/system-var.vo';
import { PluginChannelHostMethod } from '@infrastructure/plugin/plugin-runtime/ports/channel';
import { bindAbortListener } from '@shared/utils/abort';

import {
  createLocalDebugRuntime,
  type LocalDebugHostRequestContext,
  type LocalDebugRuntime,
  setCurrentLocalDebugRuntime
} from './runtime';

type PackableToolHandler = {
  inputSchema: z.ZodType<any>;
  outputSchema: z.ZodType<any>;
};

type PackableToolChild = {
  id: string;
  description: Record<string, unknown>;
  name: Record<string, unknown>;
  icon?: string;
};

type PackablePluginExport = {
  getPluginType(): PluginTypeType;
  getUserToolManifest(): Record<string, unknown>;
  getUserModerationManifest(): Record<string, unknown>;
  getUserExternalDatasetManifest?(): Record<string, unknown>;
  getSecretSchema(): z.ZodType<any>;
  getInputSchema?(): z.ZodType<any>;
  getSupportedEvents?(): string[];
  getToolHandler(childId?: string): PackableToolHandler | undefined;
  getChildManifests(): PackableToolChild[];
};

export type DebugText = string | Record<string, unknown>;

export const DEFAULT_DEBUG_LOCALE: I18nLangType = 'en';

export function selectDebugText(value: DebugText, locale: I18nLangType = DEFAULT_DEBUG_LOCALE): string {
  if (typeof value === 'string') return value;

  const preferred = [value[locale], value.en, ...Object.values(value)].find(
    (item) => typeof item === 'string' && item.trim().length > 0
  );
  return typeof preferred === 'string' ? preferred : '';
}

export type DebugToolSnapshot = {
  id: string;
  name: DebugText;
  description: DebugText;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
};

export type DebugPluginSnapshot = {
  entryDir: string;
  indexPath: string;
  type: PluginTypeType;
  pluginId: string;
  version: string;
  name: DebugText;
  description: DebugText;
  author?: string;
  tags?: string[];
  permissions?: string[];
  secretSchema: Record<string, unknown>;
  /** externalDataset 插件的检索参数能力 Schema 与事件列表 */
  inputSchema?: Record<string, unknown>;
  supportedEvents?: string[];
  /** moderation / externalDataset 插件的 provider / docUrl */
  meta?: Record<string, unknown>;
  isToolSet: boolean;
  tools: DebugToolSnapshot[];
};

export type LoadDebugSessionResult = {
  runtime: LocalDebugRuntime;
  snapshot: DebugPluginSnapshot;
  uploadDir: string;
};

export type DebugPluginRunResult = {
  systemVar: SystemVarType;
  response?: Record<string, unknown>;
  error?: string;
  streamMessages: PluginStreamMessageType[];
};

export async function loadDebugSession({
  entryDir,
  uploadDir,
  readyTimeoutMs
}: {
  entryDir: string;
  uploadDir: string;
  readyTimeoutMs?: number;
}): Promise<LoadDebugSessionResult> {
  const resolvedEntryDir = path.resolve(entryDir);
  const indexPath = path.join(resolvedEntryDir, 'index.ts');

  await assertPathExists(resolvedEntryDir, `调试目录不存在: ${resolvedEntryDir}`);
  await assertPathExists(indexPath, `找不到 index.ts: ${indexPath}`);

  ensureDebugImportHooks();

  const runtime = createLocalDebugRuntime();
  runtime.setHostRequestHandler(createVirtualHostHandler(uploadDir));

  const previousRuntimeMode = process.env.RUNTIME_MODE;
  process.env.RUNTIME_MODE = 'dev';
  setCurrentLocalDebugRuntime(runtime);

  try {
    const moduleUrl = createDebugModuleUrl(indexPath);
    const mod = await import(moduleUrl);
    const tool = mod.default;

    if (!isPackablePluginExport(tool)) {
      throw new Error(
        'index.ts 的 default export 必须是 defineTool()/defineToolSet()/defineModeration() 返回的 factory-sdk 实例；若为旧版本 SDK 构建的产物，请升级 @fastgpt-plugin/sdk-factory 到 1.2.0+'
      );
    }

    await runtime.waitUntilReady(readyTimeoutMs);

    return {
      runtime,
      uploadDir: path.resolve(uploadDir),
      snapshot: createDebugSnapshot(tool, {
        entryDir: resolvedEntryDir,
        indexPath
      })
    };
  } catch (error) {
    await runtime.shutdown({ reason: 'load_failed' }).catch(() => {});
    throw error;
  } finally {
    setCurrentLocalDebugRuntime(undefined);
    if (previousRuntimeMode === undefined) {
      delete process.env.RUNTIME_MODE;
    } else {
      process.env.RUNTIME_MODE = previousRuntimeMode;
    }
  }
}

export async function runDebugPlugin({
  runtime,
  snapshot,
  toolId,
  eventName,
  input,
  remoteDatasetId,
  secrets,
  systemVar,
  requestId,
  traceId,
  signal,
  onStreamMessage
}: {
  runtime: LocalDebugRuntime;
  snapshot: DebugPluginSnapshot;
  toolId?: string;
  eventName?: PluginInvokeEventNameType;
  input?: Record<string, unknown>;
  remoteDatasetId?: string;
  secrets?: Record<string, unknown>;
  systemVar?: Partial<SystemVarType>;
  requestId?: string;
  traceId?: string;
  signal?: AbortSignal;
  onStreamMessage?: (message: PluginStreamMessageType) => void | Promise<void>;
}): Promise<DebugPluginRunResult> {
  const targetTool = snapshot.type === 'tool' ? pickTargetTool(snapshot, toolId) : undefined;
  const mergedSystemVar = createDebugSystemVar(snapshot, targetTool?.id ?? '', systemVar);
  const resolvedEventName = eventName ?? PluginTypeEventNames[snapshot.type][0];
  if (!resolvedEventName) {
    throw new Error(`Unsupported plugin type for local debugging: ${snapshot.type}`);
  }

  const createEmptyResult = (): DebugPluginRunResult => ({
    systemVar: mergedSystemVar,
    response: undefined,
    error: undefined,
    streamMessages: []
  });

  if (signal?.aborted) {
    return createEmptyResult();
  }

  const resolvedRequestId = requestId ?? randomUUID();
  const resolvedTraceId = traceId ?? randomUUID();
  let cancelNotified = false;
  let activeOutputStream: StreamData<PluginStreamMessageType> | undefined;

  const notifyCancel = () => {
    if (cancelNotified) {
      return;
    }
    cancelNotified = true;
    if (typeof runtime.hostChannel?.notify === 'function') {
      const reason =
        signal?.reason instanceof Error
          ? signal.reason.message
          : signal?.reason !== undefined
            ? String(signal.reason)
            : undefined;
      void runtime.hostChannel
        .notify(
          PluginChannelHostMethod.cancel,
          {
            requestId: resolvedRequestId,
            ...(reason !== undefined ? { reason } : {})
          },
          { traceId: resolvedTraceId }
        )
        .catch(() => {});
    }
  };

  const cleanupAbort = bindAbortListener(signal, () => {
    notifyCancel();
    activeOutputStream?.close();
  });

  try {
    const response = await runtime.invokePlugin<
      {
        input?: Record<string, unknown>;
        remoteDatasetId?: string;
        systemVar: SystemVarType;
        childId?: string;
        secrets?: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >(
      resolvedEventName,
      {
        ...(input !== undefined ? { input } : {}),
        ...(remoteDatasetId !== undefined ? { remoteDatasetId } : {}),
        systemVar: mergedSystemVar,
        ...(snapshot.isToolSet && targetTool ? { childId: targetTool.id } : {}),
        ...(secrets ? { secrets } : {})
      },
      {
        id: resolvedRequestId,
        traceId: resolvedTraceId
      }
    );

    if (!response.output) {
      throw new Error('调试运行未返回输出流。');
    }

    activeOutputStream = response.output.stream;
    const streamMessages: PluginStreamMessageType[] = [];
    let finalResponse: Record<string, unknown> | undefined;
    let finalError: string | undefined;

    if (signal?.aborted) {
      notifyCancel();
      response.output.stream.close();
      return createEmptyResult();
    }

    await response.output.stream.consume(async (chunk) => {
      if (signal?.aborted) {
        return;
      }

      const parsed = PluginStreamMessageSchema.parse(chunk);
      streamMessages.push(parsed);

      if (parsed.type === 'response') {
        finalResponse = parsed.data;
      }
      if (parsed.type === 'error') {
        finalError = parsed.data;
      }

      await onStreamMessage?.(parsed);
    });

    return {
      systemVar: mergedSystemVar,
      response: finalResponse,
      error: finalError,
      streamMessages
    };
  } finally {
    cleanupAbort();
  }
}

export function createDebugSystemVar(
  snapshot: DebugPluginSnapshot,
  toolId: string,
  overrides?: Partial<SystemVarType>
): SystemVarType {
  const base: SystemVarType = {
    app: {
      id: 'debug-app',
      name: 'FastGPT Local Debug'
    },
    chat: {
      chatId: 'debug-chat',
      uid: 'debugger'
    },
    invokeToken: 'debug-invoke-token',
    time: new Date().toISOString()
  };

  return SystemVarSchema.parse({
    ...base,
    ...overrides,
    app: {
      ...base.app,
      ...(overrides?.app ?? {})
    },
    chat: {
      ...base.chat,
      ...(overrides?.chat ?? {})
    }
  });
}

function createDebugSnapshot(
  plugin: PackablePluginExport,
  location: {
    entryDir: string;
    indexPath: string;
  }
): DebugPluginSnapshot {
  const pluginType = plugin.getPluginType();
  if (pluginType === 'moderation') {
    return buildModerationSnapshot(plugin, location);
  }
  if (pluginType === 'externalDataset') {
    return buildExternalDatasetSnapshot(plugin, location);
  }
  return buildToolSnapshot(plugin, location);
}

function buildExternalDatasetSnapshot(
  plugin: PackablePluginExport,
  location: {
    entryDir: string;
    indexPath: string;
  }
): DebugPluginSnapshot {
  if (typeof plugin.getUserExternalDatasetManifest !== 'function') {
    throw new Error('externalDataset 插件缺少 getUserExternalDatasetManifest()');
  }
  const userManifest = plugin.getUserExternalDatasetManifest();
  const meta =
    userManifest.meta && typeof userManifest.meta === 'object' && !Array.isArray(userManifest.meta)
      ? ensurePlainObject(userManifest.meta)
      : undefined;

  return {
    entryDir: location.entryDir,
    indexPath: location.indexPath,
    type: 'externalDataset',
    pluginId: getRequiredString(userManifest.pluginId, '缺少 pluginId'),
    version: getRequiredString(userManifest.version, '缺少 version'),
    name: pickLocalizedText(userManifest.name),
    description: pickLocalizedText(userManifest.description),
    author: getOptionalString(userManifest.author),
    tags: toStringArray(userManifest.tags),
    permissions: toStringArray(userManifest.permission),
    secretSchema: ensurePlainObject(z.toJSONSchema(plugin.getSecretSchema())),
    inputSchema:
      typeof plugin.getInputSchema === 'function'
        ? ensurePlainObject(z.toJSONSchema(plugin.getInputSchema()))
        : undefined,
    supportedEvents:
      typeof plugin.getSupportedEvents === 'function' ? plugin.getSupportedEvents() : ['search'],
    ...(meta ? { meta } : {}),
    isToolSet: false,
    tools: []
  };
}

function buildModerationSnapshot(
  plugin: PackablePluginExport,
  location: {
    entryDir: string;
    indexPath: string;
  }
): DebugPluginSnapshot {
  const userManifest = plugin.getUserModerationManifest();
  const meta = ensurePlainObject(userManifest.meta);

  return {
    entryDir: location.entryDir,
    indexPath: location.indexPath,
    type: 'moderation',
    pluginId: getRequiredString(userManifest.pluginId, '缺少 pluginId'),
    version: getRequiredString(userManifest.version, '缺少 version'),
    name: pickLocalizedText(userManifest.name),
    description: pickLocalizedText(userManifest.description),
    author: getOptionalString(userManifest.author),
    tags: toStringArray(userManifest.tags),
    permissions: toStringArray(userManifest.permission),
    secretSchema: ensurePlainObject(z.toJSONSchema(plugin.getSecretSchema())),
    meta,
    isToolSet: false,
    tools: []
  };
}

function buildToolSnapshot(
  tool: PackablePluginExport,
  location: {
    entryDir: string;
    indexPath: string;
  }
): DebugPluginSnapshot {
  const userManifest = tool.getUserToolManifest();
  const children = tool.getChildManifests();
  const secretSchema = z.toJSONSchema(tool.getSecretSchema());

  const tools =
    children.length === 0
      ? [createSingleToolSnapshot(tool, userManifest)]
      : children.map((child) => createChildToolSnapshot(tool, child));

  return {
    entryDir: location.entryDir,
    indexPath: location.indexPath,
    type: 'tool',
    pluginId: getRequiredString(userManifest.pluginId, '缺少 pluginId'),
    version: getRequiredString(userManifest.version, '缺少 version'),
    name: pickLocalizedText(userManifest.name),
    description: pickLocalizedText(userManifest.description),
    tags: toStringArray(userManifest.tags),
    permissions: toStringArray(userManifest.permission),
    secretSchema: ensurePlainObject(secretSchema),
    isToolSet: children.length > 0,
    tools
  };
}

function createSingleToolSnapshot(
  tool: PackablePluginExport,
  userManifest: Record<string, unknown>
): DebugToolSnapshot {
  const handler = tool.getToolHandler();
  if (!handler) {
    throw new Error('default export 未注册任何工具 handler');
  }

  return {
    id: 'tool',
    name: pickLocalizedText(userManifest.name),
    description: pickLocalizedText(userManifest.description),
    inputSchema: ensurePlainObject(z.toJSONSchema(handler.inputSchema)),
    outputSchema: ensurePlainObject(z.toJSONSchema(handler.outputSchema))
  };
}

function createChildToolSnapshot(
  tool: PackablePluginExport,
  child: PackableToolChild
): DebugToolSnapshot {
  const handler = tool.getToolHandler(child.id);
  if (!handler) {
    throw new Error(`找不到子工具 handler: ${child.id}`);
  }

  return {
    id: child.id,
    name: pickLocalizedText(child.name),
    description: pickLocalizedText(child.description),
    inputSchema: ensurePlainObject(z.toJSONSchema(handler.inputSchema)),
    outputSchema: ensurePlainObject(z.toJSONSchema(handler.outputSchema))
  };
}

function pickTargetTool(snapshot: DebugPluginSnapshot, toolId?: string): DebugToolSnapshot {
  if (!snapshot.isToolSet) {
    return snapshot.tools[0];
  }

  if (!toolId) {
    throw new Error('当前插件是工具集，请通过 --tool <childId> 指定要调试的子工具。');
  }

  const tool = snapshot.tools.find((item) => item.id === toolId);
  if (!tool) {
    throw new Error(`找不到子工具: ${toolId}`);
  }

  return tool;
}

function createVirtualHostHandler(uploadDir: string) {
  return async ({ method, args, input }: LocalDebugHostRequestContext): Promise<unknown> => {
    const invokeArgs = ensurePlainObject(args);

    switch (method) {
      case InvokeMethodEnum.uploadFile: {
        const buffer = await readSourceToBuffer(input);
        const fileName = sanitizeFileName(
          typeof invokeArgs.fileName === 'string' && invokeArgs.fileName.trim().length > 0
            ? invokeArgs.fileName
            : 'debug-upload.bin'
        );
        const contentType =
          typeof invokeArgs.contentType === 'string' && invokeArgs.contentType.trim().length > 0
            ? invokeArgs.contentType
            : 'application/octet-stream';
        const saveDir = path.resolve(uploadDir);
        const outputPath = path.join(
          saveDir,
          `${Date.now()}-${randomUUID().slice(0, 8)}-${fileName}`
        );

        await fs.mkdir(saveDir, { recursive: true });
        await fs.writeFile(outputPath, buffer);

        return successResult({
          fileName,
          contentType,
          size: buffer.length,
          etag: createHash('md5').update(buffer).digest('hex'),
          createTime: new Date(),
          accessURL: pathToFileURL(outputPath).href
        });
      }
      default:
        throw new Error(`本地虚拟环境暂不支持反向调用: ${String(method)}`);
    }
  };
}

async function readSourceToBuffer(
  source?: StreamData<unknown> | AsyncIterable<unknown>
): Promise<Buffer> {
  if (!source) {
    return Buffer.alloc(0);
  }

  const chunks: Buffer[] = [];
  const iterable = isStreamDataLike(source) ? source.values() : source;

  for await (const chunk of iterable) {
    chunks.push(toBuffer(chunk));
  }
  return Buffer.concat(chunks);
}

function isStreamDataLike<T>(
  source: StreamData<T> | AsyncIterable<T>
): source is StreamData<T> {
  return (
    source instanceof StreamData ||
    (typeof source === 'object' &&
      source !== null &&
      typeof (source as { values?: unknown }).values === 'function' &&
      typeof (source as { consume?: unknown }).consume === 'function')
  );
}

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  if (typeof value === 'string') {
    return Buffer.from(value);
  }
  return Buffer.from(JSON.stringify(value));
}

function isPackablePluginExport(value: unknown): value is PackablePluginExport {
  return Boolean(value && typeof value === 'object' && 'getPluginType' in value);
}


function pickLocalizedText(value: unknown): DebugText {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return '';
}

function getRequiredString(value: unknown, message: string): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }
  throw new Error(message);
}

function getOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const items = value.filter((item): item is string => typeof item === 'string');
  return items.length > 0 ? items : undefined;
}

function ensurePlainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function sanitizeFileName(fileName: string): string {
  return Array.from(fileName, (char) => {
    const code = char.charCodeAt(0);

    if (INVALID_FILE_NAME_CHARS.has(char) || code <= 0x1f) {
      return '_';
    }

    return char;
  }).join('');
}

const INVALID_FILE_NAME_CHARS = new Set(['<', '>', ':', '"', '/', '\\', '|', '?', '*']);

async function assertPathExists(targetPath: string, message: string): Promise<void> {
  try {
    await fs.access(targetPath);
  } catch {
    throw new Error(message);
  }
}
