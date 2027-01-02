import { expect } from 'chai';
import { QueryTypes } from 'sequelize';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';

import { CollectiveType } from '../../../server/constants/collectives';
import type { SupportedCurrency } from '../../../server/constants/currencies';
import ExpenseStatuses from '../../../server/constants/expense-status';
import OrderStatuses from '../../../server/constants/order-status';
import { TransactionKind } from '../../../server/constants/transaction-kind';
import { TransactionTypes } from '../../../server/constants/transactions';
import {
  getBalanceAmount,
  getBalances,
  getBalanceTimeSeries,
  getBlockedContributionsCount,
  getBudgetVersion,
  getContributionsAndContributorsCount,
  getCurrentCollectiveBalances,
  getCurrentCollectiveTransactionStats,
  getCurrentConsolidatedBalances,
  getHistoricalCollectiveBalances,
  getSumCollectivesAmountSpent,
  getTotalAmountPaidExpenses,
  getTotalAmountReceivedAmount,
  getTotalAmountReceivedTimeSeries,
  getTotalAmountSpentAmount,
  getTotalAmountSpentTimeSeries,
  getTotalMoneyManagedAmount,
  getYearlyBudgets,
  lockCollectiveBalance,
  sumCollectivesTransactions,
} from '../../../server/lib/budget';
import * as libcurrency from '../../../server/lib/currency';
import models, { Collective, sequelize, User } from '../../../server/models';
import {
  fakeCollective,
  fakeExpense,
  fakeHost,
  fakeOrder,
  fakeTransaction,
  fakeUser,
} from '../../test-helpers/fake-data';
import { makeRequest, resetTestDB } from '../../utils';

