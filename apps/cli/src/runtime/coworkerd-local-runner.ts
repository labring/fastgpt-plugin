import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import { compileWorker } from '@fastgpt-plugin/sdk-factory/bundler';

import {
  PluginStreamMessageSchema,
  type PluginStreamMessageType
} from '@domain/value-objects/plugin-stream.vo';
import { failureResult, successResult } from '@domain/value-objects/result.vo';
import {
  type SystemVarType,
  toPluginRuntimeSystemVar
} from '@domain/value-objects/system-var.vo';

import type { DebugPluginRunResult } from '../debug/session';

export const DEFAULT_COWORKERD_COMPATIBILITY_DATE = '2026-11-29';
export const DEFAULT_COWORKERD_COMPATIBILITY_FLAGS = ['nodejs_compat'] as const;
export const NODEJS_COMPAT_DEFAULT_DATE = '2026-08-04';
export const COWORKERD_MAX_MODULE_BYTES = 10 * 1024 * 1024;
export const COWORKERD_COLD_START_WARN_BYTES = 1024 * 1024;

export type LocalCoworkerdRunnerOptions = {
  /** Plugin source entry (`index.ts`) or pre-built bundle (`dist/index.js`). */
  entry: string;
  /** Set `true` when `entry` is already a built plugin bundle (`dist/index.js`). */
  bundledInput?: boolean;
  /** Local directory for virtual `invoke.uploadFile()` calls. Omit for verify-only mode. */
  uploadDir?: string;
  /** workerd compatibility date. Defaults to `2026-11-29` to match Coworkerd server. */
  compatibilityDate?: string;
  /** Optional explicit path to the `workerd` executable. */
  workerdBin?: string;
  /** Maximum milliseconds to wait for local `workerd` trial load. Defaults to 10000. */
  startupTimeoutMs?: number;
};

export type LocalCoworkerdInvokeArgs = {
  pluginId: string;
  childId?: string;
  input: Record<string, unknown>;
  secrets?: Record<string, unknown>;
  systemVar: SystemVarType;
  timeoutMs?: number;
};

export type LocalCoworkerdRunner = {
  bundleBytes: number;
  loadDurationMs: number;
  warnings: string[];
  invoke: (args: LocalCoworkerdInvokeArgs) => Promise<DebugPluginRunResult>;
  close: () => Promise<void>;
};

export type CoworkerdVerifyResult = {
  ok: boolean;
  bundleBytes?: number;
  loadDurationMs?: number;
  errors: string[];
  warnings: string[];
};

const requireFromHere = createRequire(import.meta.url);

export function resolveWorkerdBinary(customBin?: string): string {
  const explicit =
    customBin?.trim() ||
    process.env.COWORKERD_WORKERD_BIN?.trim() ||
    process.env.WORKERD_BIN?.trim();
  if (explicit) {
    return explicit;
  }

  try {
    const mod = requireFromHere('workerd') as { default?: string } | string;
    const binPath = typeof mod === 'string' ? mod : mod?.default;
    if (typeof binPath === 'string' && binPath.length > 0) {
      return binPath;
    }
  } catch {
    // Fall through to actionable error below.
  }

  throw new Error(
    '找不到本地 workerd 可执行文件。请安装 optional dependency `workerd`（例如 `pnpm add -D workerd`），或通过环境变量 `WORKERD_BIN` 指定 workerd 路径。'
  );
}

function resolveWorkerdCompatibilityDate(): string | undefined {
  try {
    const mod = requireFromHere('workerd') as { compatibilityDate?: string };
    return typeof mod.compatibilityDate === 'string' ? mod.compatibilityDate : undefined;
  } catch {
    return undefined;
  }
}

export function resolveLocalCompatibilityFlags(
  compatibilityDate: string,
  workerdCompatDate?: string
): readonly string[] {
  // workerd enables nodejs_compat by default starting 2026-08-04 and warns if passed explicitly.
  if (
    compatibilityDate >= NODEJS_COMPAT_DEFAULT_DATE &&
    typeof workerdCompatDate === 'string' &&
    workerdCompatDate >= NODEJS_COMPAT_DEFAULT_DATE
  ) {
    return [];
  }
  return DEFAULT_COWORKERD_COMPATIBILITY_FLAGS;
}

