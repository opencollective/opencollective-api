import { expect } from 'chai';
import { createSandbox } from 'sinon';

import * as helpers from '../../../scripts/common/helpers';
import { main } from '../../../scripts/ledger/update-expense-paid-amount';
import { TransactionKind } from '../../../server/constants/transaction-kind';
import models from '../../../server/models';
import { fakeCollective, fakeExpense, fakeHost, fakeTransaction } from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('scripts/ledger/update-expense-paid-amount', () => {
  const sandbox = createSandbox();
  let initialDry: string | undefined;

  beforeEach(async () => {
    await resetTestDB();
    initialDry = process.env.DRY;
    process.env.DRY = 'false';
  });

  afterEach(() => {
    sandbox.restore();
    if (initialDry === undefined) {
      delete process.env.DRY;
    } else {
      process.env.DRY = initialDry;
    }
  });

  const runScript = async (answer: boolean) => {
    sandbox.stub(helpers, 'confirm').resolves(answer);
    const host = await fakeHost({ currency: 'USD' });
    const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
    const expense = await fakeExpense({ CollectiveId: collective.id, amount: 1000, currency: 'USD' });
    await fakeTransaction(
      {
        type: 'DEBIT',
        kind: TransactionKind.EXPENSE,
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        ExpenseId: expense.id,
        FromCollectiveId: expense.FromCollectiveId,
        amount: -1000,
        currency: 'USD',
        hostCurrency: 'USD',
      },
      { createDoubleEntry: true },
    );

    await main(['node', 'update-expense-paid-amount', `${expense.id}`, '1200']);

    const credit = await models.Transaction.findOne({ where: { ExpenseId: expense.id, type: 'CREDIT' } });
    return credit!.amount;
  };

  it('saves the new amount once confirmed', async () => {
    expect(await runScript(true)).to.eq(1200);
  });

  it('saves nothing when not confirmed', async () => {
    expect(await runScript(false)).to.eq(1000);
  });
});
