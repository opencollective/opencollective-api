import { expect } from 'chai';
import { pick } from 'lodash';
import moment from 'moment';
import sinon, { SinonSandbox, SinonSpy, SinonStub } from 'sinon';

import { run } from '../../../cron/monthly/submit-platform-subscription-bills';
import { expenseTypes, roles } from '../../../server/constants';
import ActivityTypes from '../../../server/constants/activities';
import { CollectiveType } from '../../../server/constants/collectives';
import { PlatformSubscriptionTiers } from '../../../server/constants/plans';
import PlatformConstants from '../../../server/constants/platform';
import emailLib from '../../../server/lib/email';
import models, { Collective, PlatformSubscription, User } from '../../../server/models';
import { PayoutMethodTypes } from '../../../server/models/PayoutMethod';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeExpense,
  fakeHost,
  fakePayoutMethod,
  fakeTransaction,
  fakeUser,
  randStr,
} from '../../test-helpers/fake-data';
import { resetTestDB, waitForCondition } from '../../utils';

describe('submit-platform-subscription-bills', () => {
  const date = moment.utc('2023-10-09T10:00:00Z');
  let organizations,
    shortTrialGraceOrg: Collective,
    tipsOffOrg: Collective,
    sandbox: SinonSandbox,
    emailSendMessageSpy: SinonSpy,
    platformUser: User,
    calculateUtilizationStub: SinonStub;

  before(async () => {
    sandbox = sinon.createSandbox();
    emailSendMessageSpy = sandbox.spy(emailLib, 'sendMessage');
    await resetTestDB();
    const user = await fakeUser({ id: PlatformConstants.PlatformUserId }, { slug: 'ofitech-admin' });
    platformUser = user;
    const oc = await fakeHost({
      id: PlatformConstants.PlatformCollectiveId,
      slug: randStr('platform-'),
      CreatedByUserId: user.id,
    });
    await fakeConnectedAccount({ CollectiveId: oc.id, service: 'stripe' });
    const payoutProto = {
      data: {
        details: {},
        type: 'IBAN',
        accountHolderName: 'OpenCollective Inc.',
        currency: 'USD',
      },
      CollectiveId: oc.id,
      type: PayoutMethodTypes.BANK_ACCOUNT,
    };
    await fakePayoutMethod({
      ...payoutProto,
      id: 2955,
      isSaved: true,
    });

    // ocStripePayoutMethod = (await oc.getPayoutMethods()).find(pm => pm.type === PayoutMethodTypes.STRIPE);
    organizations = [];
    for (let i = 0; i < 5; i++) {
      organizations.push(await fakeCollective({ type: CollectiveType.ORGANIZATION, isActive: true }));
    }

    const plans = [
      PlatformSubscriptionTiers[0],
      PlatformSubscriptionTiers[1],
      PlatformSubscriptionTiers[2],
      PlatformSubscriptionTiers[3],
      PlatformSubscriptionTiers[4],
    ];

    const orgAdmin = await fakeUser();
    for (const org of organizations) {
      const i = organizations.indexOf(org);
      await PlatformSubscription.createSubscription(org, moment(date).subtract(2, 'month').toDate(), plans[i], user);
      await org.addUserWithRole(orgAdmin, roles.ADMIN);
    }

    calculateUtilizationStub = sandbox.stub(PlatformSubscription, 'calculateUtilization');
    const utilizations = [
      { activeCollectives: 0, expensesPaid: 5 },
      { activeCollectives: 5, expensesPaid: 2 },
      { activeCollectives: 4, expensesPaid: 100 },
      { activeCollectives: 20, expensesPaid: 120 },
      { activeCollectives: 30, expensesPaid: 230 },
    ];
    organizations.forEach((org, i) => {
      calculateUtilizationStub.withArgs(org.id).resolves(utilizations[i]);
    });

    // Short trial: starts late Sept, ends before the billing run; whole subscription < 15 days; pro-rated bill under $10 — grace skip.
    shortTrialGraceOrg = await fakeCollective({ type: CollectiveType.ORGANIZATION, isActive: true });
    await shortTrialGraceOrg.addUserWithRole(orgAdmin, roles.ADMIN);
    const shortTrialSubscription = await PlatformSubscription.createSubscription(
      shortTrialGraceOrg,
      moment.utc('2023-09-28T12:00:00Z').toDate(),
      PlatformSubscriptionTiers[1],
      user,
    );
    await shortTrialSubscription.terminate({ date: moment.utc('2023-10-05T12:00:00Z').toDate(), inclusive: true });
    calculateUtilizationStub.withArgs(shortTrialGraceOrg.id).resolves({ activeCollectives: 0, expensesPaid: 0 });

    // Platform tips disabled: charged a crowdfunding fee on contributions
    tipsOffOrg = await fakeCollective({ type: CollectiveType.ORGANIZATION, isActive: true });
    await tipsOffOrg.addUserWithRole(orgAdmin, roles.ADMIN);
    await PlatformSubscription.createSubscription(
      tipsOffOrg,
      moment(date).subtract(2, 'month').toDate(),
      {
        ...PlatformSubscriptionTiers[1],
        pricing: { ...PlatformSubscriptionTiers[1].pricing, platformTips: false, crowdfundingFeePercent: 5 },
      },
      user,
    );
    calculateUtilizationStub.withArgs(tipsOffOrg.id).resolves({ activeCollectives: 0, expensesPaid: 0 });

    // The organization on a free plan is only billed if it has activity in the billing period (September 2023)
    await fakeTransaction({ HostCollectiveId: organizations[0].id, createdAt: moment.utc('2023-09-15').toDate() });
    sandbox.stub(PlatformSubscription, 'sumCrowdfundingContributions').resolves(100000);
  });

  after(() => {
    sandbox.restore();
  });

  it('should run without errors', async () => {
    await run(date);
  });

  it('should omit bills for $0', async () => {
    const expenses = await models.Expense.findAll({
      where: { CollectiveId: organizations[0].id, type: expenseTypes.PLATFORM_BILLING },
    });

    expect(expenses).to.have.length(0);
  });

  it('skips first-month short trials under $10', async () => {
    const expenses = await models.Expense.findAll({
      where: { CollectiveId: shortTrialGraceOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });

    expect(expenses).to.have.length(0);
  });

  it('should submit Expenses for active subscriptions', async () => {
    const expenses = await models.Expense.findAll({
      where: { type: expenseTypes.PLATFORM_BILLING },
      order: [['id', 'DESC']],
    });

    expect(expenses).to.have.length(5);
    const expensesTable = expenses.map(e =>
      pick(e.toJSON(), ['id', 'type', 'CollectiveId', 'description', 'amount', 'currency']),
    );
    expect(expensesTable).to.matchTableSnapshot();

    const items = await models.ExpenseItem.findAll({
      where: { ExpenseId: expenses.map(e => e.id) },
      order: [['id', 'DESC']],
    });

    const itemsTable = items.map(i => pick(i.toJSON(), ['ExpenseId', 'description', 'amount', 'currency']));
    expect(itemsTable).to.matchTableSnapshot();
  });

  it('bills the crowdfunding fee for plans that set a fee percent', async () => {
    const expense = await models.Expense.findOne({
      where: { CollectiveId: tipsOffOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });

    expect(expense).to.exist;
    expect(expense.data.bill.crowdfunding).to.deep.equal({ totalAmount: 100000, feePercent: 5, fee: 5000 });

    const items = await models.ExpenseItem.findAll({ where: { ExpenseId: expense.id } });
    const feeItem = items.find(item => item.description.startsWith('Crowdfunding Fee'));
    expect(feeItem).to.exist;
    expect(feeItem.description).to.equal('Crowdfunding Fee: 5% of $1000.00');
    expect(feeItem.amount).to.equal(5000);
  });

  it('should not bill organizations twice', async () => {
    await run(date);

    const expenses = await models.Expense.findAll({
      where: { CollectiveId: organizations[1].id, type: expenseTypes.PLATFORM_BILLING },
    });

    expect(expenses).to.have.length(1);
  });

  it('should create COLLECTIVE_EXPENSE_CREATED activities', async () => {
    const activities = await models.Activity.findAll({
      where: { type: ActivityTypes.COLLECTIVE_EXPENSE_CREATED },
    });

    expect(activities).to.have.length(5);
    const org2Activity = activities.find(a => a.CollectiveId === organizations[2].id);
    expect(org2Activity.data).to.containSubset({
      expense: { type: expenseTypes.PLATFORM_BILLING, CollectiveId: organizations[2].id, amount: 8000 },
      items: [
        {
          amount: 8000,
          currency: 'USD',
          description: 'Base subscription Discover 10 - 01-Sep-2023 to 30-Sep-2023',
          incurredAt: '2023-09-30T23:59:59.999Z',
        },
      ],
      payoutMethod: { type: 'STRIPE' },
    });

    expect(org2Activity.data.bill).to.containSubset({
      base: {
        subscriptions: [{ amount: 8000, title: 'Discover 10' }],
        total: 8000,
      },
      additional: {
        total: 0,
        amounts: { activeCollectives: 0, expensesPaid: 0 },
        utilization: { activeCollectives: 0, expensesPaid: 0 },
      },
      billingPeriod: { month: 8, year: 2023 },
      dueDate: '2023-10-01T00:00:00.000Z',
      subscriptions: [
        {
          period: [{ inclusive: true, value: '2023-08-09T00:00:00.000Z' }, { inclusive: true }],
          plan: {
            id: 'discover-10',
            pricing: {
              includedCollectives: 10,
              includedExpensesPerMonth: 100,
              pricePerAdditionalCollective: 1000,
              pricePerAdditionalExpense: 100,
              pricePerMonth: 8000,
            },
            title: 'Discover 10',
            type: 'Discover',
          },
        },
      ],
      totalAmount: 8000,
      utilization: {
        activeCollectives: 4,
        expensesPaid: 100,
      },
    });
  });

  it('paying the expense sends a confirmation email', async () => {
    emailSendMessageSpy.resetHistory();
    const expense = await models.Expense.findOne({
      where: { CollectiveId: organizations[2].id, type: expenseTypes.PLATFORM_BILLING },
    });

    await expense.markAsPaid();

    await waitForCondition(() => emailSendMessageSpy.callCount > 0);
    expect(emailSendMessageSpy.callCount).to.equal(1);

    const org2Body = emailSendMessageSpy.args[0][2];
    expect(org2Body).to.contain('Your Open Collective platform subscription has been processed successfully.');
    expect(org2Body).to.contain('Billing Period');
    expect(org2Body).to.contain('8/2023');
    expect(org2Body).to.contain('$80.00');
  });

  it('skips organizations without transactions in the billing period that were never billed, when enabled', async () => {
    const orgAdmin = await fakeUser();
    const createOrgWithSubscription = async (plan = PlatformSubscriptionTiers[2]) => {
      const org = await fakeCollective({ type: CollectiveType.ORGANIZATION, isActive: true });
      await org.addUserWithRole(orgAdmin, roles.ADMIN);
      await PlatformSubscription.createSubscription(
        org,
        moment(date).subtract(2, 'month').toDate(),
        plan,
        platformUser,
      );
      calculateUtilizationStub.withArgs(org.id).resolves({ activeCollectives: 0, expensesPaid: 0 });
      return org;
    };

    // Only has a transaction after the billing period (September 2023)
    const inactiveOrg = await createOrgWithSubscription();
    await fakeTransaction({ CollectiveId: inactiveOrg.id, createdAt: moment.utc('2023-10-02').toDate() });

    // One of its hosted collectives has a transaction during the billing period
    const activeOrg = await createOrgWithSubscription();
    const hostedCollective = await fakeCollective({ HostCollectiveId: activeOrg.id });
    await fakeTransaction({
      CollectiveId: hostedCollective.id,
      HostCollectiveId: activeOrg.id,
      createdAt: moment.utc('2023-09-15').toDate(),
    });

    // Its only transactions in the billing period are a contribution and its refund
    const refundedOrg = await createOrgWithSubscription();
    const refundedTransaction = await fakeTransaction({
      CollectiveId: refundedOrg.id,
      HostCollectiveId: refundedOrg.id,
      createdAt: moment.utc('2023-09-15').toDate(),
    });
    const refundTransaction = await fakeTransaction({
      CollectiveId: refundedOrg.id,
      HostCollectiveId: refundedOrg.id,
      isRefund: true,
      RefundTransactionId: refundedTransaction.id,
      createdAt: moment.utc('2023-09-15').toDate(),
    });
    await refundedTransaction.update({ RefundTransactionId: refundTransaction.id });

    // No transactions in the billing period, but already paid a platform bill
    const payingOrg = await createOrgWithSubscription();
    await fakeExpense({
      CollectiveId: payingOrg.id,
      type: expenseTypes.PLATFORM_BILLING,
      status: 'PAID',
      createdAt: moment.utc('2023-09-01').toDate(),
    });

    // No transactions in the billing period, and its previous bill was never paid
    const unpaidOrg = await createOrgWithSubscription();
    await fakeExpense({
      CollectiveId: unpaidOrg.id,
      type: expenseTypes.PLATFORM_BILLING,
      status: 'APPROVED',
      createdAt: moment.utc('2023-09-01').toDate(),
    });

    // No transactions in the billing period, and its previous bill was canceled
    const canceledOrg = await createOrgWithSubscription();
    await fakeExpense({
      CollectiveId: canceledOrg.id,
      type: expenseTypes.PLATFORM_BILLING,
      status: 'CANCELED',
      createdAt: moment.utc('2023-09-01').toDate(),
    });

    // No transactions in the billing period, and its previous bill was deleted
    const deletedOrg = await createOrgWithSubscription();
    const deletedBill = await fakeExpense({
      CollectiveId: deletedOrg.id,
      type: expenseTypes.PLATFORM_BILLING,
      status: 'APPROVED',
      createdAt: moment.utc('2023-09-01').toDate(),
    });
    await deletedBill.destroy();

    // Only its linked secondary host has a transaction during the billing period
    const parentOrg = await createOrgWithSubscription();
    const linkedHost = await createOrgWithSubscription({
      ...PlatformSubscriptionTiers[2],
      billedToCollectiveId: parentOrg.id,
      pricing: { ...PlatformSubscriptionTiers[2].pricing, pricePerMonth: 0 },
    });
    await fakeTransaction({
      CollectiveId: linkedHost.id,
      HostCollectiveId: linkedHost.id,
      createdAt: moment.utc('2023-09-15').toDate(),
    });

    await run(date, { skipOrganizationsWithoutTransactions: true });

    const inactiveOrgExpenses = await models.Expense.findAll({
      where: { CollectiveId: inactiveOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });
    expect(inactiveOrgExpenses).to.have.length(0);

    const activeOrgExpenses = await models.Expense.findAll({
      where: { CollectiveId: activeOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });
    expect(activeOrgExpenses).to.have.length(1);

    const refundedOrgExpenses = await models.Expense.findAll({
      where: { CollectiveId: refundedOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });
    expect(refundedOrgExpenses).to.have.length(0);

    const payingOrgExpenses = await models.Expense.findAll({
      where: { CollectiveId: payingOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });
    expect(payingOrgExpenses).to.have.length(2);

    const unpaidOrgExpenses = await models.Expense.findAll({
      where: { CollectiveId: unpaidOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });
    expect(unpaidOrgExpenses).to.have.length(2);

    const canceledOrgExpenses = await models.Expense.findAll({
      where: { CollectiveId: canceledOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });
    expect(canceledOrgExpenses).to.have.length(1);
    expect(canceledOrgExpenses[0].status).to.equal('CANCELED');

    const deletedOrgExpenses = await models.Expense.findAll({
      where: { CollectiveId: deletedOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });
    expect(deletedOrgExpenses).to.have.length(0);

    const parentOrgExpenses = await models.Expense.findAll({
      where: { CollectiveId: parentOrg.id, type: expenseTypes.PLATFORM_BILLING },
    });
    expect(parentOrgExpenses).to.have.length(1);

    const linkedHostExpenses = await models.Expense.findAll({
      where: { CollectiveId: linkedHost.id, type: expenseTypes.PLATFORM_BILLING },
    });
    expect(linkedHostExpenses).to.have.length(0);
  });

  it('does not keep a bill whose items could not be saved, and submits it on the next run', async () => {
    const org = await fakeCollective({ type: CollectiveType.ORGANIZATION, isActive: true });
    await org.addUserWithRole(await fakeUser(), roles.ADMIN);
    await PlatformSubscription.createSubscription(
      org,
      moment(date).subtract(2, 'month').toDate(),
      PlatformSubscriptionTiers[2],
      platformUser,
    );
    calculateUtilizationStub.withArgs(org.id).resolves({ activeCollectives: 0, expensesPaid: 0 });
    const findBills = () =>
      models.Expense.findAll({ where: { CollectiveId: org.id, type: expenseTypes.PLATFORM_BILLING } });

    const bulkCreateStub = sandbox.stub(models.ExpenseItem, 'bulkCreate').rejects(new Error('Cannot save items'));
    await run(date);
    bulkCreateStub.restore();
    expect(await findBills()).to.have.length(0);

    await run(date);
    const bills = await findBills();
    expect(bills).to.have.length(1);
    expect(await models.ExpenseItem.count({ where: { ExpenseId: bills[0].id } })).to.equal(1);
  });

  it('bills the crowdfunding fee in its own expense for the listed organizations, once per part', async () => {
    const org = await fakeCollective({ type: CollectiveType.ORGANIZATION, isActive: true });
    await org.addUserWithRole(await fakeUser(), roles.ADMIN);
    await PlatformSubscription.createSubscription(
      org,
      moment(date).subtract(2, 'month').toDate(),
      {
        ...PlatformSubscriptionTiers[1],
        pricing: { ...PlatformSubscriptionTiers[1].pricing, platformTips: false, crowdfundingFeePercent: 5 },
      },
      platformUser,
    );
    calculateUtilizationStub.withArgs(org.id).resolves({ activeCollectives: 0, expensesPaid: 0 });
    const options = { separateCrowdfundingFeeBillForOrganizations: [org.slug] };
    const findBills = () =>
      models.Expense.findAll({
        where: { CollectiveId: org.id, type: expenseTypes.PLATFORM_BILLING },
        include: [{ association: 'items' }],
        order: [['id', 'ASC']],
      });

    const getPreferredPlatformPayoutSpy = sandbox.spy(PlatformSubscription, 'getPreferredPlatformPayout');
    await run(date, options);
    const bills = await findBills();
    expect(bills).to.have.length(2);
    const [subscriptionBill, feeBill] = bills;
    expect(subscriptionBill.description).to.equal('Platform subscription payment for September, 2023');
    expect(subscriptionBill.data.billPart).to.equal('SUBSCRIPTION');
    expect(subscriptionBill.items.some(item => item.description.startsWith('Crowdfunding Fee'))).to.be.false;
    expect(feeBill.description).to.equal('Crowdfunding fee for September, 2023');
    expect(feeBill.data.billPart).to.equal('CROWDFUNDING_FEE');
    expect(feeBill.amount).to.equal(5000);
    expect(feeBill.items.map(item => item.description)).to.deep.equal(['Crowdfunding Fee: 5% of $1000.00']);
    expect(subscriptionBill.amount + feeBill.amount).to.equal(subscriptionBill.data.bill.totalAmount);
    // The payout method of each part is chosen from the whole bill's amount (Stripe maximum)
    const orgPayoutCalls = getPreferredPlatformPayoutSpy.getCalls().filter(call => call.args[0].id === org.id);
    expect(orgPayoutCalls.map(call => call.args[3])).to.deep.equal([
      subscriptionBill.data.bill.totalAmount,
      subscriptionBill.data.bill.totalAmount,
    ]);
    getPreferredPlatformPayoutSpy.restore();

    // A part that is missing (e.g. it failed) is submitted on the next run, the other one is not billed twice
    await feeBill.destroy();
    await run(date, options);
    const billsAfterRerun = await findBills();
    expect(billsAfterRerun).to.have.length(2);
    expect(billsAfterRerun[0].id).to.equal(subscriptionBill.id);
    expect(billsAfterRerun[1].data.billPart).to.equal('CROWDFUNDING_FEE');

    // An organization billed as a whole for the period is not billed again once listed
    const tipsOffBills = () =>
      models.Expense.count({ where: { CollectiveId: tipsOffOrg.id, type: expenseTypes.PLATFORM_BILLING } });
    expect(await tipsOffBills()).to.equal(1);
    await run(date, { separateCrowdfundingFeeBillForOrganizations: [tipsOffOrg.slug] });
    expect(await tipsOffBills()).to.equal(1);
  });
});
