import { expect } from 'chai';
import gqlV1 from 'fake-tag';
import { describe, it } from 'mocha';

import * as store from '../../../stores';
import * as utils from '../../../utils';

describe('server/graphql/v1/zero-decimal-currencies', () => {
  let collectiveId: number;

  before(async () => {
    await utils.resetTestDB();
    // Given a host
    const { hostCollective } = await store.newHost('JapaneseHost', 'JPY', 5);
    // Given a collective
    const { collective } = await store.newCollectiveInHost('JapaneseCollective', 'JPY', hostCollective, null, {
      isActive: true,
    });
    collectiveId = collective.id;
    // And given the host has a stripe account
    await store.stripeConnectedAccount(hostCollective.id);

    const { user } = await store.newUser('Sudharaka');
    const donation = {
      remoteUser: user,
      collective,
      currency: 'JPY',
      amount: 10000,
      ppFee: 35,
      appFee: 25,
      createdAt: new Date(2018, 1, 1, 0, 0),
    };
    await store.stripeOneTimeDonation(donation);
  });

  describe('zero decimal currencies for stripe', () => {
    it('expense submission with zero decimal currencies', async () => {
      const transactionsQuery = gqlV1 /* GraphQL */ `
        query CollectiveTransactions($collectiveId: Int) {
          Collective(id: $collectiveId) {
            members(role: "BACKER") {
              transactions {
                amount
                netAmountInCollectiveCurrency(fetchHostFee: true)
                hostFeeInHostCurrency(fetchHostFee: true)
                platformFeeInHostCurrency
                paymentProcessorFeeInHostCurrency
                taxAmount
              }
            }
          }
        }
      `;
      const result = await utils.graphqlQuery(transactionsQuery, {
        collectiveId,
      });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      // The contribution credit, reached through the contributor's membership
      const transactions = result.data.Collective.members.flatMap(member => member.transactions);
      expect(transactions).to.have.length(1);
      const amount = transactions[0].amount;
      const platformFeeInHostCurrency = transactions[0].platformFeeInHostCurrency;
      const paymentProcessorFeeInHostCurrency = transactions[0].paymentProcessorFeeInHostCurrency;
      const hostFeeInHostCurrency = transactions[0].hostFeeInHostCurrency;
      const netAmountInCollectiveCurrency = transactions[0].netAmountInCollectiveCurrency;

      expect(amount).to.equal(10000);
      expect(platformFeeInHostCurrency).to.equal(-25 * 100);
      expect(paymentProcessorFeeInHostCurrency).to.equal(-35 * 100);
      expect(hostFeeInHostCurrency).to.equal(-(10000 * 5) / 100); // Resolver is clever enough to retrieve the HOST_FEE transaction
      expect(netAmountInCollectiveCurrency).to.equal(
        amount + (platformFeeInHostCurrency + paymentProcessorFeeInHostCurrency + hostFeeInHostCurrency),
      );
    });
  });
});
