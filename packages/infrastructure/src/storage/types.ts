import type { Kysely } from 'kysely';
import type { ClientSession } from 'mongoose';

export const DbDialectValues = ['mongo', 'oceanbase'] as const;
export type DbDialect = (typeof DbDialectValues)[number];

export type DbTransactionOptions = {
  /** Total transaction timeout budget in milliseconds (default: 60_000). */
  timeoutMs?: number;
};

export type MongoTransactionHandle = {
  readonly dialect: 'mongo';
  readonly session: ClientSession;
};

export type OceanBaseTransactionHandle<TDatabase = unknown> = {
  readonly dialect: 'oceanbase';
  readonly db: Kysely<TDatabase>;
};

export type DbTransactionHandle<TDatabase = unknown> =
  | MongoTransactionHandle
  | OceanBaseTransactionHandle<TDatabase>;

export type StorageTransactionRunner = <T, TDatabase = unknown>(
  fn: (tx: DbTransactionHandle<TDatabase>) => Promise<T>,
  options?: DbTransactionOptions
) => Promise<T>;

export type StorageClient = {
  readonly dialect: DbDialect;
  runTransaction: StorageTransactionRunner;
};
