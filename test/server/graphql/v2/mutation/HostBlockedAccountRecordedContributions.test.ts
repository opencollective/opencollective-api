import { expect } from 'chai';
import gql from 'fake-tag';

import ActivityTypes from '../../../../../server/constants/activities';
import { blockAccount } from '../../../../../server/lib/moderation/blocked-accounts';
import models from '../../../../../server/models';
import { fakeActiveHost, fakeCollective, fakeOrganization, fakeUser } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const addFundsMutation = gql`
  mutation AddFunds($fromAccount: AccountReferenceInput!, $account: AccountReferenceInput!) {
    addFunds(
      fromAccount: $fromAccount
      account: $account
      amount: { valueInCents: 5000, currency: USD }
      description: "Cheque"
      hostFeePercent: 0
    ) {
      legacyId
    }
  }
`;

const createPendingOrderMutation = gql`
  mutation CreatePendingOrder($fromAccount: AccountReferenceInput!, $account: AccountReferenceInput!) {
    createPendingOrder(
      order: { fromAccount: $fromAccount, toAccount: $account, amount: { valueInCents: 5000, currency: USD } }
    ) {
      legacyId
    }
  }
`;

describe('server/graphql/v2/mutation/FiscalHostBlockedAccount, contributions recorded by the host', () => {
  let host, hostAdmin, collective, contributor;

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({
      admin: hostAdmin,
      currency: 'USD',
      plan: 'start-plan-2021',
      data: { isTrustedHost: true },
    });
    collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
    contributor = await fakeOrganization();
  });

  const findActivities = () =>
    models.Activity.findAll({ where: { type: ActivityTypes.FISCAL_HOST_BLOCKED_CONTRIBUTION_RECORDED } });

  for (const [name, mutation, field] of [
    ['added funds', addFundsMutation, 'addFunds'],
    ['pending contributions', createPendingOrderMutation, 'createPendingOrder'],
  ]) {
    describe(name, () => {
      const record = async () => {
        const result = await graphqlQueryV2(
          mutation,
          { fromAccount: { legacyId: contributor.id }, account: { legacyId: collective.id } },
          hostAdmin,
        );
        expect(result.errors?.[0]?.message).to.not.exist;
        return result.data[field].legacyId;
      };

      it('are allowed from a blocked account, and noted in its history for the host', async () => {
        await blockAccount(host, contributor, 'Fraud', hostAdmin);
        const orderId = await record();

        const activities = await findActivities();
        expect(activities).to.have.length(1);
        expect(activities[0]).to.include({
          OrderId: orderId,
          CollectiveId: host.id,
          HostCollectiveId: host.id,
          FromCollectiveId: contributor.id,
          UserId: hostAdmin.id,
        });
        expect(activities[0].data.notify).to.be.false;
      });

      it('are not noted when the account is not blocked', async () => {
        await record();
        expect(await findActivities()).to.be.empty;
      });
    });
  }
});
