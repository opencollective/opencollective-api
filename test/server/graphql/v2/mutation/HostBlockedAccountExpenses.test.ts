import { expect } from 'chai';
import gql from 'fake-tag';

import OAuthScopes from '../../../../../server/constants/oauth-scopes';
import OrderStatuses from '../../../../../server/constants/order-status';
import MemberRoles from '../../../../../server/constants/roles';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import { blockAccount, isBlockedByHost } from '../../../../../server/lib/moderation/blocked-accounts';
import models, { sequelize } from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeEvent,
  fakeExpense,
  fakeIncognitoProfile,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakeTier,
  fakeUser,
  fakeUserToken,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, oAuthGraphqlQueryV2, resetTestDB } from '../../../../utils';

const REFUSAL = 'This fiscal host cannot accept this transaction';
const PAYEE_REFUSAL = 'This account cannot be used for payouts';

const editExpenseMutation = gql`
  mutation EditExpense($expense: ExpenseUpdateInput!, $draftKey: String, $isDraftEdit: Boolean) {
    editExpense(expense: $expense, draftKey: $draftKey, isDraftEdit: $isDraftEdit) {
      id
    }
  }
`;

const inviteMutation = gql`
  mutation Invite($expense: ExpenseInviteDraftInput!, $account: AccountReferenceInput!) {
    draftExpenseAndInviteUser(expense: $expense, account: $account) {
      id
    }
  }
`;

const confirmOrderMutation = gql`
  mutation ConfirmOrder($order: OrderReferenceInput!) {
    confirmOrder(order: $order) {
      order {
        id
      }
    }
  }
`;

const createOrderMutation = gql`
  mutation CreateOrder($order: OrderCreateInput!) {
    createOrder(order: $order) {
      order {
        id
      }
    }
  }
`;

const updateOrderMutation = gql`
  mutation UpdateOrder($order: OrderReferenceInput!, $amount: AmountInput) {
    updateOrder(order: $order, amount: $amount) {
      id
    }
  }
`;

const cancelOrderMutation = gql`
  mutation CancelOrder($order: OrderReferenceInput!) {
    cancelOrder(order: $order) {
      status
    }
  }
`;

const hostBlocksQuery = gql`
  query HostBlocks($slug: String!, $host: AccountReferenceInput!) {
    account(slug: $slug) {
      hostBlocks(host: $host) {
        reason
        sourceAccount {
          legacyId
        }
      }
    }
  }
`;

const orderHostBlocksQuery = gql`
  query OrderHostBlocks($order: OrderReferenceInput!, $host: AccountReferenceInput!) {
    order(order: $order) {
      fromAccount {
        hostBlocks(host: $host) {
          reason
        }
      }
    }
  }
`;

const communityActivitiesQuery = gql`
  query CommunityActivities($slug: String!, $host: AccountReferenceInput!) {
    account(slug: $slug) {
      communityStats(host: $host) {
        activities {
          nodes {
            type
            data
          }
        }
      }
    }
  }
`;

const activitiesQuery = gql`
  query Activities($account: [AccountReferenceInput!]!) {
    activities(account: $account) {
      nodes {
        type
      }
    }
  }
`;

const unblockMutation = gql`
  mutation Unblock($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
    unblockAccountForHost(host: $host, account: $account) {
      notResumedPaypalSubscriptionsCount
      notResumedVirtualCardsCount
    }
  }
`;

const securityChecksQuery = gql`
  query SecurityChecks($expense: ExpenseReferenceInput!) {
    expense(expense: $expense) {
      securityChecks {
        level
        message
      }
    }
  }
`;

