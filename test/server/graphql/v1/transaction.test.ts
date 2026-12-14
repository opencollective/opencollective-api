import { expect } from 'chai';
import config from 'config';
import gqlV1 from 'fake-tag';
import { describe, it } from 'mocha';
import { createSandbox } from 'sinon';

import OrderStatuses from '../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../server/constants/paymentMethods';
import roles from '../../../../server/constants/roles';
import { TransactionKind } from '../../../../server/constants/transaction-kind';
import { TransactionTypes } from '../../../../server/constants/transactions';
import { getTaxVendor } from '../../../../server/lib/transactions';
import models from '../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeIncognitoProfile,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakePrivateOrganization,
  fakeTier,
  fakeTransaction,
  fakeUser,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';

const getTransactions = result => result.data.Collective.members.flatMap(member => member.transactions);

describe('server/graphql/v1/transaction', () => {
  before(async () => {
    await utils.resetTestDB();
  });

  describe('accounts related to the transactions', () => {
    let privateOrgAdmin, contributorUser, randomUser;
    let publicCollective, privateOrg, publicEmitter;

    before(async () => {
      privateOrgAdmin = await fakeUser();
      contributorUser = await fakeUser();
      randomUser = await fakeUser();
      const host = await fakeActiveHost();
      publicCollective = await fakeCollective({ HostCollectiveId: host.id });
      privateOrg = await fakePrivateOrganization({ admin: privateOrgAdmin });
      publicEmitter = await fakeOrganization();

      // Contributions between public accounts made with gift cards
      for (const emitter of [privateOrg, publicEmitter]) {
        await fakeTransaction({
          kind: TransactionKind.CONTRIBUTION,
          amount: 2500,
          description: `Gift card from ${emitter.slug}`,
          CollectiveId: publicCollective.id,
          FromCollectiveId: contributorUser.CollectiveId,
          HostCollectiveId: host.id,
          CreatedByUserId: contributorUser.id,
          UsingGiftCardFromCollectiveId: emitter.id,
        });
      }
      await fakeMember({
        CollectiveId: publicCollective.id,
        MemberCollectiveId: contributorUser.CollectiveId,
        role: roles.BACKER,
      });
    });

    describe('createdByUser', () => {
      const createdByUserQuery = gqlV1 /* GraphQL */ `
        query CreatedByUser($collectiveId: Int!) {
          Collective(id: $collectiveId) {
            id
            members(role: "BACKER") {
              id
              transactions {
                id
                description
                createdByUser {
                  id
                  collective {
                    id
                    slug
                  }
                }
              }
            }
          }
        }
      `;

      let privateUser;

      before(async () => {
        privateUser = await fakeUser({}, { isPrivate: true });
        const publicOrg = await fakeOrganization({ admin: privateUser });
        await fakeTransaction({
          kind: TransactionKind.CONTRIBUTION,
          amount: 1000,
          description: 'Created by a user with a private profile',
          CollectiveId: publicCollective.id,
          FromCollectiveId: publicOrg.id,
          HostCollectiveId: publicCollective.HostCollectiveId,
          CreatedByUserId: privateUser.id,
        });
        await fakeMember({ CollectiveId: publicCollective.id, MemberCollectiveId: publicOrg.id, role: roles.BACKER });
      });

      const fetchCreatedByUsers = async (remoteUser = null) => {
        const variables = { collectiveId: publicCollective.id };
        const result = await utils.graphqlQuery(createdByUserQuery, variables, remoteUser);
        expect(result.errors).to.not.exist;
        const getCreatedByUser = description =>
          getTransactions(result).find(t => t.description === description).createdByUser;
        return {
          private: getCreatedByUser('Created by a user with a private profile'),
          public: getCreatedByUser(`Gift card from ${publicEmitter.slug}`),
        };
      };

      it('only returns the profile of the user to people who can see it', async () => {
        for (const remoteUser of [null, randomUser]) {
          const createdByUsers = await fetchCreatedByUsers(remoteUser);
          expect(createdByUsers.private.collective).to.be.null;
          expect(createdByUsers.public.collective.slug).to.eq(contributorUser.collective.slug);
        }
      });

      it('only returns the memberships of the user to people who can see their profile', async () => {
        const membershipsQuery = gqlV1 /* GraphQL */ `
          query CreatedByUserMemberships($collectiveId: Int!) {
            Collective(id: $collectiveId) {
              id
              members(role: "BACKER") {
                id
                transactions {
                  id
                  createdByUser {
                    id
                    memberOf {
                      id
                      member {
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

        const variables = { collectiveId: publicCollective.id };
        for (const remoteUser of [null, randomUser]) {
          const result = await utils.graphqlQuery(membershipsQuery, variables, remoteUser);
          expect(JSON.stringify(result.data)).to.not.include(privateUser.collective.slug);
        }

        const resultForUser = await utils.graphqlQuery(membershipsQuery, variables, privateUser);
        expect(JSON.stringify(resultForUser.data)).to.include(privateUser.collective.slug);
      });

      it('returns their own profile to the user', async () => {
        const createdByUsers = await fetchCreatedByUsers(privateUser);
        expect(createdByUsers.private.collective.slug).to.eq(privateUser.collective.slug);
        expect(createdByUsers.public.collective.slug).to.eq(contributorUser.collective.slug);
      });
    });

    describe('usingGiftCardFromCollective', () => {
      const giftCardEmitterQuery = gqlV1 /* GraphQL */ `
        query GiftCardEmitter($collectiveId: Int!) {
          Collective(id: $collectiveId) {
            id
            members(role: "BACKER") {
              id
              transactions {
                id
                description
                usingGiftCardFromCollective {
                  id
                  slug
                }
              }
            }
          }
        }
      `;

      const fetchGiftCardEmitters = async (remoteUser = null) => {
        const variables = { collectiveId: publicCollective.id };
        const result = await utils.graphqlQuery(giftCardEmitterQuery, variables, remoteUser);
        expect(result.errors).to.not.exist;
        const getEmitterSlug = emitter =>
          getTransactions(result).find(t => t.description === `Gift card from ${emitter.slug}`)
            .usingGiftCardFromCollective?.slug;
        return { private: getEmitterSlug(privateOrg), public: getEmitterSlug(publicEmitter) };
      };

      it('is only returned to people who can see the emitter', async () => {
        for (const remoteUser of [null, randomUser]) {
          const emitters = await fetchGiftCardEmitters(remoteUser);
          expect(emitters.private).to.not.exist;
          expect(emitters.public).to.eq(publicEmitter.slug);
        }
      });

      it('is returned to the admins of the emitter', async () => {
        const emitters = await fetchGiftCardEmitters(privateOrgAdmin);
        expect(emitters.private).to.eq(privateOrg.slug);
        expect(emitters.public).to.eq(publicEmitter.slug);
      });
    });
  });
});

describe('server/graphql/v1/transaction - contributor identity', () => {
  const transactionsQuery = gqlV1 /* GraphQL */ `
    query CollectiveTransactions($slug: String!) {
      Collective(slug: $slug) {
        id
        members(role: "BACKER") {
          id
          transactions {
            id
            kind
            type
            fromCollective {
              id
            }
            createdByUser {
              id
              collective {
                id
                slug
              }
            }
            paymentMethod {
              id
              service
              collective {
                id
                slug
              }
            }
          }
        }
      }
    }
  `;

  let host, hostAdmin, collective, collectiveAdmin, contributor, incognito, unrelatedUser;

  before(async () => {
    await utils.resetTestDB();
    hostAdmin = await fakeUser();
    collectiveAdmin = await fakeUser();
    unrelatedUser = await fakeUser();
    contributor = await fakeUser();
    incognito = await fakeIncognitoProfile(contributor);
    host = await fakeActiveHost({ admin: hostAdmin, currency: 'EUR' });
    collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin, currency: 'EUR' });
  });

  const getRows = async (slug, remoteUser, kinds = undefined) => {
    const result = await utils.graphqlQuery(transactionsQuery, { slug }, remoteUser);
    expect(result.errors).to.not.exist;
    const rows = getTransactions(result);
    return kinds ? rows.filter(row => kinds.includes(row.kind)) : rows;
  };

  describe('createdByUser on contributions made from an incognito profile', () => {
    let order;

    before(async () => {
      order = await fakeOrder({
        CreatedByUserId: contributor.id,
        FromCollectiveId: incognito.id,
        CollectiveId: collective.id,
        currency: 'EUR',
      });
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          OrderId: order.id,
          CreatedByUserId: contributor.id,
          FromCollectiveId: incognito.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          amount: 5000,
          currency: 'EUR',
          hostCurrency: 'EUR',
        },
        { createDoubleEntry: true },
      );
      await fakeMember({ CollectiveId: collective.id, MemberCollectiveId: incognito.id, role: roles.BACKER });
    });

    const getOrderRows = async remoteUser => {
      const rows = await getRows(collective.slug, remoteUser);
      const orderRows = rows.filter(row => row.fromCollective.id === incognito.id);
      expect(orderRows).to.not.be.empty;
      return orderRows;
    };

    it('is hidden from anonymous users, unrelated users and collective admins', async () => {
      for (const remoteUser of [null, unrelatedUser, collectiveAdmin]) {
        const rows = await getOrderRows(remoteUser);
        rows.forEach(row => {
          expect(row.createdByUser.id).to.be.null;
          expect(row.createdByUser.collective).to.be.null;
        });
      }
    });

    it('is visible to host admins and to the owner of the incognito profile', async () => {
      for (const remoteUser of [hostAdmin, contributor]) {
        const rows = await getOrderRows(remoteUser);
        rows.forEach(row => {
          expect(row.createdByUser.id).to.eq(contributor.id);
          expect(row.createdByUser.collective.slug).to.eq(contributor.collective.slug);
        });
      }
    });

    it('is still visible for contributions made from a regular profile', async () => {
      const otherContributor = await fakeUser();
      const otherCollective = await fakeCollective({ HostCollectiveId: host.id, currency: 'EUR' });
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          CreatedByUserId: otherContributor.id,
          FromCollectiveId: otherContributor.CollectiveId,
          CollectiveId: otherCollective.id,
          HostCollectiveId: host.id,
          amount: 1000,
          currency: 'EUR',
          hostCurrency: 'EUR',
        },
        { createDoubleEntry: true },
      );
      await fakeMember({
        CollectiveId: otherCollective.id,
        MemberCollectiveId: otherContributor.CollectiveId,
        role: roles.BACKER,
      });

      const rows = await getRows(otherCollective.slug, null);
      expect(rows).to.not.be.empty;
      rows.forEach(row => expect(row.createdByUser.collective.slug).to.eq(otherContributor.collective.slug));
    });
  });

  describe('createdByUser on tax transactions of an incognito contribution', () => {
    const sandbox = createSandbox();
    let taxedCollective;

    before(async () => {
      await utils.seedDefaultVendors();
      getTaxVendor.cache.clear();
      sandbox.stub(config, 'ledger').value({ ...config.ledger, separateTaxes: true });
      taxedCollective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
        currency: 'EUR',
        approvedAt: new Date(),
      });
      const tier = await fakeTier({
        CollectiveId: taxedCollective.id,
        type: 'PRODUCT',
        amount: 10000,
        currency: 'EUR',
      });
      const taxData = { tax: { id: 'VAT' as const, percentage: 21, taxedCountry: 'BE', taxerCountry: 'BE' } };
      const order = await fakeOrder({
        CreatedByUserId: contributor.id,
        FromCollectiveId: incognito.id,
        CollectiveId: taxedCollective.id,
        TierId: tier.id,
        totalAmount: 12100,
        taxAmount: 2100,
        currency: 'EUR',
        status: OrderStatuses.PAID,
        data: taxData,
      });

      await models.Transaction.createFromContributionPayload({
        CreatedByUserId: contributor.id,
        FromCollectiveId: incognito.id,
        CollectiveId: taxedCollective.id,
        HostCollectiveId: host.id,
        OrderId: order.id,
        type: TransactionTypes.CREDIT,
        amount: 12100,
        amountInHostCurrency: 12100,
        currency: 'EUR',
        hostCurrency: 'EUR',
        hostCurrencyFxRate: 1,
        taxAmount: 2100,
        description: 'Taxed contribution',
        data: taxData,
      } as Parameters<typeof models.Transaction.createFromContributionPayload>[0]);

      const taxRows = await models.Transaction.findAll({ where: { OrderId: order.id, kind: TransactionKind.TAX } });
      expect(taxRows).to.have.length(2);

      // The tax transactions are between the collective and the tax vendor, in both directions
      const taxVendor = await models.Collective.findOne({ where: { slug: 'eu-vat-tax-vendor' } });
      await fakeMember({ CollectiveId: taxedCollective.id, MemberCollectiveId: taxVendor.id, role: roles.BACKER });
      await fakeMember({ CollectiveId: taxVendor.id, MemberCollectiveId: taxedCollective.id, role: roles.BACKER });
    });

    after(() => {
      sandbox.restore();
      // The vendor lookup is memoized, don't leak the ids of this test's vendors to other tests
      getTaxVendor.cache.clear();
    });

    const getTaxRows = async remoteUser => {
      const vendorRows = await getRows('eu-vat-tax-vendor', remoteUser, ['TAX']);
      const collectiveRows = await getRows(taxedCollective.slug, remoteUser, ['TAX']);
      const rows = [...vendorRows, ...collectiveRows];
      expect(rows).to.have.length(2);
      return rows;
    };

    it('is hidden from anonymous users and collective admins', async () => {
      for (const remoteUser of [null, unrelatedUser, collectiveAdmin]) {
        const rows = await getTaxRows(remoteUser);
        rows.forEach(row => {
          expect(row.createdByUser.id).to.be.null;
          expect(row.createdByUser.collective).to.be.null;
        });
      }
    });

    it('is visible to host admins and to the owner of the incognito profile', async () => {
      for (const remoteUser of [hostAdmin, contributor]) {
        const rows = await getTaxRows(remoteUser);
        rows.forEach(row => expect(row.createdByUser.collective.slug).to.eq(contributor.collective.slug));
      }
    });
    it('is hidden from anonymous users when the order was deleted', async () => {
      const order = await models.Order.findOne({ where: { CollectiveId: taxedCollective.id } });
      await order.destroy();
      try {
        const rows = await getTaxRows(null);
        rows.forEach(row => expect(row.createdByUser.id).to.be.null);
      } finally {
        await order.restore();
      }
    });
  });

  describe('paymentMethod.collective', () => {
    let paymentMethod, pmCollective;

    before(async () => {
      pmCollective = await fakeCollective({ HostCollectiveId: host.id, currency: 'EUR' });
      paymentMethod = await fakePaymentMethod({
        CollectiveId: contributor.CollectiveId,
        CreatedByUserId: contributor.id,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      await fakeTransaction({
        type: 'CREDIT',
        kind: TransactionKind.CONTRIBUTION,
        CreatedByUserId: contributor.id,
        FromCollectiveId: incognito.id,
        CollectiveId: pmCollective.id,
        HostCollectiveId: host.id,
        PaymentMethodId: paymentMethod.id,
        amount: 1000,
        currency: 'EUR',
        hostCurrency: 'EUR',
      });
      await fakeMember({ CollectiveId: pmCollective.id, MemberCollectiveId: incognito.id, role: roles.BACKER });
    });

    it('is only visible to the admins of the payment method owner', async () => {
      for (const remoteUser of [null, unrelatedUser, hostAdmin]) {
        const [row] = await getRows(pmCollective.slug, remoteUser);
        expect(row.paymentMethod.id).to.eq(paymentMethod.id);
        expect(row.paymentMethod.service).to.eq('STRIPE');
        expect(row.paymentMethod.collective).to.be.null;
      }

      const [row] = await getRows(pmCollective.slug, contributor);
      expect(row.paymentMethod.collective.slug).to.eq(contributor.collective.slug);
    });

    it('is not visible to the admins of the gift card emitter', async () => {
      const emitter = await fakeUser();
      const claimant = await fakeUser();
      const giftCardCollective = await fakeCollective({ HostCollectiveId: host.id, currency: 'EUR' });
      const sourcePaymentMethod = await fakePaymentMethod({
        CollectiveId: emitter.CollectiveId,
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.PREPAID,
        currency: 'EUR',
      });
      const giftCard = await fakePaymentMethod({
        CollectiveId: claimant.CollectiveId,
        SourcePaymentMethodId: sourcePaymentMethod.id,
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.GIFTCARD,
        confirmedAt: new Date(),
        currency: 'EUR',
      });
      await fakeTransaction({
        type: 'CREDIT',
        kind: TransactionKind.CONTRIBUTION,
        CreatedByUserId: claimant.id,
        FromCollectiveId: claimant.CollectiveId,
        CollectiveId: giftCardCollective.id,
        HostCollectiveId: host.id,
        PaymentMethodId: giftCard.id,
        amount: 1000,
        currency: 'EUR',
        hostCurrency: 'EUR',
      });
      await fakeMember({
        CollectiveId: giftCardCollective.id,
        MemberCollectiveId: claimant.CollectiveId,
        role: roles.BACKER,
      });

      const [emitterRow] = await getRows(giftCardCollective.slug, emitter);
      expect(emitterRow.paymentMethod.id).to.eq(giftCard.id);
      expect(emitterRow.paymentMethod.collective).to.be.null;

      const [claimantRow] = await getRows(giftCardCollective.slug, claimant);
      expect(claimantRow.paymentMethod.collective.slug).to.eq(claimant.collective.slug);
    });
  });
});
