import { expect } from 'chai';
import gqlV1 from 'fake-tag';

import { CollectiveType } from '../../../../server/constants/collectives';
import { Service } from '../../../../server/constants/connected-account';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../server/constants/paymentMethods';
import roles from '../../../../server/constants/roles';
import models, { Collective, PaymentMethod, User } from '../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeMember,
  FakeOrder,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakePrivateOrganization,
  fakeTransaction,
  fakeUser,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';

const paymentMethodFromTransactionsQuery = gqlV1 /* GraphQL */ `
  query CollectiveTransactions($collectiveId: Int!) {
    Collective(id: $collectiveId) {
      id
      members(role: "BACKER") {
        id
        transactions {
          id
          type
          ... on Order {
            paymentMethod {
              id
              type
              balance
              initialBalance
              monthlyLimitPerMember
              orders {
                id
                totalAmount
                status
                fromCollective {
                  id
                  slug
                }
                collective {
                  id
                  slug
                }
                interval
              }
            }
          }
        }
      }
    }
  }
`;

const getCreditTransactions = result =>
  result.data.Collective.members.flatMap(member => member.transactions).filter(t => t.type === 'CREDIT');

let host: Collective, admin: User, collective: Collective;

describe('server/graphql/v1/paymentMethods', () => {
  beforeEach(async () => {
    await utils.resetTestDB();
  });

  beforeEach(async () => {
    admin = await models.User.createUserWithCollective({
      name: 'Host Admin',
      email: 'admin@email.com',
    });
  });

  beforeEach(async () => {
    host = await fakeActiveHost({
      admin,
      name: 'open source collective',
      type: CollectiveType.ORGANIZATION,
      currency: 'USD',
    });

    await host.activateMoneyManagement({ remoteUser: admin });
  });

  beforeEach(() =>
    models.ConnectedAccount.create({
      CollectiveId: host.id,
      service: Service.STRIPE,
      username: 'stripeAccount',
    }),
  );

  beforeEach(async () => {
    collective = await models.Collective.create({
      name: 'tipbox',
      type: CollectiveType.COLLECTIVE,
      isActive: true,
      approvedAt: new Date(),
      currency: 'EUR',
      hostFeePercent: 5,
      HostCollectiveId: host.id,
    });
  });

  beforeEach(() =>
    models.Member.create({
      CollectiveId: collective.id,
      MemberCollectiveId: host.id,
      role: roles.HOST,
      CreatedByUserId: admin.id,
    }),
  );

  beforeEach(() => collective.addUserWithRole(admin, roles.ADMIN));

  describe('oauth flow', () => {
    // not implemented
  });
});

