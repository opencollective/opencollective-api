/* eslint-disable camelcase */

import { expect } from 'chai';
import config from 'config';
import type { SinonStub } from 'sinon';
import { assert, createSandbox } from 'sinon';
import type Stripe from 'stripe';

import { Service } from '../../../../server/constants/connected-account';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../server/constants/paymentMethods';
import * as sentryLib from '../../../../server/lib/sentry';
import stripe from '../../../../server/lib/stripe';
import models, { Collective, PaymentMethod, User } from '../../../../server/models';
import * as common from '../../../../server/paymentProviders/stripe/common';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeOrder,
  fakePaymentMethod,
  fakeUser,
} from '../../../test-helpers/fake-data';
import * as utils from '../../../utils';
/** `sandbox.stub(obj, key)` replaces the method: cast it back to the sinon stub for chaining. */
const stubOf = (fn: (...args: never[]) => unknown) => fn as SinonStub;

describe('server/paymentProviders/stripe/common', () => {
  describe('#getOrCreateStripeCustomer()', async () => {
    beforeEach(() => utils.resetTestDB());

    const sandbox = createSandbox();
    afterEach(sandbox.restore);

    let collective: Collective, user: User;
    beforeEach(async () => {
      user = await fakeUser();
      collective = await fakeCollective();
      sandbox.stub(stripe.customers, 'create');
    });

    it('creates a new customer on stripe if one does not exist', async () => {
      stubOf(stripe.customers.create).resolves({ id: 'cus_test' });

      const stripeCustomer = await common.getOrCreateStripeCustomer('acc_test', collective, user);

      expect(stripeCustomer).to.equal('cus_test');
      assert.calledWithMatch(stubOf(stripe.customers.create), { email: user.email }, { stripeAccount: 'acc_test' });
    });

    it('returns existing customer', async () => {
      await fakeConnectedAccount({
        CollectiveId: collective.id,
        service: Service.STRIPE_CUSTOMER,
        username: 'cus_test',
        clientId: 'acc_test',
      });

      const stripeCustomer = await common.getOrCreateStripeCustomer('acc_test', collective, user);

      expect(stripeCustomer).to.equal('cus_test');
      assert.notCalled(stubOf(stripe.customers.create));
    });
  });

  describe('#createChargeTransactions()', () => {
    const sandbox = createSandbox();
    beforeEach(() => utils.resetTestDB());
    afterEach(sandbox.restore);

    it('reports a settlement currency that differs from the host currency with ids only', async () => {
      const host = await fakeCollective({ currency: 'EUR', hasMoneyManagement: true });
      await fakeConnectedAccount({ CollectiveId: host.id, service: Service.STRIPE, username: 'acct_test' });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'EUR' });
      const order = await fakeOrder(
        { CollectiveId: collective.id, currency: 'USD', totalAmount: 1000, data: { reqIp: '127.0.0.1' } },
        { withSubscription: false },
      );
      sandbox.stub(stripe.balanceTransactions, 'retrieve').resolves({
        id: 'txn_test',
        amount: 1000,
        currency: 'usd',
        fee_details: [],
      } as unknown as Stripe.Response<Stripe.BalanceTransaction>);
      const reportMessageToSentry = sandbox.stub(sentryLib, 'reportMessageToSentry');

      await common.createChargeTransactions({ id: 'ch_test', balance_transaction: 'txn_test' } as Stripe.Charge, {
        order,
      });

      const currencyMismatchReports = reportMessageToSentry
        .getCalls()
        .filter(call => call.args[0] === 'Stripe currency does not match host currency for order');
      expect(currencyMismatchReports).to.have.length(1);
      expect(currencyMismatchReports[0].args[1].extra).to.deep.equal({
        currency: 'USD',
        hostCurrency: 'EUR',
        balanceTransactionId: 'txn_test',
        hostId: host.id,
        orderId: order.id,
      });
    });
  });

  describe('#getOrClonePaymentMethod()', async () => {
    beforeEach(() => utils.resetTestDB());

    const sandbox = createSandbox();
    afterEach(sandbox.restore);

    let collective: Collective, platformPaymentMethod: PaymentMethod;
    beforeEach(async () => {
      collective = await fakeCollective();

      platformPaymentMethod = await fakePaymentMethod({
        customerId: 'cus_platformcardcustomer',
        token: 'tok_platformcardtoken1234567',
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        CollectiveId: collective.id,
      });

      sandbox.stub(stripe.tokens, 'retrieve');
      sandbox.stub(stripe.paymentMethods, 'create');
      sandbox.stub(stripe.paymentMethods, 'attach');
    });

    it('clones the card payment method if not cloned already', async () => {
      stubOf(stripe.tokens.retrieve).resolves({
        id: 'tok_platformcardtoken1234567',
        card: {
          id: 'card_platform',
          fingerprint: 'fingerprint',
        },
      });

      stubOf(stripe.paymentMethods.create).resolves({
        id: 'pm_aclonedcardinhostaccount',
      });

      stubOf(stripe.paymentMethods.attach).resolves({
        id: 'pm_aclonedcardinhostaccount',
        type: 'card',
        card: {
          fingerprint: 'fingerprint',
        },
      });

      const paymentMethod = await common.getOrCloneCardPaymentMethod(
        platformPaymentMethod,
        collective,
        'acc_host_test',
        'cus_host_test',
      );

      expect(paymentMethod).to.exist;
      expect(paymentMethod.customer).to.equal('cus_host_test');
      expect(paymentMethod.id).to.equal('pm_aclonedcardinhostaccount');

      assert.calledWithMatch(stubOf(stripe.tokens.retrieve), platformPaymentMethod.token);
      assert.calledWithMatch(
        stubOf(stripe.paymentMethods.create),
        { customer: platformPaymentMethod.customerId, payment_method: 'card_platform' },
        { stripeAccount: 'acc_host_test' },
      );

      assert.calledWithMatch(
        stubOf(stripe.paymentMethods.attach),
        'pm_aclonedcardinhostaccount',
        { customer: 'cus_host_test' },
        { stripeAccount: 'acc_host_test' },
      );
    });

    it('return card payment method already cloned', async () => {
      await platformPaymentMethod.update({
        data: {
          ...platformPaymentMethod.data,
          fingerprint: 'fingerprint',
          stripePaymentMethodId: 'card_platform',
          stripePaymentMethodByHostCustomer: {
            cus_host_test: 'pm_aclonedcardinhostaccount',
          },
        },
      });

      const paymentMethod = await common.getOrCloneCardPaymentMethod(
        platformPaymentMethod,
        collective,
        'acc_host_test',
        'cus_host_test',
      );

      expect(paymentMethod).to.exist;
      expect(paymentMethod.customer).to.equal('cus_host_test');
      expect(paymentMethod.id).to.equal('pm_aclonedcardinhostaccount');

      assert.notCalled(stubOf(stripe.tokens.retrieve));
      assert.notCalled(stubOf(stripe.paymentMethods.create));
      assert.notCalled(stubOf(stripe.paymentMethods.attach));
    });
  });

  describe('#attachCardToPlatformCustomer()', async () => {
    beforeEach(() => utils.resetTestDB());

    const sandbox = createSandbox();
    afterEach(sandbox.restore);

    let collective: Collective, paymentMethod: PaymentMethod, user: User;
    beforeEach(async () => {
      collective = await fakeCollective();
      user = await fakeUser();

      paymentMethod = await fakePaymentMethod({
        customerId: undefined,
        token: 'tok_platformcardtoken1234567',
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        CollectiveId: collective.id,
      });

      sandbox.stub(stripe.paymentMethods, 'create');
      sandbox.stub(stripe.paymentMethods, 'attach');
    });

    it('attaches card to platform customer account', async () => {
      stubOf(stripe.paymentMethods.create).resolves({
        id: 'pm_platformcard123456789012',
      });

      stubOf(stripe.paymentMethods.attach).resolves({
        id: 'pm_platformcard123456789012',
        type: 'card',
        card: {
          fingerprint: 'fingerprint',
        },
      });

      await fakeConnectedAccount({
        clientId: config.stripe.accountId,
        username: 'cus_platform',
        CollectiveId: collective.id,
        service: Service.STRIPE_CUSTOMER,
      });

      paymentMethod = await common.attachCardToPlatformCustomer(paymentMethod, collective, user);

      expect(paymentMethod).to.exist;
      expect(paymentMethod.customerId).to.equal('cus_platform');
      expect(paymentMethod.data?.fingerprint).to.equal('fingerprint');
      expect(paymentMethod.data?.stripePaymentMethodId).to.equal('pm_platformcard123456789012');

      assert.calledWithMatch(stubOf(stripe.paymentMethods.create), {
        type: 'card',
        card: { token: 'tok_platformcardtoken1234567' },
      });

      assert.calledWithMatch(stubOf(stripe.paymentMethods.attach), 'pm_platformcard123456789012', {
        customer: 'cus_platform',
      });
    });
  });

  describe('#resolvePaymentMethodForOrder()', async () => {
    beforeEach(() => utils.resetTestDB());

    const sandbox = createSandbox();
    afterEach(sandbox.restore);

    let collective: Collective, paymentMethod, order;
    beforeEach(async () => {
      collective = await fakeCollective();

      await fakeConnectedAccount({
        clientId: config.stripe.accountId,
        username: 'cus_platformcustomer',
        CollectiveId: collective.id,
        service: Service.STRIPE_CUSTOMER,
      });

      paymentMethod = await fakePaymentMethod({
        customerId: 'cus_platformcustomer',
        token: 'tok_platformcardtoken1234567',
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        CollectiveId: collective.id,
        data: {
          stripePaymentMethodId: 'pm_platformcard123456789012',
          fingerprint: 'fingerprint',
        },
      });

      order = await fakeOrder({
        PaymentMethodId: paymentMethod.id,
        FromCollectiveId: collective.id,
      });

      await fakeConnectedAccount({
        clientId: 'acc_host',
        username: 'cus_hostcustomer',
        CollectiveId: collective.id,
        service: Service.STRIPE_CUSTOMER,
      });

      sandbox.stub(stripe.paymentMethods, 'create');
      sandbox.stub(stripe.paymentMethods, 'attach');
    });

    it('clones card to host account', async () => {
      stubOf(stripe.paymentMethods.create).resolves({
        id: 'pm_clonedcard12345678901234',
      });

      stubOf(stripe.paymentMethods.attach).resolves({
        id: 'pm_clonedcard12345678901234',
        type: 'card',
        card: {
          fingerprint: 'fingerprint',
        },
      });

      paymentMethod = await common.resolvePaymentMethodForOrder('acc_host', order);

      expect(paymentMethod).to.exist;
      expect(paymentMethod.customer).to.equal('cus_hostcustomer');
      expect(paymentMethod.id).to.equal('pm_clonedcard12345678901234');

      assert.calledWithMatch(stubOf(stripe.paymentMethods.create), {
        customer: 'cus_platformcustomer',
        payment_method: 'pm_platformcard123456789012',
      });

      assert.calledWithMatch(stubOf(stripe.paymentMethods.attach), 'pm_clonedcard12345678901234', {
        customer: 'cus_hostcustomer',
      });
    });

    it('return existing cloned card', async () => {
      await paymentMethod.update({
        data: {
          ...paymentMethod.data,
          stripePaymentMethodByHostCustomer: {
            cus_hostcustomer: 'pm_clonedcard12345678901234',
          },
        },
      });
      order.paymentMethod = paymentMethod;

      paymentMethod = await common.resolvePaymentMethodForOrder('acc_host', order);

      expect(paymentMethod).to.exist;
      expect(paymentMethod.customer).to.equal('cus_hostcustomer');
      expect(paymentMethod.id).to.equal('pm_clonedcard12345678901234');

      assert.notCalled(stubOf(stripe.paymentMethods.create));
      assert.notCalled(stubOf(stripe.paymentMethods.attach));
    });

    it('return platform card for platform host', async () => {
      const resolvedPM = await common.resolvePaymentMethodForOrder(config.stripe.accountId, order);

      expect(resolvedPM.id).to.equal(paymentMethod.data.stripePaymentMethodId);

      assert.notCalled(stubOf(stripe.paymentMethods.create));
      assert.notCalled(stubOf(stripe.paymentMethods.attach));
    });

    it('return same card if it exists on host account', async () => {
      order.paymentMethod = await fakePaymentMethod({
        customerId: 'cus_hostcustomer',
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        CollectiveId: collective.id,
        data: {
          stripeAccount: 'acc_host',
          stripePaymentMethodId: 'pm_clonedcard12345678901234',
          fingerprint: 'fingerprint',
        },
      });

      const resolvedPM = await common.resolvePaymentMethodForOrder('acc_host', order);

      expect(resolvedPM.id).to.equal(order.paymentMethod.data.stripePaymentMethodId);

      assert.notCalled(stubOf(stripe.paymentMethods.create));
      assert.notCalled(stubOf(stripe.paymentMethods.attach));
    });

    it('throws error if card is from another connected account', async () => {
      order.paymentMethod = await fakePaymentMethod({
        customerId: 'cus_anotherhostcustomer',
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        CollectiveId: collective.id,
        data: {
          stripeAccount: 'acc_anotherhost',
          stripePaymentMethodId: 'pm_clonedcard12345678901234',
          fingerprint: 'fingerprint',
        },
      });

      await expect(common.resolvePaymentMethodForOrder('acc_host', order)).to.eventually.be.rejectedWith(
        Error,
        'Cannot clone payment method that are not attached to the platform account',
      );

      assert.notCalled(stubOf(stripe.paymentMethods.create));
      assert.notCalled(stubOf(stripe.paymentMethods.attach));
    });

    it('throws error if card is from connected account and host is platform', async () => {
      order.paymentMethod = await fakePaymentMethod({
        customerId: 'cus_hostcustomer',
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        CollectiveId: collective.id,
        data: {
          stripeAccount: 'acc_host',
          stripePaymentMethodId: 'pm_clonedcard12345678901234',
          fingerprint: 'fingerprint',
        },
      });

      await expect(common.resolvePaymentMethodForOrder(config.stripe.accountId, order)).to.eventually.be.rejectedWith(
        Error,
        'Cannot clone payment method from connected account to platform account',
      );

      assert.notCalled(stubOf(stripe.paymentMethods.create));
      assert.notCalled(stubOf(stripe.paymentMethods.attach));
    });
  });

  describe('#createOrRetrievePaymentMethodFromSetupIntent()', () => {
    beforeEach(() => utils.resetTestDB());

    const sandbox = createSandbox();
    afterEach(sandbox.restore);

    let collective: Collective, otherAccountPaymentMethod: PaymentMethod;
    beforeEach(async () => {
      collective = await fakeCollective();
      await fakeConnectedAccount({
        CollectiveId: collective.id,
        service: Service.STRIPE_CUSTOMER,
        username: 'cus_test',
        clientId: 'acc_host',
      });

      // A payment method from another account, with no Stripe payment method id
      otherAccountPaymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.COLLECTIVE,
        data: {},
      });

      sandbox.stub(stripe.paymentMethods, 'retrieve').callsFake(async (id: string) => {
        if (id === 'pm_bancontact') {
          return {
            id,
            type: 'bancontact',
            bancontact: {},
            customer: 'cus_test',
          } as Stripe.Response<Stripe.PaymentMethod>;
        } else if (id === 'pm_sepa') {
          return {
            id,
            type: 'sepa_debit',
            sepa_debit: { bank_code: '123', last4: '4242' },
            customer: 'cus_test',
          } as Stripe.Response<Stripe.PaymentMethod>;
        }
        throw new Error(`Unexpected payment method ${id}`);
      });
      sandbox.stub(stripe.setupIntents, 'retrieve');
    });

    const bancontactSetupIntent = (status: string, generatedSepaDebit: string | null) =>
      ({
        id: 'seti_test',
        status,
        usage: 'off_session',
        customer: 'cus_test',
        payment_method: 'pm_bancontact',
        latest_attempt: {
          id: 'setatt_test',
          payment_method_details: {
            type: 'bancontact',
            bancontact: { generated_sepa_debit: generatedSepaDebit },
          },
        },
      }) as unknown as Stripe.SetupIntent;

    it('rejects a Bancontact setup intent that has no generated SEPA debit yet', async () => {
      await expect(
        common.createOrRetrievePaymentMethodFromSetupIntent(bancontactSetupIntent('requires_action', null)),
      ).to.be.rejectedWith(Error, 'Bancontact setup intent is not completed yet');
    });

    it('refreshes a stored Bancontact payment method that has no generated SEPA debit yet', async () => {
      await expect(common.createOrRetrievePaymentMethodFromSetupIntent(bancontactSetupIntent('requires_action', null)))
        .to.be.rejected;
      const bancontactPaymentMethod = await models.PaymentMethod.findOne({
        where: { data: { stripePaymentMethodId: 'pm_bancontact' } },
      });
      expect(bancontactPaymentMethod.CollectiveId).to.equal(collective.id);

      // Still not completed: rejected again
      await expect(
        common.createOrRetrievePaymentMethodFromSetupIntent(bancontactSetupIntent('requires_action', null)),
      ).to.be.rejectedWith(Error, 'Bancontact setup intent is not completed yet');

      // Once completed, returns the generated SEPA debit payment method of the account
      const paymentMethod = await common.createOrRetrievePaymentMethodFromSetupIntent(
        bancontactSetupIntent('succeeded', 'pm_sepa'),
      );
      expect(paymentMethod.id).to.not.equal(otherAccountPaymentMethod.id);
      expect(paymentMethod.CollectiveId).to.equal(collective.id);
      expect(paymentMethod.type).to.equal(PAYMENT_METHOD_TYPE.SEPA_DEBIT);
      expect(paymentMethod.data.stripePaymentMethodId).to.equal('pm_sepa');
    });
  });

  describe('#createOrRetrievePaymentMethodFromSetupIntent() without a payment method', () => {
    it('reports the setup intent status', async () => {
      const setupIntent = { status: 'requires_payment_method', payment_method: null } as unknown as Stripe.SetupIntent;

      await expect(common.createOrRetrievePaymentMethodFromSetupIntent(setupIntent)).to.be.rejectedWith(
        'Invalid setup intent status: requires_payment_method',
      );
    });
  });
});
