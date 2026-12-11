import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { describe, it } from 'mocha';
import sinon from 'sinon';

import PlatformConstants from '../../../../../../server/constants/platform';
import { Collective, sequelize, User } from '../../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeOrganization,
  fakePersonalToken,
  fakeUser,
  fakeUserToken,
  fakeVendor,
} from '../../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../../utils';

const filteredQuery = gql`
  query AccountsFiltered(
    $searchTerm: String
    $host: [AccountReferenceInput]
    $parent: [AccountReferenceInput]
    $isHost: Boolean
    $tag: [String]
    $country: [CountryISO]
    $onlyOpenToApplications: Boolean
    $includeVendorsForHost: AccountReferenceInput
  ) {
    accounts(
      searchTerm: $searchTerm
      host: $host
      parent: $parent
      isHost: $isHost
      tag: $tag
      country: $country
      onlyOpenToApplications: $onlyOpenToApplications
      includeVendorsForHost: $includeVendorsForHost
    ) {
      nodes {
        legacyId
      }
    }
  }
`;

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
  let searcher: User, target: User, incognitoUser: User, privateUser: User;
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
      expect(ids(result)).to.deep.eq([target.collective!.id]);
      expect(result.data.accounts.totalCount).to.eq(1);
    });

    it('does not match a partial email', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: `exact-${uniq}@example` }, searcher);
      expect(ids(result)).to.not.include(target.collective!.id);
    });

    it('does not match when logged out', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: targetEmail });
      expect(ids(result)).to.not.include(target.collective!.id);
    });

    it('does not return incognito or private users', async () => {
      for (const user of [incognitoUser, privateUser]) {
        const result = await graphqlQueryV2(query, { searchTerm: user.email }, searcher);
        expect(ids(result)).to.deep.eq([]);
      }
    });

    it('is not used when types exclude INDIVIDUAL', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: targetEmail, type: ['ORGANIZATION'] }, searcher);
      expect(ids(result)).to.not.include(target.collective!.id);
    });

    it('is not used with an OAuth token', async () => {
      const userToken = await fakeUserToken({ user: searcher });
      const result = await graphqlQueryV2(query, { searchTerm: targetEmail }, searcher, null, {}, userToken);
      expect(result.errors).to.not.exist;
      expect(ids(result)).to.not.include(target.collective!.id);
    });

    it('is not used with a personal token', async () => {
      const personalToken = await fakePersonalToken({ user: searcher });
      const result = await graphqlQueryV2(query, { searchTerm: targetEmail }, searcher, null, {}, null, personalToken);
      expect(result.errors).to.not.exist;
      expect(ids(result)).to.not.include(target.collective!.id);
    });

    describe('with other filters', () => {
      let host: Collective;
      before(async () => {
        host = await fakeActiveHost();
      });

      const restricting = () => [
        ['host', { host: [{ slug: host.slug }] }],
        ['parent', { parent: [{ slug: host.slug }] }],
        ['isHost', { isHost: true }],
        ['tag', { tag: ['test'] }],
        ['country', { country: ['FR'] }],
        ['onlyOpenToApplications', { onlyOpenToApplications: true }],
      ];

      for (const name of ['host', 'parent', 'isHost', 'tag', 'country', 'onlyOpenToApplications']) {
        it(`is not used when ${name} is set`, async () => {
          const filters = Object.fromEntries(restricting())[name];
          const result = await graphqlQueryV2(filteredQuery, { searchTerm: targetEmail, ...filters }, searcher);
          expect(result.errors).to.not.exist;
          expect(ids(result)).to.not.include(target.collective!.id);
        });
      }

      it('is still used with includeVendorsForHost', async () => {
        const variables = { searchTerm: targetEmail, includeVendorsForHost: { slug: host.slug } };
        const result = await graphqlQueryV2(filteredQuery, variables, searcher);
        expect(result.errors).to.not.exist;
        expect(ids(result)).to.eql([target.collective!.id]);
      });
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

  describe('vendors', () => {
    const ALL_TYPES = [
      'BOT',
      'COLLECTIVE',
      'EVENT',
      'FUND',
      'INDIVIDUAL',
      'ORGANIZATION',
      'PLATFORM',
      'PROJECT',
      'VENDOR',
    ];
    const vendorName = `Vendoruniq${uniq}`;
    let rootUser, vendors;

    before(async () => {
      rootUser = await fakeUser({ data: { isRoot: true } });
      const platform = await fakeOrganization({ id: PlatformConstants.PlatformCollectiveId, name: 'Platform' });
      await platform.addUserWithRole(rootUser, 'ADMIN');
      const hosts = [await fakeActiveHost(), await fakeActiveHost()];
      vendors = await Promise.all(
        hosts.map((host, index) => fakeVendor({ ParentCollectiveId: host.id, name: `${vendorName} ${index}` })),
      );
    });

    it('are left out when no type is given', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: vendorName }, rootUser);
      expect(result.errors).to.not.exist;
      expect(ids(result)).to.be.empty;
    });

    // What the collective picker of the root actions sends to search accounts of any type, vendors included
    it('of every host are returned when every type is listed', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: vendorName, type: ALL_TYPES }, rootUser);
      expect(result.errors).to.not.exist;
      expect(ids(result)).to.have.members(vendors.map(vendor => vendor.id));
    });
  });

  describe('totalCount', () => {
    const isCountQuery = (sql: unknown) => typeof sql === 'string' && sql.includes('SELECT COUNT(*)::int AS total');
    const keyword = `Countuniq${uniq}`;
    const nodesOnlyQuery = gql`
      query AccountsWithoutTotalCount($searchTerm: String) {
        accounts(searchTerm: $searchTerm) {
          nodes {
            legacyId
          }
        }
      }
    `;
    let collectives, querySpy: sinon.SinonSpy;

    before(async () => {
      collectives = await Promise.all(
        [1, 2, 3].map(() => fakeCollective({ description: `A common keyword: ${keyword}` })),
      );
    });

    beforeEach(() => {
      querySpy = sinon.spy(sequelize, 'query');
    });

    afterEach(() => {
      querySpy.restore();
    });

    it('is not counted when the field is not requested', async () => {
      const result = await graphqlQueryV2(nodesOnlyQuery, { searchTerm: keyword }, null);
      expect(result.errors).to.not.exist;
      expect(ids(result)).to.have.members(collectives.map(c => c.id));
      expect(querySpy.getCalls().filter(call => isCountQuery(call.args[0]))).to.be.empty;
    });

    it('is counted once when requested', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: keyword }, null);
      expect(result.errors).to.not.exist;
      expect(ids(result)).to.have.members(collectives.map(c => c.id));
      expect(result.data.accounts.totalCount).to.equal(3);
      expect(querySpy.getCalls().filter(call => isCountQuery(call.args[0]))).to.have.length(1);
    });

    it('is 1 for a search by public id', async () => {
      const result = await graphqlQueryV2(query, { searchTerm: collectives[0].publicId }, null);
      expect(result.errors).to.not.exist;
      expect(ids(result)).to.eql([collectives[0].id]);
      expect(result.data.accounts.totalCount).to.equal(1);
    });
  });
});
