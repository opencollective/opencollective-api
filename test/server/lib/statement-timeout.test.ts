import { expect } from 'chai';
import { QueryTypes, Transaction } from 'sequelize';

import sequelize from '../../../server/lib/sequelize';
import { runWithStatementTimeout, StatementTimeoutExceeded } from '../../../server/lib/statement-timeout';

const query = (sql: string, transaction?: Transaction): Promise<Record<string, string>[]> =>
  sequelize.query(sql, { type: QueryTypes.SELECT, transaction });

describe('server/lib/statement-timeout', () => {
  it('sets a transaction-local statement_timeout on a read-only transaction', async () => {
    const [row] = await runWithStatementTimeout(5000, transaction =>
      query(
        `SELECT current_setting('statement_timeout') AS timeout, current_setting('transaction_read_only') AS ro`,
        transaction,
      ),
    );
    expect(row.timeout).to.equal('5s');
    expect(row.ro).to.equal('on');

    // Does not leak to the next statements on the pool
    const [after] = await query(`SELECT current_setting('statement_timeout') AS timeout`);
    expect(after.timeout).to.equal('0');
  });

  it('cancels a statement running beyond the budget', async () => {
    const error = await runWithStatementTimeout(100, transaction => query('SELECT pg_sleep(2)', transaction)).catch(
      e => e,
    );
    expect(error).to.be.instanceOf(StatementTimeoutExceeded);
    expect(error.timeoutMs).to.equal(100);
  });

  it('does not wrap other errors', async () => {
    const error = await runWithStatementTimeout(1000, transaction =>
      query('SELECT * FROM "NoSuchTable"', transaction),
    ).catch(e => e);
    expect(error).to.not.be.instanceOf(StatementTimeoutExceeded);
    expect(error.message).to.include('NoSuchTable');
  });

  it('runs without a transaction when the budget is 0 or unset', async () => {
    for (const timeout of [0, null, undefined]) {
      const result = await runWithStatementTimeout(timeout, async transaction => {
        expect(transaction).to.be.undefined;
        const [row] = await query(`SELECT current_setting('statement_timeout') AS timeout`);
        return row.timeout;
      });
      expect(result).to.equal('0');
    }
  });

  it('runs its own read from inside another transaction', async () => {
    await sequelize.transaction(async outer => {
      const result = await runWithStatementTimeout(5000, transaction => {
        expect(transaction).to.not.equal(outer);
        return query(`SELECT current_setting('statement_timeout') AS timeout`, transaction);
      });
      expect(result[0].timeout).to.equal('5s');
      // The outer transaction is untouched
      const [row] = await query(`SELECT current_setting('statement_timeout') AS timeout`, outer);
      expect(row.timeout).to.equal('0');
    });
  });
});
