import { sequelize } from '../../server/models';
import { sleep } from '../utils';

/**
 * Some code paths (e.g. `executeOrder` recording the order confirmation) keep querying the database in
 * the background after a test is done. Call this before `resetTestDB` to let them finish: their late
 * inserts otherwise deadlock with the grouped TRUNCATE, which `resetTestDB` retries after sleeping.
 *
 * Resolves once the connection pool has been idle for 3 checks in a row (or after ~500ms).
 */
export const waitForBackgroundQueries = async (): Promise<void> => {
  const pool = (sequelize.connectionManager as unknown as { pool: { using: number; waiting: number } })['pool'];
  let idleChecks = 0;
  for (let i = 0; i < 100 && idleChecks < 3; i++) {
    await sleep(5);
    idleChecks = pool.using === 0 && pool.waiting === 0 ? idleChecks + 1 : 0;
  }
};
