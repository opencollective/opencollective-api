import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox } from 'sinon';

import { blockAccount, isBlockedByHost } from '../../../../../server/lib/moderation/blocked-accounts';
import * as payments from '../../../../../server/lib/payments';
import { processOrderWithSubscription } from '../../../../../server/lib/recurring-contributions';
import { getHostBlockSecurityChecks } from '../../../../../server/lib/security/expense';
import stripe from '../../../../../server/lib/stripe';
import models from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeExpense,
  fakeOrder,
  fakeOrganization,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const REFUSAL = 'This fiscal host cannot accept this transaction';

const blockMutation = gql`
  mutation Block($host: AccountReferenceInput!, $account: AccountReferenceInput!, $dryRun: Boolean) {
    blockAccountForHost(host: $host, account: $account, reason: "Fraud", dryRun: $dryRun) {
      legacyId
    }
  }
`;

const createExpenseMutation = gql`
  mutation CreateExpense($expense: ExpenseCreateInput!, $account: AccountReferenceInput!) {
    createExpense(expense: $expense, account: $account) {
      legacyId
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

const paymentIntentMutation = gql`
  mutation PaymentIntent($intent: StripePaymentIntentInput!, $guestInfo: GuestInfoInput) {
    createStripePaymentIntent(stripePaymentIntent: $intent, guestInfo: $guestInfo) {
      id
    }
  }