describe('server/graphql/v1/paymentMethods privacy', () => {
  let owner: User,
    stranger: User,
    destA: Collective,
    destB: Collective,
    paymentMethod: PaymentMethod,
    orderA: FakeOrder,
    orderB: FakeOrder;

  // Each test gets its own accounts and payment methods, so they can share one clean database
  before(async () => {
    await utils.resetTestDB();
  });

  beforeEach(async () => {
    owner = await fakeUser();
    stranger = await fakeUser();
    destA = await fakeCollective();
    destB = await fakeCollective();
    paymentMethod = await fakePaymentMethod({
      CollectiveId: owner.CollectiveId,
      service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
      type: PAYMENT_METHOD_TYPE.PREPAID,
      initialBalance: 50000,
      monthlyLimitPerMember: 10000,
      currency: 'USD',
    });
    orderA = await fakeOrder(
      {
        FromCollectiveId: owner.CollectiveId,
        CollectiveId: destA.id,
        PaymentMethodId: paymentMethod.id,
        CreatedByUserId: owner.id,
        totalAmount: 1000,
        currency: 'USD',
      },
      { withTransactions: true },
    );
    orderB = await fakeOrder(
      {
        FromCollectiveId: owner.CollectiveId,
        CollectiveId: destB.id,
        PaymentMethodId: paymentMethod.id,
        CreatedByUserId: owner.id,
        totalAmount: 2000,
        currency: 'USD',
      },
      { withTransactions: true },
    );
    await fakeMember({ CollectiveId: destA.id, MemberCollectiveId: owner.CollectiveId, role: roles.BACKER });
  });

  const queryDestA = (remoteUser = undefined) =>
    utils.graphqlQuery(paymentMethodFromTransactionsQuery, { collectiveId: destA.id }, remoteUser);

  const creditPaymentMethod = result => {
    expect(result.errors).to.not.exist;
    const transactions = getCreditTransactions(result);
    const credit = transactions.find(transaction => transaction.paymentMethod);
    return credit?.paymentMethod || transactions[0]?.paymentMethod;
  };

  it('returns Transaction.paymentMethod type publicly without orders or balances', async () => {
    const result = await queryDestA();
    const pm = creditPaymentMethod(result);
    expect(pm).to.exist;
    expect(pm.id).to.equal(paymentMethod.id);
    expect(pm.type).to.equal('PREPAID');
    expect(pm.balance).to.equal(null);
    expect(pm.initialBalance).to.equal(null);
    expect(pm.monthlyLimitPerMember).to.equal(null);
    expect(pm.orders).to.equal(null);
  });

  it('hides orders, balance, initialBalance, and monthlyLimitPerMember from non-admins', async () => {
    const result = await queryDestA(stranger);
    const pm = creditPaymentMethod(result);
    expect(pm).to.exist;
    expect(pm.id).to.equal(paymentMethod.id);
    expect(pm.type).to.equal('PREPAID');
    expect(pm.balance).to.equal(null);
    expect(pm.initialBalance).to.equal(null);
    expect(pm.monthlyLimitPerMember).to.equal(null);
    expect(pm.orders).to.equal(null);
  });

  it('returns orders and balances only to an admin of the payment method collective', async () => {
    const result = await queryDestA(owner);
    const pm = creditPaymentMethod(result);
    expect(pm).to.exist;
    expect(pm.id).to.equal(paymentMethod.id);
    expect(pm.type).to.equal('PREPAID');
    expect(pm.initialBalance).to.equal(50000);
    expect(pm.monthlyLimitPerMember).to.equal(10000);
    expect(pm.balance).to.be.a('number');
    expect(pm.orders.map(order => order.id)).to.have.members([orderA.id, orderB.id]);
    const destinations = pm.orders.map(order => order.collective.slug);
    expect(destinations).to.have.members([destA.slug, destB.slug]);
  });

  it('returns orders and balances to an admin of the source payment method collective', async () => {
    const emitter = await fakeUser();
    const claimant = await fakeUser();
    const sourcePaymentMethod = await fakePaymentMethod({
      CollectiveId: emitter.CollectiveId,
      service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
      type: PAYMENT_METHOD_TYPE.PREPAID,
      initialBalance: 80000,
      currency: 'USD',
    });
    const giftCard = await fakePaymentMethod({
      CollectiveId: claimant.CollectiveId,
      SourcePaymentMethodId: sourcePaymentMethod.id,
      service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
      type: PAYMENT_METHOD_TYPE.GIFTCARD,
      initialBalance: 25000,
      monthlyLimitPerMember: 5000,
      confirmedAt: new Date(),
      currency: 'USD',
    });
    const giftCardOrder = await fakeOrder(
      {
        FromCollectiveId: claimant.CollectiveId,
        CollectiveId: destA.id,
        PaymentMethodId: giftCard.id,
        CreatedByUserId: claimant.id,
        totalAmount: 1500,
        currency: 'USD',
      },
      { withTransactions: true },
    );
    await fakeMember({ CollectiveId: destA.id, MemberCollectiveId: claimant.CollectiveId, role: roles.BACKER });

    const result = await queryDestA(emitter);
    expect(result.errors).to.not.exist;
    const pm = getCreditTransactions(result)
      .map(transaction => transaction.paymentMethod)
      .find(method => method?.id === giftCard.id);
    expect(pm).to.exist;
    expect(pm.type).to.equal('GIFTCARD');
    expect(pm.initialBalance).to.equal(25000);
    expect(pm.monthlyLimitPerMember).to.equal(5000);
    expect(pm.balance).to.be.a('number');
    expect(pm.orders.map(order => order.id)).to.include(giftCardOrder.id);

    const strangerResult = await queryDestA(stranger);
    const strangerPm = getCreditTransactions(strangerResult)
      .map(transaction => transaction.paymentMethod)
      .find(method => method?.id === giftCard.id);
    expect(strangerPm).to.exist;
    expect(strangerPm.balance).to.equal(null);
    expect(strangerPm.initialBalance).to.equal(null);
    expect(strangerPm.monthlyLimitPerMember).to.equal(null);
    expect(strangerPm.orders).to.equal(null);
  });

  describe('collective and emitter', () => {
    const paymentMethodAccountsQuery = gqlV1 /* GraphQL */ `
      query CollectiveTransactions($collectiveId: Int!) {
        Collective(id: $collectiveId) {
          id
          members(role: "BACKER") {
            id
            transactions {
              id
              type
              description
              ... on Order {
                paymentMethod {
                  id
                  collective {
                    id
                    slug
                  }
                  emitter {
                    id
                    slug
                  }
                }
              }
            }
          }
        }
      }
    `;

    let privateOrgAdmin: User, claimant: User, privateOrg, publicOrg, publicCollective;

    beforeEach(async () => {
      privateOrgAdmin = await fakeUser();
      claimant = await fakeUser();
      const publicHost = await fakeActiveHost();
      publicCollective = await fakeCollective({ HostCollectiveId: publicHost.id });
      privateOrg = await fakePrivateOrganization({ admin: privateOrgAdmin });
      publicOrg = await fakeOrganization();

      for (const organization of [privateOrg, publicOrg]) {
        const sourcePaymentMethod = await fakePaymentMethod({
          CollectiveId: organization.id,
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        const giftCard = await fakePaymentMethod({
          CollectiveId: claimant.CollectiveId,
          SourcePaymentMethodId: sourcePaymentMethod.id,
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.GIFTCARD,
          confirmedAt: new Date(),
        });

        // A fee between public accounts for a contribution paid by the organization
        await fakeTransaction({
          description: `Paid by ${organization.slug}`,
          amount: 100,
          CollectiveId: publicHost.id,
          FromCollectiveId: publicCollective.id,
          HostCollectiveId: publicHost.id,
          PaymentMethodId: sourcePaymentMethod.id,
        });
        // A contribution between public accounts paid with a gift card emitted by the organization
        await fakeTransaction({
          description: `Gift card from ${organization.slug}`,
          amount: 2500,
          CollectiveId: publicCollective.id,
          FromCollectiveId: claimant.CollectiveId,
          HostCollectiveId: publicHost.id,
          PaymentMethodId: giftCard.id,
        });
      }
      await fakeMember({ CollectiveId: publicHost.id, MemberCollectiveId: publicCollective.id, role: roles.BACKER });
      await fakeMember({
        CollectiveId: publicCollective.id,
        MemberCollectiveId: claimant.CollectiveId,
        role: roles.BACKER,
      });
    });

    const fetchPaymentMethods = async (remoteUser = undefined) => {
      const getPaymentMethod = async (collectiveId, description) => {
        const result = await utils.graphqlQuery(paymentMethodAccountsQuery, { collectiveId }, remoteUser);
        expect(result.errors).to.not.exist;
        const transaction = getCreditTransactions(result).find(t => t.description === description);
        expect(transaction.paymentMethod).to.exist;
        return transaction.paymentMethod;
      };

      const hostId = publicCollective.HostCollectiveId;
      return {
        ofPrivateOrg: await getPaymentMethod(hostId, `Paid by ${privateOrg.slug}`),
        ofPublicOrg: await getPaymentMethod(hostId, `Paid by ${publicOrg.slug}`),
        giftCardFromPrivateOrg: await getPaymentMethod(publicCollective.id, `Gift card from ${privateOrg.slug}`),
        giftCardFromPublicOrg: await getPaymentMethod(publicCollective.id, `Gift card from ${publicOrg.slug}`),
      };
    };

    it('are only returned to people who can see them', async () => {
      for (const remoteUser of [undefined, stranger]) {
        const paymentMethods = await fetchPaymentMethods(remoteUser);
        expect(paymentMethods.ofPrivateOrg.collective).to.be.null;
        expect(paymentMethods.giftCardFromPrivateOrg.emitter).to.be.null;
        expect(paymentMethods.giftCardFromPrivateOrg.collective).to.be.null;
      }
    });

    it('are returned to their admins', async () => {
      const paymentMethods = await fetchPaymentMethods(privateOrgAdmin);
      expect(paymentMethods.ofPrivateOrg.collective.slug).to.eq(privateOrg.slug);
      expect(paymentMethods.giftCardFromPrivateOrg.emitter.slug).to.eq(privateOrg.slug);
      expect(paymentMethods.giftCardFromPrivateOrg.collective).to.be.null;

      const paymentMethodsForClaimant = await fetchPaymentMethods(claimant);
      expect(paymentMethodsForClaimant.ofPrivateOrg.collective).to.be.null;
      expect(paymentMethodsForClaimant.giftCardFromPrivateOrg.emitter).to.be.null;
      expect(paymentMethodsForClaimant.giftCardFromPrivateOrg.collective.slug).to.eq(claimant.collective.slug);
    });

    it('the emitter is returned to everyone when it is public, the collective only to its admins', async () => {
      for (const remoteUser of [undefined, stranger]) {
        const paymentMethods = await fetchPaymentMethods(remoteUser);
        expect(paymentMethods.ofPublicOrg.collective).to.be.null;
        expect(paymentMethods.giftCardFromPublicOrg.emitter.slug).to.eq(publicOrg.slug);
        expect(paymentMethods.giftCardFromPublicOrg.collective).to.be.null;
      }

      const paymentMethodsForClaimant = await fetchPaymentMethods(claimant);
      expect(paymentMethodsForClaimant.giftCardFromPublicOrg.emitter.slug).to.eq(publicOrg.slug);
      expect(paymentMethodsForClaimant.giftCardFromPublicOrg.collective.slug).to.eq(claimant.collective.slug);
    });
  });
});
