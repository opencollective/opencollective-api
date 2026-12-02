import { expect } from 'chai';
import gql from 'fake-tag';

import { fakeActiveHost, fakeCollective, fakeUser, fakeVendor, randStr } from '../../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../../utils';

const accountsQuery = gql`
  query Accounts($searchTerm: String, $host: AccountReferenceInput, $visibleTo: [AccountReferenceInput]) {
    accounts(
      searchTerm: $searchTerm
      type: [VENDOR]
      includeVendorsForHost: $host
      vendorVisibleToAccounts: $visibleTo
    ) {
      nodes {
        slug
      }
    }
  }
`;

describe('server/graphql/v2/query/collection/AccountsCollectionQuery', () => {
  describe('vendorVisibleToAccounts', () => {
    let host, hostAdmin, collectiveA, collectiveB, restrictedVendor, openVendor, term: string;

    before(async () => {
      await resetTestDB();
      hostAdmin = await fakeUser();
      host = await fakeActiveHost({ admin: hostAdmin });
      collectiveA = await fakeCollective({ HostCollectiveId: host.id });
      collectiveB = await fakeCollective({ HostCollectiveId: host.id });
      term = randStr();
      restrictedVendor = await fakeVendor({
        ParentCollectiveId: host.id,
        name: `${term}-restricted`,
        data: { canBeUsedWithAccountIds: [collectiveA.id] },
      });
      openVendor = await fakeVendor({ ParentCollectiveId: host.id, name: `${term}-open` });
    });

    const search = async (visibleTo, user = null) => {
      const result = await graphqlQueryV2(
        accountsQuery,
        {
          searchTerm: term,
          host: { legacyId: host.id },
          visibleTo: visibleTo.map(c => ({ legacyId: c.id })),
        },
        user,
      );
      result.errors && console.error(result.errors);
      return result.data.accounts.nodes.map(n => n.slug).sort();
    };

    it('hides vendors restricted to other accounts, keeps unrestricted ones', async () => {
      expect(await search([collectiveB])).to.deep.equal([openVendor.slug]);
    });

    it('shows vendors restricted to the requested account', async () => {
      expect(await search([collectiveA])).to.deep.equal([restrictedVendor.slug, openVendor.slug].sort());
    });

    it('bypasses the filter for host admins', async () => {
      expect(await search([collectiveB], hostAdmin)).to.deep.equal([restrictedVendor.slug, openVendor.slug].sort());
    });
  });
});
