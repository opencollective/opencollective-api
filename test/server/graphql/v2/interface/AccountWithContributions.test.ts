import { expect } from 'chai';
import gql from 'fake-tag';

import models from '../../../../../server/models';
import { fakeCollective, fakeProject } from '../../../../test-helpers/fake-data';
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

  it('has not started the resume contributions process when the parent was deleted', async () => {
    const parent = await fakeCollective();
    const project = await fakeProject({ ParentCollectiveId: parent.id });
    await models.Collective.destroy({ where: { id: parent.id }, hooks: false });
    const query = gql`
      query HasResumeStarted($slug: String!) {
        account(slug: $slug) {
          ... on AccountWithContributions {
            hasResumeContributionsProcessStarted
          }
        }
      }
    `;

    const result = await graphqlQueryV2(query, { slug: project.slug });
    expect(result.errors).to.not.exist;
    expect(result.data.account.hasResumeContributionsProcessStarted).to.be.false;
  });
});
