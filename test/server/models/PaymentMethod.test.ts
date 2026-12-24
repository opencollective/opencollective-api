import { expect } from 'chai';
import config from 'config';
import nock from 'nock';
import { SinonFakeTimers, useFakeTimers } from 'sinon';

import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import roles from '../../../server/constants/roles';
import models, { Collective, Order, PaymentMethod, User } from '../../../server/models';
import { randEmail } from '../../stores';
import { fakeOrder, fakeOrganization, fakePaymentMethod, fakeUser } from '../../test-helpers/fake-data';
import * as utils from '../../utils';

describe('server/models/PaymentMethod', () => {
  let timer: SinonFakeTimers,
    user: User,
    collective: Collective,
    organization: Collective,
    paymentMethod: PaymentMethod;

  before(async () => {
    nock('https://data.fixer.io')
      .get(/.*/)
      .query({ access_key: config.fixer.accessKey, base: 'EUR', symbols: 'USD' }) // eslint-disable-line camelcase
      .reply(200, { base: 'EUR', date: '2017-09-01', rates: { USD: 1.192 } });
    await utils.resetTestDB();
    timer = useFakeTimers({ now: new Date('2017-09-01 00:00:00').getTime(), toFake: ['Date'] });
  });
  after(() => {
    timer.restore();
    nock.cleanAll();
  });

  describe('validation', () => {
    it('validates the token for Stripe', done => {
      models.PaymentMethod.create({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        token: 'invalid token',
      }).catch(e => {
        expect(e.message).to.equal('Invalid Stripe token invalid token');
        done();
      });
    });

    it('requires a token for payment methods that need one', async () => {
      const tokenRequired = [
        { service: PAYMENT_METHOD_SERVICE.STRIPE, type: PAYMENT_METHOD_TYPE.CREDITCARD },
        { service: PAYMENT_METHOD_SERVICE.STRIPE, type: PAYMENT_METHOD_TYPE.US_BANK_ACCOUNT },
        { service: PAYMENT_METHOD_SERVICE.STRIPE, type: PAYMENT_METHOD_TYPE.SEPA_DEBIT },
        { service: PAYMENT_METHOD_SERVICE.PAYPAL, type: PAYMENT_METHOD_TYPE.ADAPTIVE },
        { service: PAYMENT_METHOD_SERVICE.PAYPAL, type: PAYMENT_METHOD_TYPE.SUBSCRIPTION },
      ];

      for (const { service, type } of tokenRequired) {
        await expect(models.PaymentMethod.create({ service, type, token: null })).to.be.rejectedWith(
          `${service} payment method requires a token`,
        );
      }
    });

    it('allows payment methods that are legitimately created without a token', async () => {
      const tokenless = [
        { service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE, type: PAYMENT_METHOD_TYPE.COLLECTIVE },
        { service: PAYMENT_METHOD_SERVICE.PAYPAL, type: PAYMENT_METHOD_TYPE.PAYMENT },
        { service: PAYMENT_METHOD_SERVICE.PAYPAL, type: PAYMENT_METHOD_TYPE.PAYOUT },
        { service: PAYMENT_METHOD_SERVICE.WISE, type: PAYMENT_METHOD_TYPE.BANK_TRANSFER },
        { service: PAYMENT_METHOD_SERVICE.STRIPE, type: PAYMENT_METHOD_TYPE.VIRTUAL_CARD },
        { service: PAYMENT_METHOD_SERVICE.STRIPE, type: PAYMENT_METHOD_TYPE.MANUAL },
        { service: PAYMENT_METHOD_SERVICE.STRIPE, type: PAYMENT_METHOD_TYPE.PAYMENT_INTENT },
      ];

      for (const { service, type } of tokenless) {
        const pm = await models.PaymentMethod.create({ service, type, token: null, currency: 'USD' });
        expect(pm.id).to.exist;
      }
    });
  });

  describe('instance methods', () => {
    before('create a user', () =>
      models.User.createUserWithCollective({
        email: randEmail(),
        name: 'Xavier',
      }).then(u => (user = u)),
    );
    before('create a collective', () =>
      models.Collective.create({
        name: 'BrusselsTogether',
        currency: 'EUR',
      }).then(c => (collective = c)),
    );
    before('create an organization', () =>
      models.Collective.create({ name: 'pubnub', currency: 'USD' }).then(o => (organization = o)),
    );
    before('create a payment method', () =>
      models.PaymentMethod.create({
        name: '4242',
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        token: 'tok_123456781234567812345678',
        CollectiveId: organization.id,
        monthlyLimitPerMember: 10000,
      }).then(pm => (paymentMethod = pm)),
    );
    before('create many transactions', () =>
      models.Transaction.createMany(
        [
          { netAmountInCollectiveCurrency: -500 },
          { netAmountInCollectiveCurrency: -200 },
          { netAmountInCollectiveCurrency: -1000 },
        ],
        {
          CreatedByUserId: user.id,
          FromCollectiveId: collective.id,
          CollectiveId: organization.id,
          PaymentMethodId: paymentMethod.id,
          currency: collective.currency,
          HostCollectiveId: collective.id,
          type: 'DEBIT',
        },
      ),
    );

    it("computes the balance in the currency of the payment method's collective", async () => {
      const balance = await paymentMethod.getBalanceForUser(user);
      expect(balance.currency).to.equal(organization.currency);
      expect(balance.amount).to.equal(7974); // $100 - (€5 + €2 + €10)
    });
  });

  describe('canBeUsedForOrder', () => {
    let admin: User, otherAdmin: User, order: Order;

    before(async () => {
      admin = await fakeUser();
      otherAdmin = await fakeUser();
      const organization = await fakeOrganization({ admin });
      await organization.addUserWithRole(otherAdmin, roles.ADMIN);
      order = await fakeOrder({ FromCollectiveId: organization.id, CreatedByUserId: admin.id });
      await Promise.all([admin.populateRoles(), otherAdmin.populateRoles()]);
    });

    const fakePaymentMethodOfOrganization = ({ service, type, saved }) =>
      fakePaymentMethod({ service, type, saved, CollectiveId: order.FromCollectiveId, CreatedByUserId: admin.id });

    for (const saved of [null, false]) {
      it(`only lets the admin who added a card use it when it is not saved (saved: ${saved})`, async () => {
        const card = await fakePaymentMethodOfOrganization({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
          saved,
        });

        expect(await card.canBeUsedForOrder(order, admin)).to.be.true;
        await expect(card.canBeUsedForOrder(order, otherAdmin)).to.be.rejectedWith(
          'This payment method was not saved and can only be used by the user that created it',
        );
      });
    }

    it('lets all the admins keep the card of a contribution that already uses it', async () => {
      const card = await fakePaymentMethodOfOrganization({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        saved: false,
      });
      const { FromCollectiveId, CollectiveId } = order;
      const orderPaidWithCard = await fakeOrder({ FromCollectiveId, CollectiveId, PaymentMethodId: card.id });

      expect(await card.canBeUsedForOrder(orderPaidWithCard, otherAdmin)).to.be.true;
    });

    it('lets all the admins use a saved card', async () => {
      const card = await fakePaymentMethodOfOrganization({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        saved: true,
      });

      expect(await card.canBeUsedForOrder(order, admin)).to.be.true;
      expect(await card.canBeUsedForOrder(order, otherAdmin)).to.be.true;
    });

    it('lets all the admins use the internal payment methods, which are never saved', async () => {
      const hostPaymentMethod = await fakePaymentMethodOfOrganization({
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.HOST,
        saved: false,
      });

      expect(await hostPaymentMethod.canBeUsedForOrder(order, otherAdmin)).to.be.true;
    });
  });
});
