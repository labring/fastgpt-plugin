import { randomUUID } from 'node:crypto';

import type { CreatedServiceRequest, ServiceRequestInput } from './types';

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }

  const error = new Error(
    typeof reason === 'string' && reason.length > 0 ? reason : 'Request aborted'
  );
  error.name = 'AbortError';
  return error;
}

export function createServiceRequest(input: ServiceRequestInput): CreatedServiceRequest {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<unknown>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });

  return {
    request: {
      requestId: randomUUID(),
      eventName: input.eventName,
      payload: input.payload,
      returnStream: input.returnStream,
      options: input.options,
      startedAt: input.startedAt ?? Date.now(),
      queuedAt: input.queuedAt,
      resolve,
      reject
    },
    promise
  };
}
