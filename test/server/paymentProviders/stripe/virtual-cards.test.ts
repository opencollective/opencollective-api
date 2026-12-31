import { expect } from 'chai';
import config from 'config';
import { has } from 'lodash';
import { createSandbox, SinonSpy, type SinonStub } from 'sinon';
import type Stripe from 'stripe';

import ExpenseStatus from '../../../../server/constants/expense-status';
import PlatformConstants from '../../../../server/constants/platform';
import VirtualCardProviders from '../../../../server/constants/virtual-card-providers';
import * as budget from '../../../../server/lib/budget';
import emailLib from '../../../../server/lib/email';
import stripe from '../../../../server/lib/stripe';
import models, { type Collective, sequelize, User, VirtualCard } from '../../../../server/models';
import {
  processAuthorization,
  processCardUpdate,
  processTransaction,
  updateVirtualCardLimit,
} from '../../../../server/paymentProviders/stripe/virtual-cards';
import * as utils from '../../../../server/paymentProviders/utils';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeTransaction,
  fakeUser,
  fakeVirtualCard,
} from '../../../test-helpers/fake-data';
import * as testUtils from '../../../utils';

describe('server/paymentProviders/stripe/virtual-cards', () => {
  const sandbox = createSandbox();
  let sendMessage: SinonSpy, collectiveAdmin: User, collective: Collective, user: User, host: Collective;

  afterEach(sandbox.restore);
  beforeEach(testUtils.resetTestDB);
  beforeEach(async () => {
    sandbox
      .stub(budget, 'getBalanceAmount')
      .callsFake(() => Promise.resolve({ CollectiveId: 7, currency: 'USD', value: 200 }));
    sandbox.stub(stripe.issuing.authorizations, 'approve').callsFake(() =>
      Promise.resolve({
        approved: true,
      } as Stripe.Response<Stripe.Issuing.Authorization>),
    );

    sendMessage = sandbox.spy(emailLib, 'sendMessage');
    host = await fakeCollective({ id: PlatformConstants.PlatformCollectiveId, hasMoneyManagement: true });
    await fakeConnectedAccount({
      CollectiveId: host.id,
      service: 'stripe',
      token: '33b5e94d-9815-4ebc-b970-3612b6aec332',
      data: {
        stripeEndpointSecret: 'stripeEndpointSecret',
      },
    });
    collectiveAdmin = await fakeUser({ email: 'emailbcc@opencollective.com' });
    collective = await fakeCollective({
      HostCollectiveId: host.id,
      admin: collectiveAdmin.collective,
      name: 'Open Collective',
    });
    user = await fakeUser();
    sandbox
      .stub(utils, 'getOrCreateVendor')
      .callsFake(() => Promise.resolve({ id: user.id, name: 'stripe' } as Collective));
  });

  afterEach(() => sandbox.restore());

  it('sends an email to collective admins about Stripe card purchase', async () => {
    await fakeVirtualCard({
      id: 'card_BM7mGwp1Ea8RtL',
      CollectiveId: collective.id,
      HostCollectiveId: host.id,
      provider: VirtualCardProviders.STRIPE,
      UserId: user.id,
    });

    const stripeAuthorization = {
      id: 'stripe_auth_id',
      card: { id: 'card_BM7mGwp1Ea8RtL' },
      /* eslint-disable camelcase */
      pending_request: {
        currency: 'USD',
        amount: 100,
      },
      merchant_data: {
        network_id: '3433223',
        name: 'Public Mobile',
      },
      /* eslint-enable camelcase */
      created: new Date().getTime() / 1000,
    };
    const stripeEvent = {
      data: {
        object: stripeAuthorization,
      },
    } as Stripe.Event;
    const expense = await processAuthorization(stripeEvent);
    await testUtils.waitForCondition(() => sendMessage.callCount === 1);
    const [emailTo, subject, body] = sendMessage.getCall(0).args;
    expect(emailTo).to.equal(collectiveAdmin.email);
    expect(subject).to.equal('Virtual Card Purchase');
    expect(body).to.contain('A card attached to Open Collective was charged $1.00.');
    expect(body).to.contain(`<a href="${config.host.website}/permalink/${expense.publicId}"`);
  });
  describe('authorizations', () => {
    let approve: SinonStub, decline: SinonStub;

    const authorize = (id: string, amount: number) =>
      processAuthorization({
        data: {
          object: {
            id,
            card: { id: 'card_purchases' },
            /* eslint-disable camelcase */
            pending_request: { currency: 'usd', amount },
            merchant_data: { network_id: '3433223', name: 'Store' },
            /* eslint-enable camelcase */
            created: Math.floor(Date.now() / 1000),
          },
        },
      } as Stripe.Event);

    const countHolds = () =>
      models.Expense.count({ where: { VirtualCardId: 'card_purchases', status: ExpenseStatus.PROCESSING } });

    beforeEach(async () => {
      approve = stripe.issuing.authorizations.approve as SinonStub;
      decline = sandbox.stub(stripe.issuing.authorizations, 'decline').resolves();
      await fakeVirtualCard({
        id: 'card_purchases',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        provider: VirtualCardProviders.STRIPE,
        UserId: user.id,
      });
      (budget.getBalanceAmount as SinonStub).restore();
      await fakeTransaction({ CollectiveId: collective.id, HostCollectiveId: host.id, amount: 10000 });
    });

    it('approves a purchase of the whole balance, and declines the next one', async () => {
      const expense = await authorize('iauth_1', 10000);
      expect(expense.status).to.equal(ExpenseStatus.PROCESSING);
      await expect(authorize('iauth_2', 100)).to.be.rejectedWith('Balance not sufficient');

      expect(approve).to.have.been.calledOnceWith('iauth_1');
      // eslint-disable-next-line camelcase
      expect(decline).to.have.been.calledOnceWith('iauth_2', { metadata: { oc_decline_code: 'collective_balance' } });
      expect(await countHolds()).to.equal(1);
    });

    it('approves the checks of a card, made with an amount of 0', async () => {
      await authorize('iauth_1', 0);
      expect(approve).to.have.been.calledOnceWith('iauth_1');
      expect(await countHolds()).to.equal(0);
    });

    it('does not approve a purchase whose expense cannot be recorded with its item', async () => {
      sandbox.stub(models.ExpenseItem, 'create').rejects(new Error('Test error'));
      await expect(authorize('iauth_1', 10000)).to.be.rejectedWith('Test error');
      expect(approve).to.not.have.been.called;
      expect(await models.Expense.count({ where: { VirtualCardId: 'card_purchases' }, paranoid: false })).to.equal(0);
    });

    it('keeps the expense of an approved purchase when its activity cannot be created', async () => {
      sandbox.stub(models.Activity, 'create').rejects(new Error('Test error'));
      await expect(authorize('iauth_1', 10000)).to.be.rejectedWith('Test error');
      expect(approve).to.have.been.calledOnceWith('iauth_1');
      expect(await countHolds()).to.equal(1);
    });

    it('never approves more than the balance when two purchases are made at the same time', async () => {
      const { getBalanceAmount } = budget;
      let nbReads = 0;
      sandbox.stub(budget, 'getBalanceAmount').callsFake(async (...args) => {
        const balance = await getBalanceAmount(...args);
        nbReads += 1;
        await testUtils.waitForCondition(() => nbReads === 2); // Wait until both purchases have read the balance
        return balance;
      });
      await Promise.allSettled([authorize('iauth_1', 10000), authorize('iauth_2', 10000)]);
      expect(approve.callCount + decline.callCount).to.equal(2);
      expect(approve.callCount).to.be.at.most(1);
      expect(await countHolds()).to.equal(approve.callCount); // A declined purchase doesn't hold any funds
    });

    it('keeps the funds of a purchase on hold without a cardholder profile', async () => {
      await user.destroy();
      await authorize('iauth_1', 10000);
      await expect(authorize('iauth_2', 10000)).to.be.rejectedWith('Balance not sufficient');

      expect(approve).to.have.been.calledOnceWith('iauth_1');
      expect(await countHolds()).to.equal(1);
    });

    it('declines the purchases of a frozen account, but still records those approved before', async () => {
      await authorize('iauth_1', 4000);
      await collective.freeze('Please contact us', false);
      await expect(authorize('iauth_2', 1000)).to.be.rejectedWith('This account is frozen');
      expect(approve).to.have.been.calledOnceWith('iauth_1');
      // eslint-disable-next-line camelcase
      expect(decline).to.have.been.calledOnceWith('iauth_2', { metadata: { oc_decline_code: 'collective_frozen' } });

      const charge = await processTransaction({
        id: 'ipi_1',
        card: 'card_purchases',
        amount: -4000,
        currency: 'usd',
        type: 'capture',
        authorization: 'iauth_1',
        /* eslint-disable-next-line camelcase */
        merchant_data: { network_id: '3433223', name: 'Store' },
        created: Math.floor(Date.now() / 1000),
      } as unknown as Stripe.Issuing.Transaction);
      expect(charge.status).to.equal(ExpenseStatus.PAID);

      await collective.unfreeze('Thank you', '');
      await authorize('iauth_3', 1000);
      expect(approve).to.have.been.calledWith('iauth_3');
    });
  });

  describe('zero-decimal currencies (JPY)', () => {
    let jpyCollective, virtualCard: VirtualCard;

    const makeAuthorizationEvent = (amount: number) =>
      ({
        data: {
          object: {
            id: `stripe_auth_${amount}`,
            card: { id: 'card_jpy' },
            /* eslint-disable camelcase */
            pending_request: { currency: 'jpy', amount },
            merchant_data: { network_id: '3433223', name: 'Tokyo Store' },
            /* eslint-enable camelcase */
            created: new Date().getTime() / 1000,
          },
        },
      }) as Stripe.Event;

    beforeEach(async () => {
      await host.update({ currency: 'JPY' });
      jpyCollective = await fakeCollective({ HostCollectiveId: host.id, currency: 'JPY' });
      virtualCard = await fakeVirtualCard({
        id: 'card_jpy',
        CollectiveId: jpyCollective.id,
        HostCollectiveId: host.id,
        provider: VirtualCardProviders.STRIPE,
        UserId: user.id,
        currency: 'JPY',
      });
      // ¥1,000 balance, stored in cents
      (budget.getBalanceAmount as SinonStub).restore();
      await fakeTransaction({
        CollectiveId: jpyCollective.id,
        HostCollectiveId: host.id,
        amount: 100000,
        currency: 'JPY',
        hostCurrency: 'JPY',
      });
    });

    it('declines an authorization larger than the balance', async () => {
      const decline = sandbox.stub(stripe.issuing.authorizations, 'decline').resolves();
      // ¥50,000, sent by Stripe as 50000
      await expect(processAuthorization(makeAuthorizationEvent(50000))).to.be.rejectedWith('Balance not sufficient');
      expect(decline.calledOnce).to.be.true;
      expect(stripe.issuing.authorizations.approve as SinonStub).to.not.have.been.called;
      expect(await models.Expense.count({ where: { VirtualCardId: virtualCard.id } })).to.equal(0);
    });

    it('approves an authorization within the balance and records the amount in cents', async () => {
      // ¥500, sent by Stripe as 500
      const expense = await processAuthorization(makeAuthorizationEvent(500));
      expect(stripe.issuing.authorizations.approve as SinonStub).to.have.been.calledOnce;
      expect(expense.currency).to.equal('JPY');
      expect(expense.amount).to.equal(50000);
      const items = await models.ExpenseItem.findAll({ where: { ExpenseId: expense.id } });
      expect(items.map(item => item.amount)).to.deep.equal([50000]);
    });

    it('records settled transactions in cents', async () => {
      const expense = await processTransaction({
        id: 'ipi_jpy',
        card: 'card_jpy',
        amount: -50000, // ¥50,000
        currency: 'jpy',
        type: 'capture',
        authorization: null,
        /* eslint-disable-next-line camelcase */
        merchant_data: { network_id: '3433223', name: 'Tokyo Store' },
        created: Math.floor(Date.now() / 1000),
      } as unknown as Stripe.Issuing.Transaction);

      expect(expense.amount).to.equal(5000000);
      const debit = await models.Transaction.findOne({ where: { ExpenseId: expense.id, type: 'DEBIT' } });
      expect(debit.currency).to.equal('JPY');
      expect(debit.netAmountInCollectiveCurrency).to.equal(-5000000);
    });

    it('sends spending limits to Stripe in JPY units', async () => {
      const update = sandbox.stub(stripe.issuing.cards, 'update').resolves();
      virtualCard.host = host;
      await updateVirtualCardLimit(virtualCard, 1000000); // ¥10,000
      expect(update.firstCall.args[1].spending_controls.spending_limits[0].amount).to.equal(10000);
    });

    it('stores spending limits received from Stripe in cents', async () => {
      await processCardUpdate({
        data: {
          object: {
            id: 'card_jpy',
            currency: 'jpy',
            /* eslint-disable-next-line camelcase */
            spending_controls: { spending_limits: [{ amount: 10000, interval: 'monthly' }] },
          },
        },
      } as unknown as Stripe.Event);
      await virtualCard.reload();
      expect(virtualCard.spendingLimitAmount).to.equal(1000000);
    });
  });

  describe('refunds', () => {
    const makeRefund = (id: string) =>
      ({
        id,
        card: 'card_refund',
        amount: 1500,
        currency: 'usd',
        type: 'refund',
        authorization: null,
        /* eslint-disable-next-line camelcase */
        merchant_data: { network_id: '3433223', name: 'Refunding Store' },
        created: Math.floor(Date.now() / 1000),
      }) as unknown as Stripe.Issuing.Transaction;

    beforeEach(async () => {
      await fakeVirtualCard({
        id: 'card_refund',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        provider: VirtualCardProviders.STRIPE,
        UserId: user.id,
      });
    });

    it('records a refund only once when Stripe sends it again', async () => {
      await processTransaction(makeRefund('ipi_refund_1'));
      await processTransaction(makeRefund('ipi_refund_1'));
      await processTransaction(makeRefund('ipi_refund_2'));

      const credits = await models.Transaction.findAll({
        where: { CollectiveId: collective.id, type: 'CREDIT', isRefund: true },
        order: [['id', 'ASC']],
      });
      expect(credits.map(t => t.data.refundTransactionId)).to.deep.equal(['ipi_refund_1', 'ipi_refund_2']);
      expect(credits.map(t => t.amount)).to.deep.equal([1500, 1500]);
    });

    it('records a refund only once when it is processed twice at the same time', async function () {
      if (!has(config, 'redis.serverUrl')) {
        this.skip(); // The lock is held in Redis
      }

      const { createDoubleEntry } = models.Transaction;
      const createStub = sandbox.stub(models.Transaction, 'createDoubleEntry').callsFake(async payload => {
        // Wait for the other call, unless the lock holds it
        await testUtils.waitForCondition(() => createStub.callCount === 2, { timeout: 300 }).catch(() => {});
        return createDoubleEntry.call(models.Transaction, payload);
      });
      await Promise.all([
        processTransaction(makeRefund('ipi_refund_1')),
        processTransaction(makeRefund('ipi_refund_1')),
      ]);

      const credits = await models.Transaction.findAll({
        where: { CollectiveId: collective.id, type: 'CREDIT', isRefund: true },
      });
      expect(credits.map(t => t.amount)).to.deep.equal([1500]);
    });

    it('finds the same refund transactions as the former JSON path query, through the indexed expression', async () => {
      const otherCollective = await fakeCollective({ HostCollectiveId: host.id });
      const matching = await fakeTransaction({ CollectiveId: collective.id, data: { refundTransactionId: 'ipi_a' } });
      await fakeTransaction({ CollectiveId: otherCollective.id, data: { refundTransactionId: 'ipi_b' } });
      const deleted = await fakeTransaction({ CollectiveId: collective.id, data: { refundTransactionId: 'ipi_c' } });
      await deleted.destroy();
      await fakeTransaction({ CollectiveId: collective.id, data: { transaction: { refundTransactionId: 'ipi_d' } } });
      await fakeTransaction({ CollectiveId: collective.id, data: null });

      const formerQuery = (CollectiveId: number, refundTransactionId: string) =>
        models.Transaction.findOne({ where: { CollectiveId, data: { refundTransactionId } } });

      const cases: Array<[number, string]> = [
        [collective.id, 'ipi_a'],
        [otherCollective.id, 'ipi_a'],
        [otherCollective.id, 'ipi_b'],
        [collective.id, 'ipi_b'],
        [collective.id, 'ipi_c'],
        [collective.id, 'ipi_d'],
        [collective.id, 'ipi_missing'],
        [collective.id, "ipi_' OR 1=1 --"],
      ];
      for (const [CollectiveId, refundTransactionId] of cases) {
        const expected = await formerQuery(CollectiveId, refundTransactionId);
        const actual = await utils.findVirtualCardRefundTransaction(CollectiveId, refundTransactionId);
        expect(actual?.id ?? null, `${CollectiveId} ${refundTransactionId}`).to.equal(expected?.id ?? null);
      }
      expect((await utils.findVirtualCardRefundTransaction(collective.id, 'ipi_a')).id).to.equal(matching.id);

      // The condition must keep the expression of the `transactions__data_refund_txn_id` index
      const querySpy = sandbox.spy(sequelize, 'query');
      await utils.findVirtualCardRefundTransaction(collective.id, 'ipi_a');
      expect(querySpy.firstCall.args[0]).to.include(`"Transaction"."data" ->> 'refundTransactionId' = 'ipi_a'`);
    });
  });

  describe('cards without a spending limit', () => {
    it('stores no limit', async () => {
      const virtualCard = await fakeVirtualCard({
        id: 'card_unlimited',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        provider: VirtualCardProviders.STRIPE,
        spendingLimitAmount: 10000,
        spendingLimitInterval: 'MONTHLY',
      });

      await processCardUpdate({
        data: {
          // eslint-disable-next-line camelcase
          object: { id: 'card_unlimited', currency: 'usd', spending_controls: { spending_limits: [] } },
        },
      } as unknown as Stripe.Event);

      await virtualCard.reload();
      expect(virtualCard.spendingLimitAmount).to.be.null;
      expect(virtualCard.spendingLimitInterval).to.be.null;
    });
  });

  describe('paused cards', () => {
    it('keep the reason of the pause until Stripe reports them as active', async () => {
      const pause = { pauseReason: 'MANUAL', frozenByHostBlock: '2026-03-21T00:00:00.000Z' };
      const virtualCard = await fakeVirtualCard({
        id: 'card_paused',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        provider: VirtualCardProviders.STRIPE,
        data: { status: 'inactive', ...pause },
      });
      const receiveUpdate = async (status: string) => {
        await processCardUpdate({
          data: { object: { id: 'card_paused', currency: 'usd', status } },
        } as unknown as Stripe.Event);
        await virtualCard.reload();
      };

      await receiveUpdate('inactive');
      expect(virtualCard.data).to.deep.equal({ id: 'card_paused', currency: 'usd', status: 'inactive', ...pause });

      await receiveUpdate('active');
      expect(virtualCard.data).to.deep.equal({ id: 'card_paused', currency: 'usd', status: 'active' });
    });
  });

  describe('transactions of unknown cards', () => {
    it('ignores them', async () => {
      const transaction = { id: 'ipi_unknown', card: 'card_unknown' } as unknown as Stripe.Issuing.Transaction;
      expect(await processTransaction(transaction)).to.be.undefined;
    });
  });
});
