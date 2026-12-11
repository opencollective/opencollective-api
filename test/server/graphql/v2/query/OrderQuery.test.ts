import { expect } from 'chai';
import gql from 'fake-tag';

import roles from '../../../../../server/constants/roles';
import { EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import { User } from '../../../../../server/models';
import {
  fakeActivity,
  fakeCollective,
  fakeHost,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakePrivateHost,
  fakePrivateOrganization,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const SECRET_TAX_ID = 'FRXX999999997';

describe('server/graphql/v2/query/OrderQuery', () => {
  before(resetTestDB);

  let order,
    ownerUser: User,
    collectiveAdminUser: User,
    hostAdminUser: User,
    hostAccountantUser: User,
    fromCollectiveAccountantUser: User,
    randomUser: User;

  const orderQuery = gql`
    query Order($legacyId: Int!) {
      order(order: { legacyId: $legacyId }) {
        id
        customData
        tax {
          idNumber
        }
        activities {
          totalCount
          nodes {
            id
            type
          }
        }
      }
    }
  `;

  before(async () => {
    ownerUser = await fakeUser({}, { legalName: 'A Legal Name' });
    hostAdminUser = await fakeUser();
    hostAccountantUser = await fakeUser();
    fromCollectiveAccountantUser = await fakeUser();
    collectiveAdminUser = await fakeUser();
    randomUser = await fakeUser();

    const host = await fakeHost({ admin: hostAdminUser });
    await fakeMember({
      CollectiveId: host.id,
      MemberCollectiveId: hostAccountantUser.CollectiveId,
      role: roles.ACCOUNTANT,
    });
    await fakeMember({
      CollectiveId: ownerUser.CollectiveId,
      MemberCollectiveId: fromCollectiveAccountantUser.CollectiveId,
      role: roles.ACCOUNTANT,
    });
    const collective = await fakeCollective({ admin: collectiveAdminUser, HostCollectiveId: host.id });
    order = await fakeOrder({
      FromCollectiveId: ownerUser.CollectiveId,
      CollectiveId: collective.id,
      data: {
        customData: {
          hello: 'world',
        },
        tax: {
          id: 'VAT',
          idNumber: SECRET_TAX_ID,
          percentage: 20,
        },
      },
    });

    await fakeActivity({ OrderId: order.id, type: 'order.pending' });
    await fakeActivity({ OrderId: order.id, type: 'order.processed' });
    await fakeActivity({ OrderId: order.id, type: 'orders.suspicious' });
  });

  const orderByPublicIdQuery = gql`
    query OrderByPublicId($id: String!) {
      order(order: { id: $id }) {
        id
        legacyId
        customData
      }
    }
  `;

  const fetchOrder = (legacyId, remoteUser = undefined) => {
    return graphqlQueryV2(orderQuery, { legacyId }, remoteUser).then(result => result.data.order);
  };

  describe('publicId', () => {
    it('can fetch an order by publicId', async () => {
      const publicId = `${EntityShortIdPrefix.Order}_${order.id}`;
      await order.update({ publicId });

      const result = await graphqlQueryV2(orderByPublicIdQuery, { id: publicId });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.order.legacyId).to.eq(order.id);
    });
  });

  describe('Permissions', () => {
    describe('data', () => {
      describe('customData', () => {
        it('can only be fetched by admins', async () => {
          const fetchedOrderUnauthenticated = await fetchOrder(order.id);
          const fetchedOrderRandomUser = await fetchOrder(order.id, randomUser);
          const fetchedOrderOwner = await fetchOrder(order.id, ownerUser);
          const fetchedOrderCollectiveAdmin = await fetchOrder(order.id, collectiveAdminUser);
          const fetchedOrderHostAdmin = await fetchOrder(order.id, hostAdminUser);

          // Only collective admin + owner can fetch custom data
          expect(fetchedOrderOwner.customData).to.deep.eq(order.data.customData);
          expect(fetchedOrderCollectiveAdmin.customData).to.deep.eq(order.data.customData);

          // Others can't
          expect(fetchedOrderUnauthenticated.customData).to.be.null;
          expect(fetchedOrderRandomUser.customData).to.be.null;
          expect(fetchedOrderHostAdmin.customData).to.be.null;
        });
      });

      describe('tax.idNumber', () => {
        it('reads idNumber from persisted order data', async () => {
          const fetchedOrderHostAdmin = await fetchOrder(order.id, hostAdminUser);
          expect(fetchedOrderHostAdmin.tax.idNumber).to.equal(SECRET_TAX_ID);
        });

        it('can only be fetched by the contributing account admin/accountant or fiscal host admin/accountant', async () => {
          const fetchedOrderUnauthenticated = await fetchOrder(order.id);
          const fetchedOrderRandomUser = await fetchOrder(order.id, randomUser);
          const fetchedOrderCollectiveAdmin = await fetchOrder(order.id, collectiveAdminUser);
          const fetchedOrderHostAccountant = await fetchOrder(order.id, hostAccountantUser);
          const fetchedOrderFromCollectiveAccountant = await fetchOrder(order.id, fromCollectiveAccountantUser);
          const fetchedOrderOwner = await fetchOrder(order.id, ownerUser);
          const fetchedOrderHostAdmin = await fetchOrder(order.id, hostAdminUser);

          expect(fetchedOrderOwner.tax.idNumber).to.equal(SECRET_TAX_ID);
          expect(fetchedOrderHostAdmin.tax.idNumber).to.equal(SECRET_TAX_ID);
          expect(fetchedOrderHostAccountant.tax.idNumber).to.equal(SECRET_TAX_ID);
          expect(fetchedOrderFromCollectiveAccountant.tax.idNumber).to.equal(SECRET_TAX_ID);

          expect(fetchedOrderUnauthenticated.tax.idNumber).to.be.null;
          expect(fetchedOrderRandomUser.tax.idNumber).to.be.null;
          expect(fetchedOrderCollectiveAdmin.tax.idNumber).to.be.null;
        });
      });
    });
  });

  describe('activities', () => {
    it('returns public activities in most cases', async () => {
      for (const user of [undefined, ownerUser, collectiveAdminUser, randomUser]) {
        const fetchedOrder = await fetchOrder(order.id, user);
        expect(fetchedOrder.activities.totalCount).to.eq(2);
        expect(fetchedOrder.activities.nodes[0].type).to.eq('ORDER_PENDING');
        expect(fetchedOrder.activities.nodes[1].type).to.eq('ORDER_PROCESSED');
      }
    });

    it('returns private activities to admins', async () => {
      const fetchedOrder = await fetchOrder(order.id, hostAdminUser);
      expect(fetchedOrder.activities.totalCount).to.eq(3);
      expect(fetchedOrder.activities.nodes[0].type).to.eq('ORDER_PENDING');
      expect(fetchedOrder.activities.nodes[1].type).to.eq('ORDER_PROCESSED');
      expect(fetchedOrder.activities.nodes[2].type).to.eq('ORDERS_SUSPICIOUS');
    });
  });

  describe('orders sent to a private account', () => {
    const FORBIDDEN_MESSAGE = 'This account is private. You must be a member to view it.';
    const privateRecipientOrderQuery = gql`
      query Order($legacyId: Int!) {
        order(order: { legacyId: $legacyId }) {
          id
          legacyId
          description
        }
      }
    `;

    let privateOrgAdmin: User,
      contributorUser: User,
      contributorOrgAdmin: User,
      contributorOrgAccountant: User,
      orderCreator: User,
      privateContributorHostAdmin: User,
      unrelatedUser: User;
    let orderFromUser, orderFromOrganization, orderFromPrivateContributor;

    before(async () => {
      privateOrgAdmin = await fakeUser();
      contributorUser = await fakeUser();
      contributorOrgAdmin = await fakeUser();
      contributorOrgAccountant = await fakeUser();
      orderCreator = await fakeUser();
      privateContributorHostAdmin = await fakeUser();
      unrelatedUser = await fakeUser();

      const privateOrg = await fakePrivateOrganization({ admin: privateOrgAdmin });
      const contributorOrg = await fakeOrganization({ admin: contributorOrgAdmin });
      await fakeMember({
        CollectiveId: contributorOrg.id,
        MemberCollectiveId: contributorOrgAccountant.CollectiveId,
        role: roles.ACCOUNTANT,
      });

      orderFromUser = await fakeOrder({
        CollectiveId: privateOrg.id,
        FromCollectiveId: contributorUser.CollectiveId,
        CreatedByUserId: contributorUser.id,
      });
      orderFromOrganization = await fakeOrder({
        CollectiveId: privateOrg.id,
        FromCollectiveId: contributorOrg.id,
        CreatedByUserId: orderCreator.id,
      });

      // A private contributor that some people can see without having a role on it (through its fiscal host)
      const privateHost = await fakePrivateHost({ admin: privateContributorHostAdmin });
      const privateContributor = await fakeCollective({ isPrivate: true, HostCollectiveId: privateHost.id });
      orderFromPrivateContributor = await fakeOrder({
        CollectiveId: privateOrg.id,
        FromCollectiveId: privateContributor.id,
      });
    });

    const fetchPrivateRecipientOrder = (legacyId: number, remoteUser: User | null = null) => {
      return graphqlQueryV2(privateRecipientOrderQuery, { legacyId }, remoteUser);
    };

    const expectForbidden = result => {
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal(FORBIDDEN_MESSAGE);
      expect(result.data?.order ?? null).to.be.null;
    };

    it('can only be read by people who can see the account or are related to the order', async () => {
      expectForbidden(await fetchPrivateRecipientOrder(orderFromUser.id, unrelatedUser));
      expectForbidden(await fetchPrivateRecipientOrder(orderFromOrganization.id, unrelatedUser));
      expectForbidden(await fetchPrivateRecipientOrder(orderFromOrganization.id, contributorUser));
      expectForbidden(await fetchPrivateRecipientOrder(orderFromPrivateContributor.id, unrelatedUser));
    });

    it('cannot be read when not logged in', async () => {
      expectForbidden(await fetchPrivateRecipientOrder(orderFromUser.id));
      expectForbidden(await fetchPrivateRecipientOrder(orderFromOrganization.id));
    });

    it('can be read by the people who can see the private account', async () => {
      for (const order of [orderFromUser, orderFromOrganization, orderFromPrivateContributor]) {
        const result = await fetchPrivateRecipientOrder(order.id, privateOrgAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.order.legacyId).to.equal(order.id);
      }
    });

    it('can be read by the contributor', async () => {
      const result = await fetchPrivateRecipientOrder(orderFromUser.id, contributorUser);
      expect(result.errors).to.not.exist;
      expect(result.data.order.legacyId).to.equal(orderFromUser.id);
    });

    it('can be read by the user who created the order', async () => {
      const result = await fetchPrivateRecipientOrder(orderFromOrganization.id, orderCreator);
      expect(result.errors).to.not.exist;
      expect(result.data.order.legacyId).to.equal(orderFromOrganization.id);
    });

    it('can be read by the admins and accountants of the contributor profile', async () => {
      for (const user of [contributorOrgAdmin, contributorOrgAccountant]) {
        const result = await fetchPrivateRecipientOrder(orderFromOrganization.id, user);
        expect(result.errors).to.not.exist;
        expect(result.data.order.legacyId).to.equal(orderFromOrganization.id);
      }
    });

    it('can be read by people who can see the contributor when it is private too', async () => {
      const result = await fetchPrivateRecipientOrder(orderFromPrivateContributor.id, privateContributorHostAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.order.legacyId).to.equal(orderFromPrivateContributor.id);
    });

    it('cannot be read by the admins of a host that has not approved the private contributor', async () => {
      const pendingHostAdmin = await fakeUser();
      const pendingHost = await fakePrivateHost({ admin: pendingHostAdmin });
      const applicant = await fakeCollective({
        isPrivate: true,
        HostCollectiveId: pendingHost.id,
        approvedAt: null,
        isActive: false,
      });
      const privateOrg = await fakePrivateOrganization();
      const order = await fakeOrder({ CollectiveId: privateOrg.id, FromCollectiveId: applicant.id });

      expectForbidden(await fetchPrivateRecipientOrder(order.id, pendingHostAdmin));

      // Once approved, the host is in charge of the contributor
      await applicant.update({ approvedAt: new Date(), isActive: true });
      const result = await fetchPrivateRecipientOrder(order.id, pendingHostAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.order.legacyId).to.equal(order.id);
    });

    it('does not change who can read orders sent to public accounts', async () => {
      for (const user of [null, unrelatedUser]) {
        const result = await fetchPrivateRecipientOrder(order.id, user);
        expect(result.errors).to.not.exist;
        expect(result.data.order.legacyId).to.equal(order.id);
      }
    });
  });
});
