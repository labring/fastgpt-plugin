import { describe, expect, it } from 'vitest';

import {
  isPkgFileName,
  isSupportedPluginPackageFileName,
  isZipFileName
} from './pkg-file.vo';

describe('plugin package filename predicates', () => {
  it('matches .pkg filenames case-insensitively', () => {
    expect(isPkgFileName('plugin.pkg')).toBe(true);
    expect(isPkgFileName('PLUGIN.PKG')).toBe(true);
    expect(isPkgFileName('Foo.PkG')).toBe(true);

    expect(isPkgFileName('bundle.zip')).toBe(false);
    expect(isPkgFileName('archive.tar.gz')).toBe(false);
    expect(isPkgFileName('pkg')).toBe(false);
    expect(isPkgFileName('')).toBe(false);
    expect(isPkgFileName(undefined)).toBe(false);
  });

  it('matches .zip filenames case-insensitively', () => {
    expect(isZipFileName('bundle.zip')).toBe(true);
    expect(isZipFileName('BUNDLE.ZIP')).toBe(true);
    expect(isZipFileName('Bundle.ZiP')).toBe(true);

    expect(isZipFileName('plugin.pkg')).toBe(false);
    expect(isZipFileName('archive.tar.gz')).toBe(false);
    expect(isZipFileName('zip')).toBe(false);
    expect(isZipFileName('')).toBe(false);
    expect(isZipFileName(undefined)).toBe(false);
  });

  it('matches supported plugin package filenames (.pkg or .zip)', () => {
    expect(isSupportedPluginPackageFileName('plugin.pkg')).toBe(true);
    expect(isSupportedPluginPackageFileName('PLUGIN.PKG')).toBe(true);
    expect(isSupportedPluginPackageFileName('Foo.PkG')).toBe(true);
    expect(isSupportedPluginPackageFileName('bundle.zip')).toBe(true);
    expect(isSupportedPluginPackageFileName('BUNDLE.ZIP')).toBe(true);
    expect(isSupportedPluginPackageFileName('Bundle.ZiP')).toBe(true);

    expect(isSupportedPluginPackageFileName('archive.tar.gz')).toBe(false);
    expect(isSupportedPluginPackageFileName('pkg')).toBe(false);
    expect(isSupportedPluginPackageFileName('zip')).toBe(false);
    expect(isSupportedPluginPackageFileName('')).toBe(false);
    expect(isSupportedPluginPackageFileName(undefined)).toBe(false);
  });
});
