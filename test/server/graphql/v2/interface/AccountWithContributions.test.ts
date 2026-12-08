import { expect } from 'chai';
import gql from 'fake-tag';

import { fakeCollective } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

describe('server/graphql/v2/interface/AccountWithContributions', () => {
  before(resetTestDB);

  it('cannot start the resume contributions process when signed out', async () => {
    const collective = await fakeCollective();
    const query = gql`
      query CanStartResume($slug: String!) {
        account(slug: $slug) {
          ... on AccountWithContributions {
            canStartResumeContributionsProcess
          }
        }
      }
    `;

    const result = await graphqlQueryV2(query, { slug: collective.slug });
    expect(result.errors).to.not.exist;
    expect(result.data.account.canStartResumeContributionsProcess).to.be.false;
  });
});
