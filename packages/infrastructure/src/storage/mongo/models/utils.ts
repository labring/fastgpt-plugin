import type { Schema } from 'mongoose';

import { getLogger, infra } from '../../../logger/index';

type TimedHookContext = {
  _startTime?: number;
  collection?: { name?: string };
};

export const defineModel = <T extends Schema>(name: string, schema: T) => {
  const onPre = function (this: TimedHookContext) {
    this._startTime = Date.now();
  };

  const onPost = function (this: TimedHookContext) {
    const logger = getLogger(infra.mongo);
    if (this._startTime) {
      const duration = Date.now() - this._startTime;
      if (duration > 1000) {
        logger.warn(`Slow operation ${duration}ms on ${this.collection?.name}`);
      }
    }
  };

  schema.pre<TimedHookContext>('save', onPre);
  schema.post<TimedHookContext>('save', onPost);

  for (const op of [/^find/, /^update/, /^delete/]) {
    schema.pre<TimedHookContext>(op, onPre);
    schema.post<TimedHookContext>(op, onPost);
  }

  return {
    name,
    schema
  };
};
