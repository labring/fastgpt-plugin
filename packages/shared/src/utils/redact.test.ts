import { describe, expect, it } from 'vitest';

import { redactForLog } from './redact';

describe('redactForLog', () => {
  it('redacts sensitive keys across nested objects and arrays', () => {
    const input = {
      host: '127.0.0.1',
      password: 'db-password',
      passwd: 'legacy-password',
      pwd: 'short-password',
      apiKey: 'key-123',
      api_key: 'key-456',
      connectionString: 'mysql://user:pass@localhost/db',
      connectionKey: 'conn-key',
      nested: [
        {
          token: 'bearer-token',
          secret: 'top-secret',
          safeField: 'visible'
        }
      ]
    };

    expect(redactForLog(input)).toEqual({
      host: '127.0.0.1',
      password: '[redacted]',
      passwd: '[redacted]',
      pwd: '[redacted]',
      apiKey: '[redacted]',
      api_key: '[redacted]',
      connectionString: '[redacted]',
      connectionKey: '[redacted]',
      nested: [
        {
          token: '[redacted]',
          secret: '[redacted]',
          safeField: 'visible'
        }
      ]
    });
  });

  it('truncates long strings only when maxStringChars is specified', () => {
    const longText = 'x'.repeat(20);

    expect(redactForLog({ text: longText })).toEqual({ text: longText });
    expect(redactForLog({ text: longText }, { maxStringChars: 5 })).toEqual({
      text: 'xxxxx...'
    });
  });

  it('omits binary/stream values and enforces maxDepth', () => {
    const deep = { a: { b: { c: { d: 'value' } } } };

    expect(
      redactForLog({
        file: new Blob(['hello']),
        bytes: new Uint8Array([1, 2, 3])
      })
    ).toEqual({
      file: '[omitted:file]',
      bytes: '[omitted:file]'
    });

    expect(redactForLog(deep, { maxDepth: 2 })).toEqual({
      a: {
        b: {
          c: '[omitted:max-depth]'
        }
      }
    });
  });
});
