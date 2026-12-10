import { expect } from 'chai';
import gql from 'fake-tag';

import { Collective } from '../../../../../server/models';
import { fakeCollective, fakeHost } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const paypalPlanQuery = gql`
  query PaypalPlan($account: AccountReferenceInput!, $amount: AmountInput!, $frequency: ContributionFrequency!) {
    paypalPlan(account: $account, amount: $amount, frequency: $frequency) {
      id
    }
  }
`;

describe('server/graphql/v2/query/PaypalPlanQuery', () => {
  before(resetTestDB);

  const queryForCollective = (collective, amount: Record<string, unknown> = { valueInCents: 1000, currency: 'USD' }) =>
    graphqlQueryV2(paypalPlanQuery, {
      account: { legacyId: collective.id },
      amount,
      frequency: 'MONTHLY',
    });

  it('returns a validation error if the account has no host', async () => {
    const collective = await fakeCollective({ HostCollectiveId: null, isActive: false, currency: 'USD' });
    const result = await queryForCollective(collective);
    expect(result.errors).to.exist;
    expect(result.errors![0].message).to.eq(
      'This account does not have an active fiscal host and cannot accept PayPal contributions',
    );
  });

  it('returns a validation error if the account is not approved by its host', async () => {
    const host = await fakeHost({ currency: 'USD' });
    const collective = await fakeCollective({
      HostCollectiveId: host.id,
      isActive: false,
      approvedAt: null,
      currency: 'USD',
    });
    const result = await queryForCollective(collective);
    expect(result.errors).to.exist;
    expect(result.errors![0].message).to.eq(
      'This account does not have an active fiscal host and cannot accept PayPal contributions',
    );
  });

  describe('amount validation', () => {
    let collective: Collective;
    before(async () => {
      const host = await fakeHost({ currency: 'USD' });
      collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
    });

    it('returns a validation error if the amount has no value', async () => {
      const result = await queryForCollective(collective, { valueInCents: null, currency: 'USD' });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq(
        'You must either set a `value` or a `valueInCents` when submitting an AmountInput',
      );
      expect(result.errors![0].extensions.code).to.eq('ValidationFailed');
    });

    it('returns a validation error if the amount is zero', async () => {
      const result = await queryForCollective(collective, { valueInCents: 0, currency: 'USD' });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq(
        'The amount of a PayPal recurring contribution must be greater than zero',
      );
      expect(result.errors![0].extensions.code).to.eq('ValidationFailed');
    });
  });
});