describe('server/lib/budget', () => {
  before(resetTestDB);

  describe('lockCollectiveBalance', () => {
    const getLockTimeout = async transaction => {
      const [{ lockTimeout }] = await sequelize.query<{ lockTimeout: string }>(
        `SELECT current_setting('lock_timeout') AS "lockTimeout"`,
        { type: QueryTypes.SELECT, transaction },
      );
      return lockTimeout;
    };

    it('throws a retryable error when the lock is held for longer than the timeout', async () => {
      const collective = await fakeCollective();
      let releaseHolder;
      const holderReleased = new Promise(resolve => (releaseHolder = resolve));
      let holderLocked;
      const holderHasLock = new Promise(resolve => (holderLocked = resolve));
      const holder = sequelize.transaction(async transaction => {
        await lockCollectiveBalance(collective.id, transaction);
        holderLocked();
        await holderReleased;
      });

      try {
        await holderHasLock;
        await expect(
          sequelize.transaction(transaction => lockCollectiveBalance(collective.id, transaction, { timeoutMs: 50 })),
        ).to.be.rejectedWith('Another operation on this account balance is in progress, please try again in a moment.');
      } finally {
        releaseHolder();
        await holder;
      }

      // Once released, the lock can be taken again
      await sequelize.transaction(transaction => lockCollectiveBalance(collective.id, transaction, { timeoutMs: 50 }));
    });

    it("restores the transaction's previous lock_timeout", async () => {
      const collective = await fakeCollective();
      await sequelize.transaction(async transaction => {
        await sequelize.query(`SET LOCAL lock_timeout = '42s'`, { transaction });
        await lockCollectiveBalance(collective.id, transaction, { timeoutMs: 50 });
        expect(await getLockTimeout(transaction)).to.eq('42s');
      });
    });
  });

  describe('getYearlyBudget', () => {
    it('returns 0 for collective without transactions', async () => {
      const collective = await fakeCollective();
      const yearlyBudgets = await getYearlyBudgets([collective.id]);
      expect(yearlyBudgets[collective.id].value).to.equal(0);
    });

    it('calculates the budget', async () => {
      const collective = await fakeCollective();

      // Deleted transactions should be ignored
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 10e2, deletedAt: new Date() },
        { createDoubleEntry: true },
      );

      // One-time transactions older than 12 months should be ignored
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 10e2, createdAt: new Date('2020-01-01') },
        { createDoubleEntry: true },
      );

      // Monthly contribs: ($7.50/month * 12 = $90) + ($5/month * 12 = $60) = $150
      await fakeOrder(
        { CollectiveId: collective.id, totalAmount: 750, interval: 'month' },
        { withSubscription: true, withTransactions: true },
      );
      await fakeOrder(
        { CollectiveId: collective.id, totalAmount: 500, interval: 'month' },
        { withSubscription: true, withTransactions: true },
      );

      // Yearly contribs: $15/year + $30/year = $45
      await fakeOrder(
        { CollectiveId: collective.id, totalAmount: 1500, interval: 'year' },
        { withSubscription: true, withTransactions: true },
      );
      await fakeOrder(
        { CollectiveId: collective.id, totalAmount: 3000, interval: 'year' },
        { withSubscription: true, withTransactions: true },
      );

      // Recent one-time: $10
      await fakeOrder(
        { CollectiveId: collective.id, totalAmount: 1000, interval: null },
        { withSubscription: false, withTransactions: true },
      );

      // Cancelled subscriptions (count as one-time): $10 x 3 = $30
      const cancelledOrder = await fakeOrder(
        { totalAmount: 1000, interval: 'month', status: OrderStatuses.CANCELLED },
        { withSubscription: true },
      );
      await cancelledOrder.Subscription.deactivate();
      const cancelledOrderTransactionValues = {
        type: TransactionTypes.CREDIT,
        kind: TransactionKind.CONTRIBUTION,
        CollectiveId: collective.id,
        OrderId: cancelledOrder.id,
        amount: cancelledOrder.totalAmount,
      } as const;

      await fakeTransaction(cancelledOrderTransactionValues, { createDoubleEntry: true });
      await fakeTransaction(cancelledOrderTransactionValues, { createDoubleEntry: true });
      await fakeTransaction(cancelledOrderTransactionValues, { createDoubleEntry: true });

      // Total should be the sum of all the above:
      // - Active Contributions: $150.00 + $45.00 = 195.00
      // - Past Contributions: $10.00 + $30.00
      // = Total: $235.00
      const yearlyBudgets = await getYearlyBudgets([collective.id]);
      expect(yearlyBudgets[collective.id].value).to.equal(235e2);
    });
  });

  describe('sumCollectivesTransactions', () => {
    it('sums correctly', async () => {
      const collective = await fakeCollective();

      // Fixed dates: `endDate` is exclusive, so a transaction created in the same millisecond as a
      // "now" end date would be left out of the sum.
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 20e2, createdAt: new Date('2024-01-10') },
        { createDoubleEntry: true },
      );

      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 30e2, createdAt: new Date('2024-01-20') },
        { createDoubleEntry: true },
      );

      const txs = await sumCollectivesTransactions([collective.id], {
        column: 'netAmountInHostCurrency',
        startDate: new Date('2024-01-01'),
        endDate: new Date('2024-02-01'),
        kind: null,
      });
      const sum = txs[collective.id];
      expect(sum['value']).to.eq(50e2);
    });

    it('with includeChildren, keys a requested child account under its own id', async () => {
      const parent = await fakeCollective();
      const event = await fakeCollective({ type: CollectiveType.EVENT, ParentCollectiveId: parent.id });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: event.id, amount: 100e2 }, { createDoubleEntry: true });

      const txs = await sumCollectivesTransactions([event.id], {
        column: 'netAmountInHostCurrency',
        includeChildren: true,
      });
      expect(Object.keys(txs).map(Number)).to.deep.eq([event.id]);
      expect(txs[event.id]['value']).to.eq(100e2);
    });

    it('with includeChildren, rolls children up to a requested parent', async () => {
      const parent = await fakeCollective();
      const project = await fakeCollective({ type: CollectiveType.PROJECT, ParentCollectiveId: parent.id });
      const otherCollective = await fakeCollective();
      await fakeTransaction({ type: 'CREDIT', CollectiveId: parent.id, amount: 20e2 }, { createDoubleEntry: true });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: project.id, amount: 30e2 }, { createDoubleEntry: true });
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: otherCollective.id, amount: 40e2 },
        { createDoubleEntry: true },
      );

      const txs = await sumCollectivesTransactions([parent.id, otherCollective.id], {
        column: 'netAmountInHostCurrency',
        includeChildren: true,
      });
      expect(txs[parent.id]['value']).to.eq(50e2);
      expect(txs[otherCollective.id]['value']).to.eq(40e2);
      expect(txs[project.id]).to.not.exist;
    });

    describe('when blocked funds are excluded', () => {
      describe('when there are disputed Transactions', () => {
        it('returns the unblocked funds sum', async () => {
          const collective = await fakeCollective();

          await fakeTransaction(
            { type: 'CREDIT', CollectiveId: collective.id, amount: 20e2 },
            { createDoubleEntry: true },
          );

          await fakeTransaction(
            { type: 'CREDIT', CollectiveId: collective.id, amount: 30e2 },
            { createDoubleEntry: true },
          );

          await fakeTransaction(
            { type: 'CREDIT', CollectiveId: collective.id, amount: 40e2, isDisputed: true },
            { createDoubleEntry: true },
          );

          const txs = await sumCollectivesTransactions([collective.id], {
            column: 'netAmountInHostCurrency',
            kind: null,
            withBlockedFunds: true,
            excludeRefunds: false,
          });
          const sum = txs[collective.id];
          expect(sum['value']).to.eq(50e2);
        });
      });
    });
  });

  // oficonsortium/opencollective-security#172, #465
  describe('budget version', () => {
    it('reads the version from data, never from settings', async () => {
      expect(getBudgetVersion(null)).to.eq('v2');
      expect(getBudgetVersion(await fakeCollective())).to.eq('v2');
      expect(getBudgetVersion(await fakeCollective({ data: { budgetVersion: 'v3' } }))).to.eq('v3');

      const legacy = await fakeCollective();
      await sequelize.query(`UPDATE "Collectives" SET "settings" = '{"budget": {"version": "v3"}}' WHERE id = :id`, {
        replacements: { id: legacy.id },
      });
      await legacy.reload();
      expect(getBudgetVersion(legacy)).to.eq('v2');
    });

    it('a version left in settings cannot hide a credit with no host from the balance', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
      // A credit received while the account had no host
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, HostCollectiveId: null, amount: 100e2, currency: 'USD' },
        { createDoubleEntry: true },
      );

      expect((await getBalanceAmount(collective)).value).to.eq(100e2);
      expect((await getBalanceAmount(collective, { version: 'v3' })).value).to.eq(0);

      await sequelize.query(`UPDATE "Collectives" SET "settings" = '{"budget": {"version": "v3"}}' WHERE id = :id`, {
        replacements: { id: collective.id },
      });
      await collective.reload();
      expect((await getBalanceAmount(collective)).value).to.eq(100e2);
    });
  });

  describe('getTotalMoneyManaged', () => {
    it('returns 0 for collective without transactions', async () => {
      const host = await fakeCollective();
      const totalMoneyManaged = await getTotalMoneyManagedAmount(host);
      expect(totalMoneyManaged.value).to.equal(0);
    });

    it('returns the sum of all transactions for one collective', async () => {
      const host = await fakeCollective();
      const collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, HostCollectiveId: host.id, amount: 20e2 },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, HostCollectiveId: host.id, amount: 30e2 },
        { createDoubleEntry: true },
      );
      const totalMoneyManaged = await getTotalMoneyManagedAmount(host);
      expect(totalMoneyManaged.value).to.equal(50e2);
    });

    it('returns the sum of all transactions for multiple collectives', async () => {
      const host = await fakeCollective();
      const collective1 = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
      const collective2 = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective1.id, HostCollectiveId: host.id, amount: 20e2 },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective1.id, HostCollectiveId: host.id, amount: 30e2 },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective2.id, HostCollectiveId: host.id, amount: 70e2 },
        { createDoubleEntry: true },
      );
      const totalMoneyManaged = await getTotalMoneyManagedAmount(host);
      expect(totalMoneyManaged.value).to.equal(120e2);
    });
  });

  describe('getCurrentCollectiveBalances', () => {
    let collective: Collective, otherCollective: Collective, sandbox: SinonSandbox;

    beforeEach(async () => {
      collective = await fakeCollective();
      otherCollective = await fakeCollective();
    });

    before(async () => {
      sandbox = createSandbox();

      sandbox
        .stub(libcurrency, 'getFxRate')
        .withArgs('BRL', 'USD')
        .resolves(1 / 1.1)
        .withArgs('USD', 'BRL')
        .resolves(1.1)
        .withArgs('USD', 'USD')
        .resolves(1)
        .withArgs('BRL', 'BRL')
        .resolves(1);
    });

    after(() => {
      sandbox.restore();
    });

    async function createBalanceData(refreshView) {
      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 20e2,
          currency: 'USD',
          createdAt: new Date(Date.now() - 1000 * 60 * 10),
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 30e2,
          currency: 'USD',
          createdAt: new Date(Date.now() - 1000 * 60 * 9),
        },
        { createDoubleEntry: true },
      );

      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: otherCollective.id,
          HostCollectiveId: otherCollective.host.id,
          amount: 50e2,
          currency: 'USD',
          createdAt: new Date(Date.now() - 1000 * 60 * 8),
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: otherCollective.id,
          HostCollectiveId: otherCollective.host.id,
          amount: 60e2,
          currency: 'USD',
          createdAt: new Date(Date.now() - 1000 * 60 * 7),
        },
        { createDoubleEntry: true },
      );

      if (refreshView) {
        await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
        await sequelize.query(`REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"`);
      }

      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 40e2,
          currency: 'USD',
          createdAt: new Date(Date.now() - 1000 * 60 * 6),
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 50e2,
          currency: 'USD',
          isDisputed: true,
          createdAt: new Date(Date.now() - 1000 * 60 * 5),
        },
        { createDoubleEntry: true },
      );

      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: otherCollective.id,
          HostCollectiveId: otherCollective.host.id,
          amount: 10e2,
          currency: 'USD',
          createdAt: new Date(Date.now() - 1000 * 60 * 4),
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: otherCollective.id,
          HostCollectiveId: otherCollective.host.id,
          amount: 10e2,
          currency: 'USD',
          createdAt: new Date(Date.now() - 1000 * 60 * 3),
        },
        { createDoubleEntry: true },
      );

      await fakeExpense({
        CollectiveId: collective.id,
        HostCollectiveId: collective.host.id,
        amount: 10e2,
        currency: 'USD',
        status: ExpenseStatuses.PROCESSING,
      });

      await fakeExpense({
        CollectiveId: collective.id,
        HostCollectiveId: collective.host.id,
        amount: 10e2,
        currency: 'BRL',
        status: ExpenseStatuses.PROCESSING,
      });
    }

    it('sums correctly with materialized view and new transactions', async () => {
      await createBalanceData(true);

      const balances = await getCurrentCollectiveBalances([collective.id, otherCollective.id], {
        withBlockedFunds: true,
      });
      expect(balances[collective.id].value).to.eq(7091);
      expect(balances[otherCollective.id].value).to.eq(130e2);
    });

    it('sums correctly without materialized view', async () => {
      await createBalanceData(false);

      const fastBalances = await getCurrentCollectiveBalances([collective.id, otherCollective.id], {
        withBlockedFunds: true,
      });
      expect(fastBalances).to.be.empty;

      const balances = await getBalances([collective.id, otherCollective.id], {
        withBlockedFunds: true,
      });

      expect(balances[collective.id].value).to.eq(7091);
      expect(balances[otherCollective.id].value).to.eq(130e2);
    });

    it('sums correctly when not excluding blocked balances', async () => {
      await createBalanceData(true);

      const balances = await getCurrentCollectiveBalances([collective.id, otherCollective.id], {
        withBlockedFunds: false,
      });
      expect(balances[collective.id].value).to.eq(140e2);
      expect(balances[otherCollective.id].value).to.eq(130e2);
    });

    it('sums correctly with new transactions in another host currency', async () => {
      await createBalanceData(true);
      await fakeTransaction({
        type: 'CREDIT',
        CollectiveId: otherCollective.id,
        HostCollectiveId: otherCollective.host.id,
        amount: 11e2,
        currency: 'BRL',
        hostCurrency: 'BRL',
      });

      const balance = await getBalanceAmount(otherCollective);
      expect(balance).to.deep.eq({ value: 140e2, currency: 'USD' }); // 130 USD + 11 BRL

      // The view only has accounts with a single host currency
      const fastBalances = await getCurrentCollectiveBalances([collective.id, otherCollective.id]);
      expect(Object.keys(fastBalances).map(Number)).to.deep.eq([collective.id]);
    });
  });

  describe('getBalances with includeChildren', () => {
    const refreshBalanceViews = async () => {
      await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
      await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"');
    };

    const addFunds = (
      collective: Collective,
      amount: number,
      minutesAgo: number,
      currency: SupportedCurrency = 'USD',
    ) =>
      fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.ADDED_FUNDS,
          CollectiveId: collective.id,
          HostCollectiveId: collective.HostCollectiveId,
          amount,
          currency,
          hostCurrency: currency,
          createdAt: new Date(Date.now() - 1000 * 60 * minutesAgo),
        },
        { createDoubleEntry: true },
      );

    // The previous implementation: one query summing every transaction of the accounts and their children
    const getBalancesFromTransactions = (ids: number[]) =>
      getBalances(ids, { includeChildren: true, useMaterializedView: false });

    it('returns the same balances as summing every transaction', async () => {
      const parent = await fakeCollective();
      const project = await fakeCollective({ type: CollectiveType.PROJECT, ParentCollectiveId: parent.id });
      const event = await fakeCollective({ type: CollectiveType.EVENT, ParentCollectiveId: parent.id });
      // Not in the materialized view: its balance comes from its transactions
      const inactiveEvent = await fakeCollective({
        type: CollectiveType.EVENT,
        ParentCollectiveId: parent.id,
        isActive: false,
      });
      const deletedProject = await fakeCollective({ type: CollectiveType.PROJECT, ParentCollectiveId: parent.id });
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: parent.id });
      const otherCollective = await fakeCollective();

      await addFunds(parent, 100e2, 10);
      await addFunds(project, 20e2, 9);
      await addFunds(event, 30e2, 8);
      await addFunds(inactiveEvent, 4e2, 7);
      await addFunds(deletedProject, 1000e2, 7);
      await addFunds(vendor, 1000e2, 7);
      await addFunds(otherCollective, 50e2, 7);
      await refreshBalanceViews();
      // After the materialized view was refreshed
      await addFunds(parent, 5e2, 6);
      await addFunds(event, 1e2, 5);
      await deletedProject.destroy();

      const fastBalances = await getCurrentCollectiveBalances([parent.id, project.id, event.id, inactiveEvent.id]);
      expect(Object.keys(fastBalances).map(Number)).to.have.members([parent.id, project.id, event.id]);

      const ids = [parent.id, otherCollective.id];
      const balances = await getBalances(ids, { includeChildren: true });
      expect(balances[parent.id]).to.deep.eq({ CollectiveId: parent.id, currency: 'USD', value: 160e2 });
      expect(balances[otherCollective.id]).to.deep.eq({
        CollectiveId: otherCollective.id,
        currency: 'USD',
        value: 50e2,
      });
      expect(balances).to.deep.eq(await getBalancesFromTransactions(ids));
    });

    it('keys a requested child under its parent when the parent is requested too', async () => {
      const parent = await fakeCollective();
      const event = await fakeCollective({ type: CollectiveType.EVENT, ParentCollectiveId: parent.id });
      const otherEvent = await fakeCollective({ type: CollectiveType.EVENT, ParentCollectiveId: parent.id });
      await addFunds(parent, 10e2, 10);
      await addFunds(event, 20e2, 9);
      await addFunds(otherEvent, 30e2, 8);
      await refreshBalanceViews();

      const balances = await getBalances([event.id, parent.id], { includeChildren: true });
      expect(balances[parent.id].value).to.eq(60e2);
      expect(balances[event.id].value).to.eq(0);
      expect(balances).to.deep.eq(await getBalancesFromTransactions([event.id, parent.id]));

      const eventBalances = await getBalances([event.id], { includeChildren: true });
      expect(eventBalances).to.deep.eq({ [event.id]: { CollectiveId: event.id, currency: 'USD', value: 20e2 } });
      expect(eventBalances).to.deep.eq(await getBalancesFromTransactions([event.id]));
    });

    it('converts children balances to the currency of the parent', async () => {
      const sandbox = createSandbox();
      sandbox
        .stub(libcurrency, 'getFxRate')
        .callsFake(async (from, to) => (from === to ? 1 : from === 'EUR' && to === 'USD' ? 2 : 0.5));
      try {
        const parent = await fakeCollective();
        const event = await fakeCollective({ type: CollectiveType.EVENT, ParentCollectiveId: parent.id });
        await addFunds(event, 10e2, 10, 'EUR');
        await addFunds(parent, 30e2, 9);
        await refreshBalanceViews();

        const balances = await getBalances([parent.id], { includeChildren: true });
        expect(balances[parent.id]).to.deep.eq({ CollectiveId: parent.id, currency: 'USD', value: 50e2 });
        expect(balances).to.deep.eq(await getBalancesFromTransactions([parent.id]));
      } finally {
        sandbox.restore();
      }
    });

    it('sums the children of one currency before converting them', async () => {
      const sandbox = createSandbox();
      sandbox.stub(libcurrency, 'getFxRate').callsFake(async (from, to) => (from === to ? 1 : 0.6));
      try {
        const parent = await fakeCollective();
        const event = await fakeCollective({ type: CollectiveType.EVENT, ParentCollectiveId: parent.id });
        const otherEvent = await fakeCollective({ type: CollectiveType.EVENT, ParentCollectiveId: parent.id });
        await addFunds(event, 1, 10, 'EUR');
        await addFunds(otherEvent, 1, 9, 'EUR');
        await addFunds(parent, 100, 8);
        await refreshBalanceViews();

        // 100 + round(2 * 0.6) = 101, where rounding each child would give 100 + 1 + 1
        const balances = await getBalances([parent.id], { includeChildren: true });
        expect(balances[parent.id]).to.deep.eq({ CollectiveId: parent.id, currency: 'USD', value: 101 });
        expect(balances).to.deep.eq(await getBalancesFromTransactions([parent.id]));
      } finally {
        sandbox.restore();
      }
    });

    it('returns zero for a vendor, which has no members', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR });
      const balances = await getBalances([vendor.id], { includeChildren: true });
      expect(balances).to.deep.eq({ [vendor.id]: { CollectiveId: vendor.id, currency: 'USD', value: 0 } });
      expect(balances).to.deep.eq(await getBalancesFromTransactions([vendor.id]));
    });

    it('goes through the loaders', async () => {
      const parent = await fakeCollective();
      const project = await fakeCollective({ type: CollectiveType.PROJECT, ParentCollectiveId: parent.id });
      await addFunds(parent, 10e2, 10);
      await addFunds(project, 20e2, 9);
      await refreshBalanceViews();

      const req = makeRequest();
      const balance = await getBalanceAmount(parent, { loaders: req.loaders, includeChildren: true });
      expect(balance).to.deep.eq({ value: 30e2, currency: parent.currency });
    });
  });

  describe('getBalances with includeChildren', () => {
    let host, parent, project, event, sandbox;

    const addTransaction = (collective, values = {}) =>
      fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.HostCollectiveId,
          amount: 10e2,
          currency: 'USD',
          createdAt: new Date(Date.now() - 1000 * 60 * 30),
          ...values,
        },
        { createDoubleEntry: true },
      );

    const refreshCheckpoints = async () => {
      await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
      await sequelize.query(`REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"`);
    };

    // The fast path (checkpoints) must give the same totals as summing all the transactions,
    // with the raw query and through the loaders used by GraphQL
    const expectSameAsTransactions = async (ids: number[]) => {
      const fromTransactions = await getBalances(ids, { includeChildren: true, useMaterializedView: false });
      const fast = await getBalances(ids, { includeChildren: true, useMaterializedView: true });
      expect(fast).to.deep.eq(fromTransactions);
      const loaders = makeRequest().loaders;
      const fastWithLoaders = await getBalances(ids, { includeChildren: true, useMaterializedView: true, loaders });
      expect(fastWithLoaders).to.deep.eq(fromTransactions);
      return fast;
    };

    before(() => {
      sandbox = createSandbox();
      sandbox
        .stub(libcurrency, 'getFxRate')
        .callsFake(async (from, to) => (from === to ? 1 : from === 'EUR' && to === 'USD' ? 1.1 : 1 / 1.1));
    });

    after(() => {
      sandbox.restore();
    });

    beforeEach(async () => {
      await resetTestDB();
      host = await fakeHost({ currency: 'USD' });
      parent = await fakeCollective({ HostCollectiveId: host.id });
      project = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: host.id,
      });
      event = await fakeCollective({
        type: CollectiveType.EVENT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: host.id,
      });

      await addTransaction(parent, { amount: 100e2, platformFeeInHostCurrency: -5e2, taxAmount: -3e2 });
      await addTransaction(project, { amount: 40e2, hostFeeInHostCurrency: -4e2 });
      await addTransaction(project, { type: 'DEBIT', amount: -15e2, kind: 'EXPENSE' });
      await addTransaction(event, { amount: 7e2, paymentProcessorFeeInHostCurrency: -1e2 });
      await refreshCheckpoints();

      // After the checkpoint: counted from the transactions created since
      await addTransaction(parent, { amount: 20e2, createdAt: new Date() });
      await addTransaction(event, { amount: 3e2, createdAt: new Date() });
    });

    it('sums the account and its children from the checkpoints', async () => {
      const balances = await expectSameAsTransactions([parent.id]);
      const consolidated = await getCurrentConsolidatedBalances([parent.id]);
      expect(consolidated[parent.id]).to.deep.eq(balances[parent.id]);
      expect(consolidated[parent.id].currency).to.eq('USD');
    });

    it('ignores deleted children and vendors, like the transactions path', async () => {
      const deletedEvent = await fakeCollective({
        type: CollectiveType.EVENT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: host.id,
      });
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: parent.id,
        HostCollectiveId: host.id,
      });
      await addTransaction(deletedEvent, { amount: 50e2 });
      await addTransaction(vendor, { amount: 60e2 });
      await refreshCheckpoints();
      await deletedEvent.destroy();

      await expectSameAsTransactions([parent.id]);
      expect(await getCurrentConsolidatedBalances([parent.id])).to.have.key(String(parent.id));
    });

    it('returns 0 for an account without transactions and children without transactions', async () => {
      const emptyParent = await fakeCollective({ HostCollectiveId: host.id });
      await fakeCollective({
        type: CollectiveType.EVENT,
        ParentCollectiveId: emptyParent.id,
        HostCollectiveId: host.id,
      });
      const balances = await expectSameAsTransactions([emptyParent.id]);
      expect(balances[emptyParent.id]).to.deep.eq({ CollectiveId: emptyParent.id, currency: 'USD', value: 0 });
    });

    it('sums a child without checkpoint from its own transactions', async () => {
      const newProject = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: host.id,
      });
      await addTransaction(newProject, { amount: 9e2, createdAt: new Date() });

      const balances = await expectSameAsTransactions([parent.id]);
      expect(await getCurrentConsolidatedBalances([parent.id])).to.deep.eq(balances);
    });

    it('sums an archived child from its own transactions', async () => {
      // Archiving removes the host, which drops the account from the checkpoints at the next refresh
      await event.update({ isActive: false, approvedAt: null, HostCollectiveId: null });
      await refreshCheckpoints();
      const [checkpoint] = await sequelize.query(
        `SELECT 1 FROM "CollectiveBalanceCheckpoint" WHERE "CollectiveId" = :id`,
        { replacements: { id: event.id }, type: QueryTypes.SELECT },
      );
      expect(checkpoint).to.be.undefined;

      const balances = await expectSameAsTransactions([parent.id]);
      expect(await getCurrentConsolidatedBalances([parent.id])).to.deep.eq(balances);
    });

    it('falls back to the transactions when a child without checkpoint has transactions in several currencies', async () => {
      const newProject = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: host.id,
      });
      await addTransaction(newProject, { amount: 9e2, createdAt: new Date() });
      await addTransaction(newProject, { amount: 5e2, currency: 'EUR', hostCurrency: 'EUR', createdAt: new Date() });

      expect(await getCurrentConsolidatedBalances([parent.id])).to.be.empty;
      await expectSameAsTransactions([parent.id]);
    });

    it('sums a child on another budget version from its own transactions, like the transactions path', async () => {
      const v3Project = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: host.id,
        data: { budgetVersion: 'v3' },
      });
      await addTransaction(v3Project, { amount: 13e2 });
      await refreshCheckpoints();

      // The checkpoints of a v3 account are filtered out, by the raw query and by the loader
      expect(await getCurrentCollectiveBalances([v3Project.id])).to.be.empty;
      expect(await getCurrentCollectiveBalances([v3Project.id], { loaders: makeRequest().loaders })).to.be.empty;

      const balances = await expectSameAsTransactions([parent.id]);
      expect(await getCurrentConsolidatedBalances([parent.id])).to.deep.eq(balances);
    });

    it('falls back to the transactions when the children are in several currencies', async () => {
      const eurHost = await fakeHost({ currency: 'EUR' });
      const eurProject = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: eurHost.id,
        currency: 'EUR',
      });
      await addTransaction(eurProject, { amount: 30e2, currency: 'EUR', hostCurrency: 'EUR' });
      await refreshCheckpoints();

      expect(await getCurrentConsolidatedBalances([parent.id])).to.be.empty;
      await expectSameAsTransactions([parent.id]);
    });

    it('falls back to the transactions when the host currency changed since the checkpoint', async () => {
      const eurHost = await fakeHost({ currency: 'EUR' });
      for (const account of [parent, project, event]) {
        await account.update({ HostCollectiveId: eurHost.id, currency: 'EUR' });
      }
      await addTransaction(project, { amount: 30e2, currency: 'EUR', hostCurrency: 'EUR', createdAt: new Date() });

      expect(await getCurrentConsolidatedBalances([parent.id])).to.be.empty;
      await expectSameAsTransactions([parent.id]);
    });

    it('falls back to the transactions when a child changed host currency then lost its host since the checkpoint', async () => {
      const eurHost = await fakeHost({ currency: 'EUR' });
      await event.update({ HostCollectiveId: eurHost.id, currency: 'EUR' });
      await addTransaction(event, { amount: 30e2, currency: 'EUR', hostCurrency: 'EUR', createdAt: new Date() });
      await event.update({ isActive: false, approvedAt: null, HostCollectiveId: null }); // Archived before the refresh

      expect(await getCurrentConsolidatedBalances([parent.id])).to.be.empty;
      await expectSameAsTransactions([parent.id]);
    });

    it('keeps the roll-up of the transactions path when a nested requested account falls back', async () => {
      // parent > project > grandchild, with the grandchild in several currencies
      const eurHost = await fakeHost({ currency: 'EUR' });
      const grandchild = await fakeCollective({
        type: CollectiveType.EVENT,
        ParentCollectiveId: project.id,
        HostCollectiveId: host.id,
      });
      await addTransaction(grandchild, { amount: 6e2 });
      await addTransaction(grandchild, {
        amount: 8e2,
        currency: 'EUR',
        hostCurrency: 'EUR',
        HostCollectiveId: eurHost.id,
      });

      const balances = await expectSameAsTransactions([parent.id, project.id]);
      expect(balances[project.id].value).to.not.eq(0);
    });

    it('keys a requested child under its parent when both are requested, like the transactions path', async () => {
      const otherCollective = await fakeCollective({ HostCollectiveId: host.id });
      await addTransaction(otherCollective, { amount: 11e2 });
      await refreshCheckpoints();

      const balances = await expectSameAsTransactions([parent.id, event.id, otherCollective.id]);
      expect(balances[event.id].value).to.eq(0);

      // Same when one of them has to be computed from the transactions
      await addTransaction(
        await fakeCollective({ type: CollectiveType.EVENT, ParentCollectiveId: parent.id, HostCollectiveId: host.id }),
        { amount: 2e2 },
      );
      await expectSameAsTransactions([parent.id, event.id, otherCollective.id]);
    });

    it('returns a requested child alone', async () => {
      const balances = await expectSameAsTransactions([event.id]);
      expect(balances[event.id].value).to.be.gt(0);
    });
  });

  describe('getHistoricalCollectiveBalances', () => {
    let collective: Collective, sandbox: SinonSandbox;

    beforeEach(async () => {
      collective = await fakeCollective();
    });

    before(async () => {
      sandbox = createSandbox();
      sandbox.stub(libcurrency, 'getFxRate').withArgs('USD', 'USD').resolves(1);
    });

    after(() => {
      sandbox.restore();
    });

    it('returns balance at a specific point in time using materialized view', async () => {
      const now = new Date();
      const oneHourAgo = new Date(now.getTime() - 1000 * 60 * 60);
      const twoHoursAgo = new Date(now.getTime() - 1000 * 60 * 60 * 2);
      const threeHoursAgo = new Date(now.getTime() - 1000 * 60 * 60 * 3);

      // Transaction 1: 3 hours ago - $20
      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 20e2,
          currency: 'USD',
          createdAt: threeHoursAgo,
        },
        { createDoubleEntry: true },
      );

      // Transaction 2: 2 hours ago - $30 (cumulative: $50)
      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 30e2,
          currency: 'USD',
          createdAt: twoHoursAgo,
        },
        { createDoubleEntry: true },
      );

      // Refresh materialized views
      await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
      await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"');

      // Transaction 3: 1 hour ago - $50 (cumulative: $100)
      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 50e2,
          currency: 'USD',
          createdAt: oneHourAgo,
        },
        { createDoubleEntry: true },
      );

      // Query balance as of 90 minutes ago (should only include first two transactions: $50)
      const ninetyMinutesAgo = new Date(now.getTime() - 1000 * 60 * 90);
      const historicalBalances = await getHistoricalCollectiveBalances([collective.id], ninetyMinutesAgo);

      expect(historicalBalances[collective.id]).to.exist;
      expect(historicalBalances[collective.id].value).to.eq(50e2);
      expect(historicalBalances[collective.id].currency).to.eq('USD');
    });

    it('returns empty result when no transactions before endDate', async () => {
      const now = new Date();
      const oneHourAgo = new Date(now.getTime() - 1000 * 60 * 60);

      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 20e2,
          currency: 'USD',
          createdAt: now,
        },
        { createDoubleEntry: true },
      );

      await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
      await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"');

      // Query balance before any transactions exist
      const historicalBalances = await getHistoricalCollectiveBalances([collective.id], oneHourAgo);

      expect(historicalBalances[collective.id]).to.not.exist;
    });

    it('works through getBalances with endDate parameter', async () => {
      const now = new Date();
      const twoHoursAgo = new Date(now.getTime() - 1000 * 60 * 60 * 2);
      const threeHoursAgo = new Date(now.getTime() - 1000 * 60 * 60 * 3);

      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 20e2,
          currency: 'USD',
          createdAt: threeHoursAgo,
        },
        { createDoubleEntry: true },
      );

      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: collective.id,
          HostCollectiveId: collective.host.id,
          amount: 30e2,
          currency: 'USD',
          createdAt: twoHoursAgo,
        },
        { createDoubleEntry: true },
      );

      await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
      await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"');

      // getBalances should use the fast path when endDate is provided
      const ninetyMinutesAgo = new Date(now.getTime() - 1000 * 60 * 150);
      const balances = await getBalances([collective.id], { endDate: ninetyMinutesAgo });

      expect(balances[collective.id]).to.exist;
      expect(balances[collective.id].value).to.eq(20e2);
    });
  });

  describe('getSumCollectivesAmountSpent', () => {
    let collective: Collective;

    beforeEach(async () => {
      collective = await fakeCollective({ currency: 'USD' });
    });

    const createSpendTransactions = async () => {
      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: collective.id,
          amount: -50e2,
          createdAt: new Date('2025-06-15'),
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: collective.id,
          amount: -30e2,
          createdAt: new Date('2025-07-10'),
        },
        { createDoubleEntry: true },
      );
    };

    it('sums spent amounts as negative values', async () => {
      await createSpendTransactions();

      const results = await getSumCollectivesAmountSpent([collective.id]);
      expect(results[collective.id].value).to.equal(-80e2);
      expect(results[collective.id].currency).to.equal('USD');
    });

    it('excludes refunded transactions', async () => {
      await createSpendTransactions();
      const refunded = await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: collective.id,
          amount: -20e2,
          createdAt: new Date('2025-07-15'),
        },
        { createDoubleEntry: true },
      );
      await refunded.update({ isRefund: true });

      const results = await getSumCollectivesAmountSpent([collective.id]);
      expect(results[collective.id].value).to.equal(-80e2);
    });

    it('skips the fast stats path when groupByAttributes is provided', async () => {
      await createSpendTransactions();
      await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveTransactionStats"');

      // Precondition: the fast path *does* have data for this collective, so a
      // fast-path return would silently drop the grouping
      const fastResults = await getCurrentCollectiveTransactionStats([collective.id], {
        column: 'totalAmountSpentInHostCurrency',
      });
      expect(fastResults[collective.id]).to.exist;

      const results = await getSumCollectivesAmountSpent([collective.id], {
        groupByAttributes: [[sequelize.fn('DATE_TRUNC', 'month', sequelize.col('Transaction.createdAt')), 'date']],
      });

      expect(results[collective.id].value).to.equal(-80e2);
      expect(results[collective.id].groupBy).to.exist;
    });

    it('buckets amounts per period with groupByAttributes', async () => {
      await createSpendTransactions();

      const results = await getSumCollectivesAmountSpent([collective.id], {
        groupByAttributes: [[sequelize.fn('DATE_TRUNC', 'month', sequelize.col('Transaction.createdAt')), 'date']],
      });

      const buckets = Object.values(
        results[collective.id].groupBy.date as Record<string, { amount: number; date: Date }>,
      )
        .map(bucket => ({ date: bucket.date.toISOString(), amount: bucket.amount }))
        .sort((a, b) => a.date.localeCompare(b.date));
      expect(buckets).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', amount: -50e2 },
        { date: '2025-07-01T00:00:00.000Z', amount: -30e2 },
      ]);
    });

    it('returns net amounts when net is true', async () => {
      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: collective.id,
          amount: -50e2,
          paymentProcessorFeeInHostCurrency: -2e2,
          createdAt: new Date('2025-06-15'),
        },
        { createDoubleEntry: true },
      );

      const gross = await getSumCollectivesAmountSpent([collective.id]);
      const net = await getSumCollectivesAmountSpent([collective.id], { net: true });
      expect(gross[collective.id].value).to.equal(-50e2);
      expect(net[collective.id].value).to.equal(-52e2);
    });
  });

  describe('getTotalAmountSpentTimeSeries', () => {
    let collective: Collective;
    let project: Collective;

    beforeEach(async () => {
      collective = await fakeCollective({ currency: 'USD' });
      project = await fakeCollective({
        currency: 'USD',
        type: CollectiveType.PROJECT,
        ParentCollectiveId: collective.id,
      });

      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: collective.id,
          amount: -50e2,
          createdAt: new Date('2025-06-15'),
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: collective.id,
          amount: -30e2,
          createdAt: new Date('2025-07-10'),
        },
        { createDoubleEntry: true },
      );
    });

    const getNodesByDate = (series: { nodes: { date: Date | string; amount: { value: number } }[] }) =>
      series.nodes
        .map(node => ({ date: new Date(node.date).toISOString(), value: node.amount.value }))
        .sort((a, b) => a.date.localeCompare(b.date));

    it('returns one absolute node per period', async () => {
      const series = await getTotalAmountSpentTimeSeries(collective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      });

      expect(series.dateFrom).to.deep.equal(new Date('2025-06-01'));
      expect(series.dateTo).to.deep.equal(new Date('2025-08-01'));
      expect(series.timeUnit).to.equal('MONTH');
      expect(getNodesByDate(series)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 50e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 30e2 },
      ]);
    });

    it('returns signed values when absoluteAmounts is false', async () => {
      const series = await getTotalAmountSpentTimeSeries(collective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
        absoluteAmounts: false,
      });

      expect(getNodesByDate(series)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: -50e2 },
        { date: '2025-07-01T00:00:00.000Z', value: -30e2 },
      ]);
    });

    it('returns the same nodes through the loaders path', async () => {
      const options = {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      };
      const direct = await getTotalAmountSpentTimeSeries(collective, options);
      const viaLoaders = await getTotalAmountSpentTimeSeries(collective, {
        ...options,
        loaders: makeRequest().loaders,
      });

      expect(getNodesByDate(viaLoaders)).to.deep.equal(getNodesByDate(direct));
    });

    it('includes children transactions when includeChildren is true', async () => {
      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: project.id,
          amount: -10e2,
          createdAt: new Date('2025-06-20'),
        },
        { createDoubleEntry: true },
      );

      const withoutChildren = await getTotalAmountSpentTimeSeries(collective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      });
      const withChildren = await getTotalAmountSpentTimeSeries(collective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
        includeChildren: true,
      });

      expect(getNodesByDate(withoutChildren)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 50e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 30e2 },
      ]);
      expect(getNodesByDate(withChildren)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 60e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 30e2 },
      ]);
    });

    it('filters by transaction kind', async () => {
      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.PREPAID_PAYMENT_METHOD,
          CollectiveId: collective.id,
          amount: -25e2,
          createdAt: new Date('2025-06-20'),
        },
        { createDoubleEntry: true },
      );

      const series = await getTotalAmountSpentTimeSeries(collective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
        kind: [TransactionKind.EXPENSE],
      });

      expect(getNodesByDate(series)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 50e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 30e2 },
      ]);
    });

    it('restricts nodes to the startDate/endDate window', async () => {
      const series = await getTotalAmountSpentTimeSeries(collective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-07-01'),
        timeUnit: 'MONTH',
      });

      expect(getNodesByDate(series)).to.deep.equal([{ date: '2025-06-01T00:00:00.000Z', value: 50e2 }]);
    });

    it('converts amounts to the requested currency', async () => {
      const sandbox = createSandbox();
      try {
        sandbox.stub(libcurrency, 'getFxRate').withArgs('USD', 'USD').resolves(1).withArgs('USD', 'EUR').resolves(0.9);

        const series = await getTotalAmountSpentTimeSeries(collective, {
          startDate: new Date('2025-06-01'),
          endDate: new Date('2025-08-01'),
          timeUnit: 'MONTH',
          currency: 'EUR',
        });

        expect(series.nodes.every(node => node.amount.currency === 'EUR')).to.be.true;
        expect(getNodesByDate(series)).to.deep.equal([
          { date: '2025-06-01T00:00:00.000Z', value: 45e2 },
          { date: '2025-07-01T00:00:00.000Z', value: 27e2 },
        ]);
      } finally {
        sandbox.restore();
      }
    });

    it('returns empty nodes when there are no transactions', async () => {
      const emptyCollective = await fakeCollective({ currency: 'USD' });
      const series = await getTotalAmountSpentTimeSeries(emptyCollective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      });

      expect(series.nodes).to.deep.equal([]);
    });
  });

  describe('getTotalAmountReceivedAmount', () => {
    let collective: Collective;

    beforeEach(async () => {
      collective = await fakeCollective({ currency: 'USD' });
    });

    it('sums received transactions in the collective currency', async () => {
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 20e2 }, { createDoubleEntry: true });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 30e2 }, { createDoubleEntry: true });

      const result = await getTotalAmountReceivedAmount(collective);
      expect(result).to.deep.equal({ value: 50e2, currency: 'USD' });
    });

    it('returns the same amount through the loaders path', async () => {
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 20e2 }, { createDoubleEntry: true });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 30e2 }, { createDoubleEntry: true });

      const viaLoaders = await getTotalAmountReceivedAmount(collective, { loaders: makeRequest().loaders });
      expect(viaLoaders).to.deep.equal({ value: 50e2, currency: 'USD' });
    });

    it('applies the date range and net amount used by the dashboards', async () => {
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          CollectiveId: collective.id,
          amount: 100e2,
          paymentProcessorFeeInHostCurrency: -10e2,
          createdAt: new Date('2025-06-15'),
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          CollectiveId: collective.id,
          amount: 40e2,
          createdAt: new Date('2025-07-10'),
        },
        { createDoubleEntry: true },
      );

      const options = { startDate: new Date('2025-06-01'), endDate: new Date('2025-07-01') };
      const gross = await getTotalAmountReceivedAmount(collective, options);
      const net = await getTotalAmountReceivedAmount(collective, { ...options, net: true });

      expect(gross).to.deep.equal({ value: 100e2, currency: 'USD' });
      expect(net).to.deep.equal({ value: 90e2, currency: 'USD' });

      // No date filters: exercises the materialized-stats column selection.
      const netWithoutDates = await getTotalAmountReceivedAmount(collective, { net: true });
      expect(netWithoutDates).to.deep.equal({ value: 130e2, currency: 'USD' });
    });

    it('includes children accounts', async () => {
      const child = await fakeCollective({ type: CollectiveType.PROJECT, ParentCollectiveId: collective.id });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 20e2 }, { createDoubleEntry: true });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: child.id, amount: 30e2 }, { createDoubleEntry: true });

      const withoutChildren = await getTotalAmountReceivedAmount(collective);
      const withChildren = await getTotalAmountReceivedAmount(collective, { includeChildren: true });

      expect(withoutChildren.value).to.equal(20e2);
      expect(withChildren.value).to.equal(50e2);
    });

    it('returns the child account own amount when called on a child with includeChildren', async () => {
      const event = await fakeCollective({ type: CollectiveType.EVENT, ParentCollectiveId: collective.id });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: event.id, amount: 30e2 }, { createDoubleEntry: true });

      const result = await getTotalAmountReceivedAmount(event, { includeChildren: true });
      expect(result.value).to.equal(30e2);
    });

    it('filters by transaction kind', async () => {
      await fakeTransaction(
        { type: 'CREDIT', kind: TransactionKind.CONTRIBUTION, CollectiveId: collective.id, amount: 20e2 },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', kind: TransactionKind.ADDED_FUNDS, CollectiveId: collective.id, amount: 30e2 },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', kind: TransactionKind.PLATFORM_TIP, CollectiveId: collective.id, amount: 40e2 },
        { createDoubleEntry: true },
      );

      const result = await getTotalAmountReceivedAmount(collective, {
        kind: [TransactionKind.CONTRIBUTION, TransactionKind.ADDED_FUNDS],
      });
      expect(result.value).to.equal(50e2);
    });
  });

  describe('getTotalAmountSpentAmount', () => {
    let collective: Collective;

    beforeEach(async () => {
      collective = await fakeCollective({ currency: 'USD' });
    });

    it('sums spent transactions as negative amounts', async () => {
      await fakeTransaction(
        { type: 'DEBIT', kind: TransactionKind.EXPENSE, CollectiveId: collective.id, amount: -50e2 },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'DEBIT', kind: TransactionKind.EXPENSE, CollectiveId: collective.id, amount: -30e2 },
        { createDoubleEntry: true },
      );

      const result = await getTotalAmountSpentAmount(collective);
      expect(result).to.deep.equal({ value: -80e2, currency: 'USD' });
    });

    it('returns the same amount through the loaders path', async () => {
      await fakeTransaction(
        { type: 'DEBIT', kind: TransactionKind.EXPENSE, CollectiveId: collective.id, amount: -50e2 },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'DEBIT', kind: TransactionKind.EXPENSE, CollectiveId: collective.id, amount: -30e2 },
        { createDoubleEntry: true },
      );

      const viaLoaders = await getTotalAmountSpentAmount(collective, { loaders: makeRequest().loaders });
      expect(viaLoaders).to.deep.equal({ value: -80e2, currency: 'USD' });
    });

    it('applies the date range and net amount used by the dashboards', async () => {
      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: collective.id,
          amount: -50e2,
          paymentProcessorFeeInHostCurrency: -2e2,
          createdAt: new Date('2025-06-15'),
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: collective.id,
          amount: -30e2,
          createdAt: new Date('2025-07-10'),
        },
        { createDoubleEntry: true },
      );

      const options = { startDate: new Date('2025-06-01'), endDate: new Date('2025-07-01') };
      const gross = await getTotalAmountSpentAmount(collective, options);
      const net = await getTotalAmountSpentAmount(collective, { ...options, net: true });

      expect(gross.value).to.equal(-50e2);
      expect(net.value).to.equal(-52e2);

      // No date filters: exercises the materialized-stats column selection.
      const netWithoutDates = await getTotalAmountSpentAmount(collective, { net: true });
      expect(netWithoutDates.value).to.equal(-82e2);
    });

    it('includes children accounts', async () => {
      const child = await fakeCollective({ type: CollectiveType.PROJECT, ParentCollectiveId: collective.id });
      await fakeTransaction(
        { type: 'DEBIT', kind: TransactionKind.EXPENSE, CollectiveId: collective.id, amount: -50e2 },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'DEBIT', kind: TransactionKind.EXPENSE, CollectiveId: child.id, amount: -30e2 },
        { createDoubleEntry: true },
      );

      const withoutChildren = await getTotalAmountSpentAmount(collective);
      const withChildren = await getTotalAmountSpentAmount(collective, { includeChildren: true });

      expect(withoutChildren.value).to.equal(-50e2);
      expect(withChildren.value).to.equal(-80e2);
    });
  });

  describe('getTotalAmountPaidExpenses', () => {
    let collective: Collective;

    beforeEach(async () => {
      collective = await fakeCollective({ currency: 'USD' });
    });

    it('sums paid expenses', async () => {
      await fakeExpense({
        FromCollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
        amount: 20e2,
        currency: 'USD',
      });
      await fakeExpense({
        FromCollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
        amount: 30e2,
        currency: 'USD',
      });
      await fakeExpense({
        FromCollectiveId: collective.id,
        status: ExpenseStatuses.PENDING,
        amount: 40e2,
        currency: 'USD',
      });

      const result = await getTotalAmountPaidExpenses(collective);
      expect(result).to.deep.equal({ value: 50e2, currency: 'USD' });
    });

    it('filters by expense type', async () => {
      await fakeExpense({
        FromCollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
        type: 'INVOICE',
        amount: 20e2,
        currency: 'USD',
      });
      await fakeExpense({
        FromCollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
        type: 'RECEIPT',
        amount: 30e2,
        currency: 'USD',
      });

      const result = await getTotalAmountPaidExpenses(collective, { expenseType: 'INVOICE' });
      expect(result).to.deep.equal({ value: 20e2, currency: 'USD' });
    });

    it('filters by multiple expense types and date range', async () => {
      await fakeExpense({
        FromCollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
        type: 'INVOICE',
        amount: 20e2,
        currency: 'USD',
        createdAt: new Date('2025-06-15'),
      });
      await fakeExpense({
        FromCollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
        type: 'RECEIPT',
        amount: 30e2,
        currency: 'USD',
        createdAt: new Date('2025-06-20'),
      });
      await fakeExpense({
        FromCollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
        type: 'INVOICE',
        amount: 40e2,
        currency: 'USD',
        createdAt: new Date('2025-07-10'),
      });

      const result = await getTotalAmountPaidExpenses(collective, {
        expenseType: ['INVOICE', 'RECEIPT'],
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-07-01'),
      });

      expect(result).to.deep.equal({ value: 50e2, currency: 'USD' });
    });

    describe('through the loaders path', () => {
      let sandbox: SinonSandbox;

      beforeEach(() => {
        sandbox = createSandbox();
        sandbox.stub(libcurrency, 'getFxRate').callsFake(async (from, to) => (from === to ? 1 : 2));
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('returns the same amounts as without loaders, with one query and one fx lookup per currency', async () => {
        const otherPayee = await fakeCollective({ currency: 'USD' });
        const createdAt = new Date('2025-06-15');
        await fakeExpense({ FromCollectiveId: collective.id, status: ExpenseStatuses.PAID, type: 'INVOICE', amount: 20e2, currency: 'USD', createdAt }); // prettier-ignore
        await fakeExpense({ FromCollectiveId: collective.id, status: ExpenseStatuses.PAID, type: 'INVOICE', amount: 5e2, currency: 'EUR', createdAt }); // prettier-ignore
        await fakeExpense({ FromCollectiveId: collective.id, status: ExpenseStatuses.PAID, type: 'RECEIPT', amount: 30e2, currency: 'EUR', createdAt }); // prettier-ignore
        await fakeExpense({ FromCollectiveId: collective.id, status: ExpenseStatuses.PAID, type: 'GRANT', amount: 7e2, currency: 'USD', createdAt: new Date('2024-01-01') }); // prettier-ignore
        await fakeExpense({ FromCollectiveId: collective.id, status: ExpenseStatuses.PENDING, type: 'INVOICE', amount: 40e2, currency: 'USD', createdAt }); // prettier-ignore
        await fakeExpense({ FromCollectiveId: otherPayee.id, status: ExpenseStatuses.PAID, type: 'INVOICE', amount: 11e2, currency: 'USD', createdAt }); // prettier-ignore

        const startDate = new Date('2025-01-01');
        const calls: [Collective, Parameters<typeof getTotalAmountPaidExpenses>[1]][] = [
          [collective, { startDate }],
          [collective, { startDate, expenseType: ['INVOICE'] }],
          [collective, { startDate, expenseType: 'RECEIPT' }],
          [collective, { startDate, expenseType: ['GRANT'] }],
          [collective, {}],
          [collective, { startDate, currency: 'EUR' }],
          [otherPayee, { startDate, expenseType: ['INVOICE'] }],
        ];

        const withoutLoaders = [];
        for (const [account, options] of calls) {
          withoutLoaders.push(await getTotalAmountPaidExpenses(account, options));
        }

        (libcurrency.getFxRate as SinonStub).resetHistory();
        const findAllSpy = sandbox.spy(models.Expense, 'findAll');
        const loaders = makeRequest().loaders;
        const withLoaders = await Promise.all(
          calls.map(([account, options]) => getTotalAmountPaidExpenses(account, { ...options, loaders })),
        );

        expect(withLoaders).to.deep.equal(withoutLoaders);
        expect(withLoaders).to.deep.equal([
          { value: 20e2 + 35e2 * 2, currency: 'USD' },
          { value: 20e2 + 5e2 * 2, currency: 'USD' },
          { value: 30e2 * 2, currency: 'USD' },
          { value: 0, currency: 'USD' },
          { value: 27e2 + 35e2 * 2, currency: 'USD' },
          { value: 35e2 + 20e2 * 2, currency: 'EUR' },
          { value: 11e2, currency: 'USD' },
        ]);

        // One query per date range, instead of one per call
        expect(findAllSpy.callCount).to.equal(2);
        // Fx rates are looked up once per currency pair
        const fxRateCalls = (libcurrency.getFxRate as SinonStub).getCalls().map(call => call.args.join('-'));
        expect(fxRateCalls.sort()).to.deep.equal(['EUR-EUR', 'EUR-USD', 'USD-EUR', 'USD-USD']);
      });
    });
  });

  describe('getContributionsAndContributorsCount', () => {
    let collective: Collective;
    let contributor1: User;
    let contributor2: User;

    beforeEach(async () => {
      collective = await fakeCollective();
      contributor1 = await fakeUser();
      contributor2 = await fakeUser();
    });

    const createContribution = (FromCollectiveId: number, amount: number, createdAt?: Date) =>
      fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          CollectiveId: collective.id,
          FromCollectiveId,
          amount,
          createdAt,
        },
        { createDoubleEntry: true },
      );

    it('counts contributions and distinct contributors', async () => {
      await createContribution(contributor1.CollectiveId, 10e2);
      await createContribution(contributor1.CollectiveId, 20e2);
      await createContribution(contributor2.CollectiveId, 30e2);

      const result = await getContributionsAndContributorsCount(collective);
      expect(result).to.deep.equal({ contributionsCount: 3, contributorsCount: 2 });
    });

    it('returns zeros without contributions', async () => {
      const result = await getContributionsAndContributorsCount(collective);
      expect(result).to.deep.equal({ contributionsCount: 0, contributorsCount: 0 });
    });

    it('returns the same counts through the loaders path', async () => {
      await createContribution(contributor1.CollectiveId, 10e2);
      await createContribution(contributor2.CollectiveId, 30e2);

      const result = await getContributionsAndContributorsCount(collective, { loaders: makeRequest().loaders });
      expect(result).to.deep.equal({ contributionsCount: 2, contributorsCount: 2 });
    });

    it('filters by date range', async () => {
      await createContribution(contributor1.CollectiveId, 10e2, new Date('2025-06-15'));
      await createContribution(contributor2.CollectiveId, 20e2, new Date('2025-07-10'));

      const result = await getContributionsAndContributorsCount(collective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-07-01'),
      });

      expect(result).to.deep.equal({ contributionsCount: 1, contributorsCount: 1 });
    });

    it('includes children accounts', async () => {
      const child = await fakeCollective({ type: CollectiveType.PROJECT, ParentCollectiveId: collective.id });
      await createContribution(contributor1.CollectiveId, 10e2);
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          CollectiveId: child.id,
          FromCollectiveId: contributor2.CollectiveId,
          amount: 20e2,
        },
        { createDoubleEntry: true },
      );

      const withoutChildren = await getContributionsAndContributorsCount(collective);
      const withChildren = await getContributionsAndContributorsCount(collective, { includeChildren: true });

      expect(withoutChildren).to.deep.equal({ contributionsCount: 1, contributorsCount: 1 });
      expect(withChildren).to.deep.equal({ contributionsCount: 2, contributorsCount: 2 });
    });

    it('counts a contributor once when they contributed under hosts with different currencies', async () => {
      const sandbox = createSandbox();
      try {
        sandbox.stub(libcurrency, 'getFxRate').resolves(1);
        const usdHost = await fakeHost({ currency: 'USD' });
        const eurHost = await fakeHost({ currency: 'EUR' });
        for (const host of [usdHost, eurHost]) {
          await fakeTransaction(
            {
              type: 'CREDIT',
              kind: TransactionKind.CONTRIBUTION,
              CollectiveId: collective.id,
              FromCollectiveId: contributor1.CollectiveId,
              HostCollectiveId: host.id,
              currency: host.currency,
              hostCurrency: host.currency,
              amount: 10e2,
            },
            { createDoubleEntry: true },
          );
        }

        const expected = { contributionsCount: 2, contributorsCount: 1 };
        expect(await getContributionsAndContributorsCount(collective)).to.deep.equal(expected);
        const loaders = makeRequest().loaders;
        expect(await getContributionsAndContributorsCount(collective, { loaders })).to.deep.equal(expected);
      } finally {
        sandbox.restore();
      }
    });
  });

  describe('getTotalAmountReceivedTimeSeries', () => {
    let collective: Collective;

    beforeEach(async () => {
      collective = await fakeCollective({ currency: 'USD' });

      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 50e2, createdAt: new Date('2025-06-15') },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 30e2, createdAt: new Date('2025-07-10') },
        { createDoubleEntry: true },
      );
    });

    const getNodesByDate = (series: { nodes: { date: Date | string; amount: { value: number } }[] }) =>
      series.nodes
        .map(node => ({ date: new Date(node.date).toISOString(), value: node.amount.value }))
        .sort((a, b) => a.date.localeCompare(b.date));

    it('returns one node per period', async () => {
      const series = await getTotalAmountReceivedTimeSeries(collective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      });

      expect(getNodesByDate(series)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 50e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 30e2 },
      ]);
    });

    it('returns the same nodes through the loaders path', async () => {
      const options = {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      };
      const direct = await getTotalAmountReceivedTimeSeries(collective, options);
      const viaLoaders = await getTotalAmountReceivedTimeSeries(collective, {
        ...options,
        loaders: makeRequest().loaders,
      });

      expect(getNodesByDate(viaLoaders)).to.deep.equal(getNodesByDate(direct));
    });

    it('returns net amounts', async () => {
      const netCollective = await fakeCollective({ currency: 'USD' });
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          CollectiveId: netCollective.id,
          amount: 100e2,
          paymentProcessorFeeInHostCurrency: -10e2,
          createdAt: new Date('2025-06-15'),
        },
        { createDoubleEntry: true },
      );

      const options = {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-07-01'),
        timeUnit: 'MONTH',
      };
      const gross = await getTotalAmountReceivedTimeSeries(netCollective, options);
      const net = await getTotalAmountReceivedTimeSeries(netCollective, {
        ...options,
        net: true,
        loaders: makeRequest().loaders,
      });

      expect(getNodesByDate(gross)).to.deep.equal([{ date: '2025-06-01T00:00:00.000Z', value: 100e2 }]);
      expect(getNodesByDate(net)).to.deep.equal([{ date: '2025-06-01T00:00:00.000Z', value: 90e2 }]);
    });

    it('includes children accounts', async () => {
      const child = await fakeCollective({ type: CollectiveType.PROJECT, ParentCollectiveId: collective.id });
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: child.id, amount: 40e2, createdAt: new Date('2025-06-20') },
        { createDoubleEntry: true },
      );

      const options = {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      };
      const withoutChildren = await getTotalAmountReceivedTimeSeries(collective, options);
      const withChildren = await getTotalAmountReceivedTimeSeries(collective, { ...options, includeChildren: true });

      expect(getNodesByDate(withoutChildren)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 50e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 30e2 },
      ]);
      expect(getNodesByDate(withChildren)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 90e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 30e2 },
      ]);
    });

    it('returns empty nodes when there are no transactions', async () => {
      const emptyCollective = await fakeCollective({ currency: 'USD' });
      const series = await getTotalAmountReceivedTimeSeries(emptyCollective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      });

      expect(series.nodes).to.deep.equal([]);
    });
  });

  describe('getBalanceTimeSeries', () => {
    let collective: Collective;

    beforeEach(async () => {
      collective = await fakeCollective({ currency: 'USD' });
    });

    const getNodesByDate = (series: { nodes: { date: Date | string; amount: { value: number } }[] }) =>
      series.nodes
        .map(node => ({ date: new Date(node.date).toISOString(), value: node.amount.value }))
        .sort((a, b) => a.date.localeCompare(b.date));

    it('accumulates the balance across periods', async () => {
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 50e2, createdAt: new Date('2025-06-15') },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 30e2, createdAt: new Date('2025-07-10') },
        { createDoubleEntry: true },
      );

      const series = await getBalanceTimeSeries(collective, {
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      });

      expect(getNodesByDate(series)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 50e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 80e2 },
      ]);
    });

    it('starts from the balance before startDate', async () => {
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 10e2, createdAt: new Date('2025-05-10') },
        { createDoubleEntry: true },
      );
      await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
      await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"');

      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 50e2, createdAt: new Date('2025-06-15') },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 30e2, createdAt: new Date('2025-07-10') },
        { createDoubleEntry: true },
      );

      const series = await getBalanceTimeSeries(collective, {
        startDate: new Date('2025-06-01'),
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      });

      expect(getNodesByDate(series)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 60e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 90e2 },
      ]);
    });

    it('includes children accounts', async () => {
      const child = await fakeCollective({ type: CollectiveType.PROJECT, ParentCollectiveId: collective.id });
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: collective.id, amount: 50e2, createdAt: new Date('2025-06-15') },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', CollectiveId: child.id, amount: 30e2, createdAt: new Date('2025-06-20') },
        { createDoubleEntry: true },
      );

      const options = { endDate: new Date('2025-08-01'), timeUnit: 'MONTH' };
      const withoutChildren = await getBalanceTimeSeries(collective, options);
      const withChildren = await getBalanceTimeSeries(collective, { ...options, includeChildren: true });

      expect(getNodesByDate(withoutChildren)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 50e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 50e2 },
      ]);
      expect(getNodesByDate(withChildren)).to.deep.equal([
        { date: '2025-06-01T00:00:00.000Z', value: 80e2 },
        { date: '2025-07-01T00:00:00.000Z', value: 80e2 },
      ]);
    });

    it('returns empty nodes when there are no transactions', async () => {
      const emptyCollective = await fakeCollective({ currency: 'USD' });
      const series = await getBalanceTimeSeries(emptyCollective, {
        endDate: new Date('2025-08-01'),
        timeUnit: 'MONTH',
      });

      expect(series.nodes).to.deep.equal([]);
    });
  });

  describe('getBlockedContributionsCount', () => {
    let collective: Collective;

    beforeEach(async () => {
      collective = await fakeCollective();
    });

    it('counts disputed contributions', async () => {
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          CollectiveId: collective.id,
          amount: 20e2,
          isDisputed: true,
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        { type: 'CREDIT', kind: TransactionKind.CONTRIBUTION, CollectiveId: collective.id, amount: 30e2 },
        { createDoubleEntry: true },
      );

      expect(await getBlockedContributionsCount(collective.id)).to.equal(1);
    });

    it('ignores refunded contributions', async () => {
      const original = await fakeTransaction(
        { type: 'CREDIT', kind: TransactionKind.CONTRIBUTION, CollectiveId: collective.id, amount: 20e2 },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          CollectiveId: collective.id,
          amount: 20e2,
          isDisputed: true,
          RefundTransactionId: original.id,
        },
        { createDoubleEntry: true },
      );

      expect(await getBlockedContributionsCount(collective.id)).to.equal(0);
    });
  });
});
