import { expect } from 'chai';
import gql from 'fake-tag';
import { times } from 'lodash';
import moment from 'moment';

import OrderStatuses from '../../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../../server/constants/paymentMethods';
import { PaymentMethod, sequelize, User } from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakePrivateOrganization,
  fakeTransaction,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const paymentMethodsQuery = gql`
  query Account($slug: String!, $status: [OrderStatus]) {
    account(slug: $slug) {
      id
      paymentMethods {
        id
        type
        orders(status: $status) {
          totalCount
          nodes {
            id
            needsConfirmation
          }
        }
      }
    }
  }
`;

describe('server/graphql/v2/object/PaymentMethod', () => {
  before(resetTestDB);

  let user: User, paymentMethod: PaymentMethod;

  beforeEach(async () => {
    user = await fakeUser();
    paymentMethod = await fakePaymentMethod({
      CollectiveId: user.collective.id,
      CreatedByUserId: user.id,
      service: PAYMENT_METHOD_SERVICE.STRIPE,
      name: 'xxxx',
      archivedAt: null,
      type: PAYMENT_METHOD_TYPE.CREDITCARD,
      saved: true,
      expiryDate: moment().add(1, 'year') as unknown as Date,
    });
  });

  describe('orders', () => {
    it('returns all orders linked to payment method', async () => {
      await Promise.all(times(3, () => fakeOrder({ CreatedByUserId: user.id, PaymentMethodId: paymentMethod.id })));
      const result = await graphqlQueryV2(paymentMethodsQuery, { slug: user.collective.slug }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.account.paymentMethods).to.have.length(1);
      expect(result.data.account.paymentMethods[0].orders.totalCount).to.equal(3);
    });

    it('can be filtered to return those with pending a confirmation', async () => {
      // Create a fake pending order (the flag in data is not enough)
      await fakeOrder({
        PaymentMethodId: paymentMethod.id,
        CreatedByUserId: user.id,
        status: OrderStatuses.REQUIRE_CLIENT_CONFIRMATION,
        data: { needsConfirmation: true },
      });

      // Create a successful order
      await fakeOrder({
        PaymentMethodId: paymentMethod.id,
        CreatedByUserId: user.id,
        status: OrderStatuses.PAID,
      });

      const result = await graphqlQueryV2(
        paymentMethodsQuery,
        { slug: user.collective.slug, status: 'REQUIRE_CLIENT_CONFIRMATION' },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.account.paymentMethods).to.have.length(1);
      expect(result.data.account.paymentMethods[0].orders.totalCount).to.equal(1);
    });
  });

  describe('type', () => {
    it('returns null for types that are not supported anymore instead of failing the query', async () => {
      // e.g. `alipay` (removed in opencollective/opencollective-api#12700), see Sentry OC-API-7MX
      await sequelize.query(`UPDATE "PaymentMethods" SET "type" = 'alipay' WHERE "id" = :id`, {
        replacements: { id: paymentMethod.id },
      });

      const result = await graphqlQueryV2(paymentMethodsQuery, { slug: user.collective.slug }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.account.paymentMethods).to.have.length(1);
      expect(result.data.account.paymentMethods[0].type).to.be.null;
    });
  });

  describe('archived payment methods', () => {
    it('are excluded from account.paymentMethods', async () => {
      await fakePaymentMethod({
        CollectiveId: user.collective.id,
        CreatedByUserId: user.id,
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.PREPAID,
        name: 'Prepaid Budget',
        initialBalance: 10000,
        data: { HostCollectiveId: user.collective.id },
      });
      await fakePaymentMethod({
        CollectiveId: user.collective.id,
        CreatedByUserId: user.id,
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.PREPAID,
        name: 'Spent Prepaid Budget',
        initialBalance: 0,
        archivedAt: new Date(),
        data: { HostCollectiveId: user.collective.id },
      });

      const result = await graphqlQueryV2(paymentMethodsQuery, { slug: user.collective.slug }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.account.paymentMethods.map(pm => pm.type)).to.have.members(['CREDITCARD', 'PREPAID']);
    });
  });

  describe('account', () => {
    const transactionsQuery = gql`
      query Transactions($slug: String!) {
        transactions(account: { slug: $slug }) {
          nodes {
            id
            paymentMethod {
              id
              service
              account {
                id
                slug
              }
            }
            order {
              id
              paymentMethod {
                id
                account {
                  id
                  slug
                }
              }
            }
          }
        }
      }
    `;

    it('is only visible to the admins of the payment method owner or its host', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
      const ownerAdmin = await fakeUser();
      const owner = await fakeCollective({ HostCollectiveId: host.id, admin: ownerAdmin });
      const ownerPaymentMethod = await fakePaymentMethod({
        CollectiveId: owner.id,
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.PREPAID,
      });
      const order = await fakeOrder({
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        PaymentMethodId: ownerPaymentMethod.id,
      });
      await fakeTransaction({
        OrderId: order.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        PaymentMethodId: ownerPaymentMethod.id,
        amount: 1000,
      });

      for (const remoteUser of [null, user, collectiveAdmin]) {
        const result = await graphqlQueryV2(transactionsQuery, { slug: collective.slug }, remoteUser);
        expect(result.errors).to.not.exist;
        const [node] = result.data.transactions.nodes;
        expect(node.paymentMethod.service).to.eq('OPENCOLLECTIVE');
        expect(node.paymentMethod.account).to.be.null;
        expect(node.order.paymentMethod.account).to.be.null;
      }

      for (const remoteUser of [ownerAdmin, hostAdmin]) {
        const result = await graphqlQueryV2(transactionsQuery, { slug: collective.slug }, remoteUser);
        expect(result.errors).to.not.exist;
        const [node] = result.data.transactions.nodes;
        expect(node.paymentMethod.account.slug).to.eq(owner.slug);
        expect(node.order.paymentMethod.account.slug).to.eq(owner.slug);
      }
    });
  });

  describe('account and name', () => {
    const orderPaymentMethodQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          paymentMethod {
            id
            name
            account {
              id
              slug
            }
          }
        }
      }
    `;

    let privateOrgAdmin: User, publicOrgAdmin: User, hostAdmin: User, randomUser: User;
    let privateOrg, publicOrg;
    let privateOrgOrders, publicOrgOrders;

    /** Creates two orders for the account: one paid with a credit card, the other one with its balance */
    const createOrders = async (collective, fromCollective, createdByUser: User) => {
      const creditCard = await fakePaymentMethod({
        CollectiveId: fromCollective.id,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        name: '4242',
      });
      const balance = await fakePaymentMethod({
        CollectiveId: fromCollective.id,
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.COLLECTIVE,
        name: `${fromCollective.name} (Organization)`,
      });
      const orderData = {
        CollectiveId: collective.id,
        FromCollectiveId: fromCollective.id,
        CreatedByUserId: createdByUser.id,
      };
      return {
        creditCard: await fakeOrder({ ...orderData, PaymentMethodId: creditCard.id }),
        balance: await fakeOrder({ ...orderData, PaymentMethodId: balance.id }),
      };
    };

    const fetchPaymentMethod = async (order, remoteUser: User | null) => {
      const result = await graphqlQueryV2(orderPaymentMethodQuery, { legacyId: order.id }, remoteUser);
      expect(result.errors).to.not.exist;
      expect(result.data.order.paymentMethod).to.exist;
      return result.data.order.paymentMethod;
    };

    before(async () => {
      privateOrgAdmin = await fakeUser();
      publicOrgAdmin = await fakeUser();
      hostAdmin = await fakeUser();
      randomUser = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      privateOrg = await fakePrivateOrganization({ admin: privateOrgAdmin });
      publicOrg = await fakeOrganization({ admin: publicOrgAdmin });
      privateOrgOrders = await createOrders(collective, privateOrg, privateOrgAdmin);
      publicOrgOrders = await createOrders(collective, publicOrg, publicOrgAdmin);
    });

    it('only returns the account to people who can see it', async () => {
      for (const remoteUser of [null, randomUser, hostAdmin]) {
        for (const order of [privateOrgOrders.creditCard, privateOrgOrders.balance]) {
          const fetchedPaymentMethod = await fetchPaymentMethod(order, remoteUser);
          expect(fetchedPaymentMethod.account).to.be.null;
        }
      }
    });

    it('only returns the name of a balance payment method to people who can see its account', async () => {
      for (const remoteUser of [null, randomUser, hostAdmin]) {
        const fetchedPaymentMethod = await fetchPaymentMethod(privateOrgOrders.balance, remoteUser);
        expect(fetchedPaymentMethod.name).to.be.null;
      }
    });

    it('returns the account and the name to the admins of the account', async () => {
      const creditCard = await fetchPaymentMethod(privateOrgOrders.creditCard, privateOrgAdmin);
      expect(creditCard.account.slug).to.eq(privateOrg.slug);
      expect(creditCard.name).to.eq('4242');
      const balance = await fetchPaymentMethod(privateOrgOrders.balance, privateOrgAdmin);
      expect(balance.account.slug).to.eq(privateOrg.slug);
      expect(balance.name).to.eq(`${privateOrg.name} (Organization)`);
    });

    it('returns the name of a balance payment method to everyone when the account is public, and the account to its admins', async () => {
      for (const remoteUser of [null, randomUser, hostAdmin, publicOrgAdmin]) {
        const expectedAccount = remoteUser === publicOrgAdmin ? { slug: publicOrg.slug } : null;
        const creditCard = await fetchPaymentMethod(publicOrgOrders.creditCard, remoteUser);
        expect(creditCard.account).to.containSubset(expectedAccount);
        expect(creditCard.name).to.eq(remoteUser === publicOrgAdmin ? '4242' : null);
        const balance = await fetchPaymentMethod(publicOrgOrders.balance, remoteUser);
        expect(balance.account).to.containSubset(expectedAccount);
        expect(balance.name).to.eq(`${publicOrg.name} (Organization)`);
      }
    });
  });
});
