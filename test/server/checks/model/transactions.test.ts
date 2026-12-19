import { expect } from 'chai';

import { checkPaidTransactionsWithHostCollectiveId } from '../../../../checks/model/transactions';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../server/constants/paymentMethods';
import { TransactionKind } from '../../../../server/constants/transaction-kind';
import { fakeActiveHost, fakeCollective, fakePaymentMethod, fakeTransaction } from '../../../test-helpers/fake-data';
import { resetTestDB } from '../../../utils';

describe('checks/model/transactions: checkPaidTransactionsWithHostCollectiveId', () => {
  beforeEach(async () => {
    await resetTestDB();
  });

  const createCardPaymentFrom = async collectiveValues => {
    const host = await fakeActiveHost();
    const collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date(), ...collectiveValues });
    const paymentMethod = await fakePaymentMethod({
      service: PAYMENT_METHOD_SERVICE.STRIPE,
      type: PAYMENT_METHOD_TYPE.CREDITCARD,
    });
    await fakeTransaction({
      CollectiveId: collective.id,
      HostCollectiveId: host.id,
      PaymentMethodId: paymentMethod.id,
      kind: TransactionKind.CONTRIBUTION,
      type: 'DEBIT',
      amount: -1000,
      description: 'Contribution',
    });
  };

  it('flags card payments made by a collective using the default budget version', async () => {
    await createCardPaymentFrom({});
    await expect(checkPaidTransactionsWithHostCollectiveId()).to.be.rejectedWith(
      /Found STRIPE\/PAYPAL paid orders affecting Collective balances/,
    );
  });

  it('reads the budget version from data, not settings', async () => {
    await createCardPaymentFrom({ data: { budgetVersion: 'v3' }, settings: {} });
    await expect(checkPaidTransactionsWithHostCollectiveId()).to.be.fulfilled;
  });
});
