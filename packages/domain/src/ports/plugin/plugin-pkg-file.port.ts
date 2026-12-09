import type { PluginType } from '../../entities/plugin.entity';
import type { FileObject } from '../../value-objects/file/file-object.vo';
import type { PkgContentFileObjects } from '../../value-objects/file/pkg-file.vo';
import type { PluginSourceType } from '../../value-objects/plugin.vo';
import type { Result } from '../../value-objects/result.vo';

export interface PluginPKGFilePort {
  forEachPluginZipPkg(
    zipFile: FileObject,
    onPkgEntry: (pkgFileResult: Result<FileObject>, entryFileName: string) => Promise<void>
  ): Promise<Result<void>>;

  parsePluginPkg(
    pkgFile: FileObject,
    pending: boolean,
    source?: PluginSourceType
  ): Promise<
    Result<{
      files: PkgContentFileObjects;
      info: PluginType;
    }>
  >;
}
