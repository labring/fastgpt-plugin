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

  it('redacts compound sensitive keys while preserving non-sensitive key names', () => {
    expect(
      redactForLog({
        dbPassword: 'secret',
        db_password: 'secret',
        dbPwd: 'secret',
        dbDsn: 'postgres://user:pass@localhost/db',
        postgres_dsn: 'postgres://user:pass@localhost/db',
        awsAccessKey: 'ak-123',
        aws_secret_key: 'sk-123',
        toolSecrets: { a: '1' },
        issuerToken: 'iss-tok',
        access_token: 'tok',
        client_secret: 'sec',
        dsn: 'postgres://user:pass@localhost/db',
        hasSecrets: false,
        hasSecret: true,
        keyId: 'key-123',
        versionKey: 'v1'
      })
    ).toEqual({
      dbPassword: '[redacted]',
      db_password: '[redacted]',
      dbPwd: '[redacted]',
      dbDsn: '[redacted]',
      postgres_dsn: '[redacted]',
      awsAccessKey: '[redacted]',
      aws_secret_key: '[redacted]',
      toolSecrets: '[redacted]',
      issuerToken: '[redacted]',
      access_token: '[redacted]',
      client_secret: '[redacted]',
      dsn: '[redacted]',
      hasSecrets: false,
      hasSecret: true,
      keyId: 'key-123',
      versionKey: 'v1'
    });
  });

  it('truncates long strings only when maxStringChars is specified', () => {
    const longText = 'x'.repeat(20);

    expect(redactForLog({ text: longText })).toEqual({ text: longText });
    expect(redactForLog({ text: longText }, { maxStringChars: 5 })).toEqual({
      text: 'xxxxx...'
    });
  });

  it('omits binary/stream values and enforces max depth', () => {
    let deep: Record<string, unknown> = { leaf: 'value' };
    for (let i = 0; i < 9; i++) {
      deep = { next: deep };
    }

    expect(
      redactForLog({
        file: new Blob(['hello']),
        bytes: new Uint8Array([1, 2, 3])
      })
    ).toEqual({
      file: '[omitted:file]',
      bytes: '[omitted:file]'
    });

    let cursor = redactForLog(deep) as Record<string, unknown>;
    for (let i = 0; i < 8; i++) {
      cursor = cursor.next as Record<string, unknown>;
    }
    expect(cursor.next).toBe('[omitted:max-depth]');
  });
});
