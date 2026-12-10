import { expect } from 'chai';

import { refundFees } from '../../../scripts/wise/check-fees';
import models from '../../../server/models';
import { fakeCollective, fakeExpense, fakeHost, fakeUser } from '../../test-helpers/fake-data';
import { resetTestDB, seedDefaultVendors } from '../../utils';

describe('scripts/wise/check-fees', () => {
  let initialDry: string | undefined;

  beforeEach(async () => {
    await resetTestDB();
    await seedDefaultVendors();
    initialDry = process.env.DRY;
  });

  afterEach(() => {
    if (initialDry === undefined) {
      delete process.env.DRY;
    } else {
      process.env.DRY = initialDry;
    }
  });

  const setupCheckedExpense = async () => {
    await fakeUser({ id: 11257 }); // The script records its orders in the name of this user
    const host = await fakeHost({ currency: 'USD' });
    const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
    await fakeExpense({
      CollectiveId: collective.id,
      HostCollectiveId: host.id,
      status: 'PAID',
      data: {
        checkFeesMigrationData: { paymentOption: { sourceCurrency: 'USD', sourceAmount: 105 } },
        migratedCheckFeesData: { paymentOption: { sourceCurrency: 'USD', sourceAmount: 100 } },
      },
    });
    return { host, collective };
  };

  describe('refund', () => {
    it('writes nothing in a dry run', async () => {
      delete process.env.DRY;
      const { host, collective } = await setupCheckedExpense();

      await refundFees([host.slug]);

      expect(await models.Order.count({ where: { CollectiveId: collective.id } })).to.eq(0);
      expect(await models.PaymentMethod.count({ where: { CollectiveId: host.id } })).to.eq(0);
    });

    it('records the compensation otherwise', async () => {
      process.env.DRY = 'false';
      const { host, collective } = await setupCheckedExpense();

      await refundFees([host.slug]);

      const orders = await models.Order.findAll({ where: { CollectiveId: collective.id } });
      expect(orders).to.have.length(1);
      expect(orders[0].totalAmount).to.eq(500);
      expect(await models.Transaction.count({ where: { OrderId: orders[0].id, type: 'CREDIT' } })).to.eq(1);
    });
  });
});
