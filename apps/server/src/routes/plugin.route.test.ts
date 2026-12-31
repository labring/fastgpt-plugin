import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { createError } from '@domain/value-objects/error.vo';
import type { FileObject } from '@domain/value-objects/file/file-object.vo';
import { failureResult, successResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import { makePluginRoute, type PluginRouteDeps } from './plugin.route';

const moderationItem = {
  pluginId: 'moderation-a',
  version: '1.0.0',
  etag: 'etag-a',
  type: 'moderation',
  name: { en: 'Moderation A', 'zh-CN': '审查 A' },
  icon: '',
  description: { en: 'Moderation A', 'zh-CN': '审查 A' },
  source: 'system'
};

function createRoute(overrides: Partial<PluginRouteDeps> = {}) {
  return makePluginRoute({
    pluginRepo: {} as PluginRouteDeps['pluginRepo'],
    urlFileFetcher: {} as PluginRouteDeps['urlFileFetcher'],
    pluginPKGFileResolver: {} as PluginRouteDeps['pluginPKGFileResolver'],
    pluginRuntimeManager: {} as PluginRouteDeps['pluginRuntimeManager'],
    ...overrides
  });
}

describe('plugin route list', () => {
  it('accepts the moderation plugin type filter', async () => {
    const list = vi.fn().mockResolvedValue(successResult([moderationItem]));
    const app = createRoute({
      pluginRepo: { list } as unknown as PluginRouteDeps['pluginRepo']
    });

    const response = await app.request('/plugins?types=moderation');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [moderationItem] });
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ types: ['moderation'] }));
  });
});

