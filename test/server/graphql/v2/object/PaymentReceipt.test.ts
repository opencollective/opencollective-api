import { expect } from 'chai';
import gql from 'fake-tag';
import { useFakeTimers } from 'sinon';

import { roles } from '../../../../../server/constants';
import { CollectiveType } from '../../../../../server/constants/collectives';
import OrderStatuses from '../../../../../server/constants/order-status';
import { fakeCollective, fakeHost, fakeOrder, fakeUser } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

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
  let admin, accountant, randomUser, contributor, host;

  before(async () => {
    await resetTestDB();
    admin = await fakeUser();
    accountant = await fakeUser();
    randomUser = await fakeUser();
    contributor = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin });
    await contributor.addUserWithRole(accountant, roles.ACCOUNTANT);
    host = await fakeHost();
    const collective = await fakeCollective({ HostCollectiveId: host.id });
    const clock = useFakeTimers({ toFake: ['Date'], now: new Date('2020-03-10T12:00:00Z').getTime() });
    try {
      for (let i = 0; i < 2; i++) {
        await fakeOrder(
          { FromCollectiveId: contributor.id, CollectiveId: collective.id, status: OrderStatuses.PAID },
          { withTransactions: true },
        );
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
});
