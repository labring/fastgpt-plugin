import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import z from 'zod';

import type { PluginArtifactBuilderPort } from '@domain/ports/plugin/plugin-artifact-builder.port';
import { createError } from '@domain/value-objects/error.vo';
import { failureResult, successResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

const MAX_MODULE_BYTES = 10 * 1024 * 1024;
const ArtifactSchema = z.object({
  format: z.literal('fastgpt-worker-v1'),
  invokeGatewayUrl: z.string().url(),
  code: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/)
}).strict();

const digest = (code: string) => createHash('sha256').update(code).digest('hex');

export class WorkerArtifactGatewayChangedError extends Error {
  constructor() {
    super('Worker gateway configuration changed; upload the plugin again');
    this.name = 'WorkerArtifactGatewayChangedError';
  }
}

export function sanitizeBuildErrorDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'Unknown build error';
  const stripPaths = (text: string) =>
    text
      .replace(/file:\/\/\/\S+/g, '<file>')
      .replace(/(?:\/(?:app|tmp|var|Users|Volumes|home|private)\/[^\s'"),:;]+)/g, '<path>')
      .replace(/\s+/g, ' ')
      .trim();

  for (const pattern of [
    /Unsupported (?:Node\.js builtin|native addon)[^;\n]*/i,
    /Worker bundle must not contain unresolved imports[^;\n]*/i,
    /Worker code exceeds coworkerd[^;\n]*/i
  ]) {
    const match = raw.match(pattern);
    if (match) {
      return stripPaths(match[0]).slice(0, 240);
    }
  }

  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('at ') && !/^\[plugin [^\]]+\]$/.test(line));
  const meaningful =
    lines.find((line) => !/^Error:\s*Build failed with \d+ error/i.test(line) && !/^Build failed with \d+ error/i.test(line)) ??
    lines[0];
  if (!meaningful) {
    return 'Incompatible plugin bundle for coworkerd runtime';
  }
  const cleaned = stripPaths(meaningful).slice(0, 240);
  return cleaned || 'Incompatible plugin bundle for coworkerd runtime';
}

export function isGatewayConfigRefresh(stored: Buffer, next: Buffer): boolean {
  try {
    const storedParsed = ArtifactSchema.safeParse(JSON.parse(stored.toString('utf8')));
    const nextParsed = ArtifactSchema.safeParse(JSON.parse(next.toString('utf8')));
    if (!storedParsed.success || !nextParsed.success) {
      return false;
    }
    if (
      Buffer.byteLength(storedParsed.data.code) > MAX_MODULE_BYTES ||
      digest(storedParsed.data.code) !== storedParsed.data.sha256
    ) {
      return false;
    }
    return storedParsed.data.invokeGatewayUrl !== nextParsed.data.invokeGatewayUrl;
  } catch {
    return false;
  }
}

/** A single storage object keeps code and integrity metadata atomic. No deployment identity or secrets. */
export function readWorkerArtifact(bytes: Buffer, invokeGatewayUrl: string) {
  const artifact = ArtifactSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (artifact.invokeGatewayUrl !== invokeGatewayUrl) {
    throw new WorkerArtifactGatewayChangedError();
  }
  if (Buffer.byteLength(artifact.code) > MAX_MODULE_BYTES || digest(artifact.code) !== artifact.sha256) {
    throw new Error('Worker artifact integrity check failed');
  }
  return artifact;
}

export function createWorkerArtifactBuilder(options: {
  invokeGatewayUrl: string;
  compile: (options: { entry: string; invokeGatewayUrl: string; bundledInput: true }) => Promise<string>;
}): PluginArtifactBuilderPort {
  return {
    async build(index) {
      let directory: string | undefined;
      try {
        const [bytes, error] = await index.fileBuffer;
        if (error) return failureResult(error);
        directory = await mkdtemp(join(tmpdir(), 'fastgpt-upload-worker-'));
        const entry = join(directory, 'index.mjs');
        await writeFile(entry, bytes);
        const code = await options.compile({ entry, invokeGatewayUrl: options.invokeGatewayUrl, bundledInput: true });
        if (Buffer.byteLength(code) > MAX_MODULE_BYTES) throw new Error('Worker code exceeds coworkerd 10 MiB module limit');
        return successResult(Buffer.from(JSON.stringify({
          format: 'fastgpt-worker-v1', invokeGatewayUrl: options.invokeGatewayUrl,
          code, sha256: digest(code)
        })));
      } catch (error) {
        const detail = sanitizeBuildErrorDetail(error);
        return failureResult(
          createError(ErrorCode.pluginRuntimeArtifactBuildFailed, {
            message: `Worker build failed: ${detail}`,
            reason: {
              en: `Worker build failed: ${detail}`,
              'zh-CN': `Worker 构建失败：${detail}`
            },
            cause: error
          })
        );
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    }
  };
}
