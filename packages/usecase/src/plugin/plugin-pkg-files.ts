import type { PluginPKGFilePort } from '@domain/ports/plugin/plugin-pkg-file.port';
import type { FileObject } from '@domain/value-objects/file/file-object.vo';
import { isZipFileName } from '@domain/value-objects/file/pkg-file.vo';
import type { PluginSourceType } from '@domain/value-objects/plugin.vo';
import { type Result, successResult } from '@domain/value-objects/result.vo';

export const optionalPluginSourceArgs = (
  source: PluginSourceType
): readonly [] | readonly [PluginSourceType] =>
  source === 'system' ? ([] as const) : ([source] as const);

export const forEachPkgFile = async (
  pluginPKGFileResolver: PluginPKGFilePort,
  file: FileObject,
  onPkgEntry: (pkgFileResult: Result<FileObject>, entryFileName: string) => Promise<void>
): Promise<Result<void>> => {
  if (!isZipFileName(file.metaData.fileName)) {
    await onPkgEntry(successResult(file), file.metaData.fileName);
    return successResult(undefined);
  }

  return pluginPKGFileResolver.forEachPluginZipPkg(file, onPkgEntry);
};
