/* eslint-disable camelcase */
import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox } from 'sinon';

import cache from '../../../../../server/lib/cache';
import * as GoCardlessClient from '../../../../../server/lib/gocardless/client';
import { graphqlQueryV2 } from '../../../../utils';

const institutionsQuery = gql`
  query OffPlatformTransactionsInstitutions {
    offPlatformTransactionsInstitutions(country: "GB", provider: GOCARDLESS) {
      id
      maxAccessValidForDays
      transactionTotalDays
    }
  }
`;

const institution = {
  name: 'Some bank',
  bic: 'SOMEGB22',
  logo: 'https://example.com/logo.png',
  countries: ['GB'],
};

describe('server/graphql/v2/query/OffPlatformTransactionsInstitutionsQuery', () => {
  const sandbox = createSandbox();

  beforeEach(async () => {
    await cache.delete('gocardless:institutions:GB');
  });

  afterEach(async () => {
    sandbox.restore();
    await cache.delete('gocardless:institutions:GB');
  });

  it('uses the same defaults as the link creation when GoCardless omits the number of days', async () => {
    sandbox.stub(GoCardlessClient, 'getOrRefreshGoCardlessToken').resolves();
    sandbox.stub(GoCardlessClient, 'getGoCardlessClient').returns({
      institution: {
        getInstitutions: sandbox.stub().resolves([
          { ...institution, id: 'COMPLETE', max_access_valid_for_days: '90', transaction_total_days: '730' },
          { ...institution, id: 'WITHOUT_DAYS' },
        ]),
      },
    } as unknown as ReturnType<typeof GoCardlessClient.getGoCardlessClient>);

    const result = await graphqlQueryV2(institutionsQuery);

    expect(result.errors).to.not.exist;
    expect(result.data.offPlatformTransactionsInstitutions).to.deep.equal([
      { id: 'COMPLETE', maxAccessValidForDays: 90, transactionTotalDays: 730 },
      { id: 'WITHOUT_DAYS', maxAccessValidForDays: 180, transactionTotalDays: 90 },
    ]);
  });
});