export async function verifyCoworkerdCompatibility(
  options: Omit<LocalCoworkerdRunnerOptions, 'uploadDir'>
): Promise<CoworkerdVerifyResult> {
  let runner: LocalCoworkerdRunner | undefined;
  try {
    runner = await startLocalCoworkerdRunner(options);
    return {
      ok: true,
      bundleBytes: runner.bundleBytes,
      loadDurationMs: runner.loadDurationMs,
      errors: [],
      warnings: runner.warnings
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      errors: [message],
      warnings: []
    };
  } finally {
    await runner?.close();
  }
}

export async function startLocalCoworkerdRunner(
  options: LocalCoworkerdRunnerOptions
): Promise<LocalCoworkerdRunner> {
  const workerdBin = resolveWorkerdBinary(options.workerdBin);
  const compatibilityDate = options.compatibilityDate ?? DEFAULT_COWORKERD_COMPATIBILITY_DATE;
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;

  let gateway: LocalInvokeGateway | undefined;
  let tempDir: string | undefined;
  let child: ChildProcess | undefined;

  const onProcessExit = () => {
    try {
      child?.kill('SIGKILL');
    } catch {
      // ignore during process exit
    }
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore during process exit
      }
    }
  };
  process.once('exit', onProcessExit);

  const cleanup = async () => {
    process.off('exit', onProcessExit);
    await stopChildProcess(child);
    child = undefined;
    await gateway?.close();
    gateway = undefined;
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  };

  try {
    if (options.uploadDir) {
      gateway = await startLocalInvokeGateway(options.uploadDir);
    }

    const invokeGatewayUrl =
      gateway?.url ?? 'http://127.0.0.1:1/internal/plugin-invoke/v1';

    const code = await compileWorker({
      entry: path.resolve(options.entry),
      invokeGatewayUrl,
      bundledInput: options.bundledInput
    });

    const bundleBytes = Buffer.byteLength(code, 'utf8');
    if (bundleBytes > COWORKERD_MAX_MODULE_BYTES) {
      throw new Error(
        `Worker 产物体积 (${formatKiB(bundleBytes)}) 超过 Coworkerd 10 MiB 单模块上限`
      );
    }

    const warnings: string[] = [];
    if (bundleBytes > COWORKERD_COLD_START_WARN_BYTES) {
      warnings.push(
        `Worker 产物体积为 ${formatKiB(bundleBytes)}（超过 1 MiB 建议阈值），在 Coworkerd 上可能触发冷启动 CPU 超限，建议精简重型依赖。`
      );
    }

    tempDir = await fs.mkdtemp(path.join(tmpdir(), 'fastgpt-local-workerd-'));
    const port = await getFreePort();
    const configPath = path.join(tempDir, 'config.capnp');
    const workerPath = path.join(tempDir, 'worker.mjs');

    await fs.writeFile(workerPath, code, 'utf8');
    const compatibilityFlags = options.workerdBin
      ? DEFAULT_COWORKERD_COMPATIBILITY_FLAGS
      : resolveLocalCompatibilityFlags(compatibilityDate, resolveWorkerdCompatibilityDate());
    await fs.writeFile(
      configPath,
      buildWorkerdCapnpConfig({
        port,
        compatibilityDate,
        compatibilityFlags
      }),
      'utf8'
    );

    const stderrChunks: string[] = [];
    const startTime = performance.now();
    child = spawn(workerdBin, ['serve', configPath], {
      stdio: ['ignore', 'ignore', 'pipe']
    });

    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnError: Error | undefined;

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString('utf8'));
    });
    child.on('error', (err) => {
      spawnError = err;
    });
    child.on('exit', (codeVal, signalVal) => {
      exitCode = codeVal;
      exitSignal = signalVal;
    });

    await waitForWorkerdTrialLoad({
      port,
      timeoutMs: startupTimeoutMs,
      getState: () => ({
        exitCode,
        exitSignal,
        spawnError,
        stderr: stderrChunks.join('')
      })
    });

    const loadDurationMs = Math.round(performance.now() - startTime);
    const baseUrl = `http://127.0.0.1:${port}`;

    return {
      bundleBytes,
      loadDurationMs,
      warnings,
      async invoke(args: LocalCoworkerdInvokeArgs): Promise<DebugPluginRunResult> {
        if (exitCode !== null || exitSignal !== null) {
          throw new Error(
            `本地 workerd 进程已退出 (code=${exitCode}, signal=${exitSignal})${formatStderrSuffix(stderrChunks.join(''))}`
          );
        }

        const timeoutMs = args.timeoutMs ?? 60_000;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const stderrStartIndex = stderrChunks.length;

        try {
          const response = await fetch(
            `${baseUrl}/local/${encodeURIComponent(args.pluginId)}/run`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/x-ndjson',
                'x-fastgpt-plugin-id': encodeURIComponent(args.pluginId),
                'x-fastgpt-invocation-id': randomUUID(),
                'x-fastgpt-invoke-token': 'local-debug-token'
              },
              body: JSON.stringify({
                payload: {
                  input: args.input,
                  systemVar: toPluginRuntimeSystemVar(args.systemVar),
                  ...(args.childId ? { childId: args.childId } : {}),
                  ...(args.secrets ? { secrets: args.secrets } : {})
                }
              }),
              signal: controller.signal
            }
          );

          if (!response.ok) {
            const text = await response.text().catch(() => '');
            const recentStderr = stderrChunks.slice(stderrStartIndex).join('');
            throw new Error(
              `本地 workerd 调用失败 (HTTP ${response.status}): ${text || response.statusText}${formatStderrSuffix(recentStderr)}`
            );
          }

          const streamMessages: PluginStreamMessageType[] = [];
          let finalResponse: Record<string, unknown> | undefined;
          let finalError: string | undefined;

          const bodyText = await response.text();
          for (const rawLine of bodyText.split('\n')) {
            const line = rawLine.trim();
            if (!line) continue;
            const frame = JSON.parse(line) as { event?: string; data?: unknown };
            if (frame.event === 'chunk') {
              const parsed = PluginStreamMessageSchema.parse(frame.data);
              streamMessages.push(parsed);
              if (parsed.type === 'response') {
                finalResponse = parsed.data;
              } else if (parsed.type === 'error') {
                finalError = parsed.data;
              }
            }
          }

          return {
            systemVar: args.systemVar,
            response: finalResponse,
            error: finalError,
            streamMessages
          };
        } finally {
          clearTimeout(timer);
        }
      },
      close: cleanup
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

