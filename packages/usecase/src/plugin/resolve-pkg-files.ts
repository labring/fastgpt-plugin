import type { PluginPKGFilePort } from '@domain/ports/plugin/plugin-pkg-file.port';
import type { FileObject } from '@domain/value-objects/file/file-object.vo';
import { type Result, successResult } from '@domain/value-objects/result.vo';

export const isZipFileName = (fileName?: string): boolean =>
  fileName?.toLowerCase().endsWith('.zip') ?? false;

export const forEachPkgFile = async (
  pluginPKGFileResolver: PluginPKGFilePort,
  file: FileObject,
  onPkgFile: (pkgFile: FileObject) => Promise<void>
): Promise<Result<void>> => {
  if (!isZipFileName(file.metaData.fileName)) {
    await onPkgFile(file);
    return successResult(undefined);
  }

  return pluginPKGFileResolver.forEachPluginZipPkg(file, onPkgFile);
};
