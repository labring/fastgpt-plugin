import { describe, expect, it, vi } from 'vitest';

import { resolvePluginServerVersion } from './version';

describe('resolvePluginServerVersion', () => {
  it('prefers normalized PLUGIN_SERVER_VERSION env over package.json', () => {
    expect(
      resolvePluginServerVersion({
        envVersion: 'v1.4.0-beta1',
        packageVersion: '1.3.2'
      })
    ).toBe('1.4.0-beta1');
  });

  it('falls back to package.json version when env is empty', () => {
    expect(
      resolvePluginServerVersion({
        envVersion: '   ',
        packageVersion: '1.3.2'
      })
    ).toBe('1.3.2');
  });

  it('warns and falls back to package.json when env version is invalid', () => {
    const onInvalidEnvVersion = vi.fn();

    expect(
      resolvePluginServerVersion({
        envVersion: 'not-a-semver',
        packageVersion: '1.3.2',
        onInvalidEnvVersion
      })
    ).toBe('1.3.2');
    expect(onInvalidEnvVersion).toHaveBeenCalledWith('not-a-semver');
  });

  it('throws when both env and fallback package version are invalid', () => {
    expect(() =>
      resolvePluginServerVersion({
        envVersion: '',
        packageVersion: 'invalid'
      })
    ).toThrow('Invalid fallback plugin server version');
  });
});
