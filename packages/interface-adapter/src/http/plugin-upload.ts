import { Readable } from 'node:stream';

import type { PluginSourceType } from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';

import { PluginUploadParamsSchema } from '../contracts/dto/plugin.dto';

export type ParsedPluginUploadInput = {
  source: PluginSourceType;
  files: {
    file: Readable;
    fileName: string;
  }[];
};

const createLazyFileStream = (file: File): Readable => {
  let pendingFile: File | undefined = file;
  let started = false;

  return new Readable({
    read() {
      if (started) return;
      started = true;

      if (!pendingFile) {
        this.push(null);
        return;
      }

      const current = pendingFile;
      pendingFile = undefined;

      current
        .arrayBuffer()
        .then((arrayBuffer) => {
          if (this.destroyed) return;
          if (arrayBuffer.byteLength > 0) {
            this.push(Buffer.from(arrayBuffer));
          }
          this.push(null);
        })
        .catch((error) => {
          if (!this.destroyed) {
            this.destroy(error instanceof Error ? error : new Error(String(error)));
          }
        });
    },
    destroy(err, cb) {
      pendingFile = undefined;
      cb(err);
    }
  });
};

export const consumePluginUploadFormData = (
  formData: FormData
): Result<ParsedPluginUploadInput> => {
  const rawFiles = formData.getAll('files');
  formData.delete('files');

  if (!rawFiles.length) {
    return failureResult({
      en: 'file is required',
      'zh-CN': '没有上传文件'
    });
  }

  const validatedFiles: File[] = [];
  for (const entry of rawFiles) {
    if (!(entry instanceof File)) {
      return failureResult({
        en: 'file must be a File instance',
        'zh-CN': '上传的文件必须是一个 File 实例'
      });
    }
    validatedFiles.push(entry);
  }

  const rawSource = formData.get('source');
  formData.delete('source');
  const parsedSource = PluginUploadParamsSchema.shape.source.safeParse(rawSource ?? undefined);
  if (!parsedSource.success) {
    return failureResult({
      en: 'source must be a string',
      'zh-CN': 'source 必须是字符串'
    });
  }

  return successResult({
    source: parsedSource.data,
    files: validatedFiles.map((file) => ({
      file: createLazyFileStream(file),
      fileName: file.name
    }))
  });
};
