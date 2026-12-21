/**
 * Runs a read with a PostgreSQL statement budget, without a process-wide `statement_timeout`.
 *
 * The read runs in its own read-only transaction with a transaction-local `statement_timeout` (reset on COMMIT/ROLLBACK
 * before the connection goes back to the pool). PostgreSQL cancels the statement itself, so the connection is not
 * left busy. The transaction is passed explicitly: this app doesn't use CLS, so it never joins a caller's transaction.
 */

import { get } from 'lodash';
import type { Transaction } from 'sequelize';

import logger from './logger';
import sequelize from './sequelize';

const QUERY_CANCELED_SQLSTATE = '57014';

export class StatementTimeoutExceeded extends Error {
  timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Statement canceled after exceeding ${timeoutMs}ms`);
    this.name = 'StatementTimeoutExceeded';
    this.timeoutMs = timeoutMs;
  }
}

const isStatementTimeout = (error: unknown): boolean =>
  [get(error, 'code'), get(error, 'parent.code'), get(error, 'original.code')].some(
    code => code === QUERY_CANCELED_SQLSTATE,
  );

/**
 * @param timeoutMs statement budget in ms. Falsy or 0 disables it: `fn` runs without a transaction.
 * @param fn the read, must pass the given `transaction` to its Sequelize calls (undefined when disabled)
 * @throws {StatementTimeoutExceeded} when PostgreSQL cancels a statement because of the budget
 */
export const runWithStatementTimeout = async <T>(
  timeoutMs: number | null | undefined,
  fn: (transaction?: Transaction) => Promise<T>,
): Promise<T> => {
  const budget = Number(timeoutMs);
  if (!Number.isFinite(budget) || budget <= 0) {
    return fn();
  }

  try {
    return await sequelize.transaction({ transaction: null }, async transaction => {
      await sequelize.query('SET TRANSACTION READ ONLY', { transaction });
      await sequelize.query("SELECT set_config('statement_timeout', :timeout, true)", {
        replacements: { timeout: String(Math.floor(budget)) },
        transaction,
      });
      return fn(transaction);
    });
  } catch (error) {
    if (isStatementTimeout(error)) {
      logger.warn(`Statement canceled after exceeding the ${budget}ms budget: ${get(error, 'message')}`);
      throw new StatementTimeoutExceeded(budget);
    }
    throw error;
  }
};
