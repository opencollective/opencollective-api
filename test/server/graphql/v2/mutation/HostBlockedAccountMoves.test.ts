import { expect } from 'chai';
import gql from 'fake-tag';

import PlatformConstants from '../../../../../server/constants/platform';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import { blockAccount } from '../../../../../server/lib/moderation/blocked-accounts';
import { TwoFactorAuthenticationHeader } from '../../../../../server/lib/two-factor-authentication/lib';
import {
  fakeActiveHost,
  fakeCollective,
  fakeExpense,
  fakeOrder,
  fakeOrganization,
  fakeUser,
  randStr,
} from '../../../../test-helpers/fake-data';
import { generateValid2FAHeader, graphqlQueryV2, resetTestDB } from '../../../../utils';

const moveOrdersMutation = gql`
  mutation MoveOrders($orders: [OrderReferenceInput!]!, $fromAccount: AccountReferenceInput, $makeIncognito: Boolean) {
    moveOrders(orders: $orders, fromAccount: $fromAccount, makeIncognito: $makeIncognito) {
      id
    }
  }
`;

const moveExpensesMutation = gql`
  mutation MoveExpenses($expenses: [ExpenseReferenceInput!]!, $destinationAccount: AccountReferenceInput!) {
    moveExpenses(expenses: $expenses, destinationAccount: $destinationAccount) {
      id
    }
  }
`;

describe('server/graphql/v2/mutation/FiscalHostBlockedAccount, moves', () => {
  let rootUser, host, hostAdmin, collective;

  beforeEach(async () => {
    await resetTestDB();
    const platform = await fakeOrganization({ id: PlatformConstants.PlatformCollectiveId, slug: randStr('platform-') });
    rootUser = await fakeUser({ data: { isRoot: true } }, {}, { enable2FA: true });
    await platform.addUserWithRole(rootUser, 'ADMIN');
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    collective = await fakeCollective({ HostCollectiveId: host.id });
  });

  const asRoot = (mutation, variables) =>
    graphqlQueryV2(mutation, variables, rootUser, undefined, {
      [TwoFactorAuthenticationHeader]: generateValid2FAHeader(rootUser) as string,
    });

  describe('moving contributions', () => {
    let order, blocked;

    beforeEach(async () => {
      order = await fakeOrder({ CollectiveId: collective.id }, { withTransactions: true });
      blocked = await fakeUser();
    });

    const move = (variables = {}) =>
      asRoot(moveOrdersMutation, {
        orders: [{ id: idEncode(order.id, IDENTIFIER_TYPES.ORDER) }],
        fromAccount: { legacyId: blocked.CollectiveId },
        ...variables,
      });

    const assertRefused = async result => {
      expect(result.errors?.[0]?.message).to.eq('This account is blocked by the fiscal host');
      const { FromCollectiveId } = order;
      expect((await order.reload()).FromCollectiveId).to.eq(FromCollectiveId);
    };

    it('refuses to assign them to a blocked account', async () => {
      await blockAccount(host, blocked.collective, 'Fraud', hostAdmin);
      await assertRefused(await move());
    });

    it('refuses to assign them to the incognito profile of a blocked account', async () => {
      await blockAccount(host, blocked.collective, 'Fraud', hostAdmin);
      await assertRefused(await move({ makeIncognito: true }));
    });

    it('allows it when another host blocked the account', async () => {
      const otherAdmin = await fakeUser();
      await blockAccount(await fakeActiveHost({ admin: otherAdmin }), blocked.collective, 'Fraud', otherAdmin);

      const result = await move();
      expect(result.errors).to.not.exist;
    });
  });

  describe('moving expenses', () => {
    it('refuses to assign them to a blocked account', async () => {
      const organization = await fakeOrganization({ HostCollectiveId: host.id, isActive: true });
      const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
      await blockAccount(host, organization, 'Fraud', hostAdmin);

      const result = await asRoot(moveExpensesMutation, {
        expenses: [{ id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) }],
        destinationAccount: { legacyId: organization.id },
      });
      expect(result.errors?.[0]?.message).to.eq('This account is blocked by the fiscal host');
      expect((await expense.reload()).CollectiveId).to.eq(collective.id);
    });

    it('still moves the expenses of a blocked payee', async () => {
      const payee = await fakeUser();
      const expense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: payee.CollectiveId,
        status: 'PENDING',
      });
      await blockAccount(host, payee.collective, 'Fraud', hostAdmin);

      const result = await asRoot(moveExpensesMutation, {
        expenses: [{ id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) }],
        destinationAccount: { legacyId: (await fakeCollective({ HostCollectiveId: host.id })).id },
      });
      expect(result.errors).to.not.exist;
    });
  });
});
