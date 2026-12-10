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
});