type LocalInvokeGateway = {
  url: string;
  close: () => Promise<void>;
};

async function startLocalInvokeGateway(uploadDir: string): Promise<LocalInvokeGateway> {
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

    if (req.method === 'POST' && pathname === '/internal/plugin-invoke/v1/uploadFile') {
      try {
        const buffer = await readIncomingMessageToBuffer(req);
        const rawFileNameHeader = req.headers['x-fastgpt-file-name'];
        const rawFileName =
          typeof rawFileNameHeader === 'string' && rawFileNameHeader.trim().length > 0
            ? decodeURIComponent(rawFileNameHeader)
            : 'debug-upload.bin';
        const fileName = sanitizeFileName(rawFileName);
        const contentType =
          typeof req.headers['content-type'] === 'string' &&
          req.headers['content-type'].trim().length > 0
            ? req.headers['content-type']
            : 'application/octet-stream';

        const saveDir = path.resolve(uploadDir);
        const outputPath = path.join(
          saveDir,
          `${Date.now()}-${randomUUID().slice(0, 8)}-${fileName}`
        );

        await fs.mkdir(saveDir, { recursive: true });
        await fs.writeFile(outputPath, buffer);

        const payload = successResult({
          fileName,
          contentType,
          size: buffer.length,
          etag: createHash('md5').update(buffer).digest('hex'),
          createTime: new Date().toISOString(),
          accessURL: pathToFileURL(outputPath).href
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      } catch (error) {
        const payload = failureResult(
          { en: 'Local virtual uploadFile failed', 'zh-CN': '本地虚拟 uploadFile 失败' },
          error
        );
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      }
      return;
    }

    const methodName = pathname.split('/').pop() ?? pathname;
    const payload = failureResult({
      en: `Local coworkerd debug gateway does not support reverse invoke method: ${methodName}`,
      'zh-CN': `本地 Coworkerd 调试环境暂不支持反向调用: ${methodName}`
    });
    res.writeHead(501, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('无法获取本地 mock 反向调用网关端口');
  }

  return {
    url: `http://127.0.0.1:${address.port}/internal/plugin-invoke/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
  };
}

export function buildWorkerdCapnpConfig(options: {
  port: number;
  compatibilityDate: string;
  compatibilityFlags: readonly string[];
}): string {
  const flags = options.compatibilityFlags.map((f) => JSON.stringify(f)).join(', ');
  return [
    'using Workerd = import "/workerd/workerd.capnp";',
    '',
    'const config :Workerd.Config = (',
    '  services = [',
    '    (name = "main", worker = .pluginWorker),',
    '    (name = "internet", network = (allow = ["public", "private"], tlsOptions = (trustBrowserCas = true))),',
    '  ],',
    '  sockets = [',
    `    (name = "http", address = "127.0.0.1:${options.port}", http = (), service = "main"),`,
    '  ]',
    ');',
    '',
    'const pluginWorker :Workerd.Worker = (',
    '  modules = [',
    '    (name = "worker.mjs", esModule = embed "worker.mjs"),',
    '  ],',
    `  compatibilityDate = ${JSON.stringify(options.compatibilityDate)},`,
    `  compatibilityFlags = [${flags}],`,
    '  globalOutbound = "internet",',
    ');',
    ''
  ].join('\n');
}

async function waitForWorkerdTrialLoad(options: {
  port: number;
  timeoutMs: number;
  getState: () => {
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
    spawnError: Error | undefined;
    stderr: string;
  };
}): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  const probeUrl = `http://127.0.0.1:${options.port}/__trial_load`;

  while (Date.now() < deadline) {
    const state = options.getState();
    if (state.spawnError) {
      throw new Error(`启动本地 workerd 失败: ${state.spawnError.message}`);
    }
    if (state.exitCode !== null || state.exitSignal !== null) {
      throw new Error(formatWorkerdLoadFailure(state.stderr, state.exitCode, state.exitSignal));
    }

    try {
      const response = await fetch(probeUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(1000)
      });
      if (response.status === 405) {
        return;
      }
      const body = await response.text().catch(() => '');
      throw new Error(
        `本地 workerd Trial Load 探针返回异常状态 HTTP ${response.status}: ${body}${formatStderrSuffix(options.getState().stderr)}`
      );
    } catch (error) {
      const latest = options.getState();
      if (latest.exitCode !== null || latest.exitSignal !== null) {
        throw new Error(
          formatWorkerdLoadFailure(latest.stderr, latest.exitCode, latest.exitSignal)
        );
      }
      if (error instanceof Error && error.message.startsWith('本地 workerd Trial Load')) {
        throw error;
      }
      await delay(40);
    }
  }

  throw new Error(
    `本地 workerd Trial Load 超时 (${options.timeoutMs}ms)${formatStderrSuffix(options.getState().stderr)}`
  );
}

function formatWorkerdLoadFailure(
  stderr: string,
  exitCode: number | null,
  exitSignal: NodeJS.Signals | null
): string {
  const cleaned = stderr
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !line.startsWith('Listening on '))
    .join('\n')
    .trim();

  if (cleaned) {
    return `Coworkerd (workerd) Trial Load 失败:\n${cleaned}`;
  }
  return `Coworkerd (workerd) Trial Load 失败 (code=${exitCode}, signal=${exitSignal})`;
}

function formatStderrSuffix(stderr: string): string {
  const trimmed = stderr.trim();
  return trimmed ? `\n[workerd stderr]\n${trimmed}` : '';
}

function formatKiB(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('无法分配本地空闲端口')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function readIncomingMessageToBuffer(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sanitizeFileName(fileName: string): string {
  const base = path.basename(fileName);
  return base.replace(/[^a-zA-Z0-9._-]/g, '_') || 'debug-upload.bin';
}

async function stopChildProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolve) => {
    const forceKillTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore if already exited.
      }
      resolve();
    }, 2000);

    child.once('exit', () => {
      clearTimeout(forceKillTimer);
      resolve();
    });

    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(forceKillTimer);
      resolve();
    }
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
