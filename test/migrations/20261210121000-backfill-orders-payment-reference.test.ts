import { expect } from 'chai';

// @ts-expect-error - migration uses module.exports interop
import migration from '../../migrations/20261210121000-backfill-orders-payment-reference'; // eslint-disable-line import/default
import OrderStatuses from '../../server/constants/order-status';
import { sequelize } from '../../server/models';
import { fakeActiveHost, fakeCollective, fakeManualPaymentProvider, fakeOrder } from '../test-helpers/fake-data';
import { resetTestDB } from '../utils';

const createProvider1682 = async (hostSlug: string) => {
  const host = await fakeActiveHost({ slug: hostSlug });
  const provider = await fakeManualPaymentProvider({ CollectiveId: host.id });
  await sequelize.query(`UPDATE "ManualPaymentProviders" SET id = 1682 WHERE id = :id`, {
    replacements: { id: provider.id },
  });
  const collective = await fakeCollective({ HostCollectiveId: host.id, slug: 'veganizerbxl' });
  return { host, collective };
};

describe('migrations/20261210121000-backfill-orders-payment-reference', () => {
  beforeEach(() => resetTestDB());

  it('uses "<collective slug> donation <id>" for the orders of the europe provider', async () => {
    const { collective } = await createProvider1682('europe');
    const order = await fakeOrder({
      CollectiveId: collective.id,
      ManualPaymentProviderId: 1682,
      status: OrderStatuses.PAID,
    });
    const otherOrder = await fakeOrder({
      ManualPaymentProviderId: (await fakeManualPaymentProvider()).id,
      status: OrderStatuses.PAID,
    });

    await migration.up(sequelize.getQueryInterface());

    await Promise.all([order, otherOrder].map(o => o.reload()));
    expect(order.data.paymentReference).to.equal(`veganizerbxl donation ${order.id}`);
    expect(otherOrder.data.paymentReference).to.equal(String(otherOrder.id));

    await migration.down(sequelize.getQueryInterface());
    await order.reload();
    expect(order.data).to.not.have.property('paymentReference');
  });

  it('uses the plain id for provider 1682 when it does not belong to europe', async () => {
    const { collective } = await createProvider1682('not-europe');
    const order = await fakeOrder({
      CollectiveId: collective.id,
      ManualPaymentProviderId: 1682,
      status: OrderStatuses.PAID,
    });

    await migration.up(sequelize.getQueryInterface());

    await order.reload();
    expect(order.data.paymentReference).to.equal(String(order.id));
  });

  it('stores the order id as the payment reference of manual payment provider orders', async () => {
    const provider = await fakeManualPaymentProvider();
    const withoutReference = await fakeOrder({
      ManualPaymentProviderId: provider.id,
      status: OrderStatuses.PAID,
      data: { platformTip: 0 },
    });
    const withNullData = await fakeOrder({ ManualPaymentProviderId: provider.id, status: OrderStatuses.PENDING });
    await sequelize.query(`UPDATE "Orders" SET "data" = NULL WHERE id = :id`, {
      replacements: { id: withNullData.id },
    });
    const withReference = await fakeOrder({
      ManualPaymentProviderId: provider.id,
      status: OrderStatuses.PENDING,
      data: { paymentReference: 'europe donation 42' },
    });
    const withoutProvider = await fakeOrder({ status: OrderStatuses.PENDING, data: { platformTip: 0 } });

    await migration.up(sequelize.getQueryInterface());

    await Promise.all([withoutReference, withNullData, withReference, withoutProvider].map(order => order.reload()));
    expect(withoutReference.data).to.deep.include({ platformTip: 0, paymentReference: String(withoutReference.id) });
    expect(withNullData.data).to.deep.equal({ paymentReference: String(withNullData.id) });
    expect(withReference.data.paymentReference).to.equal('europe donation 42');
    expect(withoutProvider.data).to.not.have.property('paymentReference');

    // down() only removes the references written by the backfill
    await migration.down(sequelize.getQueryInterface());
    await Promise.all([withoutReference, withReference].map(order => order.reload()));
    expect(withoutReference.data).to.not.have.property('paymentReference');
    expect(withoutReference.data).to.deep.include({ platformTip: 0 });
    expect(withReference.data.paymentReference).to.equal('europe donation 42');
  });
});
