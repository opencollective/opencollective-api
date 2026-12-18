import { expect } from 'chai';

import { checkMissingMembers } from '../../../../checks/model/members';
import OrderStatuses from '../../../../server/constants/order-status';
import MemberRoles from '../../../../server/constants/roles';
import { TransactionKind } from '../../../../server/constants/transaction-kind';
import { refundTransactionAsHost } from '../../../../server/graphql/common/transactions';
import models, { Collective, Order, Transaction, User } from '../../../../server/models';
import { fakeActiveHost, fakeCollective, fakeOrder, fakeTier, fakeUser } from '../../../test-helpers/fake-data';
import { makeRequest, resetTestDB } from '../../../utils';

describe('checks/model/members: checkMissingMembers', () => {
  let hostAdmin: User, collective: Collective;

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    const host = await fakeActiveHost({ admin: hostAdmin });
    collective = await fakeCollective({ HostCollectiveId: host.id });
  });

  /** Creates a contribution (double entry, no payment method so refunds go through the manual provider) */
  const addContribution = async (order: Order): Promise<Transaction> => {
    return models.Transaction.createDoubleEntry({
      type: 'CREDIT',
      kind: TransactionKind.CONTRIBUTION,
      OrderId: order.id,
      FromCollectiveId: order.FromCollectiveId,
      CollectiveId: order.CollectiveId,
      HostCollectiveId: collective.HostCollectiveId,
      CreatedByUserId: order.CreatedByUserId,
      amount: order.totalAmount,
      amountInHostCurrency: order.totalAmount,
      netAmountInCollectiveCurrency: order.totalAmount,
      currency: 'USD',
      hostCurrency: 'USD',
      hostCurrencyFxRate: 1,
      hostFeeInHostCurrency: 0,
      platformFeeInHostCurrency: 0,
      paymentProcessorFeeInHostCurrency: 0,
    });
  };

  const getBackerMembers = (order: Order) =>
    models.Member.findAll({
      where: { MemberCollectiveId: order.FromCollectiveId, CollectiveId: order.CollectiveId },
    });

  it('does not flag a one-time contribution refunded by the host with "remove as contributor"', async () => {
    const order = await fakeOrder(
      { CollectiveId: collective.id, totalAmount: 2500, status: OrderStatuses.PAID },
      { withBackerMember: true },
    );
    const contribution = await addContribution(order);

    await refundTransactionAsHost(contribution, makeRequest(hostAdmin), {
      removeAsContributor: true,
      ignoreBalanceCheck: true,
    });

    await order.reload();
    expect(order.status).to.eq(OrderStatuses.PAID);
    expect(await getBackerMembers(order)).to.have.length(0);

    await expect(checkMissingMembers({ fix: false })).to.be.fulfilled;
    await checkMissingMembers({ fix: true });
    expect(await getBackerMembers(order)).to.have.length(0);
  });

  it('flags and re-creates a missing BACKER member for a non-refunded contribution', async () => {
    const order = await fakeOrder(
      { CollectiveId: collective.id, totalAmount: 2500, status: OrderStatuses.PAID },
      { withBackerMember: true },
    );
    await addContribution(order);
    await models.Member.destroy({ where: { MemberCollectiveId: order.FromCollectiveId } });

    await expect(checkMissingMembers({ fix: false })).to.be.rejectedWith('No missing members');
    await checkMissingMembers({ fix: true });

    const members = await getBackerMembers(order);
    expect(members).to.have.length(1);
    expect(members[0].role).to.eq(MemberRoles.BACKER);
    await expect(checkMissingMembers({ fix: false })).to.be.fulfilled;
  });

  it('re-creates a missing ATTENDEE member for a TICKET tier', async () => {
    const tier = await fakeTier({ CollectiveId: collective.id, type: 'TICKET' });
    const order = await fakeOrder(
      { CollectiveId: collective.id, TierId: tier.id, totalAmount: 2500, status: OrderStatuses.PAID },
      { withBackerMember: true },
    );
    await addContribution(order);
    await models.Member.destroy({ where: { MemberCollectiveId: order.FromCollectiveId } });

    await expect(checkMissingMembers({ fix: false })).to.be.rejectedWith('No missing members');
    await checkMissingMembers({ fix: true });

    const members = await getBackerMembers(order);
    expect(members).to.have.length(1);
    expect(members[0].role).to.eq(MemberRoles.ATTENDEE);
    expect(members[0].TierId).to.eq(tier.id);
  });

  it('still flags a recurring contribution where only one charge was refunded', async () => {
    const order = await fakeOrder(
      { CollectiveId: collective.id, totalAmount: 2500, status: OrderStatuses.ACTIVE, interval: 'month' },
      { withSubscription: true, withBackerMember: true },
    );
    const firstCharge = await addContribution(order);
    await addContribution(order);

    await refundTransactionAsHost(firstCharge, makeRequest(hostAdmin), {
      removeAsContributor: true,
      ignoreBalanceCheck: true,
    });

    await order.reload();
    expect(order.status).to.eq(OrderStatuses.ACTIVE);
    expect(await getBackerMembers(order)).to.have.length(0);

    await expect(checkMissingMembers({ fix: false })).to.be.rejectedWith('No missing members');
  });

  it('does not flag a refunded contribution whose member was kept', async () => {
    const order = await fakeOrder(
      { CollectiveId: collective.id, totalAmount: 2500, status: OrderStatuses.PAID },
      { withBackerMember: true },
    );
    const contribution = await addContribution(order);

    await refundTransactionAsHost(contribution, makeRequest(hostAdmin), { ignoreBalanceCheck: true });

    expect(await getBackerMembers(order)).to.have.length(1);
    await expect(checkMissingMembers({ fix: false })).to.be.fulfilled;
  });
});