describe('server/graphql/v2/mutation/FiscalHostBlockedAccount, expenses and orders', () => {
  let host, hostAdmin, collective, collectiveAdmin, user;

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    collectiveAdmin = await fakeUser();
    collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
    user = await fakeUser();
  });

  const block = (account = user.collective) => blockAccount(host, account, 'Fraud', hostAdmin);
  const expenseId = expense => idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE);
  const userExpense = (values = {}) =>
    fakeExpense({
      CollectiveId: collective.id,
      FromCollectiveId: user.CollectiveId,
      UserId: user.id,
      status: 'PENDING',
      type: 'INVOICE',
      ...values,
    });

  describe('editing an expense', () => {
    const edit = (expense, remoteUser) =>
      graphqlQueryV2(editExpenseMutation, { expense: { id: expenseId(expense), description: 'Updated' } }, remoteUser);

    it('is refused to a blocked user', async () => {
      const expense = await userExpense();
      await block();
      const result = await edit(expense, user);
      expect(result.errors[0].message).to.eq(REFUSAL);
      expect((await expense.reload()).description).to.not.eq('Updated');
    });

    it('is refused to others when the payee is blocked', async () => {
      const expense = await userExpense();
      await block();
      const result = await edit(expense, collectiveAdmin);
      expect(result.errors[0].message).to.eq(REFUSAL);
    });

    it('remains possible for the charge of a card that was already used', async () => {
      const expense = await userExpense({ type: 'CHARGE', status: 'PAID' });
      await block();
      const result = await edit(expense, user);
      expect(result.errors?.[0]?.message).to.not.exist;
      expect((await expense.reload()).description).to.eq('Updated');
    });

    it('remains possible for host admins', async () => {
      const expense = await userExpense();
      await block();
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { id: expenseId(expense), tags: ['reviewed'] } },
        hostAdmin,
      );
      expect(result.errors?.[0]?.message).to.not.exist;
      expect((await expense.reload()).tags).to.deep.eq(['reviewed']);
    });

    it('cannot set an incognito profile as the payee', async () => {
      const author = await fakeUser();
      const expense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: author.CollectiveId,
        UserId: author.id,
        status: 'PENDING',
        type: 'INVOICE',
      });
      await block();
      for (const owner of [user, await fakeUser()]) {
        const incognito = await fakeIncognitoProfile(owner);
        const variables = { expense: { id: expenseId(expense), payee: { legacyId: incognito.id } } };
        const result = await graphqlQueryV2(editExpenseMutation, variables, author);
        expect(result.errors?.[0]?.message).to.eq(PAYEE_REFUSAL);
      }
      expect((await expense.reload()).FromCollectiveId).to.eq(author.CollectiveId);
    });
  });

  describe('invites and drafts', () => {
    const invite = (payee, remoteUser) =>
      graphqlQueryV2(
        inviteMutation,
        {
          account: { legacyId: collective.id },
          expense: {
            type: 'INVOICE',
            description: 'Work',
            payee,
            items: [{ description: 'Work', amount: 1000 }],
          },
        },
        remoteUser,
      );

    const draft = () =>
      userExpense({
        status: 'DRAFT',
        UserId: collectiveAdmin.id,
        data: { draftKey: 'draft-key', payee: { id: user.CollectiveId } },
      });

    it('cannot invite the email of a blocked user', async () => {
      await block();
      const result = await invite({ email: user.email.toUpperCase(), name: 'Someone' }, collectiveAdmin);
      expect(result.errors[0].message).to.eq(REFUSAL);
      expect(await models.Expense.count()).to.eq(0);
    });

    it('cannot invite the profile of a blocked user', async () => {
      await block();
      const result = await invite({ legacyId: user.CollectiveId }, collectiveAdmin);
      expect(result.errors[0].message).to.eq(REFUSAL);
      expect(await models.Expense.count()).to.eq(0);
    });

    it('cannot be completed by a blocked user', async () => {
      const expense = await draft();
      await block();
      const result = await graphqlQueryV2(
        editExpenseMutation,
        {
          draftKey: 'draft-key',
          expense: { id: expenseId(expense), description: 'Updated', payee: { legacyId: user.CollectiveId } },
        },
        user,
      );
      expect(result.errors[0].message).to.eq(REFUSAL);
      expect((await expense.reload()).status).to.eq('DRAFT');
    });

    it('cannot be edited when its payee is blocked', async () => {
      const expense = await draft();
      await block();
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { isDraftEdit: true, expense: { id: expenseId(expense), description: 'Updated' } },
        collectiveAdmin,
      );
      expect(result.errors[0].message).to.eq(REFUSAL);
    });

    describe('with an incognito profile as the payee', () => {
      let incognitoProfiles;

      beforeEach(async () => {
        await block();
        incognitoProfiles = [await fakeIncognitoProfile(user), await fakeIncognitoProfile(await fakeUser())];
      });

      it('cannot be created', async () => {
        for (const incognito of incognitoProfiles) {
          for (const payee of [{ legacyId: incognito.id }, { slug: incognito.slug }]) {
            const author = await fakeUser({ data: { limits: { draftExpenses: 'bypass' } } });
            const result = await invite(payee, author);
            expect(result.errors?.[0]?.message).to.eq(PAYEE_REFUSAL);
          }
        }
        expect(await models.Expense.count()).to.eq(0);
      });

      it('cannot be saved or submitted, by host admins or anyone else', async () => {
        for (const author of [hostAdmin, collectiveAdmin]) {
          const expense = await fakeExpense({
            CollectiveId: collective.id,
            FromCollectiveId: author.CollectiveId,
            UserId: author.id,
            status: 'DRAFT',
            type: 'INVOICE',
            data: { draftKey: 'draft-key', payee: { id: author.CollectiveId } },
          });
          const before = (await expense.reload()).toJSON();
          for (const incognito of incognitoProfiles) {
            const input = { id: expenseId(expense), payee: { legacyId: incognito.id } };
            for (const [variables, remoteUser] of [
              [{ expense: input, isDraftEdit: true }, author],
              [{ expense: input }, author],
              [{ expense: input, draftKey: 'draft-key' }, await fakeUser()],
            ]) {
              const result = await graphqlQueryV2(editExpenseMutation, variables, remoteUser);
              expect(result.errors?.[0]?.message).to.eq(PAYEE_REFUSAL);
            }
          }
          expect((await expense.reload()).toJSON()).to.deep.eq(before);
        }
      });
    });
  });

  it('refuses to confirm an order of a blocked user', async () => {
    const order = await fakeOrder({
      CreatedByUserId: user.id,
      FromCollectiveId: user.CollectiveId,
      CollectiveId: collective.id,
      status: OrderStatuses.REQUIRE_CLIENT_CONFIRMATION,
      // `confirmOrder` only finds orders that have a payment method
      PaymentMethodId: (await fakePaymentMethod({ CollectiveId: user.CollectiveId })).id,
    });
    await block();
    const result = await graphqlQueryV2(confirmOrderMutation, { order: { legacyId: order.id } }, user);
    expect(result.errors[0].message).to.eq(REFUSAL);
    expect((await order.reload()).status).to.eq(OrderStatuses.REQUIRE_CLIENT_CONFIRMATION);
  });

  it('lets host admins record a contribution for a blocked account', async () => {
    const organization = await fakeOrganization({ HostCollectiveId: null, admin: hostAdmin.collective });
    const hosted = await fakeCollective({ HostCollectiveId: host.id });
    const freeTier = await fakeTier({
      CollectiveId: hosted.id,
      currency: hosted.currency,
      amount: 0,
      amountType: 'FIXED',
    });
    await models.FiscalHostBlockedAccount.create({
      HostCollectiveId: host.id,
      CollectiveId: organization.id,
      SourceCollectiveId: organization.id,
      CreatedByUserId: hostAdmin.id,
      reason: 'Fraud',
    });
    await hostAdmin.populateRoles();

    const result = await graphqlQueryV2(
      createOrderMutation,
      {
        order: {
          fromAccount: { legacyId: organization.id },
          toAccount: { legacyId: hosted.id },
          amount: { valueInCents: 0, currency: hosted.currency },
          tier: { legacyId: freeTier.id },
          frequency: 'ONETIME',
        },
      },
      hostAdmin,
    );
    expect(result.errors?.[0]?.message).to.not.exist;
  });

  describe('existing recurring contributions', () => {
    const recurringOrder = () =>
      fakeOrder(
        {
          CreatedByUserId: user.id,
          FromCollectiveId: user.CollectiveId,
          CollectiveId: collective.id,
          status: OrderStatuses.ACTIVE,
          totalAmount: 1000,
          interval: 'month',
        },
        { withSubscription: true },
      );

    it('cannot be changed by a blocked user', async () => {
      const order = await recurringOrder();
      await block();
      const result = await graphqlQueryV2(
        updateOrderMutation,
        {
          order: { id: idEncode(order.id, IDENTIFIER_TYPES.ORDER) },
          amount: { valueInCents: 2000, currency: order.currency },
        },
        user,
      );
      expect(result.errors[0].message).to.eq(REFUSAL);
      expect((await order.reload()).totalAmount).to.eq(1000);
    });

    it('can still be cancelled', async () => {
      const order = await recurringOrder();
      await block();
      const result = await graphqlQueryV2(cancelOrderMutation, { order: { legacyId: order.id } }, user);
      expect(result.errors?.[0]?.message).to.not.exist;
      expect(result.data.cancelOrder.status).to.eq(OrderStatuses.CANCELLED);
    });
  });

  describe('Account.hostBlocks', () => {
    const query = (slug, remoteUser) =>
      graphqlQueryV2(hostBlocksQuery, { slug, host: { legacyId: host.id } }, remoteUser);

    it('is only visible to host admins', async () => {
      await block();
      const asHostAdmin = await query(user.collective.slug, hostAdmin);
      expect(asHostAdmin.data.account.hostBlocks).to.deep.eq([
        { reason: 'Fraud', sourceAccount: { legacyId: user.CollectiveId } },
      ]);
      const asUser = await query(user.collective.slug, user);
      expect(asUser.data.account.hostBlocks).to.be.null;
    });

    it('reports the blocks of several accounts at once, including through their parent', async () => {
      const organization = await fakeOrganization();
      const event = await fakeEvent({ ParentCollectiveId: organization.id });
      const other = await fakeUser();
      await block(organization);
      const results = await Promise.all([
        query(event.slug, hostAdmin),
        query(other.collective.slug, hostAdmin),
        query(organization.slug, hostAdmin),
      ]);
      expect(results.map(r => r.data.account.hostBlocks.length)).to.deep.eq([1, 0, 1]);
    });

    it('shows host admins the blocks of the person behind an incognito profile', async () => {
      const incognito = await user.collective.getOrCreateIncognitoProfile();
      await fakeMember({
        CollectiveId: collective.id,
        MemberCollectiveId: incognito.id,
        role: MemberRoles.BACKER,
      });
      await block();

      const asHostAdmin = await query(incognito.slug, hostAdmin);
      expect(asHostAdmin.errors?.[0]?.message).to.not.exist;
      expect(asHostAdmin.data.account.hostBlocks).to.deep.eq([
        { reason: 'Fraud', sourceAccount: { legacyId: user.CollectiveId } },
      ]);

      const asOther = await query(incognito.slug, collectiveAdmin);
      expect(asOther.data.account.hostBlocks).to.be.null;
    });

    it('is null for an incognito profile that has no link to the host', async () => {
      const incognito = await fakeIncognitoProfile(user);
      expect((await query(incognito.slug, hostAdmin)).data.account).to.deep.eq({ hostBlocks: null });
      await block();
      const result = await query(incognito.slug, hostAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account).to.deep.eq({ hostBlocks: null });
      expect((await query(user.collective.slug, hostAdmin)).data.account.hostBlocks).to.have.length(1);
    });

    it('shows the block on the incognito contributions to the host, paid or pending', async () => {
      const incognito = await fakeIncognitoProfile(user);
      const values = { FromCollectiveId: incognito.id, CreatedByUserId: user.id };
      const paid = await fakeOrder({ ...values, CollectiveId: collective.id, status: OrderStatuses.PAID });
      const pending = await fakeOrder({ ...values, CollectiveId: collective.id, status: OrderStatuses.PENDING });
      const elsewhere = await fakeCollective({ HostCollectiveId: (await fakeActiveHost()).id });
      const toOtherHost = await fakeOrder({ ...values, CollectiveId: elsewhere.id, status: OrderStatuses.PAID });
      await block();
      const getBlocks = async order => {
        const variables = { order: { legacyId: order.id }, host: { legacyId: host.id } };
        const result = await graphqlQueryV2(orderHostBlocksQuery, variables, hostAdmin);
        expect(result.errors).to.not.exist;
        return result.data.order.fromAccount.hostBlocks;
      };
      expect(await getBlocks(toOtherHost)).to.be.null;
      expect(await getBlocks(paid)).to.deep.eq([{ reason: 'Fraud' }]);
      expect(await getBlocks(pending)).to.deep.eq([{ reason: 'Fraud' }]);
    });

    it('needs the host scope, and the incognito scope for incognito profiles', async () => {
      const incognito = await fakeIncognitoProfile(user);
      await fakeMember({ CollectiveId: collective.id, MemberCollectiveId: incognito.id, role: MemberRoles.BACKER });
      const unrelatedIncognito = await fakeIncognitoProfile(await fakeUser());
      await block();
      const countBlocks = async (account, scope) => {
        const token = await fakeUserToken({ user: hostAdmin, scope });
        const variables = { slug: account.slug, host: { legacyId: host.id } };
        const result = await oAuthGraphqlQueryV2(hostBlocksQuery, variables, token);
        expect(result.errors).to.not.exist;
        return result.data.account.hostBlocks?.length ?? null;
      };
      const both = [OAuthScopes.host, OAuthScopes.incognito];
      expect(await countBlocks(user.collective, [OAuthScopes.incognito])).to.be.null;
      expect(await countBlocks(user.collective, [OAuthScopes.host])).to.eq(1);
      expect(await countBlocks(incognito, [OAuthScopes.incognito])).to.be.null;
      expect(await countBlocks(incognito, [OAuthScopes.host])).to.be.null;
      expect(await countBlocks(incognito, both)).to.eq(1);
      expect(await countBlocks(unrelatedIncognito, both)).to.be.null;
    });
  });

  describe('activities', () => {
    it('are listed in the account history of the host', async () => {
      // The account must be part of the host community
      await userExpense();
      await models.Activity.create({
        type: 'collective.expense.created' as never,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        UserId: user.id,
      });
      await block();
      await sequelize.query('REFRESH MATERIALIZED VIEW "AdminCommunityActivitySummary"');

      const result = await graphqlQueryV2(
        communityActivitiesQuery,
        { slug: user.collective.slug, host: { legacyId: host.id } },
        hostAdmin,
      );
      expect(result.errors?.[0]?.message).to.not.exist;
      const activity = result.data.account.communityStats.activities.nodes.find(
        node => node.type === 'FISCAL_HOST_ACCOUNT_BLOCKED',
      );
      expect(activity.data).to.deep.eq({ reason: 'Fraud' });
    });

    it('are never shown to the blocked user', async () => {
      await block();
      await user.populateRoles();
      const result = await graphqlQueryV2(activitiesQuery, { account: [{ legacyId: user.CollectiveId }] }, user);
      expect(result.errors?.[0]?.message).to.not.exist;
      expect(result.data.activities.nodes.map(a => a.type)).to.not.include('FISCAL_HOST_ACCOUNT_BLOCKED');
    });
  });

  it('lets only host admins unblock', async () => {
    await block();
    const variables = { host: { legacyId: host.id }, account: { legacyId: user.CollectiveId } };

    const refused = await graphqlQueryV2(unblockMutation, variables, user);
    expect(refused.errors[0].message).to.eq('Only host admins can block accounts');
    expect(await isBlockedByHost(host.id, { user })).to.be.true;

    const result = await graphqlQueryV2(unblockMutation, variables, hostAdmin);
    expect(result.errors).to.not.exist;
    expect(await isBlockedByHost(host.id, { user })).to.be.false;
  });

  it('shows the block warning to host admins only, even on untrusted hosts', async () => {
    const expense = await userExpense();
    await block();
    const variables = { expense: { legacyId: expense.id } };

    const asHostAdmin = await graphqlQueryV2(securityChecksQuery, variables, hostAdmin);
    expect(asHostAdmin.errors).to.not.exist;
    expect(asHostAdmin.data.expense.securityChecks).to.deep.include({
      level: 'HIGH',
      message: 'Payee is blocked by this fiscal host',
    });

    const asCollectiveAdmin = await graphqlQueryV2(securityChecksQuery, variables, collectiveAdmin);
    expect(asCollectiveAdmin.data.expense.securityChecks).to.be.null;
  });

  it('needs the expenses scope to show the block warning', async () => {
    const expense = await userExpense();
    await block();
    const variables = { expense: { legacyId: expense.id } };

    const withoutScope = await fakeUserToken({ user: hostAdmin, scope: [OAuthScopes.account] });
    const refused = await oAuthGraphqlQueryV2(securityChecksQuery, variables, withoutScope);
    expect(refused.data.expense.securityChecks).to.be.null;

    const withScope = await fakeUserToken({ user: hostAdmin, scope: [OAuthScopes.expenses] });
    const allowed = await oAuthGraphqlQueryV2(securityChecksQuery, variables, withScope);
    expect(allowed.data.expense.securityChecks).to.deep.include({
      level: 'HIGH',
      message: 'Payee is blocked by this fiscal host',
    });
  });
});
