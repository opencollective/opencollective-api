import { expect } from 'chai';
import gql from 'fake-tag';

import {
  fakeActiveHost,
  fakeCollective,
  fakeProject,
  fakeUser,
  fakeVendor,
  randStr,
} from '../../../../../test-helpers/fake-data';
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

    const search = async (visibleTo, user = null, searchTerm = term) => {
      const result = await graphqlQueryV2(
        accountsQuery,
        {
          searchTerm,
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

    it('only keeps unrestricted vendors for an empty list', async () => {
      expect(await search([])).to.deep.equal([openVendor.slug]);
    });

    it('shows vendors restricted to the parent of the requested account', async () => {
      const project = await fakeProject({ ParentCollectiveId: collectiveA.id, HostCollectiveId: host.id });
      expect(await search([project])).to.deep.equal([restrictedVendor.slug, openVendor.slug].sort());
    });

    it('applies the filter to a search by public id', async () => {
      expect(await search([collectiveB], null, restrictedVendor.publicId)).to.not.include(restrictedVendor.slug);
      expect(await search([collectiveA], null, restrictedVendor.publicId)).to.deep.equal([restrictedVendor.slug]);
    });

    it('works together with the country filter (joined parent collective)', async () => {
      const result = await graphqlQueryV2(
        gql`
          query AccountsByCountry($host: AccountReferenceInput, $visibleTo: [AccountReferenceInput]) {
            accounts(type: [VENDOR], country: [FR], includeVendorsForHost: $host, vendorVisibleToAccounts: $visibleTo) {
              totalCount
            }
          }
        `,
        { host: { legacyId: host.id }, visibleTo: [{ legacyId: collectiveB.id }] },
      );
      expect(result.errors).to.not.exist;
    });

    it('bypasses the filter for host admins', async () => {
      expect(await search([collectiveB], hostAdmin)).to.deep.equal([restrictedVendor.slug, openVendor.slug].sort());
    });
  });
});
