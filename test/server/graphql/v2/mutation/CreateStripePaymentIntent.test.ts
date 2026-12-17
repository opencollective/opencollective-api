import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';

import * as SentryLib from '../../../../../server/lib/sentry';
import stripe from '../../../../../server/lib/stripe';
import { Collective, User } from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeUser,
  randStr,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const createStripePaymentIntentMutation = gql`
  mutation CreateStripePaymentIntent($paymentIntent: StripePaymentIntentInput!) {
    createStripePaymentIntent(stripePaymentIntent: $paymentIntent) {
      id
    }
  }
`;

describe('server/graphql/v2/mutation/OrderMutations - createStripePaymentIntent', () => {
  let sandbox: SinonSandbox, reportErrorToSentryStub: SinonStub, user: User, collective: Collective;

  before(async () => {
    await resetTestDB();
    const host = await fakeActiveHost();
    await fakeConnectedAccount({
      CollectiveId: host.id,
      service: 'stripe',
      username: `acct_${randStr()}`,
      token: 'tok',
    });
    collective = await fakeCollective({ HostCollectiveId: host.id, isActive: true });
    user = await fakeUser();
  });

  beforeEach(() => {
    sandbox = createSandbox();
    reportErrorToSentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
    sandbox.stub(stripe.customers, 'create').resolves({ id: `cus_${randStr()}` } as never);
  });

  afterEach(() => {
    sandbox.restore();
  });

  const callMutation = () =>
    graphqlQueryV2(
      createStripePaymentIntentMutation,
      {
        paymentIntent: {
          amount: { valueInCents: 1, currency: 'USD' },
          fromAccount: { legacyId: user.CollectiveId },
          toAccount: { legacyId: collective.id },
        },
      },
      user,
    );

  it('rejects an amount without currency before calling Stripe', async () => {
    const createPaymentIntentStub = sandbox.stub(stripe.paymentIntents, 'create');
    const result = await graphqlQueryV2(
      createStripePaymentIntentMutation,
      {
        paymentIntent: {
          amount: { valueInCents: 1000 },
          fromAccount: { legacyId: user.CollectiveId },
          toAccount: { legacyId: collective.id },
        },
      },
      user,
    );
    expect(result.errors).to.have.length(1);
    expect(result.errors![0].extensions.code).to.eq('ValidationFailed');
    expect(result.errors![0].message).to.eq('amount.currency is required');
    expect(createPaymentIntentStub).to.not.have.been.called;
    expect(reportErrorToSentryStub).to.not.have.been.called;
  });

  it('returns a typed error without reporting to Sentry when Stripe rejects the amount', async () => {
    const stripeError = Object.assign(new Error('Amount must be at least $0.50 usd'), { code: 'amount_too_small' });
    sandbox.stub(stripe.paymentIntents, 'create').rejects(stripeError);
    const result = await callMutation();
    expect(result.errors).to.have.length(1);
    expect(result.errors![0].message).to.eq(
      'Sorry, but we cannot support this payment method for this particular transaction.',
    );
    expect(result.errors![0].extensions.code).to.eq('BadRequest');
    expect(reportErrorToSentryStub).to.not.have.been.called;
  });

  it('reports the original Stripe error for unexpected failures', async () => {
    const stripeError = Object.assign(new Error('No such PaymentMethodConfiguration'), { code: 'resource_missing' });
    sandbox.stub(stripe.paymentIntents, 'create').rejects(stripeError);
    const result = await callMutation();
    expect(result.errors).to.have.length(1);
    expect(result.errors![0].extensions.code).to.eq('BadRequest');
    expect(reportErrorToSentryStub).to.have.been.calledOnce;
    expect(reportErrorToSentryStub.firstCall.args[0]).to.eq(stripeError);
  });

  describe('private accounts', () => {
    let privateCollective, collectiveAdmin, createPaymentIntentStub: SinonStub;

    const callMutationForPrivateCollective = remoteUser =>
      graphqlQueryV2(
        createStripePaymentIntentMutation,
        {
          paymentIntent: {
            amount: { valueInCents: 5000, currency: 'USD' },
            fromAccount: remoteUser && { legacyId: remoteUser.CollectiveId },
            toAccount: { legacyId: privateCollective.id },
          },
        },
        remoteUser,
      );

    before(async () => {
      collectiveAdmin = await fakeUser();
      const privateHost = await fakeActiveHost({ isPrivate: true });
      await fakeConnectedAccount({
        CollectiveId: privateHost.id,
        service: 'stripe',
        username: `acct_${randStr()}`,
        token: 'tok',
        data: { publishableKey: 'pk_test' },
      });
      privateCollective = await fakeCollective({
        HostCollectiveId: privateHost.id,
        isPrivate: true,
        isActive: true,
        approvedAt: new Date(),
        admin: collectiveAdmin.collective,
      });
    });

    beforeEach(() => {
      createPaymentIntentStub = sandbox
        .stub(stripe.paymentIntents, 'create')
        .resolves({ id: 'pi_test', client_secret: 'pi_test_secret' } as never); // eslint-disable-line camelcase
    });

    it('only people who can see a private account can start a payment to it', async () => {
      for (const remoteUser of [user, null]) {
        const result = await callMutationForPrivateCollective(remoteUser);
        expect(result.errors).to.have.length(1);
        expect(result.errors[0].message).to.eq('This account is private. You must be a member to view it.');
        expect(result.data).to.be.null;
      }

      expect(createPaymentIntentStub).to.not.have.been.called;
    });

    it('lets the admins of a private account start a payment to it', async () => {
      const result = await callMutationForPrivateCollective(collectiveAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.createStripePaymentIntent.id).to.eq('pi_test');
    });
  });
});
