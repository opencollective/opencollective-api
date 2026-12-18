import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox } from 'sinon';

import { CollectiveType } from '../../../../../server/constants/collectives';
import OAuthScopes from '../../../../../server/constants/oauth-scopes';
import roles from '../../../../../server/constants/roles';
import { blockAccount, isBlockedByHost, unblockAccount } from '../../../../../server/lib/moderation/blocked-accounts';
import * as payments from '../../../../../server/lib/payments';
import {
  ordersWithPendingCharges,
  processOrderWithSubscription,
} from '../../../../../server/lib/recurring-contributions';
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
  fakePrivateOrganization,
  fakeTier,
  fakeUser,
  fakeUserToken,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, oAuthGraphqlQueryV2, resetTestDB } from '../../../../utils';

const REFUSAL = 'This fiscal host cannot accept this transaction';

const blockMutation = gql`
  mutation Block($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
    blockAccountForHost(host: $host, account: $account, reason: "Fraud") {
      accounts {
        account {
          legacyId
        }
      }
    }
  }
`;

const blockableAccountsQuery = gql`
  query BlockableAccounts($host: String!, $account: AccountReferenceInput!) {
    host(slug: $host) {
      blockableAccounts(account: $account) {
        account {
          legacyId
        }
      }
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
  let host, hostAdmin, collective, user, freeTier;
  const sandbox = createSandbox();

  afterEach(() => sandbox.restore());

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    collective = await fakeCollective({ HostCollectiveId: host.id });
    user = await fakeUser();
    // Contributions without a tier must have an amount
    freeTier = await fakeTier({
      CollectiveId: collective.id,
      currency: collective.currency,
      amount: 0,
      amountType: 'FIXED',
    });
  });

  // An incognito profile of `user`, that contributed to the collective of the host
  const incognitoProfile = async () => {
    const incognito = await fakeCollective({ type: CollectiveType.USER, isIncognito: true, CreatedByUserId: user.id });
    await models.Member.create({
      CollectiveId: incognito.id,
      MemberCollectiveId: user.CollectiveId,
      role: roles.ADMIN,
      CreatedByUserId: user.id,
    });
    await fakeOrder({ FromCollectiveId: incognito.id, CollectiveId: collective.id });
    return incognito;
  };

  const blockVariables = () => ({ host: { legacyId: host.id }, account: { legacyId: user.CollectiveId } });

  it('can only be used by host admins', async () => {
    const result = await graphqlQueryV2(blockMutation, blockVariables(), user);
    expect(result.errors[0].message).to.eq('Only host admins can block accounts');
  });

  it('needs the scopes of what it pauses and freezes, when using a token', async () => {
    const mutation = gql`
      mutation Block(
        $host: AccountReferenceInput!
        $account: AccountReferenceInput!
        $paypal: Boolean
        $cards: Boolean
      ) {
        blockAccountForHost(
          host: $host
          account: $account
          reason: "Fraud"
          pausePaypalSubscriptions: $paypal
          freezeVirtualCards: $cards
        ) {
          accounts {
            account {
              legacyId
            }
          }
        }
      }
    `;
    const token = await fakeUserToken({ user: hostAdmin, scope: [OAuthScopes.host] });
    const paypal = await oAuthGraphqlQueryV2(mutation, { ...blockVariables(), paypal: true }, token);
    expect(paypal.errors[0].message).to.contain('scope "orders"');
    const cards = await oAuthGraphqlQueryV2(mutation, { ...blockVariables(), cards: true }, token);
    expect(cards.errors[0].message).to.contain('scope "virtualCards"');
    expect(await isBlockedByHost(host.id, { user })).to.be.false;

    const plain = await oAuthGraphqlQueryV2(mutation, blockVariables(), token);
    expect(plain.errors).to.not.exist;
  });

  it('needs the scopes of what it resumes to unblock, when using a token', async () => {
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);
    await models.FiscalHostBlockedAccount.update(
      { data: { pausedOrderIds: [1], frozenCards: [{ id: 'card', frozenAt: 'now', wasActive: true }] } },
      { where: { HostCollectiveId: host.id } },
    );
    const mutation = gql`
      mutation Unblock($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
        unblockAccountForHost(host: $host, account: $account) {
          notResumedPaypalSubscriptionsCount
        }
      }
    `;
    const token = await fakeUserToken({ user: hostAdmin, scope: [OAuthScopes.host] });
    const refused = await oAuthGraphqlQueryV2(mutation, blockVariables(), token);
    expect(refused.errors[0].message).to.contain('scope "orders"');
    expect(await isBlockedByHost(host.id, { user })).to.be.true;
  });

  it('requires 2FA, when the host asks for it', async () => {
    await host.update({ data: { ...host.data, policies: { REQUIRE_2FA_FOR_ADMINS: true } } });
    const refused = await graphqlQueryV2(blockMutation, blockVariables(), hostAdmin);
    expect(refused.errors[0].extensions.code).to.eq('2FA_REQUIRED');
    expect(await isBlockedByHost(host.id, { user })).to.be.false;
  });

  it('blocks the account', async () => {
    const result = await graphqlQueryV2(blockMutation, blockVariables(), hostAdmin);
    expect(result.errors).to.not.exist;
    expect(result.data.blockAccountForHost.accounts).to.deep.eq([{ account: { legacyId: user.CollectiveId } }]);
    expect(await isBlockedByHost(host.id, { user })).to.be.true;
  });

  describe('blockableAccounts', () => {
    it('lists what blocking would block, without blocking', async () => {
      const organization = await fakeOrganization({ admin: user.collective });
      const result = await graphqlQueryV2(
        blockableAccountsQuery,
        { host: host.slug, account: { legacyId: user.CollectiveId } },
        hostAdmin,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.host.blockableAccounts.map(b => b.account.legacyId)).to.deep.eq([
        user.CollectiveId,
        organization.id,
      ]);
      expect(await isBlockedByHost(host.id, { user })).to.be.false;
    });

    it('starts with the person behind an incognito profile', async () => {
      const incognito = await incognitoProfile();
      const result = await graphqlQueryV2(
        blockableAccountsQuery,
        { host: host.slug, account: { legacyId: incognito.id } },
        hostAdmin,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.host.blockableAccounts[0].account.legacyId).to.eq(user.CollectiveId);
    });

    it('only gives the person behind an incognito profile to the hosts that it contributed to', async () => {
      const incognito = await incognitoProfile();
      const otherHostAdmin = await fakeUser();
      const otherHost = await fakeActiveHost({ admin: otherHostAdmin });
      const message = 'Only the hosts that this incognito profile contributed to can block it';

      const listed = await graphqlQueryV2(
        blockableAccountsQuery,
        { host: otherHost.slug, account: { legacyId: incognito.id } },
        otherHostAdmin,
      );
      expect(listed.errors[0].message).to.eq(message);

      const blocked = await graphqlQueryV2(
        blockMutation,
        { host: { legacyId: otherHost.id }, account: { legacyId: incognito.id } },
        otherHostAdmin,
      );
      expect(blocked.errors[0].message).to.eq(message);
      expect(await isBlockedByHost(otherHost.id, { user })).to.be.false;
    });

    it('needs the incognito scope to pick an incognito profile', async () => {
      const incognito = await incognitoProfile();
      const variables = { host: host.slug, account: { legacyId: incognito.id } };
      const message = 'You need the "incognito" scope to block an incognito profile';

      const withoutScope = await fakeUserToken({ user: hostAdmin, scope: [OAuthScopes.host] });
      const refused = await oAuthGraphqlQueryV2(blockableAccountsQuery, variables, withoutScope);
      expect(refused.errors[0].message).to.eq(message);

      const withScope = await fakeUserToken({ user: hostAdmin, scope: [OAuthScopes.host, OAuthScopes.incognito] });
      const allowed = await oAuthGraphqlQueryV2(blockableAccountsQuery, variables, withScope);
      expect(allowed.errors).to.not.exist;
      expect(allowed.data.host.blockableAccounts[0].account.legacyId).to.eq(user.CollectiveId);

      const blocked = await oAuthGraphqlQueryV2(
        blockMutation,
        { host: { legacyId: host.id }, account: { legacyId: incognito.id } },
        withoutScope,
      );
      expect(blocked.errors[0].message).to.eq(message);
      expect(await isBlockedByHost(host.id, { user })).to.be.false;
    });

    it('does not list the administrators of an account that the host admin cannot see', async () => {
      const privateOrganization = await fakePrivateOrganization({ admin: user.collective });
      const listed = await graphqlQueryV2(
        blockableAccountsQuery,
        { host: host.slug, account: { legacyId: privateOrganization.id } },
        hostAdmin,
      );
      expect(listed.errors[0].message).to.contain('private');

      const blocked = await graphqlQueryV2(
        blockMutation,
        { host: { legacyId: host.id }, account: { legacyId: privateOrganization.id } },
        hostAdmin,
      );
      expect(blocked.errors[0].message).to.contain('private');
      expect(await isBlockedByHost(host.id, { user })).to.be.false;
    });

    it('can only be used by host admins', async () => {
      const result = await graphqlQueryV2(
        blockableAccountsQuery,
        { host: host.slug, account: { legacyId: user.CollectiveId } },
        user,
      );
      expect(result.errors[0].message).to.eq('Only host admins can block accounts');
      const loggedOut = await graphqlQueryV2(blockableAccountsQuery, {
        host: host.slug,
        account: { legacyId: user.CollectiveId },
      });
      expect(loggedOut.errors).to.exist;
    });
  });

  it('reports the current blocks when they change within a request', async () => {
    const mutation = gql`
      mutation Blocks($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
        first: blockAccountForHost(host: $host, account: $account, reason: "First") {
          accounts {
            account {
              hostBlocks(host: $host) {
                reason
              }
            }
          }
        }
        unblock: unblockAccountForHost(host: $host, account: $account) {
          notResumedPaypalSubscriptionsCount
        }
        second: blockAccountForHost(host: $host, account: $account, reason: "Second") {
          accounts {
            account {
              hostBlocks(host: $host) {
                reason
              }
            }
          }
        }
      }
    `;
    const result = await graphqlQueryV2(
      mutation,
      { host: { legacyId: host.id }, account: { legacyId: user.CollectiveId } },
      hostAdmin,
    );
    expect(result.errors).to.not.exist;
    expect(result.data.first.accounts[0].account.hostBlocks).to.deep.eq([{ reason: 'First' }]);
    expect(result.data.second.accounts[0].account.hostBlocks).to.deep.eq([{ reason: 'Second' }]);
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

  it('does not show the picked account when it is a private account the host admin cannot see', async () => {
    const privateOrganization = await fakePrivateOrganization({ admin: user.collective });
    await models.FiscalHostBlockedAccount.create({
      HostCollectiveId: host.id,
      CollectiveId: user.CollectiveId,
      SourceCollectiveId: privateOrganization.id,
      CreatedByUserId: hostAdmin.id,
      reason: 'Fraud',
    });
    const query = gql`
      query HostBlocks($account: String!, $host: AccountReferenceInput!) {
        account(slug: $account) {
          hostBlocks(host: $host) {
            reason
            sourceAccount {
              slug
            }
          }
        }
      }
    `;
    const result = await graphqlQueryV2(
      query,
      { account: user.collective.slug, host: { legacyId: host.id } },
      hostAdmin,
    );
    expect(result.errors).to.not.exist;
    expect(result.data.account.hostBlocks).to.deep.eq([{ reason: 'Fraud', sourceAccount: null }]);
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

  describe('unblocking a block that changed', () => {
    const hostBlocksQuery = gql`
      query HostBlocks($account: String!, $host: AccountReferenceInput!) {
        account(slug: $account) {
          hostBlocks(host: $host) {
            id
          }
        }
      }
    `;
    const unblockWith = gql`
      mutation Unblock($host: AccountReferenceInput!, $account: AccountReferenceInput!, $block: ID) {
        unblockAccountForHost(host: $host, account: $account, block: $block) {
          notResumedPaypalSubscriptionsCount
        }
      }
    `;
    const blockIdSeenBy = async () => {
      const result = await graphqlQueryV2(
        hostBlocksQuery,
        { account: user.collective.slug, host: { legacyId: host.id } },
        hostAdmin,
      );
      return result.data.account.hostBlocks[0].id;
    };

    it('is refused, as someone else lifted and set it again since', async () => {
      await blockAccount(host, user.collective, 'First', hostAdmin);
      const seen = await blockIdSeenBy();
      await unblockAccount(host, user.collective, hostAdmin);
      await blockAccount(host, user.collective, 'Second', hostAdmin);

      const variables = { host: { legacyId: host.id }, account: { legacyId: user.CollectiveId }, block: seen };
      const result = await graphqlQueryV2(unblockWith, variables, hostAdmin);
      expect(result.errors[0].message).to.eq('This block changed since it was loaded. Reload it and try again.');
      expect(await isBlockedByHost(host.id, { user })).to.be.true;
    });

    it('goes through when it is the block that was seen', async () => {
      await blockAccount(host, user.collective, 'First', hostAdmin);
      const variables = {
        host: { legacyId: host.id },
        account: { legacyId: user.CollectiveId },
        block: await blockIdSeenBy(),
      };
      const result = await graphqlQueryV2(unblockWith, variables, hostAdmin);
      expect(result.errors).to.not.exist;
      expect(await isBlockedByHost(host.id, { user })).to.be.false;
    });
  });

  it('refuses related accounts that the host admin cannot see, as accepting them would disclose the relation', async () => {
    const privateOrganization = await fakePrivateOrganization({ admin: user.collective });
    const mutation = gql`
      mutation Block(
        $host: AccountReferenceInput!
        $account: AccountReferenceInput!
        $related: [AccountReferenceInput!]
      ) {
        blockAccountForHost(host: $host, account: $account, reason: "Fraud", relatedAccounts: $related) {
          failedVirtualCardsCount
        }
      }
    `;
    const result = await graphqlQueryV2(
      mutation,
      { ...blockVariables(), related: [{ legacyId: privateOrganization.id }] },
      hostAdmin,
    );
    expect(result.errors[0].message).to.contain('private');
    expect(await isBlockedByHost(host.id, { user })).to.be.false;
  });

  it('requires a reason to block', async () => {
    const mutation = gql`
      mutation Block($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
        blockAccountForHost(host: $host, account: $account, reason: " ") {
          failedVirtualCardsCount
        }
      }
    `;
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
          accounts {
            account {
              legacyId
            }
          }
        }
      }
    `;
    const result = await graphqlQueryV2(
      mutation,
      { ...blockVariables(), related: [{ legacyId: organization.id }] },
      hostAdmin,
    );
    expect(result.errors).to.not.exist;
    expect(result.data.blockAccountForHost.accounts.map(a => a.account.legacyId)).to.deep.eq([
      user.CollectiveId,
      organization.id,
    ]);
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
          tier: { legacyId: freeTier.id },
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
          tier: { legacyId: freeTier.id },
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
        tier: { legacyId: freeTier.id },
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

  describe('charging batch', () => {
    beforeEach(() => collective.update({ isActive: true }));

    const dueOrder = (fromAccount, createdBy) => {
      const dueDate = new Date(Date.now() - 24 * 3600 * 1000);
      return fakeOrder(
        {
          CreatedByUserId: createdBy.id,
          FromCollectiveId: fromAccount.id,
          CollectiveId: collective.id,
          subscription: { nextChargeDate: dueDate, activatedAt: dueDate },
        },
        { withSubscription: true },
      );
    };

    it('is not filled by blocked contributions, which come first', async () => {
      const blockedOrder = await dueOrder(user.collective, user);
      const otherUser = await fakeUser();
      const otherOrder = await dueOrder(otherUser.collective, otherUser);
      await blockAccount(host, user.collective, 'Fraud', hostAdmin);

      const { rows } = await ordersWithPendingCharges({ limit: 1 });
      expect(rows.map(order => order.id)).to.deep.eq([otherOrder.id]);
      expect(rows.map(order => order.id)).to.not.include(blockedOrder.id);
    });

    it('leaves out the contributions from the incognito profile of a blocked user', async () => {
      const incognito = await user.collective.getOrCreateIncognitoProfile();
      const blockedOrder = await dueOrder(incognito, user);
      const otherUser = await fakeUser();
      const otherOrder = await dueOrder(otherUser.collective, otherUser);
      await blockAccount(host, user.collective, 'Fraud', hostAdmin);

      const { rows } = await ordersWithPendingCharges({ limit: 1 });
      expect(rows.map(order => order.id)).to.deep.eq([otherOrder.id]);
      expect(rows.map(order => order.id)).to.not.include(blockedOrder.id);
    });

    it('still lists the contributions of unblocked users', async () => {
      const order = await dueOrder(user.collective, user);
      const { rows } = await ordersWithPendingCharges({ limit: 10 });
      expect(rows.map(row => row.id)).to.include(order.id);
    });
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
