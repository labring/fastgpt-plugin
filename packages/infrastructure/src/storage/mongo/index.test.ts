import { type ClientSession, Mongoose, Schema } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';

import { defineModel } from './models/utils';
import { MongoClient } from './index';

const createMockSession = (overrides?: {
  inTransaction?: () => boolean;
  abortTransaction?: () => Promise<void>;
  commitTransaction?: () => Promise<void>;
  endSession?: () => Promise<void>;
}) => {
  let active = false;

  const session = {
    startTransaction: vi.fn(() => {
      active = true;
    }),
    inTransaction: vi.fn(overrides?.inTransaction ?? (() => active)),
    commitTransaction: vi.fn(
      overrides?.commitTransaction ??
        (async () => {
          active = false;
        })
    ),
    abortTransaction: vi.fn(
      overrides?.abortTransaction ??
        (async () => {
          active = false;
        })
    ),
    endSession: vi.fn(
      overrides?.endSession ??
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        })
    )
  };

  return session;
};

const createClientWithSession = (session: ReturnType<typeof createMockSession>) => {
  const client = new MongoClient();
  const startSession = vi.spyOn(client.Mongo, 'startSession').mockResolvedValue(
    session as unknown as ClientSession
  );
  const loggerWarn = vi.spyOn((client as unknown as { _logger: { warn: (...args: unknown[]) => void } })._logger, 'warn');

  return { client, startSession, loggerWarn };
};

describe('MongoClient.sessionRun', () => {
  it('commits transaction, ends session, and returns callback result on success', async () => {
    const session = createMockSession();
    const { client } = createClientWithSession(session);

    const result = await client.sessionRun(async (s) => {
      expect(s).toBe(session);
      return 'ok';
    }, { timeout: 1234 });

    expect(result).toBe('ok');
    expect(session.startTransaction).toHaveBeenCalledWith({ maxCommitTimeMS: 1234 });
    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
    expect(session.abortTransaction).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('aborts active transaction and rethrows without triggering unhandledRejection when callback fails', async () => {
    const session = createMockSession();
    const { client, loggerWarn } = createClientWithSession(session);

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      await expect(
        client.sessionRun(async () => {
          throw new Error('Plugin not found');
        }, {})
      ).rejects.toThrow('Plugin not found');

      // Allow a tick for any delayed unhandledRejection callbacks to fire.
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }

    expect(unhandledRejections).toEqual([]);
    expect(session.commitTransaction).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(session.endSession).toHaveBeenCalledTimes(1);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('skips abortTransaction and logs warning when session is not in a transaction', async () => {
    const session = createMockSession({
      inTransaction: () => false
    });
    const { client, loggerWarn } = createClientWithSession(session);

    await expect(
      client.sessionRun(async () => {
        throw new Error('Outside transaction failure');
      }, {})
    ).rejects.toThrow('Outside transaction failure');

    expect(session.abortTransaction).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('Uncaught mongo session error'),
      expect.objectContaining({
        error: expect.objectContaining({
          message: 'Outside transaction failure'
        })
      })
    );
  });

  it('preserves original error and ends session even if abortTransaction fails', async () => {
    const abortError = new Error('Abort failed');
    const session = createMockSession({
      abortTransaction: async () => {
        throw abortError;
      }
    });
    const { client, loggerWarn } = createClientWithSession(session);

    await expect(
      client.sessionRun(async () => {
        throw new Error('Original failure');
      }, {})
    ).rejects.toThrow('Original failure');

    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(session.endSession).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to abort mongo transaction'),
      expect.objectContaining({
        error: expect.objectContaining({
          message: 'Abort failed'
        })
      })
    );
  });
});

describe('MongoClient.runTransaction', () => {
  it('exposes mongo dialect and delegates unified transaction handle to sessionRun', async () => {
    const session = createMockSession();
    const { client } = createClientWithSession(session);

    expect(client.dialect).toBe('mongo');

    const result = await client.runTransaction(
      async (tx) => {
        expect(tx.dialect).toBe('mongo');
        expect(tx.session).toBe(session);
        return 42;
      },
      { timeoutMs: 2500 }
    );

    expect(result).toBe(42);
    expect(session.startTransaction).toHaveBeenCalledWith({ maxCommitTimeMS: 2500 });
    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
    expect(session.abortTransaction).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('aborts active transaction when callback throws and skips abort when not in transaction', async () => {
    const activeSession = createMockSession();
    const { client: activeClient } = createClientWithSession(activeSession);

    await expect(
      activeClient.runTransaction(async () => {
        throw new Error('tx failure');
      })
    ).rejects.toThrow('tx failure');

    expect(activeSession.abortTransaction).toHaveBeenCalledTimes(1);
    expect(activeSession.commitTransaction).not.toHaveBeenCalled();
    expect(activeSession.endSession).toHaveBeenCalledTimes(1);

    const inactiveSession = createMockSession({ inTransaction: () => false });
    const { client: inactiveClient, loggerWarn } = createClientWithSession(inactiveSession);

    await expect(
      inactiveClient.runTransaction(async () => {
        throw new Error('not in tx');
      })
    ).rejects.toThrow('not in tx');

    expect(inactiveSession.abortTransaction).not.toHaveBeenCalled();
    expect(inactiveSession.endSession).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('Uncaught mongo session error'),
      expect.objectContaining({
        error: expect.objectContaining({ message: 'not in tx' })
      })
    );
  });
});

type MongooseSchemaWithHooks = {
  s: {
    hooks: {
      execPre: (name: string, ctx: unknown, args: unknown[]) => Promise<void>;
      execPost: (name: string, ctx: unknown, args: unknown[]) => Promise<void>;
    };
  };
};

describe('defineModel middleware', () => {
  it('executes pre and post timing hooks without throwing in Mongoose 9', async () => {
    const mongooseInstance = new Mongoose();
    const { name, schema } = defineModel('test_timing', new Schema({ label: String }));
    const model = mongooseInstance.model(name, schema);
    // Mongoose exposes the Kareem hook registry on the untyped internal `schema.s.hooks`.
    const schemaInternal = model.schema as unknown as MongooseSchemaWithHooks;
    const { hooks } = schemaInternal.s;

    const doc = new model({ label: 'a' });
    await hooks.execPre('save', doc, [{ validateBeforeSave: false }]);
    expect(typeof Reflect.get(doc, '_startTime')).toBe('number');
    await hooks.execPost('save', doc, [doc]);

    const queries = [
      ['findOne', model.findOne()],
      ['updateMany', model.updateMany({}, {})],
      ['deleteMany', model.deleteMany({})]
    ] as const;

    for (const [op, query] of queries) {
      await hooks.execPre(op, query, []);
      expect(typeof Reflect.get(query, '_startTime')).toBe('number');
      await hooks.execPost(op, query, [null]);
    }
  });
});
