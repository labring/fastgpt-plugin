import { describe, expect, it } from 'vitest';

import {
  PluginRuntimeSystemVarSchema,
  SystemVarSchema,
  toPluginRuntimeSystemVar
} from './system-var.vo';

describe('SystemVarSchema', () => {
  it('parses systemVar with usageId and optional teamId', () => {
    const raw = {
      app: { id: 'app-1', name: 'Test App' },
      chat: { chatId: 'chat-1', uid: 'user-1', usageId: 'usage-123' },
      invokeToken: 'test-token',
      teamId: 'team-1',
      time: '2025-01-01T00:00:00Z',
      usageId: 'usage-123'
    };

    const parsed = SystemVarSchema.parse(raw);

    expect(parsed.chat.usageId).toBe('usage-123');
    expect(parsed.usageId).toBe('usage-123');
    expect(parsed.teamId).toBe('team-1');
  });

  it('parses systemVar without usageId or teamId', () => {
    const raw = {
      app: { id: 'app-1', name: 'Test App' },
      chat: { chatId: 'chat-1' },
      invokeToken: 'test-token',
      time: '2025-01-01T00:00:00Z'
    };

    const parsed = SystemVarSchema.parse(raw);

    expect(parsed.chat.usageId).toBeUndefined();
    expect(parsed.usageId).toBeUndefined();
    expect(parsed.teamId).toBeUndefined();
  });

  it('strips invokeToken and teamId while preserving business fields for runtime systemVar', () => {
    const raw = {
      app: { id: 'app-1', name: 'Test App' },
      chat: { chatId: 'chat-1', uid: 'user-1', usageId: 'usage-123' },
      invokeToken: 'secret-token',
      teamId: 'team-1',
      time: '2025-01-01T00:00:00Z',
      usageId: 'usage-456'
    };

    const stripped = toPluginRuntimeSystemVar(raw);
    expect(stripped).toEqual({
      app: { id: 'app-1', name: 'Test App' },
      chat: { chatId: 'chat-1', uid: 'user-1', usageId: 'usage-123' },
      time: '2025-01-01T00:00:00Z',
      usageId: 'usage-456'
    });
    expect(stripped).not.toHaveProperty('invokeToken');
    expect(stripped).not.toHaveProperty('teamId');

    const parsed = PluginRuntimeSystemVarSchema.parse(raw);
    expect(parsed).toEqual(stripped);
  });
});
