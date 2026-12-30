import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  compileTypeScriptModuleSource,
  createDebugModuleUrl,
  DEBUG_MODULE_CACHE_BUSTER_PREFIX,
  resolveDebugSpecifier
} from './import-hooks';

const execFileAsync = promisify(execFile);

describe('compileTypeScriptModuleSource', () => {
  it('在 transform 模式不可用时回退到 typescript transpile', async () => {
    const stripTypeScriptTypesFn = vi.fn(() => {
      throw new Error("The property 'options.mode' must be one of: 'strip'. Received 'transform'");
    });
    const transpileModule = vi.fn(() => ({
      outputText: 'export const answer = 42;\n',
      diagnostics: []
    }));
    const compiler = {
      transpileModule,
      ModuleKind: { ESNext: 99 },
      ScriptTarget: { ES2022: 9 },
      ModuleResolutionKind: { Bundler: 100 },
      JsxEmit: { ReactJSX: 4 },
      DiagnosticCategory: { Error: 1 },
      flattenDiagnosticMessageText: vi.fn()
    } as any;

    const output = compileTypeScriptModuleSource('export const answer: number = 42;', {
      filePath: '/tmp/plugin/index.ts',
      stripTypeScriptTypesFn,
      typeScriptCompiler: compiler
    });

    expect(output).toBe('export const answer = 42;\n');
    expect(stripTypeScriptTypesFn).toHaveBeenCalledTimes(1);
    expect(transpileModule).toHaveBeenCalledTimes(1);
  });

  it('在 transform 模式可用时优先走 Node 内建转换', () => {
    const stripTypeScriptTypesFn = vi
      .fn()
      .mockReturnValueOnce('const __fastgptPluginTransformProbe__ = 1;\n')
      .mockReturnValueOnce('export const answer = 42;\n');
    const transpileModule = vi.fn();
    const compiler = {
      transpileModule,
      ModuleKind: { ESNext: 99 },
      ScriptTarget: { ES2022: 9 },
      ModuleResolutionKind: { Bundler: 100 },
      JsxEmit: { ReactJSX: 4 },
      DiagnosticCategory: { Error: 1 },
      flattenDiagnosticMessageText: vi.fn()
    } as any;

    const output = compileTypeScriptModuleSource('export const answer: number = 42;', {
      filePath: '/tmp/plugin/index.ts',
      stripTypeScriptTypesFn,
      typeScriptCompiler: compiler
    });

    expect(output).toBe('export const answer = 42;\n');
    expect(stripTypeScriptTypesFn).toHaveBeenCalledTimes(2);
    expect(transpileModule).not.toHaveBeenCalled();
  });
});

describe('resolveDebugSpecifier & native Node hot reload', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('preserves search/hash cache-busters on file URLs and propagates debug hash to local relative imports', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'fastgpt-import-hooks-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    const indexPath = path.join(dir, 'index.ts');
    const srcIndexPath = path.join(dir, 'src', 'index.ts');
    const helperPath = path.join(dir, 'src', 'helper.ts');
    const depPath = path.join(dir, 'node_modules', 'pkg', 'index.js');
    await fs.writeFile(indexPath, 'export default {};\n');
    await fs.writeFile(srcIndexPath, 'export const v = 1;\n');
    await fs.writeFile(helperPath, 'export const h = 1;\n');
    await fs.writeFile(depPath, 'export const dep = 1;\n');

    const cacheBuster = `${DEBUG_MODULE_CACHE_BUSTER_PREFIX}12345-abcd`;
    const entrySpec = `${pathToFileURL(indexPath).href}?v=1${cacheBuster}`;
    const resolvedEntry = resolveDebugSpecifier({ specifier: entrySpec });
    expect(resolvedEntry).toBe(entrySpec);

    // Relative directory import inherits debug cache-buster
    const resolvedSrcDir = resolveDebugSpecifier({
      specifier: './src',
      parentURL: resolvedEntry!
    });
    expect(resolvedSrcDir).toBe(`${pathToFileURL(srcIndexPath).href}${cacheBuster}`);

    // Nested relative import from sub-module also inherits debug cache-buster
    const resolvedHelper = resolveDebugSpecifier({
      specifier: './helper',
      parentURL: resolvedSrcDir!
    });
    expect(resolvedHelper).toBe(`${pathToFileURL(helperPath).href}${cacheBuster}`);

    // node_modules does NOT inherit debug cache-buster
    const resolvedNodeModule = resolveDebugSpecifier({
      specifier: './node_modules/pkg/index.js',
      parentURL: resolvedEntry!
    });
    expect(resolvedNodeModule).toBe(pathToFileURL(depPath).href);
  });

  it('reloads both index.ts and relative sub-modules in native Node ESM without cache deadlock', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'fastgpt-import-reload-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    const indexPath = path.join(dir, 'index.ts');
    const srcIndexPath = path.join(dir, 'src', 'index.ts');

    await fs.writeFile(
      srcIndexPath,
      "export const getMessage = (): string => 'handler-v1';\n",
      'utf8'
    );
    await fs.writeFile(
      indexPath,
      [
        "import { getMessage } from './src';",
        "export const manifestName: string = 'Manifest v1';",
        'export const run = (): string => getMessage();',
        ''
      ].join('\n'),
      'utf8'
    );

    const importHooksUrl = pathToFileURL(
      fileURLToPath(new URL('./import-hooks.ts', import.meta.url))
    ).href;
    const script = [
      "import fs from 'node:fs/promises';",
      `import { createDebugModuleUrl, ensureDebugImportHooks } from ${JSON.stringify(importHooksUrl)};`,
      'ensureDebugImportHooks();',
      `const indexPath = ${JSON.stringify(indexPath)};`,
      `const srcIndexPath = ${JSON.stringify(srcIndexPath)};`,
      'const first = await import(createDebugModuleUrl(indexPath));',
      "await fs.writeFile(srcIndexPath, \"export const getMessage = (): string => 'handler-v2';\\n\", 'utf8');",
      "await fs.writeFile(indexPath, \"import { getMessage } from './src';\\nexport const manifestName: string = 'Manifest v2';\\nexport const run = (): string => getMessage();\\n\", 'utf8');",
      'const second = await import(createDebugModuleUrl(indexPath));',
      'console.log(JSON.stringify({ first: { name: first.manifestName, out: first.run() }, second: { name: second.manifestName, out: second.run() } }));'
    ].join('\n');

    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', script],
      { timeout: 10_000 }
    );
    const parsed = JSON.parse(stdout.trim());
    expect(parsed).toEqual({
      first: { name: 'Manifest v1', out: 'handler-v1' },
      second: { name: 'Manifest v2', out: 'handler-v2' }
    });
    expect(createDebugModuleUrl(indexPath)).toContain(DEBUG_MODULE_CACHE_BUSTER_PREFIX);
  });
});