`;

describe('server/graphql/v2/mutation/HostBlockedAccountMutations', () => {
  let host, hostAdmin, collective, user;
  const sandbox = createSandbox();

  afterEach(() => sandbox.restore());

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    collective = await fakeCollective({ HostCollectiveId: host.id });
    user = await fakeUser();
  });

  const blockVariables = () => ({ host: { legacyId: host.id }, account: { legacyId: user.CollectiveId } });

  it('can only be used by host admins', async () => {
    const result = await graphqlQueryV2(blockMutation, blockVariables(), user);
    expect(result.errors[0].message).to.eq('Only host admins can block accounts');
  });

  it('previews without blocking, then blocks', async () => {
    const preview = await graphqlQueryV2(blockMutation, { ...blockVariables(), dryRun: true }, hostAdmin);
    expect(preview.errors).to.not.exist;
    expect(preview.data.blockAccountForHost).to.deep.eq([{ legacyId: user.CollectiveId }]);
    expect(await isBlockedByHost(host.id, { user })).to.be.false;

    const result = await graphqlQueryV2(blockMutation, blockVariables(), hostAdmin);
    expect(result.errors).to.not.exist;
    expect(await isBlockedByHost(host.id, { user })).to.be.true;
  });

  it('tells host admins who blocked an account', async () => {
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);
    const query = gql`
      query HostBlocks($account: String!, $host: AccountReferenceInput!) {
        account(slug: $account) {
          hostBlocks(host: $host) {
            reason
            createdBy {
              legacyId
            }
          }
        }
      }
    `;
    const variables = { account: user.collective.slug, host: { legacyId: host.id } };

    const result = await graphqlQueryV2(query, variables, hostAdmin);
    expect(result.errors).to.not.exist;
    expect(result.data.account.hostBlocks).to.deep.eq([
      { reason: 'Fraud', createdBy: { legacyId: hostAdmin.CollectiveId } },
    ]);
  });

  it('tells apart the account that was picked from the related ones', async () => {
    const organization = await fakeOrganization({ admin: user });
    await blockAccount(host, user.collective, 'Fraud', hostAdmin, { relatedAccountIds: [organization.id] });
    const query = gql`
      query HostBlocks($account: String!, $host: AccountReferenceInput!) {
        account(slug: $account) {
          hostBlocks(host: $host) {
            isSource
          }
        }
      }
    `;
    const getBlocks = async slug => {
      const result = await graphqlQueryV2(query, { account: slug, host: { legacyId: host.id } }, hostAdmin);
      expect(result.errors).to.not.exist;
      return result.data.account.hostBlocks;
    };

    expect(await getBlocks(user.collective.slug)).to.deep.eq([{ isSource: true }]);
    expect(await getBlocks(organization.slug)).to.deep.eq([{ isSource: false }]);
  });

  it('requires a reason to block, but not to preview', async () => {
    const mutation = gql`
      mutation Block($host: AccountReferenceInput!, $account: AccountReferenceInput!, $dryRun: Boolean) {
        blockAccountForHost(host: $host, account: $account, reason: " ", dryRun: $dryRun) {
          id
        }
      }
    `;
    const preview = await graphqlQueryV2(mutation, { ...blockVariables(), dryRun: true }, hostAdmin);
    expect(preview.errors).to.not.exist;
    const result = await graphqlQueryV2(mutation, blockVariables(), hostAdmin);
    expect(result.errors[0].message).to.eq('A reason is required');
    expect(await isBlockedByHost(host.id, { user })).to.be.false;
  });

  it('blocks the related accounts listed, and no others', async () => {
    const organization = await fakeOrganization({ admin: user.collective });
    const other = await fakeOrganization({ admin: user.collective });
    const mutation = gql`
      mutation Block(
        $host: AccountReferenceInput!
        $account: AccountReferenceInput!
        $related: [AccountReferenceInput!]
      ) {
        blockAccountForHost(host: $host, account: $account, reason: "Fraud", relatedAccounts: $related) {
          legacyId
        }
      }
    `;
    const result = await graphqlQueryV2(
      mutation,
      { ...blockVariables(), related: [{ legacyId: organization.id }] },
      hostAdmin,
    );
    expect(result.errors).to.not.exist;
    expect(result.data.blockAccountForHost.map(a => a.legacyId)).to.deep.eq([user.CollectiveId, organization.id]);
    expect(await isBlockedByHost(host.id, { accounts: [organization] })).to.be.true;
    expect(await isBlockedByHost(host.id, { accounts: [other] })).to.be.false;
  });

  it('refuses new expenses from a blocked user with a generic error', async () => {
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);
    const result = await graphqlQueryV2(
      createExpenseMutation,
      {
        account: { legacyId: collective.id },
        expense: {
          type: 'INVOICE',
          description: 'Work',
          payee: { legacyId: user.CollectiveId },
          payoutMethod: { type: 'PAYPAL', data: { email: 'payee@example.com', currency: 'USD' } },
          items: [{ description: 'Work', amount: 1000 }],
          payeeLocation: { country: 'FR', address: '1 street' },
        },
      },
      user,
    );
    expect(result.errors[0].message).to.eq(REFUSAL);
    expect(await models.Expense.count()).to.eq(0);
  });

  it('refuses contributions from the incognito profile of a blocked user', async () => {
    const incognito = await user.collective.getOrCreateIncognitoProfile();
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);

    const result = await graphqlQueryV2(
      createOrderMutation,
      {
        order: {
          fromAccount: { legacyId: incognito.id },
          toAccount: { legacyId: collective.id },
          amount: { valueInCents: 0, currency: collective.currency },
          frequency: 'ONETIME',
        },
      },
      user,
    );
    expect(result.errors[0].message).to.contain(REFUSAL);
    expect(await models.Order.count()).to.eq(0);
  });

  it('refuses a first incognito contribution, from a profile created after the block', async () => {
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);
    expect(await models.Collective.count({ where: { isIncognito: true } })).to.eq(0);

    const created = await graphqlQueryV2(
      gql`
        mutation {
          createIncognitoProfile {
            id
          }
        }
      `,
      {},
      user,
    );
    expect(created.errors).to.not.exist;
    const incognito = await models.Collective.findOne({ where: { isIncognito: true } });

    const result = await graphqlQueryV2(
      createOrderMutation,
      {
        order: {
          fromAccount: { legacyId: incognito.id },
          toAccount: { legacyId: collective.id },
          amount: { valueInCents: 0, currency: collective.currency },
          frequency: 'ONETIME',
        },
      },
      user,
    );
    expect(result.errors[0].message).to.contain(REFUSAL);
    expect(await models.Order.count()).to.eq(0);
  });

  it('refuses a paid contribution before any charge', async () => {
    const executeOrder = sandbox.spy(payments, 'executeOrder');
    // Converting the card details looks the token up on Stripe
    sandbox.stub(stripe.tokens, 'retrieve').resolves({ id: 'tok_test', card: { fingerprint: 'abc' } } as never);
    const createCharge = sandbox.stub(stripe.paymentIntents, 'create');
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);

    const result = await graphqlQueryV2(
      createOrderMutation,
      {
        order: {
          fromAccount: { legacyId: user.CollectiveId },
          toAccount: { legacyId: collective.id },
          amount: { valueInCents: 1000, currency: collective.currency },
          frequency: 'ONETIME',
          paymentMethod: {
            service: 'STRIPE',
            type: 'CREDITCARD',
            name: '4242',
            creditCardInfo: { token: 'tok_test', brand: 'VISA', country: 'US', expMonth: 12, expYear: 2030 },
          },
        },
      },
      user,
    );
    expect(result.errors[0].message).to.contain(REFUSAL);
    expect(executeOrder.called).to.be.false;
    expect(createCharge.called).to.be.false;
    expect(await models.Order.count()).to.eq(0);
  });

  it('refuses a logged out contribution using the email of a blocked user', async () => {
    const guest = await fakeUser({ confirmedAt: null });
    await blockAccount(host, guest.collective, 'Fraud', hostAdmin);

    const result = await graphqlQueryV2(createOrderMutation, {
      order: {
        guestInfo: { email: guest.email },
        toAccount: { legacyId: collective.id },
        amount: { valueInCents: 0, currency: collective.currency },
        frequency: 'ONETIME',
      },
    });
    expect(result.errors[0].message).to.contain(REFUSAL);
    expect(await models.Order.count()).to.eq(0);
  });

  describe('Stripe payment intents', () => {
    let createPaymentIntent;

    beforeEach(async () => {
      await fakeConnectedAccount({
        CollectiveId: host.id,
        service: 'stripe',
        username: 'acct_test',
        token: 'sk_test',
        data: { publishableKey: 'pk_test' },
      });
      createPaymentIntent = sandbox.stub(stripe.paymentIntents, 'create').rejects(new Error('Should not be called'));
      sandbox.stub(stripe.customers, 'create').resolves({ id: 'cus_test' } as never);
    });

    const intent = fromAccount => ({
      fromAccount: fromAccount && { legacyId: fromAccount.id },
      toAccount: { legacyId: collective.id },
      amount: { valueInCents: 1000, currency: collective.currency },
    });

    it('refuses a blocked user', async () => {
      await blockAccount(host, user.collective, 'Fraud', hostAdmin);
      const result = await graphqlQueryV2(paymentIntentMutation, { intent: intent(user.collective) }, user);
      expect(result.errors[0].message).to.contain(REFUSAL);
      expect(createPaymentIntent.called).to.be.false;
    });

    it('refuses a logged out contribution using the email of a blocked user', async () => {
      await blockAccount(host, user.collective, 'Fraud', hostAdmin);
      const result = await graphqlQueryV2(paymentIntentMutation, {
        intent: intent(null),
        guestInfo: { email: user.email, captcha: { token: 'test', provider: 'RECAPTCHA' } },
      });
      expect(result.errors[0].message).to.contain(REFUSAL);
      expect(createPaymentIntent.called).to.be.false;
    });
  });

  it('silently skips recurring contributions', async () => {
    const order = await fakeOrder(
      { CreatedByUserId: user.id, FromCollectiveId: user.CollectiveId, CollectiveId: collective.id },
      { withSubscription: true },
    );
    order.collective = collective;
    order.fromCollective = user.collective;
    await order.reload({ include: [{ association: 'Subscription' }] });
    order.collective = collective;
    order.fromCollective = user.collective;
    const { status, updatedAt } = order;
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);

    expect(await processOrderWithSubscription(order, {})).to.be.undefined;
    await order.reload();
    expect(order.status).to.eq(status);
    expect(order.updatedAt).to.deep.eq(updatedAt);
  });

  it('silently skips recurring expenses', async () => {
    const expense = await fakeExpense({
      CollectiveId: collective.id,
      FromCollectiveId: user.CollectiveId,
      UserId: user.id,
    });
    const recurringExpense = await models.RecurringExpense.createFromExpense(expense, 'month' as never);
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);

    expect(await recurringExpense.createNextExpense()).to.be.null;
    expect(await models.Expense.count()).to.eq(1);
  });

  it('warns about existing expenses', async () => {
    const expense = await fakeExpense({
      CollectiveId: collective.id,
      FromCollectiveId: user.CollectiveId,
      UserId: user.id,
    });
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);

    const checks = await getHostBlockSecurityChecks(host.id, expense);
    expect(checks.map(c => [c.scope, c.level])).to.deep.eq([
      ['PAYEE', 'HIGH'],
      ['USER', 'HIGH'],
    ]);
  });
});