describe('plugin route upload and install memory-bounded flows', () => {
  it('uploads valid pkg files lazily without buffering rejected files', async () => {
    const pluginInfo = {
      pluginId: 'demo-tool',
      version: '1.0.0',
      etag: 'etag-demo',
      type: 'tool',
      name: { en: 'Demo', 'zh-CN': '示例' },
      icon: 'logo.svg',
      description: { en: 'Demo', 'zh-CN': '示例' },
      source: 'system',
      status: 'pending',
      tools: []
    };
    const seenBuffers: string[] = [];
    const parsePluginPkg = vi.fn(async (pkgFile: FileObject) => {
      const [buf] = await pkgFile.fileBuffer;
      seenBuffers.push(buf?.toString('utf8') ?? '');
      return successResult({
        info: pluginInfo,
        files: {
          index: pkgFile,
          manifest: pkgFile
        }
      });
    });
    const app = createRoute({
      pluginRepo: {
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi.fn().mockResolvedValue(successResult({}))
      } as unknown as PluginRouteDeps['pluginRepo'],
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg
      } as unknown as PluginRouteDeps['pluginPKGFileResolver']
    });

    const formData = new FormData();
    formData.append('files', new File(['ignored'], 'notes.txt', { type: 'text/plain' }));
    formData.append('files', new File(['pkg-bytes'], 'demo.pkg', { type: 'application/zip' }));

    const response = await app.request('/plugin/upload', {
      method: 'POST',
      body: formData
    });

    expect(response.status).toBe(200);
    expect(seenBuffers).toEqual(['pkg-bytes']);
    expect(parsePluginPkg).toHaveBeenCalledTimes(1);
    const body = (await response.json()) as {
      data: { plugins: unknown[]; failed?: { fileName?: string }[] };
    };
    expect(body.data.plugins).toHaveLength(1);
    expect(body.data.failed).toHaveLength(1);
    expect(body.data.failed?.[0]?.fileName).toBe('notes.txt');
  });

  it('rejects a File value passed in the source FormData field with HTTP 400', async () => {
    const app = createRoute();
    const formData = new FormData();
    formData.append('files', new File(['pkg-bytes'], 'demo.pkg', { type: 'application/zip' }));
    formData.append('source', new File(['not-a-string'], 'source.txt', { type: 'text/plain' }));

    const response = await app.request('/plugin/upload', {
      method: 'POST',
      body: formData
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      error?: { reason?: { en?: string } };
    };
    expect(body.error?.reason?.en).toBe('source must be a string');
  });

  it('installs URLs in bounded parallel batches (batchDownloadSize: 5)', async () => {
    const events: string[] = [];
    const getFileStream = vi.fn(async (url: string) => {
      events.push(`download:${url}`);
      return successResult(Readable.from([Buffer.from(url)], { objectMode: false }));
    });
    const parsePluginPkg = vi.fn(async (pkgFile: FileObject) => {
      events.push(`parse:${pkgFile.metaData.fileName}`);
      return successResult({
        info: {
          pluginId: pkgFile.metaData.fileName,
          version: '1.0.0',
          etag: 'etag-1',
          type: 'workflow',
          name: { en: 'Flow', 'zh-CN': '流程' },
          icon: 'logo.svg',
          description: { en: 'Flow', 'zh-CN': '流程' },
          source: 'system'
        },
        files: {
          index: pkgFile,
          manifest: pkgFile
        }
      });
    });
    const app = createRoute({
      urlFileFetcher: { getFileStream } as unknown as PluginRouteDeps['urlFileFetcher'],
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg
      } as unknown as PluginRouteDeps['pluginPKGFileResolver'],
      pluginRepo: {
        listActive: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi
          .fn()
          .mockResolvedValue(successResult({ runtimeRegistrationRequired: false }))
      } as unknown as PluginRouteDeps['pluginRepo']
    });

    const response = await app.request('/plugin/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        urls: [
          'https://example.com/1.pkg',
          'https://example.com/2.pkg',
          'https://example.com/3.pkg',
          'https://example.com/4.pkg',
          'https://example.com/5.pkg',
          'https://example.com/6.pkg'
        ]
      })
    });

    expect(response.status).toBe(200);
    expect(events).toEqual([
      'download:https://example.com/1.pkg',
      'download:https://example.com/2.pkg',
      'download:https://example.com/3.pkg',
      'download:https://example.com/4.pkg',
      'download:https://example.com/5.pkg',
      'parse:1.pkg',
      'parse:2.pkg',
      'parse:3.pkg',
      'parse:4.pkg',
      'parse:5.pkg',
      'download:https://example.com/6.pkg',
      'parse:6.pkg'
    ]);
  });

  it('preserves structured error code on failed upload entries', async () => {
    const app = createRoute({
      pluginRepo: {
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi
          .fn()
          .mockResolvedValue(failureResult(createError(ErrorCode.pluginRuntimeArtifactBuildFailed))),
        deletePendingPlugin: vi.fn().mockResolvedValue(successResult({}))
      } as unknown as PluginRouteDeps['pluginRepo'],
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi.fn(async (pkgFile: FileObject) =>
          successResult({
            info: {
              pluginId: 'bad-plugin',
              version: '1.0.0',
              etag: 'etag-bad',
              type: 'tool',
              name: { en: 'Bad', 'zh-CN': '坏' },
              icon: 'logo.svg',
              description: { en: 'Bad', 'zh-CN': '坏' },
              source: 'system'
            },
            files: { index: pkgFile, manifest: pkgFile }
          })
        )
      } as unknown as PluginRouteDeps['pluginPKGFileResolver']
    });

    const formData = new FormData();
    formData.append('files', new File(['pkg-bytes'], 'bad.pkg', { type: 'application/zip' }));

    const response = await app.request('/plugin/upload', { method: 'POST', body: formData });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { failed?: { code?: string }[] } };
    expect(body.data.failed?.[0]?.code).toBe(ErrorCode.pluginRuntimeArtifactBuildFailed);
  });

  it('maps pluginRuntimeConfigInvalid to HTTP 400 on /plugin/runtime-config/set and /reset', async () => {
    const app = createRoute({
      pluginRuntimeManager: {
        updateConfig: vi
          .fn()
          .mockResolvedValue(failureResult(createError(ErrorCode.pluginRuntimeConfigInvalid))),
        resetConfig: vi
          .fn()
          .mockResolvedValue(failureResult(createError(ErrorCode.pluginRuntimeConfigInvalid)))
      } as unknown as PluginRouteDeps['pluginRuntimeManager']
    });

    const setRes = await app.request('/plugin/runtime-config/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pluginId: 'demo',
        config: { tenantId: 'other', limits: { cpuMs: 1000, memoryMiB: 128 } }
      })
    });
    expect(setRes.status).toBe(400);
    expect(await setRes.json()).toMatchObject({
      error: { code: ErrorCode.pluginRuntimeConfigInvalid }
    });

    const resetRes = await app.request('/plugin/runtime-config/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'demo' })
    });
    expect(resetRes.status).toBe(400);
  });
});
