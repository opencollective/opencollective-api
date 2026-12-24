import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { createSandbox } from 'sinon';

import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../../server/constants/paymentMethods';
import MemberRoles from '../../../../../server/constants/roles';
import RateLimit, { ONE_HOUR_IN_SECONDS } from '../../../../../server/lib/rate-limit';
import stripe from '../../../../../server/lib/stripe';
import models, { Collective, User } from '../../../../../server/models';
import * as StripeCreditCardLib from '../../../../../server/paymentProviders/stripe/creditcard';
import {
  fakeActiveHost,
  fakeCollective,
  fakeMember,
  fakeOrganization,
  fakeUser,
  randStr,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const addCreditCardMutation = gql`
  mutation AddCreditCard($creditCardInfo: CreditCardCreateInput!, $name: String!, $account: AccountReferenceInput!) {
    addCreditCard(creditCardInfo: $creditCardInfo, name: $name, account: $account) {
      paymentMethod {
        id
      }
    }
  }
`;

const createSetupIntentMutation = gql`
  mutation CreateSetupIntent($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
    createSetupIntent(host: $host, account: $account) {
      id
    }
  }
`;

const addStripePaymentMethodFromSetupIntentMutation = gql`
  mutation AddStripePaymentMethodFromSetupIntent($setupIntent: SetupIntentInput!, $account: AccountReferenceInput!) {
    addStripePaymentMethodFromSetupIntent(setupIntent: $setupIntent, account: $account) {
      id
    }
  }
`;

describe('server/graphql/v2/mutation/PaymentMethodMutations', () => {
  before(resetTestDB);

  describe('2FA policy enforcement', () => {
    let adminUser: User, organization: Collective, host;

    before(async () => {
      adminUser = await fakeUser();
      host = await fakeActiveHost();
      await host.createConnectedAccount({
        service: 'stripe',
        token: randStr('sk_test_'),
        username: randStr('acct_'),
        data: { publishableKey: randStr('pk_test_') },
      });
      organization = await fakeOrganization({
        admin: adminUser,
        data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
      });
    });

    it('rejects addCreditCard when the account requires 2FA and the admin has none configured', async () => {
      const result = await graphqlQueryV2(
        addCreditCardMutation,
        {
          name: '4242',
          account: { legacyId: organization.id },
          creditCardInfo: {
            token: 'tok_testtoken123456789012345',
            brand: 'VISA',
            country: 'US',
            expMonth: 11,
            expYear: 2030,
          },
        },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
    });

    it('rejects createSetupIntent when the account requires 2FA and the admin has none configured', async () => {
      const result = await graphqlQueryV2(
        createSetupIntentMutation,
        {
          host: { legacyId: host.id },
          account: { legacyId: organization.id },
        },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
    });

    it('rejects addStripePaymentMethodFromSetupIntent when the account requires 2FA and the admin has none configured', async () => {
      const result = await graphqlQueryV2(
        addStripePaymentMethodFromSetupIntentMutation,
        {
          setupIntent: { id: randStr('seti_'), stripeAccount: randStr('acct_') },
          account: { legacyId: organization.id },
        },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
    });
  });

  describe('addCreditCard limits', () => {
    let adminUser: User, organization: Collective;

    const variables = () => ({
      name: '4242',
      account: { legacyId: organization.id },
      creditCardInfo: {
        token: 'tok_testtoken123456789012345',
        brand: 'VISA',
        country: 'US',
        expMonth: 11,
        expYear: 2030,
      },
    });

    beforeEach(async () => {
      await resetTestDB();
      adminUser = await fakeUser();
      organization = await fakeOrganization({ admin: adminUser });
      await new RateLimit(
        `add-credit-card-user-${adminUser.id}`,
        config.limits.addCreditCardPerUserPerHour,
        ONE_HOUR_IN_SECONDS,
      ).reset();
    });

    it('rate limits credit card additions per user', async () => {
      const rateLimit = new RateLimit(
        `add-credit-card-user-${adminUser.id}`,
        config.limits.addCreditCardPerUserPerHour,
        ONE_HOUR_IN_SECONDS,
      );
      await rateLimit.registerCall(config.limits.addCreditCardPerUserPerHour);

      const result = await graphqlQueryV2(addCreditCardMutation, variables(), adminUser);

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Too many credit cards added. Please try again later.');
      expect(result.errors![0].extensions.code).to.equal('RateLimitExceeded');
    });

    it('prevents an account from exceeding the configured credit card limit', async () => {
      await models.PaymentMethod.bulkCreate(
        Array.from({ length: config.limits.maxCreditCardsPerAccount }, (_, index) => ({
          CollectiveId: organization.id,
          CreatedByUserId: adminUser.id,
          currency: 'USD',
          name: `${index}`,
          saved: true,
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          token: `pm_${String(index).padStart(24, '0')}`,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        })),
      );

      const result = await graphqlQueryV2(addCreditCardMutation, variables(), adminUser);

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        `Accounts cannot have more than ${config.limits.maxCreditCardsPerAccount} credit cards`,
      );
      expect(result.errors![0].extensions.code).to.equal('RateLimitExceeded');
    });

    it('returns declined cards as a typed error (not reported to Sentry)', async () => {
      const sandbox = createSandbox();
      try {
        // eslint-disable-next-line camelcase
        sandbox.stub(stripe.tokens, 'retrieve').resolves({ card: { exp_month: 11, exp_year: 2030 } } as never);
        sandbox.stub(StripeCreditCardLib, 'setupCreditCard').rejects(
          Object.assign(new Error('Your card was declined.'), {
            type: 'StripeCardError',
            raw: { message: 'Your card was declined.' },
          }),
        );
        const result = await graphqlQueryV2(addCreditCardMutation, variables(), adminUser);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Your card was declined.');
        expect(result.errors![0].extensions.code).to.equal('BadRequest');
      } finally {
        sandbox.restore();
      }
    });
  });

  describe('private accounts', () => {
    const PRIVATE_ACCOUNT_MESSAGE = 'This account is private. You must be a member to view it.';
    let randomUser: User, accountant: User, privateOrganization, publicOrganization;

    const callAddCreditCard = (account, remoteUser) =>
      graphqlQueryV2(
        addCreditCardMutation,
        {
          name: '4242',
          account: { legacyId: account.id },
          creditCardInfo: {
            token: 'tok_testtoken123456789012345',
            brand: 'VISA',
            country: 'US',
            expMonth: 11,
            expYear: 2030,
          },
        },
        remoteUser,
      );

    const callAddStripePaymentMethodFromSetupIntent = (account, remoteUser) =>
      graphqlQueryV2(
        addStripePaymentMethodFromSetupIntentMutation,
        {
          setupIntent: { id: randStr('seti_'), stripeAccount: randStr('acct_') },
          account: { legacyId: account.id },
        },
        remoteUser,
      );

    before(async () => {
      await resetTestDB();
      randomUser = await fakeUser();
      accountant = await fakeUser();
      privateOrganization = await fakeOrganization({ isPrivate: true });
      publicOrganization = await fakeOrganization();
      await fakeMember({
        CollectiveId: privateOrganization.id,
        MemberCollectiveId: accountant.CollectiveId,
        role: MemberRoles.ACCOUNTANT,
      });
    });

    for (const [mutationName, callMutation] of [
      ['addCreditCard', callAddCreditCard],
      ['addStripePaymentMethodFromSetupIntent', callAddStripePaymentMethodFromSetupIntent],
    ] as const) {
      describe(mutationName, () => {
        it('does not name a private account that the user cannot see', async () => {
          const result = await callMutation(privateOrganization, randomUser);
          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.equal(PRIVATE_ACCOUNT_MESSAGE);
        });

        it('names the account for people who can see it but are not admins', async () => {
          const resultForPrivateAccount = await callMutation(privateOrganization, accountant);
          expect(resultForPrivateAccount.errors).to.exist;
          expect(resultForPrivateAccount.errors[0].message).to.equal(`Must be an admin of ${privateOrganization.name}`);

          const resultForPublicAccount = await callMutation(publicOrganization, randomUser);
          expect(resultForPublicAccount.errors).to.exist;
          expect(resultForPublicAccount.errors[0].message).to.equal(`Must be an admin of ${publicOrganization.name}`);
        });
      });
    }

    describe('createSetupIntent', () => {
      let sandbox, privateHost, privateCollectiveAdmin: User;

      const callCreateSetupIntent = (remoteUser: User) =>
        graphqlQueryV2(
          createSetupIntentMutation,
          { host: { legacyId: privateHost.id }, account: { legacyId: remoteUser.CollectiveId } },
          remoteUser,
        );

      before(async () => {
        privateCollectiveAdmin = await fakeUser();
        privateHost = await fakeActiveHost({ isPrivate: true });
        await privateHost.createConnectedAccount({
          service: 'stripe',
          token: randStr('sk_test_'),
          username: randStr('acct_'),
          data: { publishableKey: randStr('pk_test_') },
        });
        await fakeCollective({
          HostCollectiveId: privateHost.id,
          isPrivate: true,
          approvedAt: new Date(),
          admin: privateCollectiveAdmin,
        });
      });

      beforeEach(() => {
        sandbox = createSandbox();
        sandbox.stub(stripe.customers, 'create').resolves({ id: randStr('cus_') } as never);
        // eslint-disable-next-line camelcase
        sandbox.stub(stripe.setupIntents, 'create').resolves({ id: 'seti_test', client_secret: 'secret' } as never);
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('only works with a private host that the user can see', async () => {
        const result = await callCreateSetupIntent(randomUser);
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.equal(PRIVATE_ACCOUNT_MESSAGE);
        expect(result.data).to.be.null;
      });

      it('works with a private host for the admins of its hosted accounts', async () => {
        const result = await callCreateSetupIntent(privateCollectiveAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createSetupIntent.id).to.equal('seti_test');
      });
    });
  });

  describe('addStripePaymentMethodFromSetupIntent', () => {
    let sandbox, adminUser: User, host, hostStripeAccountId: string, setupIntentCount: number;

    const callCreateSetupIntent = () =>
      graphqlQueryV2(
        createSetupIntentMutation,
        { host: { legacyId: host.id }, account: { legacyId: adminUser.CollectiveId } },
        adminUser,
      );

    const callAddFromSetupIntent = (setupIntentId: string) =>
      graphqlQueryV2(
        addStripePaymentMethodFromSetupIntentMutation,
        {
          setupIntent: { id: setupIntentId, stripeAccount: hostStripeAccountId },
          account: { legacyId: adminUser.CollectiveId },
        },
        adminUser,
      );

    // Stripe payment method ids must look like `pm_` followed by 24 alphanumeric chars
    const getStripePaymentMethodId = (setupIntentId: string) =>
      `pm_${setupIntentId.replace(/[^a-zA-Z0-9]/g, '').padStart(24, '0')}`;

    const getStripeCustomerAccount = () => adminUser.collective.getCustomerStripeAccount(hostStripeAccountId);

    before(async () => {
      await resetTestDB();
      adminUser = await fakeUser();
      host = await fakeActiveHost();
      hostStripeAccountId = randStr('acct_');
      await host.createConnectedAccount({
        service: 'stripe',
        token: randStr('sk_test_'),
        username: hostStripeAccountId,
        data: { publishableKey: randStr('pk_test_') },
      });
    });

    beforeEach(() => {
      setupIntentCount = 0;
      sandbox = createSandbox();
      sandbox.stub(stripe.customers, 'create').resolves({ id: randStr('cus_') } as never);
      sandbox.stub(stripe.setupIntents, 'create').callsFake(async () => {
        setupIntentCount++;
        // eslint-disable-next-line camelcase
        return { id: randStr('seti_'), client_secret: 'secret' } as never;
      });
      sandbox.stub(stripe.setupIntents, 'retrieve').callsFake(async (id: string) => {
        const stripeCustomerAccount = await getStripeCustomerAccount();
        return {
          id,
          customer: stripeCustomerAccount.username,
          status: 'succeeded',
          usage: 'off_session',
          // eslint-disable-next-line camelcase
          payment_method: { id: getStripePaymentMethodId(id) },
        } as never;
      });
      sandbox.stub(stripe.paymentMethods, 'retrieve').callsFake(
        async (id: string) =>
          ({
            id,
            type: 'card',
            card: { brand: 'visa', last4: '4242', exp_month: 11, exp_year: 2030 }, // eslint-disable-line camelcase
          }) as never,
      );
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('accepts a setup intent created by the platform for this account', async () => {
      const createResult = await callCreateSetupIntent();
      expect(createResult.errors).to.not.exist;
      const setupIntentId = createResult.data.createSetupIntent.id;

      const result = await callAddFromSetupIntent(setupIntentId);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const paymentMethod = await models.PaymentMethod.findOne({
        where: { data: { stripePaymentMethodId: getStripePaymentMethodId(setupIntentId) } },
      });
      expect(paymentMethod).to.exist;
      expect(paymentMethod.CollectiveId).to.equal(adminUser.CollectiveId);
      expect(result.data.addStripePaymentMethodFromSetupIntent.id).to.exist;

      // Retrieving the same setup intent again returns the same payment method
      const secondResult = await callAddFromSetupIntent(setupIntentId);
      expect(secondResult.errors).to.not.exist;
      expect(secondResult.data.addStripePaymentMethodFromSetupIntent.id).to.equal(
        result.data.addStripePaymentMethodFromSetupIntent.id,
      );
    });

    it('only accepts setup intents created by the platform for this account', async () => {
      // Make sure the Stripe customer exists, with a setup intent recorded
      const createResult = await callCreateSetupIntent();
      expect(createResult.errors).to.not.exist;

      const unknownSetupIntentId = randStr('seti_');
      const result = await callAddFromSetupIntent(unknownSetupIntentId);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('Setup intent not found');
      expect(stripe.setupIntents.retrieve).to.not.have.been.called;

      const paymentMethod = await models.PaymentMethod.findOne({
        where: { data: { stripePaymentMethodId: getStripePaymentMethodId(unknownSetupIntentId) } },
      });
      expect(paymentMethod).to.not.exist;
    });

    it('keeps the most recent setup intents created for the account', async () => {
      const createdIds = [];
      for (let i = 0; i < 22; i++) {
        const result = await callCreateSetupIntent();
        expect(result.errors).to.not.exist;
        createdIds.push(result.data.createSetupIntent.id);
      }

      expect(setupIntentCount).to.equal(22);
      const stripeCustomerAccount = await getStripeCustomerAccount();
      expect(stripeCustomerAccount.data.setupIntentIds).to.deep.equal(createdIds.slice(-20));

      const oldestResult = await callAddFromSetupIntent(createdIds[0]);
      expect(oldestResult.errors).to.exist;
      expect(oldestResult.errors[0].message).to.equal('Setup intent not found');

      const latestResult = await callAddFromSetupIntent(createdIds[21]);
      expect(latestResult.errors).to.not.exist;
    });
  });
});
