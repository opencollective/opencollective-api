/**
 * Note: to update the snapshots run:
 * TZ=UTC CHAI_JEST_SNAPSHOT_UPDATE_ALL=true npx mocha test/server/graphql/v1/transaction.test.ts
 */

import { expect } from 'chai';
import gqlV1 from 'fake-tag';
import { describe, it } from 'mocha';

import { TransactionKind } from '../../../../server/constants/transaction-kind';
import * as store from '../../../stores';
import {
  fakeActiveHost,
  fakeCollective,
  fakeOrganization,
  fakePrivateOrganization,
  fakeTransaction,
  fakeUser,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';

describe('server/graphql/v1/transaction', () => {
  before(async () => {
    await utils.resetTestDB();
    // Given a host
    const { hostCollective } = await store.newHost('wwcode', 'USD', 5);
    // Given a collective
    const { collective } = await store.newCollectiveInHost('wwcodeaustin', 'USD', hostCollective, null, {
      isActive: true,
    });
    // And given the host has a stripe account
    await store.stripeConnectedAccount(hostCollective.id);
    // And given that we have 5 users making one purchase each
    const userNames = ['Craft Work', 'Geoff Frey', 'Holly Day', 'Max Point', 'Praxent'];
    // Not using Promise.all because I want the entries to be created
    // in sequence, not in parallel since stripeOneTimeDonation can't
    // patch the same object more than once at a time.
    for (let i = 0; i < userNames.length; i++) {
      const { user } = await store.newUser(userNames[i]);
      await store.stripeOneTimeDonation({
        remoteUser: user,
        collective,
        currency: 'USD',
        amount: 1000 * (i + 1),
        createdAt: new Date(2018, i, i, 0, 0, i),
      });
      await store.stripeOneTimeDonation({
        remoteUser: user,
        collective,
        currency: 'USD',
        amount: 1000 * (i + 1),
        createdAt: new Date(2017, i, i, 0, 0, i),
      });
    }
  });

  describe('return transactions', () => {
    it('with filter on type', async () => {
      const limit = 100;
      const allTransactionsQuery = gqlV1 /* GraphQL */ `
        query AllTransactions($collectiveId: Int!, $limit: Int, $offset: Int, $type: String) {
          allTransactions(CollectiveId: $collectiveId, limit: $limit, offset: $offset, type: $type) {
            id
            type
          }
        }
      `;
      const result = await utils.graphqlQuery(allTransactionsQuery, {
        collectiveId: 3,
        limit,
        type: 'CREDIT',
      });
      expect(result.data.allTransactions).to.have.length(10);
      expect(result).to.matchSnapshot();
    });

    it('with dateFrom', async () => {
      // Given the followin query
      const allTransactionsQuery = gqlV1 /* GraphQL */ `
        query AllTransactions(
          $collectiveId: Int!
          $limit: Int
          $offset: Int
          $type: String
          $dateFrom: String
          $dateTo: String
        ) {
          allTransactions(
            CollectiveId: $collectiveId
            limit: $limit
            offset: $offset
            type: $type
            dateFrom: $dateFrom
            dateTo: $dateTo
          ) {
            id
            createdAt
          }
        }
      `;

      // When the query is executed with the parameter `dateFrom`
      const result = await utils.graphqlQuery(allTransactionsQuery, {
        collectiveId: 3,
        dateFrom: '2017-10-01',
      });
      expect(result.data.allTransactions).to.have.length(10);
      expect(result).to.matchSnapshot();
    });

    it('with dateTo', async () => {
      // Given the followin query
      const allTransactionsQuery = gqlV1 /* GraphQL */ `
        query AllTransactions(
          $collectiveId: Int!
          $limit: Int
          $offset: Int
          $type: String
          $dateFrom: String
          $dateTo: String
        ) {
          allTransactions(
            CollectiveId: $collectiveId
            limit: $limit
            offset: $offset
            type: $type
            dateFrom: $dateFrom
            dateTo: $dateTo
          ) {
            id
            createdAt
          }
        }
      `;

      // When the query is executed with the parameter `dateTo`
      const result = await utils.graphqlQuery(allTransactionsQuery, {
        collectiveId: 3,
        dateTo: '2017-10-01',
      });
      expect(result.data.allTransactions).to.have.length(10);
      expect(result).to.matchSnapshot();
    });

    it('with pagination', async () => {
      const limit = 20;
      const offset = 0;
      const allTransactionsQuery = gqlV1 /* GraphQL */ `
        query AllTransactions($collectiveId: Int!, $limit: Int, $offset: Int) {
          allTransactions(CollectiveId: $collectiveId, limit: $limit, offset: $offset) {
            id
            type
            kind
            createdByUser {
              id
              email
            }
            fromCollective {
              id
              slug
            }
            collective {
              id
              slug
            }
            host {
              id
              slug
            }
            ... on Order {
              paymentMethod {
                id
                name
              }
              subscription {
                id
                interval
              }
            }
          }
        }
      `;
      const result = await utils.graphqlQuery(allTransactionsQuery, {
        collectiveId: 3,
        limit,
        offset,
      });
      expect(result).to.matchSnapshot();
    });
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
    });

    describe('createdByUser', () => {
      const createdByUserQuery = gqlV1 /* GraphQL */ `
        query AllTransactions($collectiveId: Int!) {
          allTransactions(CollectiveId: $collectiveId) {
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
      });

      const fetchCreatedByUsers = async (remoteUser = null) => {
        const variables = { collectiveId: publicCollective.id };
        const result = await utils.graphqlQuery(createdByUserQuery, variables, remoteUser);
        expect(result.errors).to.not.exist;
        const getCreatedByUser = description =>
          result.data.allTransactions.find(t => t.description === description).createdByUser;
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
          query AllTransactions($collectiveId: Int!) {
            allTransactions(CollectiveId: $collectiveId) {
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
        query AllTransactions($collectiveId: Int!) {
          allTransactions(CollectiveId: $collectiveId) {
            id
            description
            usingGiftCardFromCollective {
              id
              slug
            }
          }
        }
      `;

      const fetchGiftCardEmitters = async (remoteUser = null) => {
        const variables = { collectiveId: publicCollective.id };
        const result = await utils.graphqlQuery(giftCardEmitterQuery, variables, remoteUser);
        expect(result.errors).to.not.exist;
        const getEmitterSlug = emitter =>
          result.data.allTransactions.find(t => t.description === `Gift card from ${emitter.slug}`)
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
