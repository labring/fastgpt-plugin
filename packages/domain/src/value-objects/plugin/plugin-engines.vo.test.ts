import { describe, expect, it } from 'vitest';

import {
  isPluginServerVersionCompatible,
  isValidPluginServerVersionRange,
  normalizePluginServerVersion,
  PluginEnginesSchema
} from './plugin-engines.vo';

describe('plugin-engines.vo', () => {
  describe('PluginEnginesSchema', () => {
    it('accepts optional trimmed pluginServer range and rejects invalid SemVer ranges', () => {
      expect(PluginEnginesSchema.parse({})).toEqual({});
      expect(PluginEnginesSchema.parse({ pluginServer: '  >=1.4.0  ' })).toEqual({
        pluginServer: '>=1.4.0'
      });
      expect(() => PluginEnginesSchema.parse({ pluginServer: '   ' })).toThrow();
      expect(() => PluginEnginesSchema.parse({ pluginServer: 'not-a-semver' })).toThrow();
    });
  });

  describe('normalizePluginServerVersion', () => {
    it('normalizes valid semver versions with optional v/V prefix', () => {
      expect(normalizePluginServerVersion('1.4.0')).toBe('1.4.0');
      expect(normalizePluginServerVersion('v1.4.0')).toBe('1.4.0');
      expect(normalizePluginServerVersion(' V1.4.0-beta1 ')).toBe('1.4.0-beta1');
      expect(normalizePluginServerVersion('1.4.0-beta.2+build.9')).toBe('1.4.0-beta.2');
    });

    it('returns undefined for empty or invalid semver strings', () => {
      expect(normalizePluginServerVersion(undefined)).toBeUndefined();
      expect(normalizePluginServerVersion('')).toBeUndefined();
      expect(normalizePluginServerVersion('   ')).toBeUndefined();
      expect(normalizePluginServerVersion('*')).toBeUndefined();
      expect(normalizePluginServerVersion('1.4')).toBeUndefined();
      expect(normalizePluginServerVersion('vv1.4.0')).toBeUndefined();
      expect(normalizePluginServerVersion('latest')).toBeUndefined();
    });
  });

  describe('isValidPluginServerVersionRange', () => {
    it('validates standard semver ranges', () => {
      expect(isValidPluginServerVersionRange('>=1.4.0')).toBe(true);
      expect(isValidPluginServerVersionRange('>=1.4.0 <2.0.0')).toBe(true);
      expect(isValidPluginServerVersionRange('^1.4.0')).toBe(true);
      expect(isValidPluginServerVersionRange('>=1.4.0-beta.2')).toBe(true);
      expect(isValidPluginServerVersionRange('')).toBe(false);
      expect(isValidPluginServerVersionRange('   ')).toBe(false);
      expect(isValidPluginServerVersionRange('not-a-range')).toBe(false);
    });
  });

  describe('isPluginServerVersionCompatible', () => {
    it('treats missing or blank range as compatible with any version', () => {
      expect(
        isPluginServerVersionCompatible({ serverVersion: undefined, range: undefined })
      ).toBe(true);
      expect(isPluginServerVersionCompatible({ serverVersion: '1.3.2', range: '' })).toBe(true);
      expect(isPluginServerVersionCompatible({ serverVersion: 'invalid', range: '   ' })).toBe(
        true
      );
    });

    it('fails closed on invalid range or invalid serverVersion', () => {
      expect(
        isPluginServerVersionCompatible({ serverVersion: undefined, range: '>=1.4.0' })
      ).toBe(false);
      expect(isPluginServerVersionCompatible({ serverVersion: 'invalid', range: '>=1.4.0' })).toBe(
        false
      );
      expect(
        isPluginServerVersionCompatible({ serverVersion: '1.4.0', range: 'not-a-range' })
      ).toBe(false);
    });

    it('matches stable versions against ranges', () => {
      expect(isPluginServerVersionCompatible({ serverVersion: '1.3.2', range: '>=1.4.0' })).toBe(
        false
      );
      expect(isPluginServerVersionCompatible({ serverVersion: 'v1.4.0', range: '>=1.4.0' })).toBe(
        true
      );
      expect(
        isPluginServerVersionCompatible({ serverVersion: '1.9.0', range: '>=1.4.0 <2.0.0' })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({ serverVersion: '2.0.0', range: '>=1.4.0 <2.0.0' })
      ).toBe(false);
    });

    it('relaxes prerelease server versions to core version when range has no prerelease', () => {
      expect(
        isPluginServerVersionCompatible({ serverVersion: '1.4.0-beta1', range: '>=1.4.0' })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '1.4.0-beta1',
          range: '>=1.4.0 <2.0.0'
        })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({ serverVersion: '1.3.9-beta1', range: '>=1.4.0' })
      ).toBe(false);
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '2.0.0-beta1',
          range: '>=1.4.0 <2.0.0'
        })
      ).toBe(false);
      // ^ / ~ / x-range / hyphen range 经 semver.Range 展开会带合成的 <X.Y.0-0，不得误触发严格 prerelease 分支
      expect(
        isPluginServerVersionCompatible({ serverVersion: '1.4.0-beta1', range: '^1.4.0' })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({ serverVersion: '2.0.0-alpha.1', range: '^1.4.0' })
      ).toBe(false);
      expect(
        isPluginServerVersionCompatible({ serverVersion: '1.4.0-beta1', range: '~1.4.0' })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({ serverVersion: '1.5.0-alpha.1', range: '~1.4.0' })
      ).toBe(false);
      expect(
        isPluginServerVersionCompatible({ serverVersion: '1.4.0-beta1', range: '1.4.x' })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({ serverVersion: '1.4.0-beta1', range: '1.4 - 1.5' })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '1.4.0-beta1',
          range: '>=1.4.0+build-1'
        })
      ).toBe(true);
    });

    it('enforces strict prerelease matching when range explicitly includes prerelease', () => {
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '1.4.0-beta.1',
          range: '>=1.4.0-beta.2'
        })
      ).toBe(false);
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '1.4.0-beta.2',
          range: '>=1.4.0-beta.2'
        })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '1.4.0',
          range: '>=1.4.0-beta.2'
        })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '1.5.0-alpha.1',
          range: '>=1.4.0-beta.2'
        })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '1.4.0-beta.1',
          range: '^1.4.0-beta.2'
        })
      ).toBe(false);
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '1.4.0-beta.2',
          range: '^1.4.0-beta.2'
        })
      ).toBe(true);
      expect(
        isPluginServerVersionCompatible({
          serverVersion: '2.0.0-alpha.1',
          range: '^1.4.0-beta.2'
        })
      ).toBe(false);
    });
  });
});
