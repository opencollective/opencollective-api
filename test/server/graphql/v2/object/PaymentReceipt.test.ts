import { expect } from 'chai';
import gql from 'fake-tag';
import { useFakeTimers } from 'sinon';

import { roles } from '../../../../../server/constants';
import { CollectiveType } from '../../../../../server/constants/collectives';
import OAuthScopes from '../../../../../server/constants/oauth-scopes';
import OrderStatuses from '../../../../../server/constants/order-status';
import {
  fakeCollective,
  fakeHost,
  fakeIncognitoProfile,
  fakeOrder,
  fakePersonalToken,
  fakeUser,
  fakeUserToken,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, oAuthGraphqlQueryV2, personalTokenGraphqlQueryV2, resetTestDB } from '../../../../utils';

const query = gql`
  query PaymentReceipts($slug: String!) {
    account(slug: $slug) {
      paymentReceipts {
        year
        month
        totalTransactions
        fromAccount {
          slug
        }
        host {
          slug
        }
      }
    }
  }
`;

describe('server/graphql/v2/object/PaymentReceipt', () => {
  let admin, accountant, randomUser, contributor, host, incognitoHost, incognitoProfile;

  before(async () => {
    await resetTestDB();
    admin = await fakeUser();
    accountant = await fakeUser();
    randomUser = await fakeUser();
    contributor = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin });
    await contributor.addUserWithRole(accountant, roles.ACCOUNTANT);
    await admin.collective.addUserWithRole(accountant, roles.ACCOUNTANT);
    host = await fakeHost();
    const collective = await fakeCollective({ HostCollectiveId: host.id });
    incognitoHost = await fakeHost();
    const incognitoCollective = await fakeCollective({ HostCollectiveId: incognitoHost.id });
    incognitoProfile = await fakeIncognitoProfile(admin);
    const clock = useFakeTimers({ toFake: ['Date'], now: new Date('2020-03-10T12:00:00Z').getTime() });
    try {
      for (let i = 0; i < 2; i++) {
        await fakeOrder(
          { FromCollectiveId: contributor.id, CollectiveId: collective.id, status: OrderStatuses.PAID },
          { withTransactions: true },
        );
      }
      // One contribution in the admin's own name, one incognito
      for (const [FromCollectiveId, CollectiveId] of [
        [admin.CollectiveId, collective.id],
        [incognitoProfile.id, incognitoCollective.id],
      ]) {
        await fakeOrder({ FromCollectiveId, CollectiveId, status: OrderStatuses.PAID }, { withTransactions: true });
      }
    } finally {
      clock.restore();
    }
  });

  it('rejects anonymous and unrelated users', async () => {
    for (const user of [undefined, randomUser]) {
      const result = await graphqlQueryV2(query, { slug: contributor.slug }, user);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.match(/permission|logged in/i);
    }
  });

  for (const [name, getUser] of [
    ['admin', () => admin],
    ['accountant', () => accountant],
  ] as const) {
    it(`returns the receipts to an ${name}`, async () => {
      const result = await graphqlQueryV2(query, { slug: contributor.slug }, getUser());
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const receipts = result.data.account.paymentReceipts;
      expect(receipts).to.have.length(1);
      expect(receipts[0]).to.deep.include({ year: 2020, month: 3, totalTransactions: 2 });
      expect(receipts[0].host.slug).to.equal(host.slug);
      expect(receipts[0].fromAccount.slug).to.equal(contributor.slug);
    });
  }

  describe('scopes', () => {
    const getHostSlugs = result => {
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      return result.data.account.paymentReceipts.map(receipt => receipt.host.slug);
    };

    for (const [name, queryWithScopes] of [
      [
        'OAuth token',
        async (slug: string, scope: OAuthScopes[]) =>
          oAuthGraphqlQueryV2(query, { slug }, await fakeUserToken({ user: admin, scope })),
      ],
      [
        'personal token',
        async (slug: string, scope: OAuthScopes[]) =>
          personalTokenGraphqlQueryV2(query, { slug }, await fakePersonalToken({ user: admin, scope })),
      ],
    ] as const) {
      describe(name, () => {
        it('is rejected without the transactions scope', async () => {
          const result = await queryWithScopes(admin.collective.slug, [OAuthScopes.orders, OAuthScopes.incognito]);
          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.match(/permission/i);
        });

        it('leaves incognito contributions out without the incognito scope', async () => {
          const result = await queryWithScopes(admin.collective.slug, [OAuthScopes.transactions]);
          expect(getHostSlugs(result)).to.deep.equal([host.slug]);
          const incognitoResult = await queryWithScopes(incognitoProfile.slug, [OAuthScopes.transactions]);
          expect(getHostSlugs(incognitoResult)).to.deep.equal([]);
        });

        it('includes incognito contributions with the incognito scope', async () => {
          const scopes = [OAuthScopes.transactions, OAuthScopes.incognito];
          const result = await queryWithScopes(admin.collective.slug, scopes);
          expect(getHostSlugs(result)).to.have.members([host.slug, incognitoHost.slug]);
        });
      });
    }

    it('leaves incognito contributions out for an accountant of the profile', async () => {
      const result = await graphqlQueryV2(query, { slug: admin.collective.slug }, accountant);
      expect(getHostSlugs(result)).to.deep.equal([host.slug]);
    });

    it('includes incognito contributions for a session', async () => {
      const result = await graphqlQueryV2(query, { slug: admin.collective.slug }, admin);
      expect(getHostSlugs(result)).to.have.members([host.slug, incognitoHost.slug]);
    });
  });
});
