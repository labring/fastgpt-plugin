import { access } from 'node:fs/promises';
import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { FileObject } from '@domain/value-objects/file/file-object.vo';
import { successResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import {
  createWorkerArtifactBuilder,
  isGatewayConfigRefresh,
  readWorkerArtifact,
  sanitizeBuildErrorDetail,
  WorkerArtifactGatewayChangedError
} from './worker-artifact';

const gateway = 'https://gateway.invalid/invoke';
const index = new FileObject({
  metaData: { fileKey: 'index', fileName: 'index.js', contentType: 'application/javascript', size: 1, etag: 'e', createTime: new Date() },
  getBuffer: async () => successResult(Buffer.from('export default {}')),
  getReadStream: async () => successResult(Readable.from([]))
});

describe('Worker artifact construction', () => {
  it('records code integrity and gateway provenance and removes the temporary entry', async () => {
    const compile = vi.fn(async (_options: { entry: string }) => 'compiled-code');
    const [artifact, error] = await createWorkerArtifactBuilder({ invokeGatewayUrl: gateway, compile }).build(index);
    expect(error).toBeNull();
    expect(readWorkerArtifact(artifact!, gateway).code).toBe('compiled-code');
    await expect(access(compile.mock.calls[0][0].entry)).rejects.toThrow();
    expect(() => readWorkerArtifact(artifact!, 'https://other.invalid')).toThrow(WorkerArtifactGatewayChangedError);
    expect(() => readWorkerArtifact(artifact!, 'https://other.invalid')).toThrow('configuration changed');
    const corrupted = JSON.parse(artifact!.toString());
    corrupted.code = 'tampered';
    expect(() => readWorkerArtifact(Buffer.from(JSON.stringify(corrupted)), gateway)).toThrow('integrity');
  });

  it('detects gateway-only refreshes and rejects tampered or non-JSON artifacts', async () => {
    const compile = vi.fn(async (_options: { entry: string }) => 'compiled-code');
    const [oldArtifact] = await createWorkerArtifactBuilder({ invokeGatewayUrl: gateway, compile }).build(index);
    const [newArtifact] = await createWorkerArtifactBuilder({ invokeGatewayUrl: 'https://new-gateway.invalid/v1', compile }).build(index);
    expect(isGatewayConfigRefresh(oldArtifact!, newArtifact!)).toBe(true);
    expect(isGatewayConfigRefresh(oldArtifact!, oldArtifact!)).toBe(false);
    expect(isGatewayConfigRefresh(Buffer.from('not-json'), newArtifact!)).toBe(false);
    const tampered = JSON.parse(oldArtifact!.toString());
    tampered.code = 'tampered';
    expect(isGatewayConfigRefresh(Buffer.from(JSON.stringify(tampered)), newArtifact!)).toBe(false);
  });

  it('sanitizes server paths and stack frames from build failure reasons', async () => {
    const rawError = new Error(
      'Build failed with 1 error:\n[plugin fastgpt-worker-profile]\nUnsupported Node.js builtin "node:fs" in /tmp/fastgpt-upload-worker-abc/index.mjs\n    at build (/app/apps/server/dist/runtime-sdk/bundler.js:12:34)'
    );
    expect(sanitizeBuildErrorDetail(rawError)).toContain('node:fs');
    expect(sanitizeBuildErrorDetail(rawError)).not.toContain('/tmp/');
    expect(sanitizeBuildErrorDetail(rawError)).not.toContain('/app/');
    expect(sanitizeBuildErrorDetail(rawError)).not.toContain('at build');

    const compile = vi.fn(async (_options: { entry: string }) => { throw rawError; });
    const [artifact, error] = await createWorkerArtifactBuilder({ invokeGatewayUrl: gateway, compile }).build(index);
    expect(artifact).toBeNull();
    expect(error?.reason.en).toContain('node:fs');
    expect(error?.reason.en).not.toContain('/tmp/');
    expect(error?.reason.en).not.toContain('/app/');
    expect(error?.reason['zh-CN']).not.toContain('/app/');
  });

  it('reports compilation failures and cleans the temporary input', async () => {
    const compile = vi.fn(async (_options: { entry: string }) => { throw new Error('node:fs unsupported'); });
    const [artifact, error] = await createWorkerArtifactBuilder({ invokeGatewayUrl: gateway, compile }).build(index);
    expect(artifact).toBeNull();
    expect(error?.code).toBe(ErrorCode.pluginRuntimeArtifactBuildFailed);
    expect(error?.reason.en).toContain('node:fs');
    await expect(access(compile.mock.calls[0][0].entry)).rejects.toThrow();
  });
});
