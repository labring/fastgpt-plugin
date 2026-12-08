import type { PluginPKGFilePort } from '@domain/ports/plugin/plugin-pkg-file.port';
import type { FileObject } from '@domain/value-objects/file/file-object.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';

export const isZipFileName = (fileName?: string): boolean =>
  fileName?.toLowerCase().endsWith('.zip') ?? false;

export const resolvePkgFiles = async (
  pluginPKGFileResolver: PluginPKGFilePort,
  file: FileObject
): Promise<Result<FileObject[]>> => {
  if (!isZipFileName(file.metaData.fileName)) {
    return successResult([file]);
  }

  const [extractedPkgFiles, extractErr] = await pluginPKGFileResolver.parsePluginZipFiles(file);
  if (extractErr) {
    return failureResult(extractErr);
  }

  return successResult([...extractedPkgFiles]);
};
