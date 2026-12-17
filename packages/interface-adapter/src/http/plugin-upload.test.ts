import { buffer as readStreamToBuffer } from 'node:stream/consumers';

import { describe, expect, it, vi } from 'vitest';

import { consumePluginUploadFormData } from './plugin-upload';

describe('consumePluginUploadFormData', () => {
  it('fails when no files are uploaded', () => {
    const formData = new FormData();

    const [parsed, err] = consumePluginUploadFormData(formData);

    expect(parsed).toBeNull();
    expect(err?.reason.en).toBe('file is required');
  });

  it('fails when a non-File entry is sent under files', () => {
    const formData = new FormData();
    formData.append('files', 'not-a-file');

    const [parsed, err] = consumePluginUploadFormData(formData);

    expect(parsed).toBeNull();
    expect(err?.reason.en).toBe('file must be a File instance');
  });

  it('rejects a File value sent under source instead of coercing it to a string', () => {
    const formData = new FormData();
    formData.append('files', new File(['pkg'], 'demo.pkg'));
    formData.append('source', new File(['bad'], 'source.txt'));

    const [parsed, err] = consumePluginUploadFormData(formData);

    expect(parsed).toBeNull();
    expect(err?.reason.en).toBe('source must be a string');
  });

  it('defaults source to system and lazily streams uploaded files', async () => {
    const file = new File(['pkg-bytes'], 'demo.pkg', { type: 'application/zip' });
    const arrayBufferSpy = vi.spyOn(file, 'arrayBuffer');
    const formData = new FormData();
    formData.append('files', file);

    const [parsed, err] = consumePluginUploadFormData(formData);

    expect(err).toBeNull();
    expect(parsed?.source).toBe('system');
    expect(parsed?.files).toHaveLength(1);
    expect(parsed?.files[0]?.fileName).toBe('demo.pkg');
    expect(formData.getAll('files')).toHaveLength(0);
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    const content = await readStreamToBuffer(parsed!.files[0]!.file);
    expect(arrayBufferSpy).toHaveBeenCalledTimes(1);
    expect(content.toString('utf8')).toBe('pkg-bytes');
  });

  it('preserves a valid custom source string', () => {
    const formData = new FormData();
    formData.append('files', new File(['pkg'], 'demo.pkg'));
    formData.append('source', 'team-a');

    const [parsed, err] = consumePluginUploadFormData(formData);

    expect(err).toBeNull();
    expect(parsed?.source).toBe('team-a');
    parsed?.files.forEach(({ file }) => file.destroy());
  });
});
