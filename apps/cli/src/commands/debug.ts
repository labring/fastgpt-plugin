import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { bundlePluginIndex } from '@fastgpt-plugin/cli/build';
import { BaseCommand } from '@fastgpt-plugin/cli/commands/base';
import {
  type RemoteDebugCommandOptions,
  runRemoteDebugSession
} from '@fastgpt-plugin/cli/debug/remote-session';
import {
  createDebugSystemVar,
  type DebugPluginSnapshot,
  type DebugToolSnapshot,
  DEFAULT_DEBUG_LOCALE,
  loadDebugSession,
  pickTargetTool,
  runDebugPlugin,
  selectDebugText
} from '@fastgpt-plugin/cli/debug/session';
import { logger } from '@fastgpt-plugin/cli/helpers';
import { startLocalCoworkerdRunner } from '@fastgpt-plugin/cli/runtime/coworkerd-local-runner';
import { type Command,Option } from 'commander';

import type { I18nLangType } from '@domain/value-objects/i18n-string.vo';
import { ModerationResultSchema } from '@domain/value-objects/moderation.vo';
import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import type { SystemVarType } from '@domain/value-objects/system-var.vo';

type DebugCommandOptions = RemoteDebugCommandOptions & {
  tool?: string;
  run?: boolean;
  input?: string;
  inputFile?: string;
  secrets?: string;
  secretsFile?: string;
  systemVar?: string;
  systemVarFile?: string;
  lang?: I18nLangType;
  runtime?: 'node' | 'coworkerd';
};

export class DebugCommand extends BaseCommand {
  public register(parent: Command): void {
    const command = this.addCommonOptions(
      parent
        .command('debug <entries...>')
        .description('Load and debug a local plugin / 本地加载并调试插件')
        .option('-t, --tool <childId>', '工具集子工具 ID / Child tool ID')
        .option('--run', '立即执行一次工具调试 / Run the tool once', false)
        .option('-i, --input <json>', '工具输入 JSON 字符串 / Tool input JSON string')
        .option('--input-file <path>', '工具输入 JSON 文件路径 / Tool input JSON file')
        .option('--secrets <json>', 'secrets JSON 字符串 / secrets JSON string')
        .option('--secrets-file <path>', 'secrets JSON 文件路径 / secrets JSON file')
        .option('--system-var <json>', 'systemVar JSON 字符串 / systemVar JSON string')
        .option('--system-var-file <path>', 'systemVar JSON 文件路径 / systemVar JSON file')
        .option('--upload-dir <path>', '虚拟 uploadFile 的输出目录 / virtual uploadFile output directory')
        .addOption(
          new Option('--lang <locale>', '本地化调试输出语言 / Debug output locale')
            .choices(['en', 'zh-CN', 'zh-Hant'])
            .default(DEFAULT_DEBUG_LOCALE)
        )
        .addOption(
          new Option('--runtime <runtime>', '本地调试运行引擎 / Local debug runtime engine')
            .choices(['node', 'coworkerd'])
            .default('node')
        )
        .option(
          '--connect <keyOrUrl>',
          '兼容入口：FastGPT debug connection key 或 connect link，建议改用 dev 命令'
        )
        .option('--reconnect', '兼容入口：断线后自动重连', true)
        .option('--no-reconnect', '兼容入口：关闭自动重连')
        .option('--reconnect-interval-ms <ms>', '兼容入口：重连间隔')
    );

    command.action(async (entries: string[], opts: DebugCommandOptions) => {
      await this.run(entries, opts);
    });
  }

