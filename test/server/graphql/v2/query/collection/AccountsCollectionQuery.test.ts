import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { describe, it } from 'mocha';

import { fakeUser } from '../../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../../utils';

const query = gql`
  query Accounts($searchTerm: String, $type: [AccountType]) {
    accounts(searchTerm: $searchTerm, type: $type) {
      totalCount
      nodes {
        legacyId
      }
    }
  }
`;

describe('server/graphql/v2/query/collection/AccountsCollectionQuery', () => {
  let searcher, target, incognitoUser, privateUser;
  const uniq = `${Date.now()}`;
  const targetEmail = `exact-${uniq}@example.com`;
  const ids = result => result.data.accounts.nodes.map(n => n.legacyId);

  before(async () => {
    await resetTestDB();
    searcher = await fakeUser();
    target = await fakeUser({ email: targetEmail });
    incognitoUser = await fakeUser({ email: `incog-${uniq}@example.com` }, { isIncognito: true });
    privateUser = await fakeUser({ email: `private-${uniq}@example.com` }, { isPrivate: true });
  });

  describe('exact email search', () => {
    it('finds a user by exact email, ignoring case and spaces', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: `  ${targetEmail.toUpperCase()} ` }, searcher);
      expect(result.errors).to.not.exist;
      expect(ids(result)).to.deep.eq([target.collective.id]);
      expect(result.data.accounts.totalCount).to.eq(1);
    });

    it('does not match a partial email', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: `exact-${uniq}@example` }, searcher);
      expect(ids(result)).to.not.include(target.collective.id);
    });

    it('does not match when logged out', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: targetEmail });
      expect(ids(result)).to.not.include(target.collective.id);
    });

    it('does not return incognito or private users', async () => {
      for (const user of [incognitoUser, privateUser]) {
        const result = await graphqlQueryV2(query, { searchTerm: user.email }, searcher);
        expect(ids(result)).to.deep.eq([]);
      }
    });

    it('is not used when types exclude INDIVIDUAL', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: targetEmail, type: ['ORGANIZATION'] }, searcher);
      expect(ids(result)).to.not.include(target.collective.id);
    });

    it('is rate limited per user', async () => {
      const limited = await fakeUser();
      const original = config.limits.search.email.perHourPerUser;
      config.limits.search.email.perHourPerUser = 1;
      try {
        const first = await graphqlQueryV2(query, { searchTerm: targetEmail }, limited);
        expect(first.errors).to.not.exist;
        const second = await graphqlQueryV2(query, { searchTerm: targetEmail }, limited);
        expect(second.errors).to.exist;
      } finally {
        config.limits.search.email.perHourPerUser = original;
      }
    });
  });
});
