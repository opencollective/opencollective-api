import type { Transaction } from 'sequelize';

import sequelize from './sequelize';

type SideEffect = () => Promise<void>;

/** Queues a side effect, to run once the transaction is committed */
export type QueueSideEffect = (sideEffect: SideEffect) => void;

/**
 * Runs `callback` in a transaction, then the side effects it queued, in order, once the transaction is committed.
 * Unlike Sequelize's `afterCommit` hooks, which also run when the COMMIT fails, side effects never run on data
 * that was rolled back. A side effect that throws makes this throw, after the commit: side effects that must not
 * fail the caller should catch their own errors.
 */
export const transactionWithSideEffects = async <T>(
  callback: (transaction: Transaction, queueSideEffect: QueueSideEffect) => Promise<T>,
): Promise<T> => {
  const sideEffects: SideEffect[] = [];
  const result = await sequelize.transaction(transaction =>
    callback(transaction, sideEffect => sideEffects.push(sideEffect)),
  );
  for (const sideEffect of sideEffects) {
    await sideEffect();
  }
  return result;
};