  public async run(entriesInput: string | string[], options: DebugCommandOptions): Promise<void> {
    const entries = (Array.isArray(entriesInput) ? entriesInput : [entriesInput]).map((entry) =>
      path.resolve(entry)
    );
    const isMultiEntry = entries.length > 1;

    if (options.connect) {
      if (options.runtime === 'coworkerd') {
        throw new Error('--runtime coworkerd 仅用于本地调试验证，不支持与 --connect 同时使用。');
      }
      await runRemoteDebugSession({
        entriesInput,
        options,
        commandName: 'dev',
        migrationHint: 'debug --connect 是兼容入口，远程集成调试建议改用 fastgpt-plugin dev。'
      });
      return;
    }

    if (isMultiEntry && !options.connect) {
      throw new Error('debug 是轻量本地调试入口，一次只支持一个插件；多插件远程调试请使用 dev。');
    }

    if (isMultiEntry && options.run) {
      throw new Error('--run 只支持单个插件入口。');
    }

    const sessions = [];
    try {
      for (const [index, entryDir] of entries.entries()) {
        sessions.push(
          await loadDebugSession({
            entryDir,
            uploadDir: this.resolveUploadDir({
              entryDir,
              index,
              total: entries.length,
              uploadDir: options.uploadDir
            })
          })
        );
      }

      const locale = options.lang ?? DEFAULT_DEBUG_LOCALE;
      sessions.forEach((session) => {
        this.printSnapshot(session.snapshot, session.uploadDir, locale);
      });

      const duplicatePluginIds = findDuplicateValues(
        sessions.map((session) => session.snapshot.pluginId)
      );
      if (duplicatePluginIds.length > 0) {
        throw new Error(`gateway pluginId 重复: ${duplicatePluginIds.join(', ')}`);
      }

      const [session] = sessions;

      if (options.runtime === 'coworkerd') {
        await this.runInLocalCoworkerd(session, options);
        return;
      }

      if (!options.run) {
        return;
      }

      const input = await this.readJsonOption(options.input, options.inputFile, 'input');
      const secrets = await this.readJsonOption(options.secrets, options.secretsFile, 'secrets');
      const systemVar = (await this.readJsonOption(
        options.systemVar,
        options.systemVarFile,
        'systemVar'
      )) as Partial<SystemVarType> | undefined;

      const result = await runDebugPlugin({
        runtime: session.runtime,
        snapshot: session.snapshot,
        toolId: options.tool,
        input: input ?? {},
        secrets,
        systemVar
      });

      logger.success(
        `本地调试执行完成: ${session.snapshot.isToolSet ? options.tool ?? '' : session.snapshot.pluginId}`.trim()
      );
      logger.info(`虚拟时间: ${result.systemVar.time}`);

      this.printStreamMessages(result.streamMessages);
      this.printModerationResult(session.snapshot, result.streamMessages);

      if (result.response) {
        logger.info(`返回结果:\n${JSON.stringify(result.response, null, 2)}`);
      }

      if (result.error) {
        logger.error(result.error);
        process.exitCode = 1;
        return;
      }
    } finally {
      await Promise.allSettled(
        sessions.map((session) => session.runtime.shutdown({ reason: 'debug_session_end' }))
      );
    }
  }

  private async runInLocalCoworkerd(
    session: Awaited<ReturnType<typeof loadDebugSession>>,
    options: DebugCommandOptions
  ): Promise<void> {
    if (session.snapshot.type !== 'tool') {
      throw new Error(
        `Coworkerd 运行时暂仅支持 tool/toolset 插件，当前插件类型为: ${session.snapshot.type}`
      );
    }

    logger.info('正在编译并在本地 workerd (Coworkerd) 环境中加载插件...');
    const tempOutDir = await fs.mkdtemp(path.join(tmpdir(), 'fastgpt-debug-coworkerd-'));
    let runner: Awaited<ReturnType<typeof startLocalCoworkerdRunner>> | undefined;

    try {
      const { indexPath: bundledIndexPath } = await bundlePluginIndex({
        entryDir: session.snapshot.entryDir,
        outDir: tempOutDir,
        format: 'esm',
        minify: false
      });

      runner = await startLocalCoworkerdRunner({
        entry: bundledIndexPath,
        bundledInput: true,
        uploadDir: session.uploadDir
      });

      for (const warning of runner.warnings) {
        logger.warn(warning);
      }
      logger.success(
        `Coworkerd (workerd) 本地 Trial Load 通过（产物体积: ${(runner.bundleBytes / 1024).toFixed(1)} KiB，加载耗时: ${runner.loadDurationMs}ms）`
      );

      if (!options.run) {
        return;
      }

      const input = await this.readJsonOption(options.input, options.inputFile, 'input');
      const secrets = await this.readJsonOption(options.secrets, options.secretsFile, 'secrets');
      const systemVar = (await this.readJsonOption(
        options.systemVar,
        options.systemVarFile,
        'systemVar'
      )) as Partial<SystemVarType> | undefined;

      const targetTool = pickTargetTool(session.snapshot, options.tool);
      const mergedSystemVar = createDebugSystemVar(session.snapshot, targetTool.id, systemVar);

      const result = await runner.invoke({
        pluginId: session.snapshot.pluginId,
        childId: session.snapshot.isToolSet ? targetTool.id : undefined,
        input: input ?? {},
        secrets,
        systemVar: mergedSystemVar
      });

      logger.success(
        `本地 Coworkerd 调试执行完成: ${session.snapshot.isToolSet ? options.tool ?? '' : session.snapshot.pluginId}`.trim()
      );
      logger.info(`虚拟时间: ${result.systemVar.time}`);

      this.printStreamMessages(result.streamMessages);

      if (result.response) {
        logger.info(`返回结果:\n${JSON.stringify(result.response, null, 2)}`);
      }

      if (result.error) {
        logger.error(result.error);
        process.exitCode = 1;
        return;
      }
    } finally {
      await runner?.close();
      await fs.rm(tempOutDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** moderation 事件的返回结构较长，单看原始 JSON 不易读 */
  private printModerationResult(
    snapshot: DebugPluginSnapshot,
    messages: PluginStreamMessageType[]
  ): void {
    if (snapshot.type !== 'moderation') {
      return;
    }

    const response = messages.find((message) => message.type === 'response');
    const parsed = ModerationResultSchema.safeParse(response?.data);
    if (!parsed.success) {
      return;
    }

    const { verdict, hits, keywords, errorMessage } = parsed.data;
    const summary = {
      verdict,
      hitCount: hits.length,
      keywords,
      hits: hits.map((hit) => ({
        label: hit.label,
        providerLabel: hit.providerLabel,
        score: hit.score,
        keywords: hit.keywords
      }))
    };

    if (verdict === 'block' || verdict === 'error') {
      logger.warn(`审查结果:\n${JSON.stringify(summary, null, 2)}`);
    } else {
      logger.info(`审查结果:\n${JSON.stringify(summary, null, 2)}`);
    }

    if (errorMessage) {
      logger.warn(`provider 未能给出判定: ${errorMessage}`);
    }
  }

  private printSnapshot(
    snapshot: DebugPluginSnapshot,
    uploadDir: string,
    locale: I18nLangType
  ): void {
    const lines = [
      '插件信息',
      `  entry: ${snapshot.entryDir}`,
      `  index: ${snapshot.indexPath}`,
      `  pluginId: ${snapshot.pluginId}`,
      `  version: ${snapshot.version}`,
      `  name: ${selectDebugText(snapshot.name, locale) || '-'}`,
      `  description: ${selectDebugText(snapshot.description, locale) || '-'}`,
      `  author: ${snapshot.author ?? '-'}`,
      `  tags: ${snapshot.tags?.join(', ') ?? '-'}`,
      `  permissions: ${snapshot.permissions?.join(', ') ?? '-'}`,
      `  uploadDir: ${uploadDir}`,
      `  secretKeys: ${this.formatSchemaKeys(snapshot.secretSchema, locale)}`
    ];

    logger.info(lines.join('\n'));

    const toolLines = ['可调试工具'];
    snapshot.tools.forEach((tool) => {
      toolLines.push(`  - id: ${tool.id}`);
      toolLines.push(`    name: ${selectDebugText(tool.name, locale) || '-'}`);
      toolLines.push(`    description: ${selectDebugText(tool.description, locale) || '-'}`);
      toolLines.push(`    inputKeys: ${this.formatSchemaKeys(tool.inputSchema, locale)}`);
      toolLines.push(`    command: ${this.buildCommand(snapshot, tool, locale)}`);
    });
    logger.info(toolLines.join('\n'));
  }

  private printStreamMessages(messages: PluginStreamMessageType[]): void {
    if (messages.length === 0) {
      logger.info('流式输出: 无');
      return;
    }

    const lines = ['流式输出'];

    messages.forEach((message) => {
      switch (message.type) {
        case 'stream':
          lines.push(`  [${message.data.type}] ${message.data.content}`);
          break;
        case 'response':
          lines.push('  [response] 已收到最终返回结果');
          break;
        case 'error':
          lines.push(`  [error] ${message.data}`);
          break;
      }
    });

    logger.info(lines.join('\n'));
  }

  private buildCommand(
    snapshot: DebugPluginSnapshot,
    tool: DebugToolSnapshot,
    locale: I18nLangType
  ): string {
    const args = [
      'fastgpt-plugin',
      'debug',
      snapshot.entryDir,
      '--lang',
      locale,
      '--run',
      ...(snapshot.isToolSet ? ['--tool', tool.id] : []),
      '--input',
      JSON.stringify(this.createInputExample(tool.inputSchema))
    ];

    return args.map(quoteShellArg).join(' ');
  }

  private resolveUploadDir({
    entryDir,
    index,
    total,
    uploadDir
  }: {
    entryDir: string;
    index: number;
    total: number;
    uploadDir?: string;
  }): string {
    if (!uploadDir) {
      return path.resolve(path.join(entryDir, '.fastgpt-plugin-debug/uploads'));
    }

    if (total === 1) {
      return path.resolve(uploadDir);
    }

    return path.resolve(
      uploadDir,
      `${index + 1}-${sanitizePathSegment(path.basename(entryDir))}`
    );
  }

  private createInputExample(schema: Record<string, unknown>): unknown {
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      return schema.enum[0];
    }

    if ('const' in schema) {
      return schema.const;
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      return this.createInputExample(asObject(schema.anyOf[0]));
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      return this.createInputExample(asObject(schema.oneOf[0]));
    }

    switch (schema.type) {
      case 'object': {
        const properties = asObject(schema.properties);
        return Object.fromEntries(
          Object.entries(properties).map(([key, value]) => [
            key,
            this.createInputExample(asObject(value))
          ])
        );
      }
      case 'array':
        return [];
      case 'integer':
      case 'number':
        return 0;
      case 'boolean':
        return true;
      case 'string':
        return '';
      default:
        return {};
    }
  }

  private formatSchemaKeys(schema: Record<string, unknown>, locale: I18nLangType): string {
    const properties = asObject(schema.properties);
    const keys = Object.entries(properties).map(([key, property]) => {
      const propertySchema = asObject(property);
      const title = asObject(asObject(propertySchema['x-i18n']).title);
      const label = selectDebugText(title, locale);
      return label ? `${key} (${label})` : key;
    });
    return keys.length > 0 ? keys.join(', ') : '-';
  }

  private async readJsonOption(
    inlineValue: string | undefined,
    filePath: string | undefined,
    label: string
  ): Promise<Record<string, unknown> | undefined> {
    if (!inlineValue && !filePath) {
      return undefined;
    }

    if (inlineValue && filePath) {
      throw new Error(`${label} 只能传入一种来源：JSON 字符串或 JSON 文件。`);
    }

    const raw = inlineValue ?? (await fs.readFile(path.resolve(filePath as string), 'utf-8'));

    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error();
      }
      return parsed as Record<string, unknown>;
    } catch {
      throw new Error(`${label} 解析失败，请提供合法的 JSON object。`);
    }
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function quoteShellArg(value: string): string {
  if (/^[a-zA-Z0-9_./:@-]+$/.test(value)) {
    return value;
  }

  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function findDuplicateValues(values: string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  values.forEach((value) => {
    if (seen.has(value)) {
      duplicates.add(value);
      return;
    }
    seen.add(value);
  });

  return [...duplicates];
}

function sanitizePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_') || 'plugin';
}
